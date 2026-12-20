/**
 * Reads the job outboxes into the projection, and sweeps what is past its 30 days (docs/admin/JOBS-DASHBOARD.md).
 *
 * Each source database keeps its changes in `job_outbox`, written by triggers with the change itself. A drain
 * reads them in order, applies them, then deletes what it applied: a drain that dies in between applies the same
 * rows again, which changes nothing. The sources are never asked to do anything twice.
 */
import { JOB_HEAD_EVENT, JOB_RETENTION_DAYS, JOB_SOURCE_DBS, publishAdminLive, restrictedAdminLiveEvent, type AdminLiveEnv, type AdminLiveEvent, type JobSourceDb, type JobsQueueMessage } from '@al-ummah/shared-types';
import { DEFAULT_TENANT_ID } from '@al-ummah/tenancy';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import type { AdminBindings } from '../../base/types';
import { logger } from '../logger';
import { applyJobOps, JobConflict, outboxOps, type JobHint, type JobOp, type OutboxRow } from './store';
import type { D1Database } from '../types';

const PAGE = 100;
/** Pages one delivery reads before it hands over to the next */
const MAX_PAGES = 10;
/** The watermark moves at most this often: it says "still read", not when */
const WATERMARK_MS = 4 * 60_000;
/** Above this many changed jobs, one "read again" hint */
const MAX_HINTS = 50;
const DAY_MS = 86_400_000;

export function sourceDb(env: AdminBindings, name: JobSourceDb): D1Database | undefined {
  // One for all tenants: reading an outbox empties it, so only Al Ummah Now's dashboard does
  if ((name === 'costs' || name === 'status') && tenantIdOf(env) !== DEFAULT_TENANT_ID) return undefined;
  return { search: env.SEARCH_DB, reports: env.REPORTS_DB, costs: env.COSTS_DB, status: env.STATUS_DB }[name];
}
/** The databases whose outbox this environment can read */
export const boundSources = (env: AdminBindings): JobSourceDb[] => JOB_SOURCE_DBS.filter((name) => sourceDb(env, name));

/** A delivery that lost a race applies its ops again on the rows as they are now. */
async function apply(env: AdminBindings, ops: readonly JobOp[]): Promise<JobHint[]> {
  try {
    return await applyJobOps(env.REPORTS_DB, ops);
  } catch (error) {
    if (!(error instanceof JobConflict)) throw error;
    return applyJobOps(env.REPORTS_DB, ops);
  }
}

export async function applyAndTell(env: AdminBindings, ops: readonly JobOp[]): Promise<number> {
  const hints = await apply(env, ops);
  await tell(env, hints);
  return hints.length;
}

/** Tells open pages which jobs moved. A hint only: the page reads the change itself, with its own permissions. */
async function tell(env: AdminBindings, hints: readonly JobHint[]): Promise<void> {
  const events = (list: readonly JobHint[]): AdminLiveEvent[] =>
    list.length > MAX_HINTS ? [{ kind: JOB_HEAD_EVENT, key: 'job-head:all' }] : list.map((h) => ({ kind: JOB_HEAD_EVENT, key: `job-head:${h.id}`, id: h.id, revision: h.revision }));
  const open = hints.filter((h) => h.scope === 'admin');
  const restricted = hints.filter((h) => h.scope === 'super');
  if (open.length) await publishAdminLive(env as AdminLiveEnv, 'jobs', events(open));
  if (restricted.length) await publishAdminLive(env as AdminLiveEnv, 'restricted', events(restricted).map((e) => restrictedAdminLiveEvent('jobs', e)));
}

export interface DrainResult {
  applied: number;
  changed: number;
  /** More rows wait: ask for another delivery */
  more: boolean;
  /** This outbox had been given up on, and reads again */
  recovered: boolean;
}

