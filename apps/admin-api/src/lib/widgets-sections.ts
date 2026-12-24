/**
 * What each desktop widget of Admin Tools shows (AlUmmahNowTools), one reader per section. Counts, amounts, states and
 * public titles only: never a name, an email, an id of a person, a message or the title of something that is not public.
 *
 * A section that moves by the minute is two reads: the days that are over, kept an hour, and today, read again every time.
 * So an admin who follows the figures nearly live costs a few rows a minute, and every admin shares the same kept answers
 * (lib/widgets-board.ts keeps them; `Keep` is its cache).
 */
import { COST_VENDORS, STATUS_COMPONENTS, WORKFLOW_OPEN_DOMAINS, sumLedgerLines, type ComponentState, type CostMeterQuota, type CostProvenance, type JobPipeline, type StatusComponentId } from '@al-ummah/shared-types';
import { costsDashboard } from './costs';
import { callVideos } from './content/videosClient';
import { SUGGESTION_VIEW_SQL } from './categorySuggestions';
import { noCaseAboutAppealSql, noCaseAboutReviewSql, noCaseAboutSignalSql, noCaseAboutSql, videosUnderCase } from './csam';
import { openCauseCount } from './errors-store';
import { boundSources } from './jobs-dashboard/project';
import { readSummary } from './jobs-dashboard/read';
import { KIDS_VIEW_SQL } from './kidsChecks';
import type { D1Database } from './types';
import { uptimeShare } from '../routers/status.router';
import { ACCOUNTS, NotConfigured, costsOf, type CostsSection, type WidgetsEnv } from './widgets';

const DAY_MS = 86_400_000;
const MINUTE_S = 60;
const HOUR_S = 3600;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const num = (v: unknown) => Number(v) || 0;

/** The days a widget can show; each is compared with the same number of days before it */
export const WIDGET_PERIODS = [7, 30, 90] as const;
export type WidgetPeriod = (typeof WIDGET_PERIODS)[number];

export type AttentionKind = 'errors' | 'jobs' | 'reports' | 'reviews' | 'kids' | 'signals' | 'appeals' | 'contact' | 'tiers' | 'categories' | 'approvals';

/** What the admin's roles open, beyond the section itself */
export interface WidgetAccess {
  superAdmin: boolean;
  /** Storage on the Content widget (the Operations page's figure) */
  storage: boolean;
  attention: Readonly<Record<AttentionKind, boolean>>;
}

/** Runs `read`, or answers with what it gave less than `seconds` ago */
export type Keep = <T>(name: string, seconds: number, read: () => Promise<T>) => Promise<T>;

export interface SectionContext {
  env: WidgetsEnv;
  now: number;
  days: WidgetPeriod;
  actorId: string;
  access: WidgetAccess;
  keep: Keep;
}

export interface DayCount {
  day: string;
  count: number;
}

const need = (db: D1Database | undefined, name: string): D1Database => {
  if (!db) throw new NotConfigured(name);
  return db;
};
const lastDays = (now: number, days: number) => Array.from({ length: days }, (_, i) => isoDay(now - (days - 1 - i) * DAY_MS));
/**
 * What a period is compared by: its last full days against as many before them. Today is in neither: it is not over, and
 * counting it would make every morning look like a fall.
 */
export interface Compared {
  count: number;
  previous: number;
}
/** The first of the full days, and the first of the ones before them; today ends them */
const fullDays = (now: number, days: number) => ({ today: isoDay(now), since: isoDay(now - days * DAY_MS), before: isoDay(now - 2 * days * DAY_MS) });
const comparedOf = (days: Iterable<[string, number]>, now: number, period: number): Compared => {
  const { today, since, before } = fullDays(now, period);
  const out = { count: 0, previous: 0 };
  for (const [day, n] of days) {
    if (day >= since && day < today) out.count += n;
    else if (day >= before && day < since) out.previous += n;
  }
  return out;
};
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
/** Kept by the day too, so that the days that are over are read again when one more is */
const history = <T>(c: SectionContext, name: string, read: () => Promise<T>) => c.keep(`${name}|${isoDay(c.now)}`, HOUR_S, read);

