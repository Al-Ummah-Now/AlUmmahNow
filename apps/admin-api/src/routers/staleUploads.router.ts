/**
 * /api/uploads/stale/* — Stale uploads: abandoned upload placeholders and
 * Bunny videos without a record (owner, 2026-11-10: every retried upload left
 * a Bunny video behind).
 *
 * Behind authMiddleware + adminMiddleware (src/index.ts); every route also
 * needs the `videos:uploads` permission (admins and super admins). This is
 * the videos admin's own permission, never the Auth admin's RBAC. The data and
 * the work live in api-videos (VIDEOS service binding, /internal/uploads):
 * Delete now and Retry queue the item's reaper check (async, retried,
 * dead-lettered, flagged on failure); Keep stops the reaper picking it again;
 * the mode switch takes the automatic reaper out of dry-run.
 *
 * Every change writes its audit row (site_settings_log, key
 * `uploads:stale:<id>`, or `uploads:reaper:mode`) before calling api-videos
 * and removes it again if the call fails, so no action goes unaudited.
 */
import { Hono, type Context } from 'hono';
import { hasPermission, normalizeRoles } from '../lib/roles';
import { callUploads, UploadsApiError, type UploadsClientEnv } from '../lib/uploads/videosUploads';
import { logger } from '../lib/logger';
import { hiddenFrom, hiddenVideoIds, isHiddenItem, withoutHiddenVideos } from '../lib/moderation/takedown';
import type { AdminBindings, AuthContext } from '../base/types';
import { auditOriginJson } from '../lib/request-origin';
import { pageLimit } from '../middleware/page-limit';

type Env = { Bindings: AdminBindings & UploadsClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

export const STALE_UPLOAD_AUDIT_PREFIX = 'uploads:stale:';
export const REAPER_MODE_AUDIT_KEY = 'uploads:reaper:mode';
export const TEST_LIBRARY_PURGE_AUDIT_KEY = 'uploads:test-library-purge';
const MAX_IDS = 100;

const app = new Hono<Env>();

const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
/** What api-videos records as the actor on its own audit rows (who pressed the button). */
const actorLabel = (c: C) => c.get('auth')?.email || actorOf(c);

app.use('*', async (c, next) => {
  if (!hasPermission(normalizeRoles(c.get('auth')?.roles), 'videos:uploads')) {
    logger.warn('[StaleUploads] Permission denied', { userId: actorOf(c), path: c.req.path });
    return c.json({ success: false, code: 'forbidden', error: 'The videos:uploads permission is required' }, 403);
  }
  return next();
});

app.onError((error, c) => {
  if (error instanceof UploadsApiError) {
    return c.json({ success: false, code: 'videos_error', error: error.message }, error.status as 400);
  }
  logger.error('[StaleUploads] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return c.json({ success: false, code: 'internal_error', error: 'Internal error' }, 500);
});

function parseIds(body: Record<string, unknown>): string[] | null {
  const ids = body.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS) return null;
  if (!ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id))) return null;
  return [...new Set(ids as string[])];
}

