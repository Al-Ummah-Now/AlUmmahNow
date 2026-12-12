import { Hono, type Context } from 'hono';
import {
  adminDuplicateGroupQuerySchema, duplicateBulkRemoveSchema, duplicateChannelRequestSchema, duplicateDismissSchema,
  duplicateKeepSchema, duplicateRemoveSchema, duplicateTrashQuerySchema, errorLangOf, featureGate,
} from '@al-ummah/shared-types';
import type { z } from 'zod';
import { apiError } from '../lib/api-error';
import { createJob, getJob, listJobs } from '../lib/admin/jobs';
import { hex, sha256 } from '../lib/attestation/encoding';
import { dismissDuplicateGroup, readDuplicateGroup, readDuplicateGroups, setDuplicateKeeper, type DuplicateActor } from '../lib/duplicates/groups';
import { readDuplicateChannel } from '../lib/duplicates/access';
import { duplicateDecision } from '../lib/duplicates/decision-request';
import { toDuplicateJob } from '../lib/duplicates/jobs';
import {
  DuplicateRequestError, listDuplicateTrash, previewDuplicateBulk, requestDuplicateBulk,
  requestDuplicateRestore, requestGroupRemoval,
} from '../lib/duplicates/manage-removal';
import type { RemovalEnv } from '../lib/duplicates/removal-job';

type Bindings = { Bindings: RemovalEnv };
type C = Context<Bindings>;

const app = new Hono<Bindings>();
const privateHeaders = { 'Cache-Control': 'private, no-store' };
const ok = (c: C, result: unknown, status: 200 | 202 = 200) => c.json({ success: true, result }, status, privateHeaders);
function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const data = schema.safeParse(input);
  if (!data.success) throw new DuplicateRequestError(400, 'invalid_request');
  return data.data;
}
const body = (c: C) => c.req.json().catch(() => ({}));
const key = (c: C) => parseIdempotencyKey(c.req.header('Idempotency-Key'));
function parseIdempotencyKey(value: string | undefined) {
  if (!value || value.length > 128) throw new DuplicateRequestError(400, 'invalid_request');
  return value;
}

app.use('*', async (c, next) => {
  if (!(await featureGate(c.env, 'duplicates')).on) return apiError(c, 404, 'feature_off', { feature: 'duplicates' });
  if (!c.req.header('X-Admin-Actor')) return apiError(c, 403, 'forbidden');
  return next();
});
app.onError((error, c) => {
  if (error instanceof DuplicateRequestError) return apiError(c, error.status, error.code);
  throw error;
});

const actor = (c: C): DuplicateActor => ({
  id: c.req.header('X-Admin-Actor')!,
  staff: true,
  staffMayRemove: c.req.header('X-Duplicates-Can-Remove') === 'true',
});
function requireStaffRemoval(c: C) {
  if (!actor(c).staffMayRemove) throw new DuplicateRequestError(403, 'forbidden');
}
const jobView = (c: C, job: Parameters<typeof toDuplicateJob>[0]) => toDuplicateJob(job, errorLangOf(c.req.raw));

