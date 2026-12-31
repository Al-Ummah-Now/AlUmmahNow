/**
 * Admin repair of the ownership index (the admin's channel, video and user
 * lists read it): admin job 'search.rebuild-ownership'.
 *
 * Queued by the daily cron (resuming the current pass: the whole bucket in
 * minutes, not 2000 objects a day), by a reader that had to fall back to a
 * bucket scan (scheduleOwnershipHeal), by an admin list whose index is not
 * ready, and from the Errors page when a finished pass flagged drift (the
 * index holds fewer rows than the objects it listed in R2; see
 * runOwnershipPass in ./ownership.ts). Runs in the admin-jobs queue
 * (lib/admin/jobs.ts): each delivery advances a fresh full pass by up to
 * REBUILD_PAGES_PER_STEP pages and queues the next step; a finished pass that
 * still leaves the index short throws, so the queue retries it with backoff
 * and, after the last retry, the job is failed (DLQ) and listed on the Errors
 * page with Retry.
 */
import { provide } from '../late';
import { ALL_OWNERSHIP_KINDS, repairCollaborationsPage, type AdminJob, type AdminJobTarget, type OwnershipKind } from '@al-ummah/shared-types';
import { createExclusiveJob, currentJob, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';
import { activeOwnershipRebuild, healDirtyOwnership, ownershipRebuildKey, resetOwnershipPass, runOwnershipPass, withOwnershipLease, type OwnershipEnv } from './ownership';

export const OWNERSHIP_REBUILD_JOB = 'search.rebuild-ownership' as const;
/** Job target id (one target per kind: video, channel, user = profiles). */
export const OWNERSHIP_REBUILD_TARGET = 'ownership-index';
/** Bucket pages (100 objects) one job delivery walks. */
export const REBUILD_PAGES_PER_STEP = 20;

const TARGET_KIND: Record<OwnershipKind, AdminJobTarget> = { video: 'video', channel: 'channel', profile: 'user', playlist: 'channel', stream: 'video' };

/** Target id of the kind's rebuild jobs (playlists and streams share a target kind with channels and videos). */
function rebuildTargetId(kind: OwnershipKind): string {
  return kind === 'playlist' || kind === 'stream' ? `${OWNERSHIP_REBUILD_TARGET}:${kind}` : OWNERSHIP_REBUILD_TARGET;
}

export function isOwnershipKind(value: unknown): value is OwnershipKind {
  return typeof value === 'string' && (ALL_OWNERSHIP_KINDS as readonly string[]).includes(value);
}

export type OwnershipRebuildEnv = JobEnv & OwnershipEnv;

/** The kind's active or latest rebuild job. */
export function ownershipRebuildJob(env: OwnershipRebuildEnv, kind: OwnershipKind): Promise<AdminJob | null> {
  return currentJob(env, { kind: OWNERSHIP_REBUILD_JOB, targetKind: TARGET_KIND[kind], targetId: rebuildTargetId(kind) });
}

/**
 * Queue a rebuild of the kind's index; a rebuild already queued or running is
 * returned instead. `fresh` (default, the admin's Rebuild) walks the bucket
 * from the first key; `fresh: false` (cron, heals) resumes the pass in progress.
 */
export async function startOwnershipRebuild(env: OwnershipRebuildEnv, kind: OwnershipKind, actorId: string, options: { fresh?: boolean } = {}): Promise<{ job: AdminJob; existing: boolean }> {
  const { job, existing } = await createExclusiveJob(env, {
    kind: OWNERSHIP_REBUILD_JOB,
    targetKind: TARGET_KIND[kind],
    targetId: rebuildTargetId(kind),
    params: { kind, fresh: options.fresh !== false },
    actorId,
  });
  if (!existing) logger.info('[OwnershipRebuild] Queued', { jobId: job.id, kind, status: job.status });
  return { job, existing };
}

/** One step of the job (admin-jobs queue consumer). */
export async function runOwnershipRebuildStep(env: OwnershipRebuildEnv, job: AdminJob): Promise<JobOutcome> {
  const kind = job.params.kind;
  if (!isOwnershipKind(kind)) throw new Error(`Unknown index kind: ${String(kind)}`);
  const pagesBefore = Number(job.params.pages) || 0;
  const db = env.SEARCH_DB!;
  if (typeof job.params.collaborationsAfter === 'string') return repairCollaborationsStep(env, job.params, job.params.collaborationsAfter);
  const step = await withOwnershipLease(env, kind, async () => {
    // A new rebuild walks the whole bucket from the first key, whatever pass was half done. A retried
    // first step (the queue redelivers it with fresh: true) continues the pass this job started.
    if (job.params.fresh !== false && (await activeOwnershipRebuild(db, kind)) !== job.id) await resetOwnershipPass(db, kind);
    // Heartbeat: reader heals and the cron stand down while it is fresh
    await db.prepare(
      `INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(ownershipRebuildKey(kind), job.id, Date.now()).run();
    // Rows marked dirty by workers from before per-object repairs (#859 marks): nothing writes them
    // any more, but until they are drained isOwnershipComplete stays false. One read when there are none.
    await healDirtyOwnership(env, kind);
    const result = await runOwnershipPass(env, kind, { maxPages: REBUILD_PAGES_PER_STEP });
    // A finished pass ends this job's claim: a retry after drift starts a new pass
    if (result.done) await db.prepare('DELETE FROM search_meta WHERE key = ?').bind(ownershipRebuildKey(kind)).run();
    return result;
  }, Date.now(), { rebuild: true });
  // Another pass (cron or self-heal) holds the lease: retried with backoff
  if (!step) throw new Error(`Another ${kind} index pass is running; retrying`);
  const pages = pagesBefore + step.pages;
  const scanned = (Number(job.params.scanned) || 0) + step.scanned;
  const queuedRepairs = (Number(job.params.queuedRepairs) || 0) + (step.queuedRepairs ?? 0);
  // Progress for the admin (Errors page, Index maintenance): pages and objects walked so far
  if (!step.done) return { done: false, params: { kind, fresh: false, pages, scanned, queuedRepairs }, result: { kind, pages, scanned, queuedRepairs } };
  if (step.drift) {
    const d = step.drift;
    throw new Error(`The ${kind} index is still missing stored objects: ${d.stored} stored, ${d.indexed} indexed, ${d.skipped} skipped, ${d.failed} unreadable${d.sampleIds.length ? ` (e.g. ${d.sampleIds.slice(0, 5).join(', ')})` : ''}`);
  }
  // Not complete without drift: a write was lost while the pass ran; the retry runs a new pass
  if (!step.complete) throw new Error(`The ${kind} index changed while it was rebuilt; rebuilding again`);
  logger.info('[OwnershipRebuild] Done', { jobId: job.id, kind, pages, scanned, queuedRepairs });
  // The copies collaborations keep of a video's or a recording's row (migration 0190) follow the rebuilt index
  if (kind === 'video' || kind === 'stream') return repairCollaborationsStep(env, { kind, fresh: false, pages, scanned, queuedRepairs }, '');
  return { done: true, result: { kind, pages, scanned, queuedRepairs } };
}

/** The job's last steps after a video or stream pass: the collaborations' copies, a bounded number of pages per delivery. */
async function repairCollaborationsStep(env: OwnershipRebuildEnv, params: Record<string, unknown>, from: string): Promise<JobOutcome> {
  let after = from;
  let repaired = Number(params.collaborationsRepaired) || 0;
  const result = () => ({ kind: params.kind, pages: params.pages, scanned: params.scanned, queuedRepairs: params.queuedRepairs, ...(repaired ? { collaborationsRepaired: repaired } : {}) });
  for (let page = 0; page < REBUILD_PAGES_PER_STEP; page++) {
    const step = await repairCollaborationsPage(env.SEARCH_DB!, after);
    repaired += step.repaired;
    if (!step.last) return { done: true, result: result() };
    after = step.last;
  }
  return { done: false, params: { ...params, collaborationsAfter: after, collaborationsRepaired: repaired }, result: result() };
}

provide('startOwnershipRebuild', startOwnershipRebuild);
