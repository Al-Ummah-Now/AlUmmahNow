import {
  apiErrorMessage, can, duplicateCollectionTypeSchema, duplicateErrorCodeSchema, featureGate,
  type AdminJob, type ApiErrorLang, type DuplicateJob,
} from '@al-ummah/shared-types';
import { readBan } from '../admin/bans';
import { createJob, getJob, getJobWithLog, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
import { canOnVideo } from '../channelAccess';
import R2Repository from '../r2Repo';
import { duplicateChannelRole, managedDuplicateChannelPage } from './access';
import type { EvidenceVideo } from './index-evidence';
import { readPendingUserDeletion } from '../admin/pendingUserDeletion';
import { hex, sha256 } from '../attestation/encoding';
import { applyCollectionRemoval, readDuplicateCollection, type DuplicateCollectionEnv } from './collection';

export const DUPLICATE_PLAYLIST_REMOVE = 'duplicates.playlist-remove';

export interface DuplicateJobEnv extends DuplicateCollectionEnv, JobEnv {
  SEARCH_DB: D1Database;
  FEATURES_FORCE_OFF?: string;
}

export async function duplicateActorMayWork(env: JobEnv, actorId: string): Promise<boolean> {
  if (!env.SEARCH_DB) return false;
  const [banned, deletion] = await Promise.all([
    readBan(env.SEARCH_DB, actorId),
    readPendingUserDeletion(env.SEARCH_DB, actorId),
  ]);
  return !banned && !deletion;
}

export async function studioMayReadDuplicateJob(env: DuplicateJobEnv, actorId: string, job: AdminJob): Promise<boolean> {
  if (job.actorId !== actorId || job.params.staff === true) return false;
  const params = job.params;
  const channelId = typeof params.channelId === 'string' ? params.channelId : null;
  if (job.kind === DUPLICATE_PLAYLIST_REMOVE) {
    const collection = duplicateCollectionTypeSchema.safeParse(params.collectionType);
    return collection.success && typeof params.collectionId === 'string' &&
      !!(await readDuplicateCollection(env, collection.data, params.collectionId, actorId));
  }
  if (job.kind === 'duplicates.scan') {
    if (channelId) return can(await duplicateChannelRole(env, channelId, actorId), 'video.edit');
    let after = '';
    for (;;) {
      const ids = await managedDuplicateChannelPage(env.SEARCH_DB, actorId, after);
      for (const id of ids) if (can(await duplicateChannelRole(env, id, actorId), 'video.edit')) return true;
      if (ids.length < 30) return false;
      after = ids[ids.length - 1];
    }
  }
  if (job.kind === 'duplicates.bulk-remove') {
    const channels = channelId ? [channelId] : [...new Set(
      (Array.isArray(params.selections) ? params.selections : []).map((selection) => selection?.channelId)
        .filter((id): id is string => typeof id === 'string'),
    )];
    if (!channels.length) return false;
    for (const id of channels) {
      const role = await duplicateChannelRole(env, id, actorId);
      if (role !== 'owner' && role !== 'admin') return false;
    }
    return true;
  }
  if (job.kind !== 'duplicates.remove' && job.kind !== 'duplicates.restore') return false;
  if (!channelId) return false;
  const role = await duplicateChannelRole(env, channelId, actorId);
  if (!can(role, 'video.view_private')) return false;
  const ids: unknown[] = job.kind === 'duplicates.restore' ? [params.videoId]
    : Array.isArray(params.selections) ? params.selections.map((selection) => selection?.videoId) : [];
  if (!ids.length) return false;
  const videos = new R2Repository<EvidenceVideo>(env.videos);
  for (const id of ids) {
    if (typeof id !== 'string') return false;
    const video = await videos.getObject(id);
    if (!video) {
      if (role !== 'owner' && role !== 'admin') return false;
    } else if (video.channelId !== channelId || !(await canOnVideo(env, video, actorId, 'video.delete'))) {
      return false;
    }
  }
  return true;
}

export async function activeDuplicateJobs(
  env: DuplicateJobEnv, locale: ApiErrorLang, view: 'groups' | 'trash', channelId?: string, actorId?: string,
): Promise<DuplicateJob[]> {
  const kinds = view === 'groups' ? ['duplicates.scan', 'duplicates.remove', 'duplicates.bulk-remove'] : ['duplicates.restore'];
  const rows = await env.SEARCH_DB.prepare(`
    SELECT id FROM admin_jobs WHERE kind IN (SELECT value FROM json_each(?))
      AND status IN ('queued', 'running', 'retrying')
      AND ((? IS NULL AND json_extract(params, '$.staff') = 1) OR actor_id = ?)
      AND (? IS NULL OR json_extract(params, '$.channelId') = ?
        OR (kind = 'duplicates.scan' AND target_id IN ('managed', 'all-channels', 'reconcile'))
        OR EXISTS (SELECT 1 FROM json_each(params, '$.selections') WHERE json_extract(value, '$.channelId') = ?))
    ORDER BY created_at DESC LIMIT 25
  `).bind(JSON.stringify(kinds), actorId ?? null, actorId ?? null, channelId ?? null, channelId ?? null, channelId ?? null).all<{ id: string }>();
  const jobs: DuplicateJob[] = [];
  for (const { id } of rows.results) {
    const job = await getJobWithLog(env, id);
    if (job && (!actorId || await studioMayReadDuplicateJob(env, actorId, job))) jobs.push(toDuplicateJob(job, locale));
  }
  return jobs;
}

export async function createDuplicateScan(
  env: DuplicateJobEnv, id: string, actorId: string, input: { channelId?: string }, staff: boolean,
): Promise<AdminJob | null> {
  const requestHash = hex(await sha256(JSON.stringify(input)));
  const targetId = input.channelId ?? (staff ? 'all-channels' : 'managed');
  try {
    const job = await createJob(env, {
      id, kind: 'duplicates.scan', targetKind: 'duplicates', targetId, actorId,
      params: { ...input, staff, requestHash },
    });
    return job.params.requestHash === requestHash ? job : null;
  } catch (error) {
    const concurrent = await getJob(env, id);
    if (concurrent && concurrent.params.requestHash !== requestHash) return null;
    throw error;
  }
}

export function toDuplicateJob(job: AdminJob, locale: ApiErrorLang): DuplicateJob {
  const code = duplicateErrorCodeSchema.safeParse(job.result?.code);
  const reason = code.success ? code.data : job.status === 'failed' ? 'service_unavailable' : null;
  const kind = ({
    'duplicates.scan': 'scan', 'duplicates.remove': 'remove', 'duplicates.bulk-remove': 'bulk_remove',
    'duplicates.playlist-remove': 'playlist_remove', 'duplicates.restore': 'restore',
  } as const)[job.kind as 'duplicates.scan'] as DuplicateJob['kind'];
  return {
    id: job.id, kind,
    channelId: typeof job.params.channelId === 'string' ? job.params.channelId : null,
    targetId: kind === 'scan'
      ? typeof job.params.channelId === 'string' ? job.params.channelId : null
      : typeof job.params.collectionId === 'string' ? job.params.collectionId : job.targetId,
    status: reason && job.status === 'succeeded' ? 'failed' : job.status,
    createdAt: job.createdAt,
    startedAt: typeof job.params.duplicateStartedAt === 'string' ? job.params.duplicateStartedAt
      : job.log?.find(({ event }) => event === 'started')?.at ?? null,
    finishedAt: job.finishedAt, attempt: job.attempts,
    processed: typeof job.result?.processed === 'number' ? job.result.processed : 0,
    total: typeof job.result?.total === 'number' ? job.result.total : null,
    error: reason ? { code: reason, message: apiErrorMessage(reason, 409, locale) } : null,
  };
}

export async function activePlaylistJobs(env: JobEnv, target: string, actorId: string, locale: ApiErrorLang): Promise<DuplicateJob[]> {
  const jobs = await listJobs(env, { kind: DUPLICATE_PLAYLIST_REMOVE, targetKind: 'duplicates', targetId: target, limit: 20 });
  const result: DuplicateJob[] = [];
  for (const job of jobs) {
    if (job.actorId !== actorId || !['queued', 'running', 'retrying'].includes(job.status)) continue;
    result.push(toDuplicateJob(await getJobWithLog(env, job.id) ?? job, locale));
  }
  return result;
}

interface PlaylistJobRequest {
  idempotencyKey: string;
  actorId: string;
  collectionType: string;
  collectionId: string;
  target: string;
  request: object;
}

async function playlistRequestIdentity(input: PlaylistJobRequest) {
  return {
    id: hex(await sha256(JSON.stringify([
      DUPLICATE_PLAYLIST_REMOVE, input.actorId, input.collectionType, input.target, input.idempotencyKey,
    ]))),
    requestHash: hex(await sha256(JSON.stringify(input.request))),
  };
}

export async function findPlaylistRemoval(env: JobEnv, input: PlaylistJobRequest): Promise<AdminJob | null | false> {
  const { id, requestHash } = await playlistRequestIdentity(input);
  const existing = await getJob(env, id);
  if (!existing) return null;
  return existing.params.requestHash === requestHash ? existing : false;
}

export async function queuePlaylistRemoval(
  env: JobEnv,
  input: PlaylistJobRequest & { channelId?: string; revision: string; remove: number[] },
): Promise<AdminJob | null> {
  const { id, requestHash } = await playlistRequestIdentity(input);
  const job = await createJob(env, {
    id, kind: DUPLICATE_PLAYLIST_REMOVE, targetKind: 'duplicates', targetId: input.target, actorId: input.actorId,
    params: {
      collectionType: input.collectionType, collectionId: input.collectionId, channelId: input.channelId,
      revision: input.revision, remove: input.remove, requestHash,
    },
  });
  return job.params.requestHash === requestHash ? job : null;
}

export async function runPlaylistDuplicateRemoval(env: DuplicateJobEnv, job: AdminJob): Promise<JobOutcome> {
  if (!(await featureGate(env, 'duplicates')).on) {
    return { done: false, params: job.params, result: job.result ?? {}, delaySeconds: 300, note: 'Feature is disabled' };
  }
  if (!(await duplicateActorMayWork(env, job.actorId))) return { done: true, result: { code: 'forbidden' } };
  const type = duplicateCollectionTypeSchema.safeParse(job.params.collectionType);
  if (!type.success || typeof job.params.collectionId !== 'string' || !Array.isArray(job.params.remove)) {
    return { done: true, result: { code: 'invalid_request' } };
  }
  const collection = await readDuplicateCollection(env, type.data, job.params.collectionId, job.actorId);
  if (!collection) return { done: true, result: { code: 'not_found' } };
  if (collection.appliedJobId !== job.id && (collection.revision !== job.params.revision ||
      !(await applyCollectionRemoval(env, collection, job.id, job.params.remove)))) {
    return { done: true, result: { code: 'stale_revision' } };
  }
  return { done: true, result: { processed: job.params.remove.length, total: job.params.remove.length } };
}