// ---------------------------------------------------------------------------------------------
// Users, site visits, playback, content
// ---------------------------------------------------------------------------------------------

export interface UsersDetail {
  /** Accounts on the Users page (deleted ones left out) */
  total: number;
  daily: DayCount[];
  compared: Compared;
  week: Compared;
  month: Compared;
  /** Accounts with a channel, and the ones still without a tier; null while the counters are being made */
  creators: { total: number; needsTier: number } | null;
}

export async function usersDetail(c: SectionContext): Promise<UsersDetail> {
  const db = need(c.env.SEARCH_DB, 'SEARCH_DB');
  const today = Math.floor(c.now / DAY_MS);
  const span = Math.max(2 * c.days, 60);
  const newSince = async (day: number) => {
    const { results } = await db.prepare(`SELECT CAST(p.created_at / ${DAY_MS} AS INTEGER) AS day, COUNT(*) AS n ${ACCOUNTS} AND p.created_at >= ? GROUP BY 1`).bind(day * DAY_MS).all<{ day: number; n: number }>();
    return (results ?? []).map((r): [number, number] => [num(r.day), num(r.n)]);
  };
  const [past, latest, counters] = await Promise.all([
    // Counting every account reads them all: every ten minutes, and what is new since is added to it
    c.keep(`users-base|${span}|${isoDay(c.now)}`, 10 * MINUTE_S, async () => {
      const [total, days] = await Promise.all([db.prepare(`SELECT COUNT(*) AS n ${ACCOUNTS}`).first<{ n: number }>(), newSince(today - span)]);
      return { total: num(total?.n), days };
    }),
    newSince(today),
    db.prepare("SELECT name, value, upto FROM index_counters WHERE name IN ('creators:all', 'creators:needs_tier')").all<{ name: string; value: number; upto: number }>().catch(() => ({ results: [] })),
  ]);
  const counts = new Map(past.days);
  const before = counts.get(today) ?? 0;
  const now = latest.find(([day]) => day === today)?.[1] ?? 0;
  counts.set(today, now);
  const between = (from: number, to: number) => sum(Array.from({ length: to - from }, (_, i) => counts.get(from + i) ?? 0));
  const against = (days: number) => ({ count: between(today - days, today), previous: between(today - 2 * days, today - days) });
  const counter = new Map((counters.results ?? []).filter((r) => num(r.upto) >= Number.MAX_SAFE_INTEGER).map((r) => [r.name, Math.max(0, num(r.value))]));
  return {
    total: Math.max(0, past.total + now - before),
    daily: lastDays(c.now, c.days).map((day, i) => ({ day, count: counts.get(today - c.days + 1 + i) ?? 0 })),
    compared: against(c.days),
    week: against(7),
    month: against(30),
    creators: counter.has('creators:all') ? { total: counter.get('creators:all')!, needsTier: counter.get('creators:needs_tier') ?? 0 } : null,
  };
}

interface Part {
  key: string;
  count: number;
}
interface VisitsRange {
  daily: DayCount[];
  sources: Part[];
  landing: Part[];
  devices: Part[];
}

export interface VisitsDetail {
  total: number;
  compared: Compared;
  daily: DayCount[];
  sources: Part[];
  landing: Part[];
  devices: Part[];
}

export async function visitsDetail(c: SectionContext): Promise<VisitsDetail> {
  const today = isoDay(c.now);
  const split = isoDay(c.now - (c.days - 1) * DAY_MS);
  const range = (from: string, to: string) => callVideos<VisitsRange>(c.env, '/widgets/visits', { actorId: c.actorId, query: { from, to, split } });
  const [past, now] = await Promise.all([
    history(c, `visits|${c.days}`, () => range(isoDay(c.now - 2 * c.days * DAY_MS), isoDay(c.now - DAY_MS))),
    range(today, today),
  ]);
  const days = new Map([...past.daily, ...now.daily].map((d) => [d.day, num(d.count)]));
  const both = (a: Part[], b: Part[]) => {
    const all = new Map<string, number>();
    for (const p of [...a, ...b]) all.set(p.key, (all.get(p.key) ?? 0) + num(p.count));
    return [...all].sort((x, y) => y[1] - x[1]).map(([key, count]) => ({ key, count }));
  };
  const daily = lastDays(c.now, c.days).map((day) => ({ day, count: days.get(day) ?? 0 }));
  return {
    total: sum(daily.map((d) => d.count)),
    compared: comparedOf(days, c.now, c.days),
    daily,
    sources: both(past.sources, now.sources),
    landing: both(past.landing, now.landing),
    devices: both(past.devices, now.devices),
  };
}

