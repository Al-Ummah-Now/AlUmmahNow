import {
  duplicateIdempotencyHeadersSchema, duplicateJobPathSchema, duplicateJobSchema,
  duplicatePlaylistPageSchema, duplicatePlaylistPathSchema, duplicatePlaylistQuerySchema,
  duplicatePlaylistRemoveSchema, errorLangOf, duplicateCollectionTypeSchema,
} from '@al-ummah/shared-types';
import { z } from 'zod';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { can } from '@al-ummah/shared-types';
import { duplicateChannelRole } from '../../lib/duplicates/access';
import { getJob } from '../../lib/admin/jobs';
import { apiError } from '../../lib/api-error';
import {
  duplicateCollectionPage, prepareCollectionRemoval, readDuplicateCollection,
} from '../../lib/duplicates/collection';
import {
  activePlaylistJobs, duplicateActorMayWork, DUPLICATE_PLAYLIST_REMOVE, findPlaylistRemoval, queuePlaylistRemoval,
  toDuplicateJob, type DuplicateJobEnv,
} from '../../lib/duplicates/jobs';
import { addAuthToSchema } from '../../lib/openapi-auth';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const response = (data: z.ZodType) => ({ description: 'Success', ...json(z.object({ success: z.literal(true), data })) });
const errors = Object.fromEntries([400, 401, 403, 404, 409, 429, 503].map((status) => [
  status, { description: 'Request failed', ...json(z.object({
    success: z.literal(false), code: z.string(), message: z.string(), lang: z.enum(['en', 'ar']), action: z.string(),
  })) },
]));
const privateHeaders = { 'Cache-Control': 'private, no-store' };

export class DuplicatePlaylistEntries extends AuthenticatedRoute {
  schema = addAuthToSchema({
    summary: 'List repeated occurrences in an owned or managed playlist',
    tags: ['Duplicates'],
    request: { params: duplicatePlaylistPathSchema, query: duplicatePlaylistQuerySchema },
    responses: { 200: response(duplicatePlaylistPageSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, query } = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    const env = c.env as unknown as DuplicateJobEnv;
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    const collection = await readDuplicateCollection(env, params.collectionType, params.collectionId, actorId);
    if (!collection) return apiError(c, 404, 'not_found');
    const page = await duplicateCollectionPage(env, collection, actorId, query.limit, query.cursor);
    if (!page) return apiError(c, 400, 'invalid_cursor');
    const activeJobs = await activePlaylistJobs(env, collection.id, actorId, errorLangOf(c.req.raw));
    return c.json({ success: true, data: { ...page, revision: collection.revision, activeJobs } }, 200, privateHeaders);
  }
}

export class DuplicatePlaylistRemove extends AuthenticatedRoute {
  schema = addAuthToSchema({
    summary: 'Queue deletion of selected repeated playlist occurrences',
    tags: ['Duplicates'],
    request: {
      params: duplicatePlaylistPathSchema,
      headers: duplicateIdempotencyHeadersSchema,
      body: json(duplicatePlaylistRemoveSchema),
    },
    responses: { 202: response(duplicateJobSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, headers, body } = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    const env = c.env as unknown as DuplicateJobEnv;
    if (!env.ADMIN_JOBS_QUEUE) return apiError(c, 503, 'service_unavailable');
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    const collection = await readDuplicateCollection(env, params.collectionType, params.collectionId, actorId);
    if (!collection) return apiError(c, 404, 'not_found');
    const request = {
      ...params, idempotencyKey: headers['idempotency-key'], actorId, target: collection.id, request: body,
    };
    const existing = await findPlaylistRemoval(env, request);
    if (existing === false) return apiError(c, 409, 'idempotency_conflict');
    if (existing) return c.json({ success: true, data: toDuplicateJob(existing, errorLangOf(c.req.raw)) }, 202, privateHeaders);
    if (collection.revision !== body.revision) return apiError(c, 409, 'stale_revision');
    const remove = await prepareCollectionRemoval(collection, body);
    if (!remove) return apiError(c, 409, 'ineligible_selection');
    const job = await queuePlaylistRemoval(env, {
      ...request, revision: body.revision, remove,
    });
    if (!job) return apiError(c, 409, 'idempotency_conflict');
    return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 202, privateHeaders);
  }
}

export class DuplicateJobStatus extends AuthenticatedRoute {
  schema = addAuthToSchema({
    summary: 'Get the current duplicate management job status',
    tags: ['Duplicates'],
    request: { params: duplicateJobPathSchema },
    responses: { 200: response(duplicateJobSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params } = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    const env = c.env as unknown as DuplicateJobEnv;
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    const job = await getJob(env, params.jobId);
    if (!job || job.actorId !== actorId) return apiError(c, 404, 'not_found');
    if (['duplicates.scan', 'duplicates.remove', 'duplicates.bulk-remove', 'duplicates.restore'].includes(job.kind) && job.params.staff !== true) {
      if (typeof job.params.channelId === 'string' &&
        !can(await duplicateChannelRole(env, job.params.channelId, actorId), 'video.view_private')) return apiError(c, 404, 'not_found');
      return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 200, privateHeaders);
    }
    if (job.kind !== DUPLICATE_PLAYLIST_REMOVE) return apiError(c, 404, 'not_found');
    const type = duplicateCollectionTypeSchema.safeParse(job.params.collectionType);
    if (!type.success || typeof job.params.collectionId !== 'string' ||
      !(await readDuplicateCollection(env, type.data, job.params.collectionId, actorId))) {
      return apiError(c, 404, 'not_found');
    }
    return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 200, privateHeaders);
  }
}
