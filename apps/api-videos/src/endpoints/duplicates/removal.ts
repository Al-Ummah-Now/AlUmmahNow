import {
  duplicateBulkPreviewSchema, duplicateBulkRemoveSchema, duplicateChannelRequestSchema, duplicateGroupPathSchema,
  duplicateIdempotencyHeadersSchema, duplicateJobSchema, duplicateRedirectSchema, duplicateRemoveSchema,
  duplicateTrashPageSchema, duplicateTrashQuerySchema, duplicateVideoPathSchema, errorLangOf,
} from '@al-ummah/shared-types';
import { z } from 'zod';
import { AuthenticatedRoute, OptionalAuthRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { getJob } from '../../lib/admin/jobs';
import { duplicateActorMayWork, toDuplicateJob } from '../../lib/duplicates/jobs';
import {
  DuplicateRequestError, listDuplicateTrash, previewDuplicateBulk, requestDuplicateBulk, requestDuplicateRestore,
  requestGroupRemoval,
} from '../../lib/duplicates/manage-removal';
import { resolveDuplicateRedirect, type RemovalEnv } from '../../lib/duplicates/removal-job';
import { addAuthToSchema } from '../../lib/openapi-auth';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const success = (data: z.ZodType) => ({ description: 'Success', ...json(z.object({ success: z.literal(true), data })) });
const errors = Object.fromEntries([400, 401, 403, 404, 409, 410, 429, 503].map((status) => [
  status, { description: 'Request failed', ...json(z.object({
    success: z.literal(false), code: z.string(), message: z.string(), lang: z.enum(['en', 'ar']), action: z.string(),
  })) },
]));
const privateHeaders = { 'Cache-Control': 'private, no-store' };
const tags = ['Duplicates'];
const headers = duplicateIdempotencyHeadersSchema;

async function action(c: AppContext, actorId: string, run: (env: RemovalEnv) => Promise<Response>) {
  try {
    const env = c.env as unknown as RemovalEnv;
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    return await run(env);
  } catch (error) {
    if (error instanceof DuplicateRequestError) return apiError(c, error.status, error.code);
    throw error;
  }
}

export class DuplicateGroupRemove extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags, summary: 'Queue selected duplicates for recoverable removal',
    request: { headers, params: duplicateGroupPathSchema, body: json(duplicateRemoveSchema) },
    responses: { 202: success(duplicateJobSchema), ...errors },
  }, 'required');
  async handle(c: AppContext) {
    const validated = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    return action(c, actorId, async (env) => {
      const job = await requestGroupRemoval(env, { id: actorId, staff: false }, validated.params.groupId,
        validated.headers['idempotency-key'], validated.body);
      return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 202, privateHeaders);
    });
  }
}

export class DuplicateBulkPreview extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags, summary: 'Preview eligible exact duplicate removals',
    request: { headers, body: json(duplicateChannelRequestSchema) },
    responses: { 200: success(duplicateBulkPreviewSchema), ...errors },
  }, 'required');
  async handle(c: AppContext) {
    const validated = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    return action(c, actorId, async (env) => {
      const data = await previewDuplicateBulk(env, { id: actorId, staff: false },
        validated.headers['idempotency-key'], validated.body.channelId);
      return c.json({ success: true, data }, 200, privateHeaders);
    });
  }
}

export class DuplicateBulkRemove extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags, summary: 'Queue exact duplicate removals from a preview',
    request: { headers, body: json(duplicateBulkRemoveSchema) },
    responses: { 202: success(duplicateJobSchema), ...errors },
  }, 'required');
  async handle(c: AppContext) {
    const validated = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    return action(c, actorId, async (env) => {
      const job = await requestDuplicateBulk(env, { id: actorId, staff: false }, validated.headers['idempotency-key'], validated.body.previewId);
      return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 202, privateHeaders);
    });
  }
}

export class DuplicateTrashList extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags, summary: 'List recoverable duplicates in the creator’s trash',
    request: { query: duplicateTrashQuerySchema },
    responses: { 200: success(duplicateTrashPageSchema), ...errors },
  }, 'required');
  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    return action(c, actorId, async (env) => {
      const page = await listDuplicateTrash(env, { id: actorId, staff: false }, query.limit, query.cursor, query.channelId);
      const rows = await env.SEARCH_DB.prepare(`
        SELECT id FROM admin_jobs WHERE actor_id = ? AND kind = 'duplicates.restore'
        AND status IN ('queued', 'running', 'retrying')
        AND (? IS NULL OR json_extract(params, '$.channelId') = ?)
        ORDER BY created_at DESC LIMIT 25
      `).bind(actorId, query.channelId ?? null, query.channelId ?? null).all<{ id: string }>();
      const jobs = await Promise.all(rows.results.map(({ id }) => getJob(env, id)));
      const activeJobs = jobs.filter((job) => job !== null).map((job) => toDuplicateJob(job, errorLangOf(c.req.raw)));
      return c.json({ success: true, data: { ...page, activeJobs } }, 200, privateHeaders);
    });
  }
}

export class DuplicateTrashRestore extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags, summary: 'Queue restore of a video removed as a duplicate',
    request: { headers, params: duplicateVideoPathSchema, body: json(z.object({})) },
    responses: { 202: success(duplicateJobSchema), ...errors },
  }, 'required');
  async handle(c: AppContext) {
    const validated = await this.getValidatedData<(typeof this)['schema']>();
    const actorId = this.getUserId(c);
    return action(c, actorId, async (env) => {
      const job = await requestDuplicateRestore(env, { id: actorId, staff: false }, validated.headers['idempotency-key'], validated.params.videoId);
      return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 202, privateHeaders);
    });
  }
}

export class DuplicateResolve extends OptionalAuthRoute {
  schema = addAuthToSchema({
    tags, summary: 'Resolve an existing public duplicate video alias',
    request: { params: duplicateVideoPathSchema },
    responses: { 200: success(duplicateRedirectSchema), ...errors },
  }, 'public');
  async handle(c: AppContext) {
    const { params } = await this.getValidatedData<(typeof this)['schema']>();
    const noStore = { 'Cache-Control': 'no-store' };
    const env = c.env as unknown as RemovalEnv;
    if (!env.SEARCH_DB) return apiError(c, 404, 'not_found', undefined, noStore);
    const data = await resolveDuplicateRedirect(env, params.videoId);
    return data ? c.json({ success: true, data }, 200, noStore) : apiError(c, 404, 'not_found', undefined, noStore);
  }
}
