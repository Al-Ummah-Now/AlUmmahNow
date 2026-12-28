/**
 * /api/platform-limits — rate limits and community upload sizes (#1430; videos admin → Platform settings) and
 * comment approval (videos admin → Comments → Settings).
 * api-videos stores them (R2 global_settings, 30 s cache); this router checks who may change them and
 * writes the audit row first (site_settings_log), removing it again if api-videos refuses.
 *
 *   GET  /rate-limits                 every binding: ceiling, value, choices; canEdit (ops:manage)
 *   PUT  /rate-limits { limits, undo? }        super admins (ops:manage); audited as platform:rate-limits
 *   GET  /community-uploads           { imageMb, gifMb, defaults, range }; canEdit (settings:manage)
 *   PUT  /community-uploads { imageMb, gifMb, undo? }  admins (settings:manage); audited as platform:community-uploads
 *   GET  /collaborators               { max, defaultMax, range }; canEdit (settings:manage)
 *   PUT  /collaborators { max, undo? }         admins (settings:manage); audited as platform:collaborators
 *   GET  /comment-approval            { required }; canEdit (settings:manage)
 *   PUT  /comment-approval { required }        admins (settings:manage); audited as platform:comment-approval
 *   GET  /history?key=rate-limits|community-uploads|collaborators|comment-approval    the latest changes, newest first
 */
import { Hono, type Context } from 'hono';
import {
  COLLABORATOR_LIMIT_AUDIT_KEY,
  COMMENT_APPROVAL_AUDIT_KEY,
  COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY,
  communityUploadSizesProblem,
  EDGE_RATE_LIMIT_CEILINGS,
  EDGE_RATE_LIMIT_NAMES,
  EDGE_RATE_LIMITS_AUDIT_KEY,
  edgeRateLimitsProblem,
  isCollaboratorLimit,
  normaliseEdgeRateLimits,
  type CollaboratorLimitView,
  type CommentApprovalView,
  type CommunityUploadLimitsView,
  type EdgeRateLimitsView,
} from '@al-ummah/shared-types';
import { hasPermission, normalizeRoles } from '../lib/roles';
import { callVideosInternal, ProcessingApiError, type ProcessingClientEnv } from '../lib/processing/videosProcessing';
import { logger } from '../lib/logger';
import { apiError } from '../lib/api-error';
import type { AdminBindings, AuthContext } from '../base/types';
import { auditOriginJson } from '../lib/request-origin';
import { pageLimit } from '../middleware/page-limit';