interface PlaybackDay {
  day: string;
  plays: number;
  watchMs: number;
  startMsSum: number;
  bufferMs: number;
  errors: number;
  failures: number;
}
export interface PlaybackTotals {
  plays: number;
  watchMs: number;
  /** From pressing play to the first picture, on average; null with no play */
  startMs: number | null;
  /** Share of the watch time spent waiting (0–1); null with no watch time */
  buffering: number | null;
  /** Errors the players reported */
  errors: number;
  /** Files a viewer's player could not get (Playback failures); bots left out */
  failures: number;
}
export interface PlaybackDetail {
  /** The period up to now; its last full days; and as many before them */
  now: PlaybackTotals;
  full: PlaybackTotals;
  previous: PlaybackTotals;
  daily: { day: string; plays: number; watchMs: number; startMs: number | null; errors: number; failures: number }[];
}

export async function playbackDetail(c: SectionContext): Promise<PlaybackDetail> {
  const db = need(c.env.SEARCH_DB, 'SEARCH_DB');
  const read = async (from: string, to: string): Promise<PlaybackDay[]> => {
    const [sessions, failures] = await Promise.all([
      db.prepare(`SELECT day, SUM(started) AS plays, SUM(watch_ms) AS watch, SUM(startup_ms_sum) AS startup, SUM(rebuffer_ms) AS buffer, SUM(errors) AS errors
        FROM playback_qoe_daily WHERE day BETWEEN ? AND ? GROUP BY day`).bind(from, to).all<{ day: string; plays: number; watch: number; startup: number; buffer: number; errors: number }>(),
      db.prepare("SELECT day, SUM(n) AS n FROM playback_failure_daily WHERE day BETWEEN ? AND ? AND client = 'viewer' GROUP BY day").bind(from, to).all<{ day: string; n: number }>(),
    ]);
    const days = new Map<string, PlaybackDay>();
    const at = (day: string) => days.get(day) ?? days.set(day, { day, plays: 0, watchMs: 0, startMsSum: 0, bufferMs: 0, errors: 0, failures: 0 }).get(day)!;
    for (const r of sessions.results ?? []) Object.assign(at(r.day), { plays: num(r.plays), watchMs: num(r.watch), startMsSum: num(r.startup), bufferMs: num(r.buffer), errors: num(r.errors) });
    for (const r of failures.results ?? []) at(r.day).failures = num(r.n);
    return [...days.values()];
  };
  const { today, since, before } = fullDays(c.now, c.days);
  const split = isoDay(c.now - (c.days - 1) * DAY_MS);
  const [past, now] = await Promise.all([
    history(c, `playback|${c.days}`, () => read(before, isoDay(c.now - DAY_MS))),
    read(today, today),
  ]);
  const all = [...past, ...now];
  const totals = (days: PlaybackDay[]): PlaybackTotals => {
    const plays = sum(days.map((d) => d.plays));
    const watchMs = sum(days.map((d) => d.watchMs));
    return {
      plays,
      watchMs,
      startMs: plays ? Math.round(sum(days.map((d) => d.startMsSum)) / plays) : null,
      buffering: watchMs ? Math.round((sum(days.map((d) => d.bufferMs)) / watchMs) * 1e5) / 1e5 : null,
      errors: sum(days.map((d) => d.errors)),
      failures: sum(days.map((d) => d.failures)),
    };
  };
  const byDay = new Map(all.map((d) => [d.day, d]));
  return {
    now: totals(all.filter((d) => d.day >= split)),
    full: totals(all.filter((d) => d.day >= since && d.day < today)),
    previous: totals(all.filter((d) => d.day < since)),
    daily: lastDays(c.now, c.days).map((day) => {
      const d = byDay.get(day);
      return { day, plays: d?.plays ?? 0, watchMs: d?.watchMs ?? 0, startMs: d?.plays ? Math.round(d.startMsSum / d.plays) : null, errors: d?.errors ?? 0, failures: d?.failures ?? 0 };
    }),
  };
}

