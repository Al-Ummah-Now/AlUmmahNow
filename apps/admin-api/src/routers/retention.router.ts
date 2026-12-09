/**
 * /api/retention — Platform settings → Retention (#1432): how long deleted items stay restorable
 * and how long the Errors page keeps its data. One document in R2 global_settings
 * (`ops/retention.json`, shared with api-videos). The status Worker has no R2 binding: every save
 * copies the soft-delete window into STATUS_DB status_settings (`retention-soft-delete`).
 *
 * Shortening a window is a transition: the old, longer window keeps applying until the change is
 * as old as that window (`previousDays`, `changedAt`), so nothing deleted before it loses its
 * restore or is purged early. Lengthening applies at once.
 *
 *   GET  /          RetentionView + canEdit (every admin role); 503 when the settings cannot be read
 *   PUT  /          { softDeleteDays, errorDays }  (ops:manage, super admins, step-up; audited in
 *                   site_settings_log) → { changed, statusMirrored, result }
 *   GET  /history   the latest changes (audit log, newest first)
 */
import { Hono, type Context } from 'hono';
import {
  readRetentionStrict,
  retentionView,
  RETENTION_AUDIT_KEY,
  retentionProblem,
  saveRetention,
  STATUS_RETENTION_KEY,
  type RetentionBucket,
  type RetentionDoc,
  type RetentionSettings,
  type RetentionWindow,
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

const unavailable = (c: C, error: unknown) => {
  logger.error('[Retention] Could not read the settings', { error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 503, 'service_unavailable', { error: 'The retention settings cannot be read right now' });
};

/** The status Worker's copy of the soft-delete window. Never throws. */
export async function mirrorStatusRetention(db: AdminBindings['STATUS_DB'], window: RetentionWindow, at: string): Promise<boolean> {
  if (!db) return false;
  try {
    await db
      .prepare('INSERT INTO status_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .bind(STATUS_RETENTION_KEY, JSON.stringify(window), at)
      .run();
    return true;
  } catch (error) {
    logger.error('[Retention] Could not copy the restore window to STATUS_DB', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

app.onError((error, c) => {
  logger.error('[Retention] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

app.get('/', async (c) => {
  const now = Date.now();
  let doc: RetentionDoc | null;
  try {
    doc = await readRetentionStrict(bucketOf(c), now);
  } catch (error) {
    return unavailable(c, error);
  }
  return c.json({ success: true, result: { ...retentionView(doc, now), canEdit: canEdit(c) } });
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
  if (!bucket?.put) return apiError(c, 503, 'service_unavailable', { error: 'Settings storage is not configured here' });
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const value = { softDeleteDays: body.softDeleteDays, errorDays: body.errorDays } as RetentionSettings;
  const problem = retentionProblem(value);
  if (problem) {
    return apiError(c, 400, 'invalid_request', { error: `${problem.field} must be a whole number of days from 7 to 90`, field: problem.field });
  }

  const now = Date.now();
  const at = new Date(now).toISOString();
  let current: RetentionDoc | null;
  try {
    // Never save over a document that could not be read: its transition would be lost
    current = await readRetentionStrict(bucket, now);
  } catch (error) {
    return unavailable(c, error);
  }
  const currentView = retentionView(current, now);
  if (currentView.softDeleteDays === value.softDeleteDays && currentView.errorDays === value.errorDays) {
    // Unchanged: still repair the status copy if an earlier save could not write it
    const statusMirrored = await mirrorStatusRetention(c.env.STATUS_DB, current?.softDelete ?? { days: currentView.softDeleteDays, previousDays: null, changedAt: null }, at);
    return c.json({ success: true, changed: false, statusMirrored, result: { ...currentView, canEdit: true, statusMirrored } });
  }

  const db = c.env.REPORTS_DB;
  const id = crypto.randomUUID();
  // The audit row first: a change is never stored without one
  await db
    .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, RETENTION_AUDIT_KEY, summary(currentView), summary(value), actorOf(c), at, auditOriginJson())
    .run();
  let saved;
  try {
    saved = await saveRetention(bucket, value, actorOf(c), current, now);
  } catch (error) {
    // The R2 write may or may not have landed: keep the row, marked failed
    await db
      .prepare('UPDATE site_settings_log SET new_value = ? WHERE id = ?')
      .bind(JSON.stringify({ ...value, failed: true }), id)
      .run()
      .catch((markError) => logger.error('[Retention] Could not mark the audit row failed', { error: String(markError) }));
    throw error;
  }
  const statusMirrored = await mirrorStatusRetention(c.env.STATUS_DB, saved.doc.softDelete, at);
  logger.info('[Retention] Settings changed', { actorId: actorOf(c), from: JSON.parse(summary(currentView)), to: value, statusMirrored });
  return c.json({ success: true, changed: true, statusMirrored, result: { ...saved.view, canEdit: true, statusMirrored } });
});

export default app;
