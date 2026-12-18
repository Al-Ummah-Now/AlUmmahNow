/**
 * Costs › Trend and drivers: the whole tab's environment filter and its views (owner, 2026-12-06:
 * "need a all/prod/stage/qa filter … for the whole tab … views like by resource, group by type,
 * similar to azure cost views"). Pure helpers, so the page, the sections and the tests share them.
 *
 * - `env`: all, production, stage or qa (?env=). Unknown values read as all.
 * - `view`: resource (each resource), type (grouped by resource kind, the chart stacked by kind) or
 *   env (grouped by environment, only with all: one environment would be a single group).
 */
import type { CostDriver, CostMover, CostResourceKind, CostsDashboard, CostSpike } from '@/lib/api/costs-types';
import { COST_RESOURCE_KINDS } from '@/lib/api/costs-types';

export const TREND_ENVS = ['all', 'production', 'stage', 'qa'] as const;
export type TrendEnv = (typeof TREND_ENVS)[number];
export type DriverEnv = Exclude<TrendEnv, 'all'>;
export const DRIVER_ENVS: DriverEnv[] = ['production', 'stage', 'qa'];
export const TREND_VIEWS = ['resource', 'type', 'env'] as const;
export type TrendView = (typeof TREND_VIEWS)[number];

type Param = string | string[] | undefined;
const one = (v: Param) => (Array.isArray(v) ? v[0] : v);

export function parseTrendEnv(v: Param): TrendEnv {
  const s = one(v);
  return (TREND_ENVS as readonly string[]).includes(s ?? '') ? (s as TrendEnv) : 'all';
}

/** The views an environment offers: grouping one environment by environment would show a single group. */
export const viewsFor = (env: TrendEnv): TrendView[] => (env === 'all' ? [...TREND_VIEWS] : ['resource', 'type']);

/** The view asked for, or By resource; By environment on one environment falls back to By type. */
export function parseTrendView(v: Param, env: TrendEnv = 'all'): TrendView {
  const s = one(v);
  const view = (TREND_VIEWS as readonly string[]).includes(s ?? '') ? (s as TrendView) : 'resource';
  return viewsFor(env).includes(view) ? view : 'type';
}

/** The tab's URL for an environment and a view, defaults left out (/costs/trend is All, By resource). */
export function trendHref(env: TrendEnv, view: TrendView): string {
  const v = viewsFor(env).includes(view) ? view : 'type';
  const q = new URLSearchParams();
  if (env !== 'all') q.set('env', env);
  if (v !== 'resource') q.set('view', v);
  const s = q.toString();
  return s ? `/costs/trend?${s}` : '/costs/trend';
}

const inEnv = (env: TrendEnv) => (x: { env: string }) => env === 'all' || x.env === env;

export const driversFor = (d: Pick<CostsDashboard, 'drivers'>, env: TrendEnv): CostDriver[] => d.drivers.filter(inEnv(env));
export const spikesFor = (d: Pick<CostsDashboard, 'spikes'>, env: TrendEnv): CostSpike[] => d.spikes.filter(inEnv(env));

/**
 * Top movers of one environment: admin-api's own per-env lists (moversByEnv), so production never
 * crowds stage and QA out; from an admin-api older than those, the account-wide lists filtered.
 */
export function moversFor(d: Pick<CostsDashboard, 'movers' | 'moversByEnv'>, env: TrendEnv): { up: CostMover[]; down: CostMover[] } {
  if (env === 'all') return d.movers;
  const own = d.moversByEnv?.[env];
  if (own) return own;
  return { up: d.movers.up.filter(inEnv(env)), down: d.movers.down.filter(inEnv(env)) };
}

const cents = (v: number) => Math.round(v * 100);

/** The scope strip under the toolbar: this month at list price, resources listed, idle floor and open jumps. */
export function scopeSummary(d: Pick<CostsDashboard, 'envs' | 'drivers' | 'spikes' | 'idle'>, env: TrendEnv) {
  const envs = d.envs as Record<string, number | undefined>;
  const mtd = env === 'all' ? Object.values(envs).reduce<number>((s, v) => s + cents(v ?? 0), 0) / 100 : (envs[env] ?? 0);
  const idle = env === 'all' ? d.idle.monthlyUsd : (d.idle.byEnv[env] ?? 0);
  return { mtd, resources: driversFor(d, env).length, idle, jumps: spikesFor(d, env).length };
}

export interface DriverGroup<K extends string> {
  key: K;
  rows: CostDriver[];
  mtdUsd: number;
  idleMonthlyUsd: number;
  jumps: number;
  /** The group's 14 days, each day the sum of its resources. */
  daily: { days: string[]; values: number[] };
}

/** Each day the sum of the rows' days (by date, so rows with other windows still line up). */
export function sumDaily(rows: Pick<CostDriver, 'daily'>[]): { days: string[]; values: number[] } {
  const days = [...new Set(rows.flatMap((r) => r.daily.days))].sort();
  const byDay = new Map<string, number>();
  for (const r of rows) r.daily.days.forEach((day, i) => byDay.set(day, (byDay.get(day) ?? 0) + (r.daily.values[i] ?? 0) * 1000));
  return { days, values: days.map((day) => Math.round(byDay.get(day) ?? 0) / 1000) };
}

function group<K extends string>(rows: CostDriver[], order: readonly K[], keyOf: (r: CostDriver) => K): DriverGroup<K>[] {
  return order
    .map((key) => {
      const own = rows.filter((r) => keyOf(r) === key);
      return {
        key,
        rows: own,
        mtdUsd: own.reduce((s, r) => s + cents(r.mtdUsd), 0) / 100,
        idleMonthlyUsd: own.reduce((s, r) => s + cents(r.idleMonthlyUsd), 0) / 100,
        jumps: own.filter((r) => r.spike).length,
        daily: sumDaily(own),
      };
    })
    .filter((g) => g.rows.length > 0)
    .sort((a, b) => b.mtdUsd - a.mtdUsd);
}

/** Resources grouped by kind (Workers, D1, R2, Queues, KV, Durable Objects), the costliest first. */
export const groupByKind = (rows: CostDriver[]): DriverGroup<CostResourceKind>[] => group(rows, COST_RESOURCE_KINDS, (r) => r.kind);
/** Resources grouped by environment, the costliest first. */
export const groupByEnv = (rows: CostDriver[]): DriverGroup<DriverEnv>[] => group(rows, DRIVER_ENVS, (r) => r.env);
