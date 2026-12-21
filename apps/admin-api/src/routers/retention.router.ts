/**
 * /api/retention — Platform settings → Retention (#1432): how long deleted items stay restorable
 * and how long the Errors page keeps its data. One document in R2 global_settings
 * (`ops/retention.json`, shared with api-videos). The status Worker has no R2 binding: every save
 * copies the soft-delete window into STATUS_DB status_settings (`retention-soft-delete`).
 *
 * Shortening a window never takes a promise back: what was deleted before the change keeps the window it
 * was deleted under (the window's `promises`), new deletions get the new one. Lengthening applies at once.
 *
 *   GET  /          RetentionView + canEdit (every admin role); 503 when the settings cannot be read
 *   PUT  /          { softDeleteDays, errorDays }  (ops:manage, super admins, step-up; audited in
 *                   site_settings_log) → { changed, statusMirrored, result }
 *   GET  /history   the latest changes (audit log, newest first)
 *   GET  /purges    the latest run of each purge (restorable, errors) + canRun; a run waiting on the videos job
 *                   is read again here, so the card's polling moves it on (lib/retention-purge.ts)
 *   POST /purges/:purge   "Purge now" (ops:manage, super admins; audited in site_settings_log): starts a run,
 *                   or returns the open one (existing: true), and advances it after the response → 202 { run, existing }
 */
import { Hono, type Context } from 'hono';
import {
  retentionView,
  RETENTION_AUDIT_KEY,
  retentionProblem,
  saveRetention,
  STATUS_RETENTION_KEY,
  RETENTION_PURGE_AUDIT_KEY,
  isRetentionPurge,
  RETENTION_PURGES,
  type RetentionBucket,
  type RetentionDoc,
  type RetentionSettings,
  type RetentionWindow,
  type RetentionPurgeRun,
} from '@al-ummah/shared-types';
import { DEFAULT_TENANT_ID } from '@al-ummah/tenancy';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import { hasPermission, normalizeRoles } from '../lib/roles';
import { logger } from '../lib/logger';
import { readTenantRetention } from '../lib/tenant-retention';
import { apiError } from '../lib/api-error';
import type { AdminBindings, AuthContext } from '../base/types';
import { auditOriginJson } from '../lib/request-origin';
import { advancePurgeRun, claimable, latestPurgeRuns, startPurgeRun, waitsOnJob, type RetentionPurgeEnv } from '../lib/retention-purge';
import { pageLimit } from '../middleware/page-limit';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const canEdit = (c: C) => hasPermission(normalizeRoles(c.get('auth')?.roles), 'ops:manage');
const bucketOf = (c: C) => c.env.global_settings as unknown as RetentionBucket | undefined;
/** The status page is the platform's: it keeps Al Ummah Now's window, never another brand's */
const statusDb = (c: C) => (tenantIdOf(c.env) === DEFAULT_TENANT_ID ? c.env.STATUS_DB : undefined);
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
    doc = await readTenantRetention(c.env, now);
  } catch (error) {
    return unavailable(c, error);
  }
  c.header('Cache-Control', 'private, no-store');
  return c.json({ success: true, result: { ...retentionView(doc, now), canEdit: canEdit(c) } });
});

app.get('/history', async (c) => {
  const limit = pageLimit(c.req.query('limit'), 10);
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
    current = await readTenantRetention(c.env, now);
  } catch (error) {
    return unavailable(c, error);
  }
  const currentView = retentionView(current, now);
  if (tenantIdOf(c.env) !== DEFAULT_TENANT_ID && currentView.errorDays !== value.errorDays) {
    return apiError(c, 403, 'forbidden', { error: 'How long errors are kept is one for the whole platform', field: 'errorDays' });
  }
  if (currentView.softDeleteDays === value.softDeleteDays && currentView.errorDays === value.errorDays) {
    // Unchanged: still repair the status copy if an earlier save could not write it
    const statusMirrored = await mirrorStatusRetention(statusDb(c), current?.softDelete ?? { days: currentView.softDeleteDays, promises: [] }, at);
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
  const statusMirrored = await mirrorStatusRetention(statusDb(c), saved.doc.softDelete, at);
  logger.info('[Retention] Settings changed', { actorId: actorOf(c), from: JSON.parse(summary(currentView)), to: value, statusMirrored });
  return c.json({ success: true, changed: true, statusMirrored, result: { ...saved.view, canEdit: true, statusMirrored } });
});

const purgeEnv = (c: C) => c.env as unknown as RetentionPurgeEnv;
/** Raw step errors and the videos job's id are for roles with ops:read (admins, super admins); moderators get the codes. */
const canSeeDetails = (c: C) => hasPermission(normalizeRoles(c.get('auth')?.roles), 'ops:read');
function forReader(c: C, run: RetentionPurgeRun | null): RetentionPurgeRun | null {
  if (!run || canSeeDetails(c)) return run;
  const steps = Object.fromEntries(
    Object.entries(run.steps).map(([step, r]) => [step, r ? { purged: r.purged, failed: r.failed, ...(r.code ? { code: r.code } : {}), ...(r.error ? { error: 'hidden' } : {}) } : r]),
  ) as RetentionPurgeRun['steps'];
  return { ...run, steps, error: run.error ? 'hidden' : null };
}

app.get('/purges', async (c) => {
  const db = c.env.REPORTS_DB;
  let runs = await latestPurgeRuns(db as never);
  // A run waiting on the videos job moves on when its job is done (the card polls this while a run is open)
  const waiting = RETENTION_PURGES.filter((p) => waitsOnJob(runs[p]));
  if (waiting.length) {
    for (const p of waiting) await advancePurgeRun(purgeEnv(c), runs[p]!.id, { budgetMs: 0 });
    runs = await latestPurgeRuns(db as never);
  }
  c.header('Cache-Control', 'private, no-store');
  const shown = Object.fromEntries(RETENTION_PURGES.map((p) => [p, forReader(c, runs[p])])) as typeof runs;
  return c.json({ success: true, result: { canRun: canEdit(c), runs: shown } });
});

app.post('/purges/:purge', async (c) => {
  if (!canEdit(c)) {
    logger.warn('[Retention] Purge refused', { userId: actorOf(c) });
    return apiError(c, 403, 'forbidden', { error: 'The ops:manage permission is required' });
  }
  const purge = c.req.param('purge');
  if (!isRetentionPurge(purge)) return apiError(c, 404, 'not_found', { error: 'No such purge' });
  const db = c.env.REPORTS_DB;
  const { run, existing } = await startPurgeRun(db as never, purge, 'manual', actorOf(c));
  if (!existing) {
    await db
      .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), RETENTION_PURGE_AUDIT_KEY, null, JSON.stringify({ purge, runId: run.id }), actorOf(c), run.createdAt, auditOriginJson())
      .run();
    logger.info('[Retention] Purge started', { actorId: actorOf(c), purge, runId: run.id });
  }
  // A run another advancer is working through right now is left to it (claimable); the card shows its progress
  if (!claimable(run)) return c.json({ success: true, result: { run, existing } }, 202);
  // The run goes on after the response; the 5-minute cron picks it up if this Worker stops first
  const advance = advancePurgeRun(purgeEnv(c), run.id).catch((error) =>
    logger.error('[Retention] Purge run did not advance', { runId: run.id, error: error instanceof Error ? error.message : String(error) }),
  );
  try {
    c.executionCtx.waitUntil(advance);
  } catch {
    // No execution context (tests): the run advances in the background all the same
  }
  return c.json({ success: true, result: { run, existing } }, 202);
});

export default app;
