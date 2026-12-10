/**
 * The collector runs someone asked for (admin-api GET /api/costs/jobs; shared-types cost-jobs.ts), as the Costs page
 * shows them: which run is the latest for a job or a credential, whether any is still under way, and the line each
 * one says. Pure, so the states are tested without a browser.
 */
import { dateTimeFormat, isCostJobActive, type CostAccessCredential, type CostJobKind, type CostJobProgress } from '@al-ummah/shared-types';
import { formatCount, formatNumber, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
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

export const anyActive = (runs: readonly CostJobProgress[]) => runs.some(isCostJobActive);

/** Whether a run that was under way has finished since (the page's figures are then refreshed). */
export function finishedSince(prev: readonly CostJobProgress[], next: readonly CostJobProgress[]): boolean {
  const was = new Set(prev.filter(isCostJobActive).map((r) => r.id));
  return next.some((r) => was.has(r.id) && !isCostJobActive(r));
}

/** The newest run of a job, whoever asked for it. */
export const latestRunOf = (runs: readonly CostJobProgress[], job: CostJobKind): CostJobProgress | null => runs.find((r) => r.job === job) ?? null;

/** The newest run of each job that read a credential's days again (Read again now, or a save or test of it). */
export function runsForCredential(runs: readonly CostJobProgress[], credential: CostAccessCredential): CostJobProgress[] {
  const out = new Map<CostJobKind, CostJobProgress>();
  for (const r of runs) if (r.credential === credential && !out.has(r.job)) out.set(r.job, r);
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

/** "1 day", "4 days" in the locale: Arabic agrees the noun with the number (يوم واحد، ٤ أيام، ١١ يومًا). */
export function daysText(n: number, locale: string): string {
  return formatCount(Math.round(n), 'day', (locale.startsWith('ar') ? 'ar' : 'en') as Locale);
}

export type RunLineKey = 'queued' | 'runningDays' | 'running' | 'retrying' | 'ok' | 'okDays' | 'skipped' | 'failed';
export type RunTone = 'info' | 'good' | 'warn' | 'bad';

export interface RunLine {
  key: RunLineKey;
  tone: RunTone;
  /** The time the line names ({time}), or null when it names none */
  time: string | null;
  /** The other values, already in the locale (counts, range, reason) */
  values: Record<string, string>;
}

/** A count as it is, never compacted (Arabic: Arabic-Indic digits, ungrouped). */
const exact = (n: number, locale: string) => formatNumber(n, (locale.startsWith('ar') ? 'ar' : 'en') as Locale);

/** The line a run says: queued, reading its days (done of total), running, retrying, done, skipped or failed with why. */
export function runLine(p: CostJobProgress, t: Translator, f: OpsFormats, locale: string): RunLine {
  const job = t(`costs.jobs.names.${p.job}`);
  const reason = p.detail?.trim() || t('costs.jobs.noReason');
  const days = p.rangeFrom && p.rangeTo && p.total > 1;
  switch (p.status) {
    case 'queued':
      return { key: 'queued', tone: 'info', time: p.queuedAt, values: { job } };
    case 'running':
      return days
        ? { key: 'runningDays', tone: 'info', time: null, values: { job, range: dayRangeText(p.rangeFrom!, p.rangeTo!, f, locale), done: exact(p.done, locale), total: daysText(p.total, locale) } }
        : { key: 'running', tone: 'info', time: p.startedAt ?? p.updatedAt, values: { job } };
    case 'retrying':
      return { key: 'retrying', tone: 'warn', time: null, values: { job, attempt: exact(Math.max(1, p.attempts), locale), reason } };
    case 'ok':
      return days ? { key: 'okDays', tone: 'good', time: p.finishedAt ?? p.updatedAt, values: { job, total: daysText(p.total, locale) } } : { key: 'ok', tone: 'good', time: p.finishedAt ?? p.updatedAt, values: { job } };
    case 'skipped':
      return { key: 'skipped', tone: 'warn', time: p.finishedAt ?? p.updatedAt, values: { job, reason } };
    default:
      return { key: 'failed', tone: 'bad', time: p.finishedAt ?? p.updatedAt, values: { job, reason } };
  }
}

/** The days of a ledger line its provider's figures were not read for (no access), oldest first. */
export const unreadDays = (days: readonly { day: string; provenance: string }[]) => days.filter((d) => d.provenance === 'no_access').map((d) => d.day);
