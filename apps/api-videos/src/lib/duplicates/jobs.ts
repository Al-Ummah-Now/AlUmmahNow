import {
  apiErrorMessage, duplicateCollectionTypeSchema, duplicateErrorCodeSchema, featureGate,
  type AdminJob, type ApiErrorLang, type DuplicateJob,
} from '@al-ummah/shared-types';
import { readBan } from '../admin/bans';
import { createJob, getJob, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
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
    startedAt: job.log?.find(({ event }) => event === 'started')?.at ?? null,
    finishedAt: job.finishedAt, attempt: job.attempts,
    processed: typeof job.result?.processed === 'number' ? job.result.processed : 0,
    total: typeof job.result?.total === 'number' ? job.result.total : null,
    error: reason ? { code: reason, message: apiErrorMessage(reason, 409, locale) } : null,
  };
}

export async function activePlaylistJobs(env: JobEnv, target: string, actorId: string, locale: ApiErrorLang): Promise<DuplicateJob[]> {
  const jobs = await listJobs(env, { kind: DUPLICATE_PLAYLIST_REMOVE, targetKind: 'duplicates', targetId: target, limit: 20 });
  return jobs
    .filter((job) => job.actorId === actorId && ['queued', 'running', 'retrying'].includes(job.status))
    .map((job) => toDuplicateJob(job, locale));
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
  input: PlaylistJobRequest & { revision: string; remove: number[] },
): Promise<AdminJob | null> {
  const { id, requestHash } = await playlistRequestIdentity(input);
  const job = await createJob(env, {
    id, kind: DUPLICATE_PLAYLIST_REMOVE, targetKind: 'duplicates', targetId: input.target, actorId: input.actorId,
    params: {
      collectionType: input.collectionType, collectionId: input.collectionId,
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
