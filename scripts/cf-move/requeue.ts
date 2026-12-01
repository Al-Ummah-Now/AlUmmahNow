import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { Cloudflare, segment } from './cloudflare.ts';
import { d1Read } from './copy.ts';
import { readJson, writeJson } from './files.ts';
import type { Inventory, Resource } from './inventory.ts';
import type { IdMap } from './provision.ts';

/**
 * Admin jobs (apps/api-videos/src/lib/admin/jobs.ts) put themselves back on their queue with delays: a resumable step
 * waits up to 12 hours, a failed attempt backs off. A delayed message is invisible in the queue backlog until it is
 * due, so a drained queue can still hold some, and one that comes due while delivery is paused stays in the source
 * account. Every such message belongs to a job row that is not finished, so the row is the record: after the copy,
 * each unfinished job gets one fresh delivery on the target queue.
 *
 * The freeze therefore accepts a refill of these queues after the pause (logged, not fatal).
 */
export const requeuedFromDatabase = (name: string) => /^al-ummah-now-(admin-jobs|run-erase)(-qa|-stage)?$/.test(name);

/**
 * Queues whose late messages the target recovers from a copied record, and how. Only these may refill after the
 * pause; a message that is the only record of its work must never be left behind, so any other refill fails the freeze.
 */
const RECOVERED: [RegExp, string][] = [
  [/^al-ummah-now-(admin-jobs|run-erase)(-qa|-stage)?$/, 'their admin jobs are re-queued on the target after the copy'],
  // CMS src/lib/variants/jobs.ts: a failed variant backs off up to 30 min; the row stays queued/processing in the
  // copied CMS DB, and sweepVariants (cron, every 30 min) re-sends rows stale for an hour. makeWidth skips made objects.
  [/^al-ummah-now-cms-variants(-qa|-stage)?$/, "the CMS variant sweep re-sends their queued media_variants rows on the target"],
  // CMS src/lib/feed/jobs.ts: a build trigger (sent with a 2 s delay, retried with back-off). The feed is derived data:
  // the cutover's rebuild-search-and-kv step rebuilds it and checks both locales' heads.
  [/^al-ummah-now-cms-feed(-qa|-stage)?$/, 'the cutover rebuilds the CMS feed'],
  // api-videos src/lib/account-events/jobs.ts: each event is a row; sweepAccountEvents (hourly cron) re-queues open
  // ones. The receiver keys on the event's jti, so a second delivery changes nothing.
  [/^al-ummah-now-account-events(-qa|-stage)?$/, 'the hourly account-events sweep re-queues their open events on the target'],
  // Auth apps/auth/src/account-events: each delivery is an account_event_deliveries row with next_at; the token cron
  // (accountEventsCron) re-enqueues due rows ("lost queue messages").
  [/^account-events(-qa|-stage)?$/, "Auth's account-events cron re-enqueues their due deliveries on the target"],
];
export const recoveredOnTarget = (name: string) => RECOVERED.find(([pattern]) => pattern.test(name))?.[1];

/** Statuses a job leaves only through another delivery. 'running' covers a delivery that was put off ('later'). */
const UNFINISHED = ['queued', 'retrying', 'running'] as const;
/** MessageType.AdminJob in @al-ummah/shared-types (queue.ts). */
const ADMIN_JOB_MESSAGE = 240;
/** The longest delay Cloudflare Queues accepts, and the longest an admin job asks for. */
const MAX_DELAY = 43_200;
/** Job kinds whose deliveries go to RUN_ERASE_QUEUE when that queue exists (jobs.ts RUN_ERASE_KINDS). */
const RUN_ERASE_KINDS = new Set(['user.erase-run']);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export type PendingJob = {id: string; kind: string; status: string; runId: string | null; updatedAt: string; nextRunAt: string | null};
/** `sent`: given a delivery; `skipped`: finished or moved on since the copy. Both are settled for a resumed run. */
type JobRecord = {env: string; capturedAt: string; database: string; jobs: PendingJob[]; sent: string[]; skipped?: string[]};

const recordPath = (directory: string) => join(directory, 'admin-jobs-requeue.json');

function searchDatabase(i: Inventory, map: IdMap) {
  const db = i.resources.find(r => r.kind === 'd1' && /-search(?:-|$)/.test(r.name));
  if (!db?.id) throw new Error('Search database missing from the ' + i.env + ' inventory');
  const id = map.ids[db.id];
  if (!id) throw new Error('Unmapped D1 database ' + db.name);
  return {resource: db, id};
}

function rowToJob(row: Record<string, unknown>): PendingJob {
  return {
    id: String(row.id), kind: String(row.kind), status: String(row.status),
    runId: row.run_id == null ? null : String(row.run_id), updatedAt: String(row.updated_at),
    nextRunAt: row.next_run_at == null ? null : String(row.next_run_at),
  };
}

/**
 * Right after the final copy, before any target Worker can touch it: records the unfinished admin jobs of the copied
 * search DB. Only these get a delivery later; a job the target creates itself has its own.
 */
