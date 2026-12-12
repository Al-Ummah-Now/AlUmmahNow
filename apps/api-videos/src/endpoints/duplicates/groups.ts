import {
  can, duplicateChannelRequestSchema, duplicateDismissSchema, duplicateGroupPathSchema, duplicateGroupQuerySchema,
  duplicateGroupSchema, duplicateGroupsPageSchema, duplicateIdempotencyHeadersSchema, duplicateJobSchema,
  duplicateKeepSchema, errorLangOf,
} from '@al-ummah/shared-types';
import { z } from 'zod';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { createJob, getJob } from '../../lib/admin/jobs';
import { apiError } from '../../lib/api-error';
import { hex, sha256 } from '../../lib/attestation/encoding';
import { duplicateChannelRole, hasManagedDuplicateChannel } from '../../lib/duplicates/access';
import {
  dismissDuplicateGroup, readDuplicateGroup, readDuplicateGroups, setDuplicateKeeper,
} from '../../lib/duplicates/groups';
import { duplicateDecision } from '../../lib/duplicates/decision-request';
import { DuplicateRequestError } from '../../lib/duplicates/manage-removal';
import { duplicateActorMayWork, toDuplicateJob, type DuplicateJobEnv } from '../../lib/duplicates/jobs';
import { DUPLICATE_SCAN } from '../../lib/duplicates/scan-job';
import { addAuthToSchema } from '../../lib/openapi-auth';

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const response = (data: z.ZodType) => ({ description: 'Success', ...json(z.object({ success: z.literal(true), data })) });
const errors = Object.fromEntries([400, 401, 403, 404, 409, 429, 503].map((status) => [
  status, { description: 'Request failed', ...json(z.object({
    success: z.literal(false), code: z.string(), message: z.string(), lang: z.enum(['en', 'ar']), action: z.string(),
  })) },
]));
const privateHeaders = { 'Cache-Control': 'private, no-store' };
const actor = (id: string) => ({ id, staff: false });

function duplicateEnv(c: AppContext): DuplicateJobEnv {
  return c.env as unknown as DuplicateJobEnv;
}

export class DuplicateGroupsList extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Duplicates'], summary: 'List duplicate video groups the creator may review',
    request: { query: duplicateGroupQuerySchema },
    responses: { 200: response(duplicateGroupsPageSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<(typeof this)['schema']>();
    if (c.req.query('crossChannel') !== undefined) return apiError(c, 400, 'invalid_request');
    const env = duplicateEnv(c);
    const actorId = this.getUserId(c);
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    const channelRole = query.channelId ? await duplicateChannelRole(env, query.channelId, actorId) : null;
    if (query.channelId && !can(channelRole, 'video.view_private')) return apiError(c, 404, 'not_found');
    const page = await readDuplicateGroups(env, actor(actorId), query);
    if (!page) return apiError(c, 400, 'invalid_cursor');

    const db = env.SEARCH_DB;
    const scan = query.channelId
      ? await db.prepare('SELECT last_scanned_at FROM duplicate_scan_state WHERE channel_id = ?').bind(query.channelId).first<{ last_scanned_at: string }>()
      : await db.prepare(`
        SELECT MAX(s.last_scanned_at) AS last_scanned_at FROM
          (SELECT channel_id FROM channel_access WHERE user_id = ? AND role IN ('owner', 'admin', 'editor')
           UNION SELECT id FROM content_ownership WHERE kind = 'channel' AND owner_id = ?)
        visible JOIN duplicate_scan_state s ON s.channel_id = visible.channel_id
      `).bind(actorId, actorId).first<{ last_scanned_at: string | null }>();
    const bulk = query.channelId ? channelRole === 'owner' || channelRole === 'admin'
      : !!(await db.prepare(`
        SELECT channel_id FROM channel_access WHERE user_id = ? AND role IN ('owner', 'admin')
        UNION SELECT id FROM content_ownership WHERE kind = 'channel' AND owner_id = ? LIMIT 1
      `).bind(actorId, actorId).first());
    const active = await db.prepare(`
      SELECT id FROM admin_jobs WHERE actor_id = ? AND kind = 'duplicates.scan'
        AND status IN ('queued', 'running', 'retrying') AND (? IS NULL OR target_id = ? OR target_id = 'managed')
      ORDER BY created_at DESC LIMIT 25
    `).bind(actorId, query.channelId ?? null, query.channelId ?? null).all<{ id: string }>();
    const activeJobs = [];
    for (const { id } of active.results) {
      const job = await getJob(env, id);
      if (job) activeJobs.push(toDuplicateJob(job, errorLangOf(c.req.raw)));
    }
    return c.json({
      success: true, data: { ...page, lastScannedAt: scan?.last_scanned_at ?? null, activeJobs, canBulkRemove: bulk },
    }, 200, privateHeaders);
  }
}

