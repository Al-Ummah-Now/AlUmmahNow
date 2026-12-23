/**
 * The desktop widgets of Admin Tools (AlUmmahNowTools): users, costs and site visits in one small answer. Counts and
 * amounts only, never a name, an email or an id. Each section is read on its own, so one that fails or that the admin may
 * not see leaves the others as they are, and each keeps its last good answer for a few minutes (the app asks every 15).
 */
import { COST_VENDORS, sumLedgerLines, tenantCacheKey, type CostProvenance, type CostVendor } from '@al-ummah/shared-types';
import type { D1Database } from './types';
import { costsDashboard } from './costs';
import { callVideos, type VideosClientEnv } from './content/videosClient';
import { logger } from './logger';

const DAY_MS = 86_400_000;
/** Days of every daily series, today included (UTC days, as on the admin pages) */
export const WIDGET_DAYS = 30;
/** How long a section's answer is kept. The costs are collected hourly and the visits every few minutes. */
export const WIDGET_CACHE_S = 600;

export const WIDGET_SECTIONS = ['users', 'costs', 'visits'] as const;
export type WidgetSection = (typeof WIDGET_SECTIONS)[number];

/** `forbidden`: the admin's roles do not open it. `unavailable`: it could not be read now, or is not set up here. */
export type SectionAnswer<T> = ({ state: 'ok'; asOf: string } & T) | { state: 'forbidden' } | { state: 'unavailable'; code: 'not_configured' | 'not_ready' | 'failed' };

export interface UsersSection {
  /** Accounts on the Users page (deleted ones left out) */
  total: number;
  /** New accounts per UTC day, oldest first, today last */
  daily: { day: string; count: number }[];
}

export interface CostsSection {
  /** YYYY-MM, UTC */
  month: string;
  mtd: number;
  projected: number;
  /** null: no budget is set */
  budget: number | null;
  /** How sure the month's figure is: the weakest of its parts, as the Costs page labels it */
  provenance: CostProvenance;
  /** Every UTC day of the month up to today; the last one is so far */
  daily: { day: string; usd: number; provenance: CostProvenance; complete: boolean }[];
  /** Who it is paid to, largest first */
  vendors: { vendor: CostVendor; mtd: number; provenance: CostProvenance }[];
}

export interface VisitsSection {
  /** Visits in the period (Analytics › Site visits, the same 30 days) */
  total: number;
  daily: { day: string; count: number }[];
  sources: { source: string; count: number }[];
}

export interface WidgetSummary {
  users: SectionAnswer<UsersSection>;
  costs: SectionAnswer<CostsSection>;
  visits: SectionAnswer<VisitsSection>;
}

