/**
 * /api/help — the admin guide (wiki AUN-ADMIN-HELP "The full admin guide", AH-22).
 *
 * The guide is written only in the wiki; api-videos' help.sync job copies the wiki's published build into
 * this environment's global_settings bucket (help/videos-admin/…). Every admin role reads all of it
 * (owner decision AH-D5: nothing is hidden by role; each page says who can use it).
 *
 *   GET  /copy                  the copy shown: wiki commit, its date, when it was synced, pages; null before
 *                               the first sync (admin-web then shows the help built into it)
 *   GET  /bundle/:locale        that copy's guide in en or ar (ETag = its SHA-256; 304 on If-None-Match)
 *   GET  /pictures/:hash        a picture of the guide (webp, immutable)
 *   GET  /sync                  Help status: the copy, the last scheduled check, recent sync runs; canSync
 *   POST /sync                  "Sync now" (help:sync): queues a help.sync run; audited as content:help:sync
 */
import { Hono, type Context } from 'hono';
import { ADMIN_HELP_LOCALES, adminHelpKeys, type AdminHelpLocale, type AdminJob, type AdminHelpCheckStatus, type AdminHelpPointer } from '@al-ummah/shared-types';
import { apiError } from '../lib/api-error';
import { hasPermission } from '../lib/roles';
import { logger } from '../lib/logger';
import { writeAudit } from '../lib/content/audit';
import { callVideos, VideosError, type VideosClientEnv } from '../lib/content/videosClient';
import type { AdminBindings, AuthContext } from '../base/types';
import { settleAudit } from '../lib/audit/settle';

type Env = { Bindings: AdminBindings & VideosClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const keys = adminHelpKeys('videos-admin');
const HASH = /^[0-9a-f]{16}$/;

/** If-None-Match against an ETag: weak comparison, a list of tags, `*` (as api-videos endpoints/creator/features.ts). */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  return header.split(',').some((tag) => tag.trim() === '*' || bare(tag) === bare(etag));
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';

app.onError((error, c) => {
  if (error instanceof HttpError) return apiError(c, error.status as 400, error.code, { error: error.message });
  if (error instanceof VideosError) {
    logger.warn('[Help] api-videos call failed', { path: c.req.path, status: error.status, code: error.code });
    return apiError(c, (error.status >= 500 ? 502 : error.status) as 400, error.code, { error: error.message });
  }
  logger.error('[Help] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

async function pointer(c: C): Promise<AdminHelpPointer | null> {
  const obj = await c.env.global_settings.get(keys.current);
  if (!obj) return null;
  try {
    return (await obj.json()) as AdminHelpPointer;
  } catch {
    return null;
  }
}

/** What admin-web shows as "Synced … from <sha>" and Help status's summary. */
export function copyView(p: AdminHelpPointer | null) {
  if (!p) return null;
  return { commit: p.commit, commitDate: p.commitDate, syncedAt: p.syncedAt, pages: p.pages, jobId: p.jobId, previous: p.previous, bundles: { en: { sha256: p.bundles.en.sha256, bytes: p.bundles.en.bytes }, ar: { sha256: p.bundles.ar.sha256, bytes: p.bundles.ar.bytes } } };
}

app.get('/copy', async (c) => {
  // Changes when a sync switches: always asked again
  c.header('cache-control', 'private, no-cache');
  return c.json({ success: true, result: copyView(await pointer(c)) });
});

app.get('/bundle/:locale', async (c) => {
  const locale = c.req.param('locale') as AdminHelpLocale;
  if (!(ADMIN_HELP_LOCALES as readonly string[]).includes(locale)) throw new HttpError(400, 'invalid_locale', 'Unknown language');
  const p = await pointer(c);
  if (!p) throw new HttpError(404, 'not_synced', 'The admin guide has not been synced from the wiki yet');
  const etag = `"${p.bundles[locale].sha256}"`;
  const headers = { etag, 'cache-control': 'private, no-cache', 'content-type': 'application/json; charset=utf-8', 'x-help-commit': p.commit };
  if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304, headers);
  const obj = await c.env.global_settings.get(p.bundles[locale].key);
  if (!obj) {
    logger.error('[Help] The current copy names a bundle that is missing', { key: p.bundles[locale].key });
    throw new HttpError(503, 'bundle_missing', 'The admin guide copy is incomplete; Sync now on Help status repairs it');
  }
  return c.body(obj.body, 200, headers);
});

app.get('/pictures/:hash', async (c) => {
  const hash = c.req.param('hash').replace(/\.webp$/, '');
  if (!HASH.test(hash)) throw new HttpError(400, 'invalid_picture', 'Unknown picture');
  const obj = await c.env.global_settings.get(keys.picture(hash));
  if (!obj) throw new HttpError(404, 'not_found', 'No such picture');
  // Only WebP is stored (the sync checks each file's bytes); nosniff keeps a browser from reading it as anything else
  return c.body(obj.body, 200, { 'content-type': 'image/webp', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable', etag: `"${hash}"` });
});

app.get('/sync', async (c) => {
  // Live progress: never kept by a cache
  c.header('cache-control', 'private, no-store');
  const status = await callVideos<{ current: AdminHelpPointer | null; check: AdminHelpCheckStatus | null; jobs: AdminJob[]; needsActionKey: string }>(c.env, '/status', { base: '/internal/help' });
  return c.json({ success: true, result: { copy: copyView(status.current), check: status.check, jobs: status.jobs, needsActionKey: status.needsActionKey, canSync: hasPermission(c.get('auth')?.roles, 'help:sync') } });
});

app.post('/sync', async (c) => {
  if (!hasPermission(c.get('auth')?.roles, 'help:sync')) {
    logger.warn('[Help] Permission denied', { userId: actorOf(c), path: c.req.path });
    throw new HttpError(403, 'forbidden', 'The help:sync permission is required');
  }
  c.header('cache-control', 'private, no-store');
  const auditId = await writeAudit(c.env.REPORTS_DB, { kind: 'help', id: 'sync', action: 'sync-now', actorId: actorOf(c) });
  try {
    const result = await callVideos<{ job: AdminJob | null; existing: boolean }>(c.env, '/sync', { method: 'POST', base: '/internal/help', json: { actorId: actorOf(c) }, actorId: actorOf(c) });
    return c.json({ success: true, result }, 202);
  } catch (error) {
    await settleAudit(c.env.REPORTS_DB, auditId, error);
    throw error;
  }
});

export default app;
