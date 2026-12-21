/**
 * How producers reach the jobs projection: one queue, consumed by admin-api.
 *
 * - `pokeJobs`: "a job table changed, read its outbox". The change itself is already in the outbox (a trigger
 *   wrote it in the same transaction), so a lost poke costs time, not data: the five-minute tick reads it too.
 * - `emitJob`: the whole change, for work that has no job row to put a trigger on.
 *
 * Neither ever throws or delays the work it reports on.
 */
import type { JobEvent, JobSnapshot, JobSourceDb } from './model.ts';
import { tenantMap } from '../per-tenant.ts';

export type JobsQueueMessage =
  | { v: 1; type: 'poke'; db: JobSourceDb }
  | { v: 1; type: 'event'; event: JobEvent }
  | { v: 1; type: 'command'; id: string }
  | { v: 1; type: 'bulk'; id: string }
  | { v: 1; type: 'sweep' };

export interface JobsQueueEnv {
  JOBS_QUEUE?: unknown;
}
interface Waiter {
  waitUntil(promise: Promise<unknown>): void;
}
interface Sender {
  send(message: JobsQueueMessage, options?: { delaySeconds?: number; contentType?: 'json' }): Promise<unknown>;
}

/** The delivery waits this long, so a burst of changes is read once… */
export const JOBS_POKE_DELAY_SECONDS = 2;
/** …and a poke sent this recently still covers the change that asks now */
export const JOBS_POKE_WINDOW_MS = 1500;

/** Times only, never the promise: one Workers request must not wait on another's I/O */
const lastPoke = tenantMap<JobSourceDb, number>();
const senderOf = (env: JobsQueueEnv): Sender | null => {
  const q = env?.JOBS_QUEUE as Sender | undefined;
  return q && typeof q.send === 'function' ? q : null;
};

async function quietly(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch {
    return false;
  }
}

export function pokeJobs(env: JobsQueueEnv, db: JobSourceDb, ctx?: Waiter, now = Date.now()): Promise<boolean> {
  const queue = senderOf(env);
  if (!queue) return Promise.resolve(false);
  const last = lastPoke.get(db);
  if (last !== undefined && now - last < JOBS_POKE_WINDOW_MS) return Promise.resolve(true);
  lastPoke.set(db, now);
  const sent = quietly(Promise.resolve().then(() => queue.send({ v: 1, type: 'poke', db }, { delaySeconds: JOBS_POKE_DELAY_SECONDS, contentType: 'json' }))).then((ok) => {
    if (!ok) lastPoke.delete(db);
    return ok;
  });
  ctx?.waitUntil(sent);
  return sent;
}
/** Runs `work` with its job changes shown as they happen: a poke as it starts and one when it is over, however it ends. */
export async function withJobPokes<T>(env: JobsQueueEnv, dbs: readonly JobSourceDb[], ctx: Waiter | undefined, work: () => Promise<T>): Promise<T> {
  for (const db of dbs) void pokeJobs(env, db, ctx);
  try {
    return await work();
  } finally {
    await Promise.all(dbs.map((db) => pokeJobs(env, db, ctx)));
  }
}
/** For tests: forgets the pokes sent so far. */
export const resetJobPokes = (): void => lastPoke.clear();

export function emitJob(env: JobsQueueEnv, ctx: Waiter | undefined, job: JobSnapshot, at = job.updatedAt): Promise<boolean> {
  const queue = senderOf(env);
  if (!queue) return Promise.resolve(false);
  const event: JobEvent = { eid: crypto.randomUUID(), at, seq: 0, job };
  const sent = quietly(Promise.resolve().then(() => queue.send({ v: 1, type: 'event', event }, { contentType: 'json' })));
  ctx?.waitUntil(sent);
  return sent;
}