export class DuplicateGroupDetail extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Duplicates'], summary: 'Compare all videos in one duplicate group',
    request: { params: duplicateGroupPathSchema },
    responses: { 200: response(duplicateGroupSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params } = await this.getValidatedData<(typeof this)['schema']>();
    const env = duplicateEnv(c);
    const actorId = this.getUserId(c);
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    const group = await readDuplicateGroup(env, actor(actorId), params.groupId);
    if (!group) return apiError(c, 404, 'not_found');
    return c.json({ success: true, data: group }, 200, privateHeaders);
  }
}

export class DuplicateKeep extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Duplicates'], summary: 'Set or clear the keeper for one duplicate group',
    request: { params: duplicateGroupPathSchema, headers: duplicateIdempotencyHeadersSchema, body: json(duplicateKeepSchema) },
    responses: { 200: response(duplicateGroupSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, body, headers } = await this.getValidatedData<(typeof this)['schema']>();
    const env = duplicateEnv(c);
    const actorId = this.getUserId(c);
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    try {
      const data = await duplicateDecision(env, actor(actorId), 'keep', params.groupId, headers['idempotency-key'], body, async () => {
        const group = await readDuplicateGroup(env, actor(actorId), params.groupId, false);
        if (!group || (body.keeperId && !group.members.some((member) => member.id === body.keeperId))) {
          throw new DuplicateRequestError(404, 'not_found');
        }
        if (group.revision !== body.revision || !(await setDuplicateKeeper(env, group, body.keeperId))) {
          throw new DuplicateRequestError(409, 'stale_revision');
        }
        const saved = await readDuplicateGroup(env, actor(actorId), group.id);
        if (!saved) throw new DuplicateRequestError(404, 'not_found');
        return saved;
      });
      return c.json({ success: true, data }, 200, privateHeaders);
    } catch (error) {
      if (error instanceof DuplicateRequestError) return apiError(c, error.status, error.code);
      throw error;
    }
  }
}

export class DuplicateDismiss extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Duplicates'], summary: 'Dismiss the matched pairs in a group revision',
    request: { params: duplicateGroupPathSchema, headers: duplicateIdempotencyHeadersSchema, body: json(duplicateDismissSchema) },
    responses: { 200: response(z.object({ groupId: z.string() })), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { params, body, headers } = await this.getValidatedData<(typeof this)['schema']>();
    const env = duplicateEnv(c);
    const actorId = this.getUserId(c);
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    try {
      const data = await duplicateDecision(env, actor(actorId), 'dismiss', params.groupId, headers['idempotency-key'], body, async () => {
        const group = await readDuplicateGroup(env, actor(actorId), params.groupId, false);
        if (!group) throw new DuplicateRequestError(404, 'not_found');
        if (group.revision !== body.revision) throw new DuplicateRequestError(409, 'stale_revision');
        await dismissDuplicateGroup(env, group);
        return { groupId: group.id };
      });
      return c.json({ success: true, data }, 200, privateHeaders);
    } catch (error) {
      if (error instanceof DuplicateRequestError) return apiError(c, error.status, error.code);
      throw error;
    }
  }
}

export class DuplicateScanStart extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Duplicates'], summary: 'Queue a scan for a creator’s managed channels',
    request: { headers: duplicateIdempotencyHeadersSchema, body: json(duplicateChannelRequestSchema) },
    responses: { 202: response(duplicateJobSchema), ...errors },
  }, 'required');

  async handle(c: AppContext) {
    const { headers, body } = await this.getValidatedData<(typeof this)['schema']>();
    const env = duplicateEnv(c);
    const actorId = this.getUserId(c);
    if (!(await duplicateActorMayWork(env, actorId))) return apiError(c, 403, 'forbidden');
    if (!env.ADMIN_JOBS_QUEUE) return apiError(c, 503, 'service_unavailable');
    if (body.channelId) {
      const role = await duplicateChannelRole(env, body.channelId, actorId);
      if (!can(role, 'video.view_private')) return apiError(c, 404, 'not_found');
      if (!can(role, 'video.edit')) return apiError(c, 403, 'forbidden');
    } else if (!(await hasManagedDuplicateChannel(env, env.SEARCH_DB, actorId))) {
      return apiError(c, 403, 'forbidden');
    }
    const targetId = body.channelId ?? 'managed';
    const requestHash = hex(await sha256(JSON.stringify(body)));
    const id = hex(await sha256(JSON.stringify([DUPLICATE_SCAN, actorId, headers['idempotency-key']])));
    const existing = await getJob(env, id);
    if (existing && existing.params.requestHash !== requestHash) return apiError(c, 409, 'idempotency_conflict');
    const job = existing ?? await createJob(env, {
      id, kind: DUPLICATE_SCAN, actorId, targetKind: 'duplicates', targetId,
      params: { ...body, requestHash },
    });
    return c.json({ success: true, data: toDuplicateJob(job, errorLangOf(c.req.raw)) }, 202, privateHeaders);
  }
}