export interface WidgetsEnv extends VideosClientEnv {
  SEARCH_DB?: D1Database;
  COSTS_DB?: D1Database;
  ENVIRONMENT?: string;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

class NotConfigured extends Error {}

/** The Users page's accounts: profiles that are neither deleted nor in Recently deleted. */
const ACCOUNTS = `FROM content_ownership p
  WHERE p.kind = 'profile' AND p.is_deleted = 0
    AND NOT EXISTS (SELECT 1 FROM admin_deletions d WHERE d.kind = 'user' AND d.target_id = p.id AND d.purged_at IS NULL)`;

export async function usersSection(env: WidgetsEnv, now: number): Promise<UsersSection> {
  const db = env.SEARCH_DB;
  if (!db) throw new NotConfigured('SEARCH_DB');
  const today = Math.floor(now / DAY_MS);
  const first = today - (WIDGET_DAYS - 1);
  const [total, perDay] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n ${ACCOUNTS}`).first<{ n: number }>(),
    db.prepare(`SELECT CAST(p.created_at / ${DAY_MS} AS INTEGER) AS day, COUNT(*) AS n ${ACCOUNTS} AND p.created_at >= ? GROUP BY 1`).bind(first * DAY_MS).all<{ day: number; n: number }>(),
  ]);
  const counts = new Map((perDay.results ?? []).map((r) => [Number(r.day), Number(r.n) || 0]));
  return {
    total: Number(total?.n) || 0,
    daily: Array.from({ length: WIDGET_DAYS }, (_, i) => ({ day: isoDay((first + i) * DAY_MS), count: counts.get(first + i) ?? 0 })),
  };
}

type Dashboard = Awaited<ReturnType<typeof costsDashboard>>;

/** The Costs page's own figures: the budget panel's month and forecast, and the ledger's days and labels. */
export function costsOf(d: Pick<Dashboard, 'budget' | 'ledger' | 'settings'>): CostsSection {
  const lines = d.ledger.lines;
  const days = [...new Set(lines.flatMap((l) => l.days.map((x) => x.day)))].sort();
  const all = sumLedgerLines(lines, days);
  return {
    month: d.budget.month,
    mtd: d.budget.mtd,
    projected: d.budget.projected,
    budget: d.settings.budgetUsd ?? d.budget.capUsd,
    provenance: all.provenance,
    daily: all.days.map(({ day, usd, provenance, complete }) => ({ day, usd, provenance, complete })),
    vendors: COST_VENDORS.map((vendor) => {
      const sum = sumLedgerLines(lines.filter((l) => l.vendor === vendor), []);
      return { vendor, mtd: sum.mtd, provenance: sum.provenance };
    })
      .filter((v) => v.mtd > 0)
      .sort((a, b) => b.mtd - a.mtd),
  };
}

async function costsSection(env: WidgetsEnv, now: number): Promise<CostsSection & { asOf?: string }> {
  if (!env.COSTS_DB) throw new NotConfigured('COSTS_DB');
  const d = await costsDashboard(env as never, new Date(now));
  // The figures are as old as the last collection, not as this answer
  return { ...costsOf(d), ...(d.dataAsOf ? { asOf: d.dataAsOf } : {}) };
}

async function visitsSection(env: WidgetsEnv, _now: number, actorId: string): Promise<VisitsSection> {
  const report = await callVideos<{ visits: number; daily: { day: string; visits: number }[]; sources: { source: string; visits: number }[] }>(env, '/analytics/visits', { actorId, query: { days: WIDGET_DAYS } });
  return {
    total: report.visits,
    daily: report.daily.map((d) => ({ day: d.day, count: d.visits })),
    sources: report.sources.map((s) => ({ source: s.source, count: s.visits })),
  };
}

type Cached = Pick<Cache, 'match' | 'put'>;

/** Reads one section, or its answer of the last few minutes. Never throws. */
async function answer<T extends object>(env: WidgetsEnv, section: WidgetSection, now: number, cache: Cached | undefined, defer: (work: Promise<unknown>) => void, read: () => Promise<T & { asOf?: string }>): Promise<SectionAnswer<T>> {
  const key = new Request(tenantCacheKey(`https://widgets.cache.invalid/${section}?env=${encodeURIComponent(env.ENVIRONMENT ?? 'production')}`));
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return (await hit.json()) as SectionAnswer<T>;
  try {
    const value = await read();
    const ok = { state: 'ok', ...value, asOf: value.asOf ?? new Date(now).toISOString() } as SectionAnswer<T>;
    if (cache) defer(cache.put(key, new Response(JSON.stringify(ok), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${WIDGET_CACHE_S}` } })).catch(() => undefined));
    return ok;
  } catch (error) {
    if (error instanceof NotConfigured) return { state: 'unavailable', code: 'not_configured' };
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return { state: 'unavailable', code: 'not_ready' };
    logger.error('[Widgets] A section could not be read', { section, error: message });
    return { state: 'unavailable', code: 'failed' };
  }
}

export interface WidgetRequest {
  actorId: string;
  may: Readonly<Record<WidgetSection, boolean>>;
  now?: number;
  cache?: Cached;
  defer?: (work: Promise<unknown>) => void;
}

export async function widgetSummary(env: WidgetsEnv, { actorId, may, now = Date.now(), cache, defer = () => undefined }: WidgetRequest): Promise<WidgetSummary> {
  const forbidden = { state: 'forbidden' } as const;
  const [users, costs, visits] = await Promise.all([
    may.users ? answer<UsersSection>(env, 'users', now, cache, defer, () => usersSection(env, now)) : forbidden,
    may.costs ? answer<CostsSection>(env, 'costs', now, cache, defer, () => costsSection(env, now)) : forbidden,
    may.visits ? answer<VisitsSection>(env, 'visits', now, cache, defer, () => visitsSection(env, now, actorId)) : forbidden,
  ]);
  return { users, costs, visits };
}