export interface ContentDetail {
  /** Public, published long videos and Shorts; past live streams are in neither */
  videos: number;
  shorts: number;
  channels: number;
  /** Uploads per UTC day, whatever became public of them since */
  daily: { day: string; videos: number; shorts: number }[];
  compared: Compared;
  /** null: the admin may not open it, or it is not collected here */
  storage: { bytes: number; objects: number; day: string; daily: { day: string; bytes: number }[] } | null;
}

export async function contentDetail(c: SectionContext): Promise<ContentDetail> {
  const db = need(c.env.SEARCH_DB, 'SEARCH_DB');
  const today = Math.floor(c.now / DAY_MS);
  const first = today - c.days + 1;
  const costs = c.env.COSTS_DB;
  const [formats, channels, uploads, stored] = await Promise.all([
    db.prepare(
      `SELECT is_short AS short, COUNT(*) AS n FROM content_ownership WHERE kind = 'video' AND is_deleted = 0 AND is_hidden = 0 AND is_public = 1 AND is_live = 0
       AND (upload_status IS NULL OR upload_status = 'ready') AND (schedule_status IS NULL OR schedule_status = 'published') GROUP BY is_short`).all<{ short: number; n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM content_ownership WHERE kind = 'channel' AND is_deleted = 0").first<{ n: number }>(),
    db.prepare(`SELECT CAST(created_at / ${DAY_MS} AS INTEGER) AS day, SUM(is_short = 1) AS shorts, COUNT(*) AS n FROM content_ownership
      WHERE kind = 'video' AND is_deleted = 0 AND is_live = 0 AND created_at >= ? GROUP BY 1`).bind((today - 2 * c.days) * DAY_MS).all<{ day: number; shorts: number; n: number }>(),
    c.access.storage && costs
      ? costs.prepare(`SELECT day, SUM(stored_bytes) AS bytes, SUM(objects) AS objects FROM ops_daily WHERE env = ? AND kind = 'r2' AND day >= ? GROUP BY day HAVING SUM(stored_bytes) > 0 ORDER BY day`)
          .bind(c.env.ENVIRONMENT ?? 'production', isoDay(first * DAY_MS)).all<{ day: string; bytes: number; objects: number }>()
      : { results: [] },
  ]);
  const days = new Map((uploads.results ?? []).map((r) => [num(r.day), { shorts: num(r.shorts), all: num(r.n) }]));
  const bytes = stored.results ?? [];
  const latest = bytes.at(-1);
  const count = (short: number) => num((formats.results ?? []).find((f) => num(f.short) === short)?.n);
  return {
    videos: count(0),
    shorts: count(1),
    channels: num(channels?.n),
    daily: lastDays(c.now, c.days).map((day, i) => {
      const d = days.get(first + i);
      return { day, videos: (d?.all ?? 0) - (d?.shorts ?? 0), shorts: d?.shorts ?? 0 };
    }),
    compared: comparedOf([...days].map(([day, d]): [string, number] => [isoDay(day * DAY_MS), d.all]), c.now, c.days),
    storage: latest ? { bytes: num(latest.bytes), objects: num(latest.objects), day: latest.day, daily: bytes.map((b) => ({ day: b.day, bytes: num(b.bytes) })) } : null,
  };
}

export type LiveDetail = {
  now: { title: string | null; startedAt: number; viewers: number | null; peak: number }[];
  live: number;
  next: { title: string; at: number }[];
  last: { title: string | null; startedAt: number; endedAt: number; peak: number }[];
};
export const liveDetail = (c: SectionContext) => callVideos<LiveDetail>(c.env, '/widgets/live', { actorId: c.actorId });

export type VideosDetail = {
  views: number;
  compared: Compared;
  daily: DayCount[];
  videos: { id: string; title: string; isShort: boolean; views: number; compared: Compared }[];
};
export const videosDetail = (c: SectionContext) => callVideos<VideosDetail>(c.env, '/widgets/videos', { actorId: c.actorId, query: { days: c.days } });

// ---------------------------------------------------------------------------------------------
// Costs and what Cloudflare includes
// ---------------------------------------------------------------------------------------------

export interface CostsDetail extends CostsSection {
  today: number;
  /** Each vendor's days, in the order of `daily` */
  vendorDays: { vendor: string; days: number[] }[];
  /** Cloudflare's products, largest first */
  products: { id: string; mtd: number }[];
}
export interface CloudDetail {
  month: string;
  /** Usage against what the plan includes, nearest to it first */
  meters: { key: string; unit: CostMeterQuota['unit']; used: number; included: number; period: CostMeterQuota['period']; provenance: CostProvenance; account: boolean }[];
}

/** The Costs page's figures once for both widgets: it is the heaviest read here, and they are collected every hour. */
const ledgerOf = (c: SectionContext) =>
  c.keep('costs-ledger', 10 * MINUTE_S, async () => {
    need(c.env.COSTS_DB, 'COSTS_DB');
    const d = await costsDashboard(c.env as never, new Date(c.now));
    const base = costsOf(d);
    const lines = d.ledger.lines;
    const cloudflare = lines.filter((l) => l.vendor === 'cloudflare');
    const costs: CostsDetail = {
      ...base,
      today: sumLedgerLines(lines, []).today,
      vendorDays: COST_VENDORS.map((vendor) => ({ vendor, days: sumLedgerLines(lines.filter((l) => l.vendor === vendor), base.daily.map((x) => x.day)).days.map((x) => x.usd) })).filter((v) => v.days.some((usd) => usd > 0)),
      products: cloudflare.filter((l) => l.mtd > 0).sort((a, b) => b.mtd - a.mtd).map((l) => ({ id: l.id, mtd: l.mtd })),
    };
    const cloud: CloudDetail = {
      month: base.month,
      meters: cloudflare.flatMap((l) => l.meters).flatMap((m) => {
        // An allowance by the day is today's use of today's allowance
        const { used, included } = m.period === 'day' && m.today ? m.today : m;
        return included ? [{ key: m.key, unit: m.unit, used, included, period: m.period, provenance: m.provenance, account: m.account === true }] : [];
      }).sort((a, b) => b.used / b.included - a.used / a.included || (a.key < b.key ? -1 : 1)),
    };
    return { costs, cloud, asOf: d.dataAsOf ?? undefined };
  });

export const costsDetail = async (c: SectionContext) => {
  const { costs, asOf } = await ledgerOf(c);
  return { ...costs, ...(asOf ? { asOf } : {}) };
};
export const cloudDetail = async (c: SectionContext) => {
  const { cloud, asOf } = await ledgerOf(c);
  return { ...cloud, ...(asOf ? { asOf } : {}) };
};

// ---------------------------------------------------------------------------------------------
// Needs attention
// ---------------------------------------------------------------------------------------------

export interface AttentionRow {
  kind: AttentionKind;
  count: number;
  /** There are more than were counted */
  more?: true;
  /** When the oldest began to wait */
  oldest: string | null;
  /** Past the time they were to be decided by */
  overdue?: number;
}
export interface AttentionDetail {
  rows: AttentionRow[];
}

/** Rows of one queue counted at most: a widget says "1,000+", and a queue that ran away stays a small read. */
const COUNTED = 1000;

export async function attentionDetail(c: SectionContext): Promise<AttentionDetail> {
  const { superAdmin, attention: may } = c.access;
  const reports = () => need(c.env.REPORTS_DB, 'REPORTS_DB');
  const queue = async (kind: AttentionKind, db: D1Database, sql: string, ...bound: unknown[]): Promise<AttentionRow> => {
    const row = await db.prepare(`SELECT COUNT(*) AS n, MIN(at) AS oldest, SUM(late) AS late FROM (${sql} LIMIT ${COUNTED + 1})`).bind(...bound).first<{ n: number; oldest: string | number | null; late: number | null }>();
    const n = num(row?.n);
    const oldest = row?.oldest ?? null;
    return { kind, count: Math.min(n, COUNTED), ...(n > COUNTED ? { more: true as const } : {}), oldest: typeof oldest === 'number' ? new Date(oldest).toISOString() : oldest, ...(kind === 'reviews' ? { overdue: num(row?.late) } : {}) };
  };
  // What a case is about is for super admins only (lib/csam.ts): the counts leave it out for everyone else, as the pages do
  const unless = (sql: string) => (superAdmin ? '' : ` AND ${sql}`);
  // The kids checks and the category suggestions are in the other database: the few videos under a case go to it by id
  const search = () => need(c.env.SEARCH_DB, 'SEARCH_DB');
  const ofVideos = async (kind: AttentionKind, id: string, sql: string, order = '') => {
    const hidden = superAdmin ? [] : await videosUnderCase(reports() as never);
    return hidden.length ? queue(kind, search(), `${sql} AND ${id} NOT IN (SELECT value FROM json_each(?))${order}`, JSON.stringify(hidden)) : queue(kind, search(), `${sql}${order}`);
  };
  const read: Record<Exclude<AttentionKind, 'approvals'>, () => Promise<AttentionRow>> = {
    errors: async () => ({ kind: 'errors', count: (await openCauseCount(reports() as never, superAdmin)).causes, oldest: null }),
    jobs: async () => {
      const scopes = superAdmin ? "'admin', 'super'" : "'admin'";
      const row = await reports().prepare(`SELECT SUM(n) AS n FROM job_gauge WHERE scope IN (${scopes}) AND state IN ('failed', 'dlq')`).first<{ n: number }>();
      return { kind: 'jobs', count: Math.max(0, num(row?.n)), oldest: null };
    },
    reports: () => queue('reports', reports(), `SELECT r.created_at AS at, 0 AS late FROM reports r WHERE r.status IN ('pending', 'reviewing')${unless(noCaseAboutSql('r'))}`),
    reviews: () => queue('reviews', reports(), `SELECT r.created_at AS at, (r.sla_due_at IS NOT NULL AND r.sla_due_at < ?) AS late FROM content_reviews r WHERE r.status IN ('in_review', 'appealed')${unless(noCaseAboutReviewSql('r'))}`, new Date(c.now).toISOString()),
    kids: () => ofVideos('kids', 'k.video_id', `SELECT k.updated_at AS at, 0 AS late FROM kids_checks k WHERE ${KIDS_VIEW_SQL.decide}`, ' ORDER BY k.updated_at'),
    signals: () => queue('signals', reports(), `SELECT s.created_at AS at, 0 AS late FROM moderation_signals s WHERE s.review_status = 'pending' AND s.handled_at IS NULL${unless(noCaseAboutSignalSql('s'))} ORDER BY s.created_at`),
    appeals: () => queue('appeals', reports(), `SELECT a.created_at AS at, 0 AS late FROM moderation_appeals a WHERE a.status = 'open'${unless(noCaseAboutAppealSql('a'))} ORDER BY a.created_at`),
    contact: () => queue('contact', reports(), "SELECT m.created_at AS at, 0 AS late FROM contact_messages m WHERE m.read_at IS NULL AND m.deleted_at IS NULL AND m.status <> 'spam'"),
    tiers: () => queue('tiers', need(c.env.SEARCH_DB, 'SEARCH_DB'), "SELECT t.created_at AS at, 0 AS late FROM tier_requests t WHERE t.status = 'pending' ORDER BY t.created_at"),
    // Nobody is kept waiting by one, and there can be many: every ten minutes
    categories: () => c.keep(`attention-categories|${superAdmin ? 'super' : 'staff'}`, 10 * MINUTE_S, () =>
      ofVideos('categories', 's.subject_id', `SELECT s.updated_at AS at, 0 AS late FROM category_suggestions s INDEXED BY idx_catsug_review WHERE s.subject_type = 'video' AND ${SUGGESTION_VIEW_SQL.review}`)),
  };
  const kinds = (Object.keys(read) as (keyof typeof read)[]).filter((k) => may[k]);
  return { rows: await Promise.all(kinds.map((k) => read[k]())) };
}

/** Approvals wait for one person, so they are read for each and never kept with the rest. */
export async function approvalsRow(c: SectionContext): Promise<AttentionRow> {
  const domains = WORKFLOW_OPEN_DOMAINS.map((d) => `'${d}'`).join(', ');
  const row = await need(c.env.SEARCH_DB, 'SEARCH_DB')
    .prepare(`SELECT COUNT(*) AS n, MIN(i.created_at) AS oldest FROM workflow_inbox i JOIN workflow_requests r ON r.id = i.request_id WHERE i.user_id = ? AND r.domain IN (${domains})`)
    .bind(c.actorId).first<{ n: number; oldest: string | null }>();
  return { kind: 'approvals', count: num(row?.n), oldest: row?.oldest ?? null };
}

// ---------------------------------------------------------------------------------------------
// Site health, jobs, newsletter
// ---------------------------------------------------------------------------------------------

export interface HealthDetail {
  components: { id: StatusComponentId; en: string; ar: string; state: ComponentState; since: string; latencyMs: number | null; uptime: number | null }[];
  /** Open incidents and maintenance under way, newest first (the public posts) */
  incidents: { kind: string; en: string; ar: string; impact: string; status: string; startsAt: string }[];
  /** Every check of the last 90 days: the share that found the part up, per UTC day; null with no check */
  uptime: number | null;
  daily: { day: string; uptime: number | null }[];
}

interface Checks {
  operational: number;
  degraded: number;
  partial: number;
  major: number;
}
const HEALTH_DAYS = 90;

export async function healthDetail(c: SectionContext): Promise<HealthDetail & { asOf?: string }> {
  const db = need(c.env.STATUS_DB, 'STATUS_DB');
  const now = new Date(c.now).toISOString();
  const [states, incidents, days] = await Promise.all([
    db.prepare('SELECT component, state, since, checked_at, latency_ms FROM component_state').all<{ component: string; state: ComponentState; since: string; checked_at: string; latency_ms: number | null }>(),
    db.prepare(`SELECT kind, title_en, title_ar, impact, status, starts_at FROM incidents WHERE deleted_at IS NULL AND resolved_at IS NULL AND starts_at <= ? ORDER BY starts_at DESC LIMIT 5`).bind(now)
      .all<{ kind: string; title_en: string; title_ar: string; impact: string; status: string; starts_at: string }>(),
    history(c, 'health-days', async () => (await db.prepare('SELECT component, day, operational, degraded, partial, major FROM daily WHERE day >= ?').bind(isoDay(c.now - (HEALTH_DAYS - 1) * DAY_MS)).all<Checks & { component: string; day: string }>()).results ?? []),
  ]);
  const add = (rows: readonly Checks[]): Checks => ({ operational: sum(rows.map((r) => num(r.operational))), degraded: sum(rows.map((r) => num(r.degraded))), partial: sum(rows.map((r) => num(r.partial))), major: sum(rows.map((r) => num(r.major))) });
  const groups = <K extends 'component' | 'day'>(key: K) => {
    const by = new Map<string, Checks[]>();
    for (const d of days) by.set(d[key], [...(by.get(d[key]) ?? []), d]);
    return by;
  };
  const ofPart = groups('component');
  const ofDay = groups('day');
  const state = new Map((states.results ?? []).map((s) => [s.component, s]));
  const checked = (states.results ?? []).map((s) => s.checked_at).sort().at(-1);
  return {
    components: STATUS_COMPONENTS.flatMap(({ id, en, ar }) => {
      const s = state.get(id);
      return s ? [{ id, en, ar, state: s.state, since: s.since, latencyMs: s.latency_ms ?? null, uptime: uptimeShare(add(ofPart.get(id) ?? [])) }] : [];
    }),
    incidents: (incidents.results ?? []).map((i) => ({ kind: i.kind, en: i.title_en, ar: i.title_ar, impact: i.impact, status: i.status, startsAt: i.starts_at })),
    uptime: uptimeShare(add(days)),
    daily: lastDays(c.now, HEALTH_DAYS).map((day) => ({ day, uptime: uptimeShare(add(ofDay.get(day) ?? [])) })),
    ...(checked ? { asOf: new Date(checked).toISOString() } : {}),
  };
}

export interface JobsDetail {
  running: number;
  queued: number;
  waiting: number;
  failed: number;
  /** When the longest-waiting job became ready */
  oldestQueuedAt: number | null;
  /** The last 24 hours */
  succeeded: number;
  failedRuns: number;
  hours: { at: number; succeeded: number; failed: number }[];
  /** Pipelines with work in them */
  pipelines: { id: JobPipeline; running: number; queued: number; waiting: number; failed: number }[];
  /** The newest jobs under way, with how far each is (0–100) when it says; what they are about is left out */
  active: { pipeline: JobPipeline; progress: number | null; startedAt: number | null }[];
}

export async function jobsDetail(c: SectionContext): Promise<JobsDetail> {
  const db = need(c.env.REPORTS_DB, 'REPORTS_DB');
  const scopes = c.access.superAdmin ? (['admin', 'super'] as const) : (['admin'] as const);
  const s = await readSummary(db as never, scopes, 'UTC', boundSources(c.env as never), c.now);
  const pipelines = s.pipelines.map((p) => ({ id: p.pipeline, running: p.running, queued: p.queued, waiting: p.waiting, failed: p.failed + p.dlq })).filter((p) => p.running || p.queued || p.waiting || p.failed);
  const busy = pipelines.filter((p) => p.running).map((p) => p.id);
  const active = busy.length
    ? (await db.prepare(`SELECT pipeline, progress, started_ms FROM job_head INDEXED BY idx_job_head_state WHERE scope IN (${scopes.map(() => '?').join(', ')}) AND pipeline IN (${busy.map(() => '?').join(', ')}) AND state = 'running' ORDER BY updated_ms DESC LIMIT 6`)
        .bind(...scopes, ...busy).all<{ pipeline: JobPipeline; progress: number | null; started_ms: number | null }>()).results ?? []
    : [];
  const total = (key: 'running' | 'queued' | 'waiting' | 'failed') => sum(pipelines.map((p) => p[key]));
  return {
    running: total('running'),
    queued: total('queued'),
    waiting: total('waiting'),
    failed: total('failed'),
    oldestQueuedAt: s.totals.oldest?.at ?? null,
    succeeded: s.totals.succeeded,
    failedRuns: s.totals.failed,
    hours: s.hours,
    pipelines: pipelines.sort((a, b) => b.running + b.queued + b.failed - (a.running + a.queued + a.failed)),
    active: active.map((a) => ({ pipeline: a.pipeline, progress: a.progress ?? null, startedAt: a.started_ms ?? null })),
  };
}

export interface NewsletterDetail {
  /** Confirmed subscribers */
  total: number;
  languages: { en: number; ar: number };
  /** Confirmed per UTC day, of the ones still subscribed */
  daily: DayCount[];
  compared: Compared;
  left: number;
  /** When the last issue went out */
  lastSentAt: string | null;
}

export async function newsletterDetail(c: SectionContext): Promise<NewsletterDetail> {
  const db = need(c.env.REPORTS_DB, 'REPORTS_DB');
  const since = isoDay(c.now - (c.days - 1) * DAY_MS);
  const { before } = fullDays(c.now, c.days);
  const [confirmed, left, issue] = await Promise.all([
    db.prepare(`SELECT locale, CASE WHEN confirmed_at >= ? THEN substr(confirmed_at, 1, 10) END AS day, COUNT(*) AS n FROM newsletter_subscribers WHERE status = 'confirmed' GROUP BY 1, 2`).bind(before).all<{ locale: string; day: string | null; n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM newsletter_subscribers WHERE status = 'unsubscribed' AND unsubscribed_at >= ?").bind(since).first<{ n: number }>(),
    db.prepare("SELECT MAX(finished_at) AS at FROM newsletter_issues WHERE status = 'sent'").first<{ at: string | null }>(),
  ]);
  const rows = confirmed.results ?? [];
  const of = (match: (r: { locale: string; day: string | null }) => boolean) => sum(rows.filter(match).map((r) => num(r.n)));
  return {
    total: of(() => true),
    languages: { en: of((r) => r.locale === 'en'), ar: of((r) => r.locale === 'ar') },
    daily: lastDays(c.now, c.days).map((day) => ({ day, count: of((r) => r.day === day) })),
    compared: comparedOf(rows.flatMap((r): [string, number][] => (r.day ? [[r.day, num(r.n)]] : [])), c.now, c.days),
    left: num(left?.n),
    lastSentAt: issue?.at ?? null,
  };
}
