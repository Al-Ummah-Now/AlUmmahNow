/**
 * GET /api/uploads: every upload that goes on now or ended in the last 14 days (Media pipeline, Uploads;
 * docs/media-delivery/SLOW-UPLOADS.md). Read from api-videos /internal/uploads/list. Needs `videos:uploads`, as
 * Stale uploads does. Videos the reader may not see are left out before a page is cut, and once more here.
 */
import { Hono } from 'hono';
import type { AdminUploadsPage } from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { apiError } from '../lib/api-error';
import { logger } from '../lib/logger';
import { hiddenVideoIds, withoutHiddenVideos } from '../lib/moderation/takedown';
import { hasPermission, normalizeRoles } from '../lib/roles';
import { callUploads, UploadsApiError, type UploadsClientEnv } from '../lib/uploads/videosUploads';
import { pageLimit } from '../middleware/page-limit';

const app = new Hono<{ Bindings: AdminBindings & UploadsClientEnv; Variables: { auth?: AuthContext } }>();

app.onError((error, c) => {
  if (error instanceof UploadsApiError) return apiError(c, error.status as 400, 'videos_error', { error: error.message });
  logger.error('[Uploads] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error', { error: 'Internal error' });
});

app.get('/', async (c) => {
  const roles = c.get('auth')?.roles;
  if (!hasPermission(normalizeRoles(roles), 'videos:uploads')) return apiError(c, 403, 'forbidden', { error: 'The videos:uploads permission is required' });
  const limit = pageLimit(c.req.query('limit'), 25);
  const cursor = c.req.query('cursor') || undefined;
  const hide = await hiddenVideoIds(c.env.REPORTS_DB, roles);
  const page = await callUploads<AdminUploadsPage>(c.env, '/list', hide.length ? { method: 'POST', json: { limit, cursor, hide } } : { query: { limit: String(limit), cursor } });
  return c.json({ success: true, result: { ...page, items: await withoutHiddenVideos(c.env.REPORTS_DB, roles, page.items, (row) => row.videoId) } });
});

export default app;