app.get('/groups', async (c) => {
  const query = parse(adminDuplicateGroupQuerySchema, c.req.query());
  if (query.channelId && !(await readDuplicateChannel(c.env, query.channelId))) return apiError(c, 404, 'not_found');
  const page = await readDuplicateGroups(c.env, actor(c), { ...query, crossChannel: query.crossChannel === 'true' });
  if (!page) return apiError(c, 400, 'invalid_cursor');
  const db = c.env.SEARCH_DB;
  const [scan, active] = await Promise.all([
    db.prepare(`
      SELECT MAX(last_scanned_at) AS last_scanned_at FROM duplicate_scan_state
      WHERE ? IS NULL OR channel_id = ?
    `).bind(query.channelId ?? null, query.channelId ?? null).first<{ last_scanned_at: string | null }>(),
    db.prepare(`
      SELECT id FROM admin_jobs WHERE kind = 'duplicates.scan' AND status IN ('queued', 'running', 'retrying')
      AND (? IS NULL OR target_id = ? OR target_id IN ('all-channels', 'reconcile'))
      ORDER BY created_at DESC LIMIT 25
    `).bind(query.channelId ?? null, query.channelId ?? null).all<{ id: string }>(),
  ]);
  const activeJobs = [];
  for (const { id } of active.results) {
    const job = await getJob(c.env, id);
    if (job) activeJobs.push(jobView(c, job));
  }
  return ok(c, {
    ...page, lastScannedAt: scan?.last_scanned_at ?? null, canBulkRemove: query.crossChannel !== 'true' && actor(c).staffMayRemove,
    activeJobs,
  });
});
app.get('/groups/:groupId', async (c) => {
  const group = await readDuplicateGroup(c.env, actor(c), c.req.param('groupId'));
  return group ? ok(c, group) : apiError(c, 404, 'not_found');
});
app.post('/groups/:groupId/keep', async (c) => {
  const input = parse(duplicateKeepSchema, await body(c));
  const groupId = c.req.param('groupId');
  const result = await duplicateDecision(c.env, actor(c), 'keep', groupId, key(c), input, async () => {
    const group = await readDuplicateGroup(c.env, actor(c), groupId, false);
    if (!group || input.keeperId && !group.members.some(({ id }) => id === input.keeperId)) {
      throw new DuplicateRequestError(404, 'not_found');
    }
    if (group.crossChannel) throw new DuplicateRequestError(403, 'forbidden');
    if (group.revision !== input.revision || !(await setDuplicateKeeper(c.env, group, input.keeperId))) {
      throw new DuplicateRequestError(409, 'stale_revision');
    }
    const saved = await readDuplicateGroup(c.env, actor(c), group.id);
    if (!saved) throw new DuplicateRequestError(404, 'not_found');
    return saved;
  });
  return ok(c, result);
});
app.post('/groups/:groupId/dismiss', async (c) => {
  const input = parse(duplicateDismissSchema, await body(c));
  const groupId = c.req.param('groupId');
  const result = await duplicateDecision(c.env, actor(c), 'dismiss', groupId, key(c), input, async () => {
    const group = await readDuplicateGroup(c.env, actor(c), groupId, false);
    if (!group) throw new DuplicateRequestError(404, 'not_found');
    if (group.revision !== input.revision) throw new DuplicateRequestError(409, 'stale_revision');
    await dismissDuplicateGroup(c.env, group);
    return { groupId: group.id };
  });
  return ok(c, result);
});
app.post('/groups/:groupId/remove', async (c) => {
  requireStaffRemoval(c);
  const input = parse(duplicateRemoveSchema, await body(c));
  const job = await requestGroupRemoval(c.env, actor(c), c.req.param('groupId'), key(c), input);
  return ok(c, jobView(c, job), 202);
});
app.post('/bulk/preview', async (c) => {
  requireStaffRemoval(c);
  const input = parse(duplicateChannelRequestSchema, await body(c));
  return ok(c, await previewDuplicateBulk(c.env, actor(c), key(c), input.channelId));
});
app.post('/bulk/remove', async (c) => {
  requireStaffRemoval(c);
  const input = parse(duplicateBulkRemoveSchema, await body(c));
  const job = await requestDuplicateBulk(c.env, actor(c), key(c), input.previewId);
  return ok(c, jobView(c, job), 202);
});
app.post('/scans', async (c) => {
  const input = parse(duplicateChannelRequestSchema, await body(c));
  const actorId = actor(c).id;
  const idempotencyKey = key(c);
  const id = hex(await sha256(JSON.stringify(['duplicates.scan', actorId, 'admin', idempotencyKey])));
  const requestHash = hex(await sha256(JSON.stringify(input)));
  const existing = await getJob(c.env, id);
  if (existing && existing.params.requestHash !== requestHash) return apiError(c, 409, 'idempotency_conflict');
  const job = existing ?? await createJob(c.env, {
    id, kind: 'duplicates.scan', actorId, targetKind: 'duplicates', targetId: input.channelId ?? 'all-channels',
    params: { ...input, staff: true, requestHash },
  });
  return ok(c, jobView(c, job), 202);
});
app.get('/jobs/:jobId', async (c) => {
  const job = await getJob(c.env, c.req.param('jobId'));
  if (!job || job.targetKind !== 'duplicates' || job.params.staff !== true) return apiError(c, 404, 'not_found');
  return ok(c, jobView(c, job));
});
app.get('/trash', async (c) => {
  const query = parse(duplicateTrashQuerySchema, c.req.query());
  const page = await listDuplicateTrash(c.env, actor(c), query.limit, query.cursor, query.channelId);
  const jobs = await listJobs(c.env, { kind: 'duplicates.restore', limit: 25 });
  return ok(c, { ...page, activeJobs: jobs
    .filter((job) => job.params.staff === true && ['queued', 'running', 'retrying'].includes(job.status))
    .map((job) => jobView(c, job)) });
});
app.post('/trash/:videoId/restore', async (c) => {
  requireStaffRemoval(c);
  const job = await requestDuplicateRestore(c.env, actor(c), key(c), c.req.param('videoId'));
  return ok(c, jobView(c, job), 202);
});

export default app;