export async function captureUnfinishedJobs(target: Cloudflare, i: Inventory, map: IdMap, directory: string,
  log: (line: string) => void) {
  const {id, resource} = searchDatabase(i, map);
  const rows = await d1Read(target, id,
    `SELECT id, kind, status, run_id, updated_at, next_run_at FROM admin_jobs WHERE status IN (${UNFINISHED.map(() => '?').join(', ')}) ORDER BY created_at, id`,
    [...UNFINISHED]);
  const jobs = rows.map(rowToJob);
  writeJson(recordPath(directory), {env: i.env, capturedAt: new Date().toISOString(), database: resource.name, jobs, sent: [], skipped: []} satisfies JobRecord);
  const kinds = new Map<string, number>();
  for (const job of jobs) kinds.set(job.kind, (kinds.get(job.kind) ?? 0) + 1);
  log(`Admin jobs to re-queue on the target (${i.env}): ${jobs.length}` +
    (jobs.length ? ' (' + [...kinds].map(([kind, n]) => kind + ' ' + n).join(', ') + ')' : '') + '.');
  return jobs;
}

/** The delivery a job gets: its run, and `ifUnmovedSince` so the consumer drops it once the job has moved on. */
export function requeueMessage(job: PendingJob, now: number) {
  const due = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
  const delay = Number.isFinite(due) ? Math.min(MAX_DELAY, Math.max(0, Math.ceil((due - now) / 1000))) : 0;
  const payload = {jobId: job.id, ...(job.runId ? {runId: job.runId} : {}), ...(ISO.test(job.updatedAt) ? {ifUnmovedSince: job.updatedAt} : {})};
  return {body: {id: randomUUID(), type: ADMIN_JOB_MESSAGE, payload, timestamp: now}, content_type: 'json' as const, ...(delay ? {delay_seconds: delay} : {})};
}

function queueFor(i: Inventory, map: IdMap, kind: string) {
  const queues = i.resources.filter(r => r.kind === 'queue' && r.policy !== 'dlq');
  const pick = (pattern: RegExp) => queues.find(r => pattern.test(r.name));
  const queue: Resource | undefined = (RUN_ERASE_KINDS.has(kind) ? pick(/^al-ummah-now-run-erase(-qa|-stage)?$/) : undefined) ??
    pick(/^al-ummah-now-admin-jobs(-qa|-stage)?$/);
  if (!queue) throw new Error('Admin jobs queue missing from the ' + i.env + ' inventory');
  const id = map.queues[queue.name];
  if (!id) throw new Error('Unmapped queue ' + queue.name);
  return {name: queue.name, id};
}

/**
 * Gives each recorded job one delivery on the target queues, once: a job that finished or moved on since the copy
 * (its row changed) is left alone, and jobs already sent are recorded so a resumed cutover does not send them again.
 * A duplicate would still be harmless: the consumer claims a job only while its row is unchanged (ifUnmovedSince).
 */
export async function requeueJobs(target: Cloudflare, i: Inventory, map: IdMap, directory: string,
  log: (line: string) => void, now = Date.now) {
  if (!existsSync(recordPath(directory))) throw new Error('No admin job record from the final copy for ' + i.env);
  const record = readJson<JobRecord>(recordPath(directory));
  if (record.env !== i.env) throw new Error('Admin job record belongs to another environment');
  const {id: database} = searchDatabase(i, map);
  const sent = new Set(record.sent);
  const skipped = new Set(record.skipped ?? []);
  const save = () => writeJson(recordPath(directory), {...record, sent: [...sent], skipped: [...skipped]});
  const waiting = record.jobs.filter(job => !sent.has(job.id) && !skipped.has(job.id));
  for (let offset = 0; offset < waiting.length; offset += 50) {
    const chunk = waiting.slice(offset, offset + 50);
    const current = new Map((await d1Read(target, database,
      `SELECT id, kind, status, run_id, updated_at, next_run_at FROM admin_jobs WHERE id IN (${chunk.map(() => '?').join(', ')})`,
      chunk.map(job => job.id))).map(row => [String(row.id), rowToJob(row)]));
    const due = chunk.filter(job => {
      const row = current.get(job.id);
      const unchanged = row && (UNFINISHED as readonly string[]).includes(row.status) && row.updatedAt === job.updatedAt;
      if (!unchanged) skipped.add(job.id);
      return unchanged;
    });
    save();
    const byQueue = new Map<string, {name: string; id: string; jobs: PendingJob[]}>();
    for (const job of due) {
      const queue = queueFor(i, map, job.kind);
      const entry = byQueue.get(queue.id) ?? {...queue, jobs: []};
      entry.jobs.push(job);
      byQueue.set(queue.id, entry);
    }
    for (const queue of byQueue.values()) {
      await target.write('POST', target.account + '/queues/' + segment(queue.id) + '/messages/batch',
        {messages: queue.jobs.map(job => requeueMessage(job, now()))});
      for (const job of queue.jobs) sent.add(job.id);
      save();
    }
  }
  const result = {sent: sent.size - record.sent.length, skipped: skipped.size - (record.skipped?.length ?? 0)};
  log(`Re-queued ${result.sent} admin job(s) on the target (${i.env}); ${result.skipped} finished or moved on since the copy.`);
  return result;
}
