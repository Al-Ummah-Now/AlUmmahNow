/**
 * /api/retention — Platform settings → Retention (#1432): how long deleted items stay restorable
 * and how long the Errors page keeps its data. One document in R2 global_settings
 * (`ops/retention.json`, shared with api-videos and the status Worker).
 *
 *   GET  /          RetentionView + canEdit (every admin role)
 *   PUT  /          { softDeleteDays, errorDays }  (ops:manage, super admins; audited in site_settings_log)
 *   GET  /history   the latest changes (audit log, newest first)
 */
import { Hono, type Context } from 'hono';
import {
  loadRetention,
  RETENTION_AUDIT_KEY,
  retentionProblem,
  saveRetention,
  type RetentionBucket,
  type RetentionSettings,
} from '@al-ummah/shared-types';
import { hasPermission, normalizeRoles } from '../lib/roles';
import { logger } from '../lib/logger';
import { apiError } from '../lib/api-error';
import type { AdminBindings, AuthContext } from '../base/types';
import { auditOriginJson } from '../lib/request-origin';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const canEdit = (c: C) => hasPermission(normalizeRoles(c.get('auth')?.roles), 'ops:manage');
const bucketOf = (c: C) => c.env.global_settings as unknown as RetentionBucket | undefined;
const summary = (v: RetentionSettings) => JSON.stringify({ softDeleteDays: v.softDeleteDays, errorDays: v.errorDays });

app.onError((error, c) => {
  logger.error('[Retention] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

app.get('/', async (c) => {
  const view = await loadRetention(bucketOf(c), Date.now(), true);
  return c.json({ success: true, result: { ...view, canEdit: canEdit(c) } });
});

app.get('/history', async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '10', 10) || 10, 1), 50);
  const { results } = await c.env.REPORTS_DB
    .prepare('SELECT id, old_value, new_value, actor_id, created_at FROM site_settings_log WHERE key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .bind(RETENTION_AUDIT_KEY, limit)
    .all<{ id: string; old_value: string | null; new_value: string; actor_id: string; created_at: string }>();
  const entries = (results ?? []).map((r) => ({ id: r.id, oldValue: r.old_value, newValue: r.new_value, actorId: r.actor_id, createdAt: r.created_at }));
  return c.json({ success: true, result: { entries } });
});

app.put('/', async (c) => {
  if (!canEdit(c)) {
    logger.warn('[Retention] Permission denied', { userId: actorOf(c) });
    return apiError(c, 403, 'forbidden', { error: 'The ops:manage permission is required' });
  }
  const bucket = bucketOf(c);
  if (!bucket?.put) return apiError(c, 503, 'internal_error', { error: 'Settings storage is not configured here' });
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const value = { softDeleteDays: body.softDeleteDays, errorDays: body.errorDays } as RetentionSettings;
  const problem = retentionProblem(value);
  if (problem) {
    return apiError(c, 400, 'invalid_request', { error: `${problem.field} must be a whole number of days from 7 to 90`, field: problem.field });
  }

  const current = await loadRetention(bucket, Date.now(), true);
  if (current.softDeleteDays === value.softDeleteDays && current.errorDays === value.errorDays) {
    return c.json({ success: true, changed: false, result: { ...current, canEdit: true } });
  }

  const db = c.env.REPORTS_DB;
  const id = crypto.randomUUID();
  // The audit row first: a change is never stored without one
  await db
    .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, RETENTION_AUDIT_KEY, summary(current), summary(value), actorOf(c), new Date().toISOString(), auditOriginJson())
    .run();
  let result;
  try {
    result = await saveRetention(bucket, value, actorOf(c));
  } catch (error) {
    // The R2 write may or may not have landed: keep the row, marked failed
    await db
      .prepare('UPDATE site_settings_log SET new_value = ? WHERE id = ?')
      .bind(JSON.stringify({ ...value, failed: true }), id)
      .run()
      .catch((markError) => logger.error('[Retention] Could not mark the audit row failed', { error: String(markError) }));
    throw error;
  }
  logger.info('[Retention] Settings changed', { actorId: actorOf(c), from: JSON.parse(summary(current)), to: value });
  return c.json({ success: true, changed: true, result: { ...result, canEdit: true } });
});

export default app;