type Env = { Bindings: AdminBindings & ProcessingClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const RATE_PATH = '/internal/platform-limits/rate-limits';
const COMMUNITY_PATH = '/internal/platform-limits/community-uploads';
const COLLABORATORS_PATH = '/internal/platform-limits/collaborators';
const COMMENT_APPROVAL_PATH = '/internal/platform-limits/comment-approval';
const HISTORY_KEYS = { 'rate-limits': EDGE_RATE_LIMITS_AUDIT_KEY, 'community-uploads': COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY, collaborators: COLLABORATOR_LIMIT_AUDIT_KEY, 'comment-approval': COMMENT_APPROVAL_AUDIT_KEY } as const;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const may = (c: C, permission: 'ops:manage' | 'settings:manage') => hasPermission(normalizeRoles(c.get('auth')?.roles), permission);

app.onError((error, c) => {
  if (error instanceof ProcessingApiError) {
    const status = (error.status >= 400 && error.status < 600 ? error.status : 502) as 400;
    return apiError(c, status, 'videos_error', { error: error.message });
  }
  logger.error('[PlatformLimits] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

const rateValues = (view: EdgeRateLimitsView) => Object.fromEntries(view.rows.map((r) => [r.name, r.perMinute]));

/**
 * Writes the audit row, runs the change, and settles the row when it didn't land: removed when api-videos
 * refused it (4xx: nothing changed), marked `failed` otherwise (5xx or no answer: it may or may not have landed).
 */
async function audited<T>(c: C, key: string, oldValue: unknown, newValue: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const db = c.env.REPORTS_DB;
  const id = crypto.randomUUID();
  await db
    .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, key, JSON.stringify(oldValue), JSON.stringify(newValue), actorOf(c), new Date().toISOString(), auditOriginJson())
    .run();
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProcessingApiError && error.status >= 400 && error.status < 500) {
      await db.prepare('DELETE FROM site_settings_log WHERE id = ?').bind(id).run().catch((e) => logger.error('[PlatformLimits] Could not drop a refused audit row', { error: String(e) }));
    } else {
      await db
        .prepare('UPDATE site_settings_log SET new_value = ? WHERE id = ?')
        .bind(JSON.stringify({ ...newValue, failed: true }), id)
        .run()
        .catch((e) => logger.error('[PlatformLimits] Could not mark a failed audit row', { error: String(e) }));
    }
    throw error;
  }
}

/**
 * Every binding's per-minute value in force: the stored value, else its ceiling. The audit row keeps both
 * sides whole, so going back to the ceiling reads "Comments 5 → Comments 10", not a missing key.
 */
const effectiveRates = (stored: Record<string, number>) => Object.fromEntries(EDGE_RATE_LIMIT_NAMES.map((n) => [n, stored[n] ?? EDGE_RATE_LIMIT_CEILINGS[n]]));

/** The stored values: a row at its ceiling is not stored (normaliseEdgeRateLimits). */
const storedRates = (view: EdgeRateLimitsView) => normaliseEdgeRateLimits(rateValues(view));


app.get('/rate-limits', async (c) => {
  const view = await callVideosInternal<EdgeRateLimitsView>(c.env, RATE_PATH);
  return c.json({ success: true, result: { ...view, canEdit: may(c, 'ops:manage') } });
});

app.put('/rate-limits', async (c) => {
  if (!may(c, 'ops:manage')) {
    logger.warn('[PlatformLimits] Permission denied', { userId: actorOf(c), path: c.req.path });
    return apiError(c, 403, 'forbidden', { error: 'The ops:manage permission is required' });
  }
  const body = (await c.req.json().catch(() => null)) as { limits?: unknown; undo?: unknown } | null;
  const problem = edgeRateLimitsProblem(body?.limits);
  if (problem) return apiError(c, 400, 'invalid_request', { reason: problem.problem, field: problem.name, error: `${problem.name || 'limits'}: ${problem.problem}` });
  if (body?.undo !== undefined && typeof body.undo !== 'boolean') return apiError(c, 400, 'bad_request', { error: 'undo must be true or false' });
  const current = await callVideosInternal<EdgeRateLimitsView>(c.env, RATE_PATH);
  // A partial change keeps the other bindings as they are (api-videos stores the whole set)
  const before = storedRates(current);
  const limits = normaliseEdgeRateLimits({ ...rateValues(current), ...(body!.limits as Record<string, number>) });
  if (JSON.stringify(limits) === JSON.stringify(before)) return c.json({ success: true, changed: false, result: { ...current, canEdit: true } });
  const result = await audited(c, EDGE_RATE_LIMITS_AUDIT_KEY, effectiveRates(before), { ...effectiveRates(limits), ...(body?.undo ? { undo: true } : {}) }, () =>
    callVideosInternal<EdgeRateLimitsView>(c.env, RATE_PATH, { method: 'PUT', json: { limits, actorId: actorOf(c) } }),
  );
  logger.info('[PlatformLimits] Rate limits changed', { actorId: actorOf(c), limits, undo: body?.undo === true });
  return c.json({ success: true, changed: true, result: { ...result, canEdit: true } });
});

app.get('/community-uploads', async (c) => {
  const view = await callVideosInternal<CommunityUploadLimitsView>(c.env, COMMUNITY_PATH);
  return c.json({ success: true, result: { ...view, canEdit: may(c, 'settings:manage') } });
});

app.put('/community-uploads', async (c) => {
  if (!may(c, 'settings:manage')) {
    logger.warn('[PlatformLimits] Permission denied', { userId: actorOf(c), path: c.req.path });
    return apiError(c, 403, 'forbidden', { error: 'The settings:manage permission is required' });
  }
  const body = (await c.req.json().catch(() => null)) as { imageMb?: unknown; gifMb?: unknown; undo?: unknown } | null;
  const problem = communityUploadSizesProblem(body);
  if (problem) return apiError(c, 400, 'invalid_request', { reason: 'out_of_range', field: problem.field, error: `${problem.field}: out_of_range` });
  if (body?.undo !== undefined && typeof body.undo !== 'boolean') return apiError(c, 400, 'bad_request', { error: 'undo must be true or false' });
  const value = { imageMb: body!.imageMb as number, gifMb: body!.gifMb as number };
  const current = await callVideosInternal<CommunityUploadLimitsView>(c.env, COMMUNITY_PATH);
  // The sizes in force again (stored, or the defaults when nothing is stored): nothing to store or audit,
  // as for rate limits
  if (current.imageMb === value.imageMb && current.gifMb === value.gifMb) return c.json({ success: true, changed: false, result: { ...current, canEdit: true } });
  const result = await audited(
    c,
    COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY,
    { imageMb: current.imageMb, gifMb: current.gifMb, isDefault: current.isDefault },
    { ...value, ...(body?.undo ? { undo: true } : {}) },
    () => callVideosInternal<CommunityUploadLimitsView>(c.env, COMMUNITY_PATH, { method: 'PUT', json: { ...value, actorId: actorOf(c) } }),
  );
  logger.info('[PlatformLimits] Community upload limits changed', { actorId: actorOf(c), ...value, undo: body?.undo === true });
  return c.json({ success: true, changed: true, result: { ...result, canEdit: true } });
});

/** Collaborators one video can have (AUN-958). A lower limit removes nobody. */
app.get('/collaborators', async (c) => {
  const view = await callVideosInternal<CollaboratorLimitView>(c.env, COLLABORATORS_PATH);
  return c.json({ success: true, result: { ...view, canEdit: may(c, 'settings:manage') } });
});

app.put('/collaborators', async (c) => {
  if (!may(c, 'settings:manage')) {
    logger.warn('[PlatformLimits] Permission denied', { userId: actorOf(c), path: c.req.path });
    return apiError(c, 403, 'forbidden', { error: 'The settings:manage permission is required' });
  }
  const body = (await c.req.json().catch(() => null)) as { max?: unknown; undo?: unknown } | null;
  if (!isCollaboratorLimit(body?.max)) return apiError(c, 400, 'invalid_request', { reason: 'out_of_range', field: 'max', error: 'max: out_of_range' });
  if (body?.undo !== undefined && typeof body.undo !== 'boolean') return apiError(c, 400, 'bad_request', { error: 'undo must be true or false' });
  const max = body!.max as number;
  const current = await callVideosInternal<CollaboratorLimitView>(c.env, COLLABORATORS_PATH);
  if (current.max === max) return c.json({ success: true, changed: false, result: { ...current, canEdit: true } });
  const result = await audited(c, COLLABORATOR_LIMIT_AUDIT_KEY, { max: current.max, isDefault: current.isDefault }, { max, ...(body?.undo ? { undo: true } : {}) }, () =>
    callVideosInternal<CollaboratorLimitView>(c.env, COLLABORATORS_PATH, { method: 'PUT', json: { max, actorId: actorOf(c) } }),
  );
  logger.info('[PlatformLimits] Collaborator limit changed', { actorId: actorOf(c), max, undo: body?.undo === true });
  return c.json({ success: true, changed: true, result: { ...result, canEdit: true } });
});

app.get('/comment-approval', async (c) => {
  const view = await callVideosInternal<CommentApprovalView>(c.env, COMMENT_APPROVAL_PATH);
  return c.json({ success: true, result: { ...view, canEdit: may(c, 'settings:manage') } });
});

app.put('/comment-approval', async (c) => {
  if (!may(c, 'settings:manage')) {
    logger.warn('[PlatformLimits] Permission denied', { userId: actorOf(c), path: c.req.path });
    return apiError(c, 403, 'forbidden', { error: 'The settings:manage permission is required' });
  }
  const body = (await c.req.json().catch(() => null)) as { required?: unknown } | null;
  if (typeof body?.required !== 'boolean') return apiError(c, 400, 'bad_request', { error: 'required must be true or false' });
  const { required } = body as { required: boolean };
  const current = await callVideosInternal<CommentApprovalView>(c.env, COMMENT_APPROVAL_PATH);
  if (current.required === required) return c.json({ success: true, changed: false, result: { ...current, canEdit: true } });
  const result = await audited(c, COMMENT_APPROVAL_AUDIT_KEY, { required: current.required }, { required }, () =>
    callVideosInternal<CommentApprovalView>(c.env, COMMENT_APPROVAL_PATH, { method: 'PUT', json: { required, actorId: actorOf(c) } }),
  );
  logger.info('[PlatformLimits] Comment approval changed', { actorId: actorOf(c), required });
  return c.json({ success: true, changed: true, result: { ...result, canEdit: true } });
});

app.get('/history', async (c) => {
  const which = c.req.query('key') as keyof typeof HISTORY_KEYS;
  const key = HISTORY_KEYS[which];
  if (!key) return apiError(c, 400, 'bad_request', { error: `key must be one of ${Object.keys(HISTORY_KEYS).join(', ')}` });
  const limit = pageLimit(c.req.query('limit'), 10);
  const { results } = await c.env.REPORTS_DB
    .prepare('SELECT id, old_value, new_value, actor_id, created_at FROM site_settings_log WHERE key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .bind(key, limit)
    .all<{ id: string; old_value: string | null; new_value: string; actor_id: string; created_at: string }>();
  const entries = (results ?? []).map((r) => ({ id: r.id, oldValue: r.old_value, newValue: r.new_value, actorId: r.actor_id, createdAt: r.created_at }));
  return c.json({ success: true, result: { entries } });
});

export default app;