export async function drainOutbox(env: AdminBindings, name: JobSourceDb, now = Date.now()): Promise<DrainResult> {
  const db = sourceDb(env, name);
  if (!db) return { applied: 0, changed: 0, more: false, recovered: false };
  let applied = 0;
  let changed = 0;
  let more = true;
  for (let page = 0; page < MAX_PAGES && more; page++) {
    const { results } = await db.prepare('SELECT seq, src, id, op, snap, at FROM job_outbox ORDER BY seq LIMIT ?').bind(PAGE).all<OutboxRow>();
    const rows = results ?? [];
    more = rows.length === PAGE;
    if (!rows.length) break;
    const { ops, unread } = outboxOps(name, rows);
    // A source this build does not know yet (a migration ahead of the code): said once, not kept for ever
    if (unread.length) logger.error('[Jobs] Outbox rows of an unknown source', { db: name, sources: [...new Set(unread.map((r) => r.src))].join(','), rows: unread.length });
    changed += await applyAndTell(env, ops);
    await db.prepare('DELETE FROM job_outbox WHERE seq <= ?').bind(rows.at(-1)!.seq).run();
    applied += rows.length;
  }
  const recovered = !more && (await markRead(env.REPORTS_DB, name, now));
  return { applied, changed, more, recovered };
}

/** Notes that the outbox is read to its end; true when it had been given up on */
async function markRead(db: D1Database, name: string, now: number): Promise<boolean> {
  const row = await db.prepare('SELECT read_ms, error FROM job_source WHERE name = ?').bind(name).first<{ read_ms: number; error: string | null }>();
  if (row && !row.error && now - row.read_ms < WATERMARK_MS) return false;
  await db.prepare('INSERT INTO job_source (name, read_ms, error) VALUES (?, ?, NULL) ON CONFLICT (name) DO UPDATE SET read_ms = excluded.read_ms, error = NULL').bind(name, now).run();
  return !!row?.error;
}

/** The five-minute tick: asks for a read of every outbox, so a lost poke is late, never lost. Work stays on the queue. */
export async function scheduleJobReads(env: AdminBindings, sweep: boolean): Promise<void> {
  if (!env.JOBS_QUEUE) return;
  const messages: JobsQueueMessage[] = boundSources(env).map((db) => ({ v: 1, type: 'poke', db }));
  if (sweep) messages.push({ v: 1, type: 'sweep' });
  // Imported lazily: an action reads the outbox first, so actions.ts imports this file
  const { staleCommands } = await import('./actions');
  const lost = await staleCommands(env.REPORTS_DB);
  messages.push(...lost.commands.map((id) => ({ v: 1 as const, type: 'command' as const, id })), ...lost.bulks.map((id) => ({ v: 1 as const, type: 'bulk' as const, id })));
  if (messages.length) await env.JOBS_QUEUE.sendBatch(messages.map((body) => ({ body, contentType: 'json' as const })));
}

/** D1 takes 100 bound values a statement */
const SWEEP_PAGE = 90;
const SWEEP_PAGES = 20;

export interface SweepResult {
  jobs: number;
  commands: number;
  more: boolean;
}

/**
 * Drops jobs 30 days after they finished, with their attempts and logs (the triggers take those along), and the
 * actions and hourly figures of the same age. Open work stays until it is handled, however old.
 */
export async function sweepJobs(db: D1Database, now = Date.now()): Promise<SweepResult> {
  const before = now - JOB_RETENTION_DAYS * DAY_MS;
  let jobs = 0;
  let last = SWEEP_PAGE;
  for (let i = 0; i < SWEEP_PAGES && last === SWEEP_PAGE; i++) {
    const { results } = await db.prepare('SELECT id FROM job_head WHERE finished_ms < ? ORDER BY finished_ms LIMIT ?').bind(before, SWEEP_PAGE).all<{ id: string }>();
    last = results?.length ?? 0;
    if (!last) break;
    await db.prepare(`DELETE FROM job_head WHERE finished_ms < ? AND id IN (${results!.map(() => '?').join(', ')})`).bind(before, ...results!.map((r) => r.id)).run();
    jobs += last;
  }
  const [commands] = await db.batch([
    db.prepare('DELETE FROM job_command WHERE created_ms < ?').bind(before),
    db.prepare('DELETE FROM job_bulk WHERE created_ms < ?').bind(before),
    db.prepare('DELETE FROM job_quarantine WHERE at_ms < ?').bind(before),
    db.prepare('DELETE FROM job_hour WHERE scope IN (\'admin\', \'super\') AND hour < ?').bind(Math.floor(before / 3_600_000)),
    db.prepare('DELETE FROM job_spend WHERE scope IN (\'admin\', \'super\') AND quarter < ?').bind(Math.floor(before / 900_000)),
  ]);
  return { jobs, commands: (commands?.meta as { changes?: number } | undefined)?.changes ?? 0, more: last === SWEEP_PAGE };
}
