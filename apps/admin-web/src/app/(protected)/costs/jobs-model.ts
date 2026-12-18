/**
 * The collector runs someone asked for (admin-api GET /api/costs/jobs; shared-types cost-jobs.ts), as the Costs page
 * shows them: which run is the latest for a job or a credential, whether any is still under way, and the line each
 * one says. Pure, so the states are tested without a browser.
 */
import { COST_JOB_TIMED_OUT, dateTimeFormat, isCostJobActive, isCostJobLive, readsCredential, type CostAccessCredential, type CostJobKind, type CostJobProgress } from '@al-ummah/shared-types';
import type { Translator } from '@/i18n/translate';
import type { OpsFormats } from '../operations/model';

/** How often the page asks for the runs' progress while one is queued or running. */
export const JOBS_POLL_MS = 3000;

/** Runs by id, the newer copy of each (by updatedAt; the incoming one when equal), newest queued first. */
export function mergeRuns(prev: readonly CostJobProgress[], next: readonly CostJobProgress[]): CostJobProgress[] {
  const byId = new Map(prev.map((r) => [r.id, r]));
  for (const r of next) {
    const old = byId.get(r.id);
    if (!old || r.updatedAt >= old.updatedAt) byId.set(r.id, r);
  }
  return [...byId.values()].sort((a, b) => (a.queuedAt < b.queuedAt ? 1 : a.queuedAt > b.queuedAt ? -1 : 0));
}

/** Whether any run is under way: queued, running or retrying, and moved within COST_JOB_STALE_MS (a lost one is not waited on). */
export const anyActive = (runs: readonly CostJobProgress[], now = Date.now()) => runs.some((r) => isCostJobLive(r, now));

/** How long (by the browser's clock) a run the page just added is kept while the server's list may not have it yet. */
export const JUST_QUEUED_MS = 10_000;

/**
 * The server's list (GET /jobs: the last day's runs) as the page's runs: the server says which runs
 * exist, so one it no longer returns is dropped, unless `keep` says the page added it moments ago
 * (jobs-poller: by the browser's own clock, or while the request was in flight; never the server's
 * queuedAt against the browser's clock, which may be off). Of two copies of a run the newer wins.
 */
export function reconcileRuns(prev: readonly CostJobProgress[], server: readonly CostJobProgress[], keep: (id: string) => boolean): CostJobProgress[] {
  const ids = new Set(server.map((r) => r.id));
  const recent = prev.filter((r) => !ids.has(r.id) && keep(r.id));
  const known = prev.filter((r) => ids.has(r.id));
  return mergeRuns(known, [...server, ...recent]);
}

/** Whether a run that was under way has finished since (the page's figures are then refreshed). */
export function finishedSince(prev: readonly CostJobProgress[], next: readonly CostJobProgress[]): boolean {
  const was = new Set(prev.filter(isCostJobActive).map((r) => r.id));
  return next.some((r) => was.has(r.id) && !isCostJobActive(r));
}

/** The newest run of a job, whoever asked for it. */
export const latestRunOf = (runs: readonly CostJobProgress[], job: CostJobKind): CostJobProgress | null => runs.find((r) => r.job === job) ?? null;

/**
 * The newest run of each job that reads a credential's days again: asked for it (Read again now, a
 * save or test of it), or the same job and day another press started (a "Run now", the other token's
 * re-read), which a press of Read again now hands back.
 */
export function runsForCredential(runs: readonly CostJobProgress[], credential: CostAccessCredential, now = new Date()): CostJobProgress[] {
  const out = new Map<CostJobKind, CostJobProgress>();
  for (const r of runs) if (readsCredential(r, credential, now) && !out.has(r.job)) out.set(r.job, r);
  return [...out.values()];
}

/** A day range as the page says it: one day, or "Dec 1 – 4" in the locale's digits. */
export function dayRangeText(from: string, to: string, f: OpsFormats, locale: string): string {
  if (from === to) return f.day(from);
  const fmt = dateTimeFormat(locale as never, { day: 'numeric', month: 'short', timeZone: 'UTC' }) as Intl.DateTimeFormat & { formatRange?: (a: Date, b: Date) => string };
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  return fmt.formatRange ? fmt.formatRange(a, b) : `${f.day(from)}–${f.day(to)}`;
}

/**
 * Days as the page says them: each run of consecutive days as a range, the runs joined ("Dec 1 – 2,
 * Dec 4"), never one span over a day that was read.
 */
export function daySpansText(days: readonly string[], f: OpsFormats, locale: string, sep: string): string {
  const sorted = [...new Set(days)].sort();
  const spans: [string, string][] = [];
  for (const d of sorted) {
    const last = spans[spans.length - 1];
    if (last && Date.parse(`${d}T00:00:00Z`) - Date.parse(`${last[1]}T00:00:00Z`) === 86_400_000) last[1] = d;
    else spans.push([d, d]);
  }
  return spans.map(([a, b]) => dayRangeText(a, b, f, locale)).join(sep);
}

export type RunLineKey = 'queued' | 'runningDays' | 'running' | 'retrying' | 'ok' | 'okDays' | 'okUnread' | 'skipped' | 'failed';
export type RunTone = 'info' | 'good' | 'warn' | 'bad';

export interface RunLine {
  key: RunLineKey;
  tone: RunTone;
  /** The time the line names ({time}), or null when it names none */
  time: string | null;
  /** The other values: text already in the locale (range, reason), counts as numbers (the message's plurals) */
  values: Record<string, string | number>;
}

/** The line a run says: queued, reading its days (done of total), running, retrying, done, skipped or failed with why. */
export function runLine(p: CostJobProgress, t: Translator, f: OpsFormats, locale: string): RunLine {
  const job = t(`costs.jobs.names.${p.job}`);
  const reason = p.detail === COST_JOB_TIMED_OUT ? t('costs.jobs.reasons.timedOut') : p.detail?.trim() || t('costs.jobs.noReason');
  const days = p.rangeFrom && p.rangeTo && p.total > 1;
  switch (p.status) {
    case 'queued':
      return { key: 'queued', tone: 'info', time: p.queuedAt, values: { job } };
    case 'running':
      return days
        ? { key: 'runningDays', tone: 'info', time: null, values: { job, range: dayRangeText(p.rangeFrom!, p.rangeTo!, f, locale), done: p.done, total: p.total } }
        : { key: 'running', tone: 'info', time: p.startedAt ?? p.updatedAt, values: { job } };
    case 'retrying':
      return { key: 'retrying', tone: 'warn', time: null, values: { job, attempt: Math.max(1, p.attempts), reason } };
    case 'ok':
      // Done with days it still could not read: partial, said as such and in the warning style, never a green "all read"
      if (p.unread > 0) return { key: 'okUnread', tone: 'warn', time: p.finishedAt ?? p.updatedAt, values: { job, unread: p.unread } };
      return days ? { key: 'okDays', tone: 'good', time: p.finishedAt ?? p.updatedAt, values: { job, total: p.total } } : { key: 'ok', tone: 'good', time: p.finishedAt ?? p.updatedAt, values: { job } };
    case 'skipped':
      return { key: 'skipped', tone: 'warn', time: p.finishedAt ?? p.updatedAt, values: { job, reason } };
    default:
      return { key: 'failed', tone: 'bad', time: p.finishedAt ?? p.updatedAt, values: { job, reason } };
  }
}

/** The days of a ledger line its provider's figures were not read for (no access), oldest first. */
export const unreadDays = (days: readonly { day: string; provenance: string }[]) => days.filter((d) => d.provenance === 'no_access').map((d) => d.day);