/** Audit rows written before the change; returns their ids. */
async function writeAudit(c: C, keys: string[], action: string, details: Record<string, unknown>): Promise<string[]> {
  const db = c.env.REPORTS_DB;
  const now = new Date().toISOString();
  const rows = keys.map((key) => ({ rowId: crypto.randomUUID(), key }));
  await db.batch(
    rows.map(({ rowId, key }) =>
      db
        .prepare('INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(rowId, key, null, JSON.stringify({ action, details }), actorOf(c), now, auditOriginJson()),
    ),
  );
  return rows.map((r) => r.rowId);
}

async function dropAudit(c: C, rowIds: string[]): Promise<void> {
  const db = c.env.REPORTS_DB;
  await db.batch(rowIds.map((id) => db.prepare('DELETE FROM site_settings_log WHERE id = ?').bind(id))).catch((error) =>
    logger.error('[StaleUploads] Could not drop the audit rows of a failed action', { error: String(error) }),
  );
}

async function audited<T>(c: C, keys: string[], action: string, details: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const rowIds = await writeAudit(c, keys, action, details);
  try {
    const result = await run();
    logger.info('[StaleUploads] Action', { action, count: keys.length, actorId: actorOf(c) });
    return result;
  } catch (error) {
    await dropAudit(c, rowIds);
    throw error;
  }
}

const body = async (c: C) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
const badIds = (c: C) => c.json({ success: false, code: 'bad_request', error: `ids must be 1-${MAX_IDS} video ids` }, 400);
const itemKeys = (ids: string[]) => ids.map((id) => `${STALE_UPLOAD_AUDIT_PREFIX}${id}`);

/** One page of abandoned placeholders and orphans with Bunny status and age; reaper mode, last sweep, recent deletes, dead letters. */
app.get('/', async (c) => {
  // The tab counts leave out what the reader may not see, as the list does
  const hide = await hiddenVideoIds(c.env.REPORTS_DB, c.get('auth')?.roles);
  const query = { status: c.req.query('status'), limit: c.req.query('limit'), cursor: c.req.query('cursor') };
  type Stale = { items?: { videoId: string }[]; audit?: { videoId: string }[]; deadLetters?: { videoId?: string }[] };
  // In a body: the list of videos to leave out has no length limit a URL would have
  const result = hide.length ? await callUploads<Stale>(c.env, '/stale', { method: 'POST', json: { ...query, hide } }) : await callUploads<Stale>(c.env, '/stale', { query });
  // Only the videos the reader's lists show (fails closed: an unreadable check is an error, not everything)
  const shown = <T>(rows: T[] | undefined, id: (row: T) => string | null | undefined) => withoutHiddenVideos(c.env.REPORTS_DB, c.get('auth')?.roles, rows ?? [], id);
  const [items, audit, deadLetters] = await Promise.all([shown(result.items, (i) => i.videoId), shown(result.audit, (a) => a.videoId), shown(result.deadLetters, (d) => d.videoId)]);
  return c.json({ success: true, result: { ...result, items, audit, deadLetters } });
});

/** Recent admin actions on stale uploads (audit), newest first. */
app.get('/audit', async (c) => {
  const limit = pageLimit(c.req.query('limit'), 50);
  const db = c.env.REPORTS_DB;
  const { results = [] } = await db
    .prepare("SELECT id, key, new_value, actor_id, created_at FROM site_settings_log WHERE key >= ? AND key < ? ORDER BY created_at DESC LIMIT ?")
    .bind('uploads:', 'uploads;', limit)
    .all<{ id: string; key: string; new_value: string; actor_id: string; created_at: string }>();
  const all = results.map((row) => {
    let value: { action?: string; details?: unknown } = {};
    try {
      value = JSON.parse(row.new_value);
    } catch {
      value = {};
    }
    const videoId = row.key.startsWith(STALE_UPLOAD_AUDIT_PREFIX) ? row.key.slice(STALE_UPLOAD_AUDIT_PREFIX.length) : null;
    return { id: row.id, videoId, action: value.action ?? 'unknown', details: value.details ?? null, actorId: row.actor_id, createdAt: row.created_at };
  });
  const entries = await withoutHiddenVideos(c.env.REPORTS_DB, c.get('auth')?.roles, all, (e) => e.videoId);
  return c.json({ success: true, result: { entries } });
});

/** Scan now: run the reaper's sweep (it only queues checks). */
app.post('/scan', async (c) => {
  const result = await callUploads(c.env, '/scan', { method: 'POST', json: { actor: actorLabel(c) } });
  return c.json({ success: true, result });
});

/**
 * An action on the ids the reader may see; one they may not answers as an unknown one does (api-videos' own
 * answer) and nothing is written or started for it. Fails closed: an unreadable check is an error.
 */
async function onShown<R extends { videoId: string }>(c: C, ids: string[], unknown: (id: string) => R, run: (shown: string[]) => Promise<{ results?: R[] }>): Promise<{ results: R[] }> {
  const hidden = await hiddenFrom(c.env.REPORTS_DB, c.get('auth')?.roles, ids.map((id) => ({ type: 'video' as const, id })));
  const shown = ids.filter((id) => !isHiddenItem(hidden, 'video', id));
  const answered = new Map((shown.length ? ((await run(shown)).results ?? []) : []).map((r) => [r.videoId, r]));
  return { results: ids.map((id) => answered.get(id) ?? unknown(id)) };
}

/** Delete now: queue a forced check (still never deletes a ready video). */
app.post('/delete', async (c) => {
  const ids = parseIds(await body(c));
  if (!ids) return badIds(c);
  return c.json({ success: true, result: await onShown(c, ids, (id) => ({ videoId: id, started: false, why: 'not a stale upload' }), (shown) => audited(c, itemKeys(shown), 'delete_now', {}, () => callUploads(c.env, '/delete', { method: 'POST', json: { ids: shown, actor: actorLabel(c) } }))) });
});

/** Keep: the reaper never picks these again (until Retry). */
app.post('/keep', async (c) => {
  const ids = parseIds(await body(c));
  if (!ids) return badIds(c);
  return c.json({ success: true, result: await onShown(c, ids, (id) => ({ videoId: id, kept: false }), (shown) => audited(c, itemKeys(shown), 'keep', {}, () => callUploads(c.env, '/keep', { method: 'POST', json: { ids: shown, actor: actorLabel(c) } }))) });
});

/** Retry: restart the item's check (a failed or kept item). */
app.post('/retry', async (c) => {
  const ids = parseIds(await body(c));
  if (!ids) return badIds(c);
  return c.json({ success: true, result: await onShown(c, ids, (id) => ({ videoId: id, started: false, why: 'not a stale upload' }), (shown) => audited(c, itemKeys(shown), 'retry', {}, () => callUploads(c.env, '/retry', { method: 'POST', json: { ids: shown, actor: actorLabel(c) } }))) });
});

/** Automatic deletion: dry-run (records "would delete") or live. */
app.post('/mode', async (c) => {
  const mode = (await body(c)).mode;
  if (mode !== 'dry-run' && mode !== 'live') return c.json({ success: false, code: 'bad_request', error: 'mode must be dry-run or live' }, 400);
  const result = await audited(c, [REAPER_MODE_AUDIT_KEY], 'set_mode', { mode }, () => callUploads(c.env, '/mode', { method: 'POST', json: { mode, actor: actorLabel(c) } }));
  return c.json({ success: true, result });
});

type PurgeStateView = { recent?: { videoId: string }[]; deleteFailed?: { videoId: string }[] } & Record<string, unknown>;

/** The purge's lists name videos: only those the reader's lists show. */
async function shownPurgeState(c: C, state: PurgeStateView | null | undefined): Promise<PurgeStateView | null | undefined> {
  if (!state) return state;
  const shown = <T extends { videoId: string }>(rows: T[] | undefined) => (rows ? withoutHiddenVideos(c.env.REPORTS_DB, c.get('auth')?.roles, rows, (r) => r.videoId) : Promise.resolve(undefined));
  const [recent, deleteFailed] = await Promise.all([shown(state.recent), shown(state.deleteFailed)]);
  return { ...state, ...(recent ? { recent } : {}), ...(deleteFailed ? { deleteFailed } : {}) };
}

/**
 * QA / stage only: the test-library purge (api-videos
 * lib/uploads/testLibraryPurge.ts) removes every Bunny video of this
 * environment that has no record. api-videos refuses it on production.
 */
app.get('/test-library-purge', async (c) => {
  const result = await callUploads<{ state?: PurgeStateView | null; audit?: { videoId: string }[] }>(c.env, '/test-library-purge');
  // Audit rows (one per deleted Bunny video) name videos too: only those the reader's lists show
  const audit = result?.audit ? await withoutHiddenVideos(c.env.REPORTS_DB, c.get('auth')?.roles, result.audit, (r) => r.videoId) : undefined;
  return c.json({ success: true, result: { ...result, state: await shownPurgeState(c, result?.state), ...(audit ? { audit } : {}) } });
});

/** Start (dry run unless dryRun is false; resume continues a stopped / failed run) or stop the purge. */
app.post('/test-library-purge', async (c) => {
  const input = await body(c);
  const action = input.action;
  if (action !== 'start' && action !== 'stop') return c.json({ success: false, code: 'bad_request', error: 'action must be start or stop' }, 400);
  const dryRun = input.dryRun !== false;
  const resume = input.resume === true;
  // Optional tuning (api-videos clamps: min age 10 min-24 h, 1-50 in flight, 10-100 per page)
  const tuning: Record<string, unknown> = Object.fromEntries((['minAgeMinutes', 'concurrency', 'pageSize'] as const).filter((k) => typeof input[k] === 'number').map((k) => [k, input[k]]));
  // Bunny statuses to delete (a stuck-first pass), integers only
  if (Array.isArray(input.statuses) && input.statuses.every((v) => Number.isInteger(v))) tuning.statuses = input.statuses;
  const result = await audited(c, [TEST_LIBRARY_PURGE_AUDIT_KEY], `test_library_purge_${action}`, action === 'start' ? { dryRun, resume, ...tuning } : {}, () =>
    callUploads(c.env, '/test-library-purge', { method: 'POST', json: { action, dryRun, resume, ...tuning, actor: actorLabel(c) } }),
  );
  return c.json({ success: true, result: { ...(result as object), state: await shownPurgeState(c, (result as { state?: PurgeStateView | null })?.state) } });
});

export default app;
