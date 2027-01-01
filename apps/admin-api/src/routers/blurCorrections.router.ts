/**
 * /api/blur-corrections: corrections of the check for women (docs/features/blur-women.md §Corrections). For reviewers,
 * moderators and admins; api-videos does the work (endpoints/media/blurCorrectionsInternal.ts). Who looked at a clear
 * picture and who decided is in the audit log before the answer is given.
 */
import { Hono, type Context } from 'hono';
import { isReviewer } from '@al-ummah/shared-types';
import { callVideosInternal, ProcessingApiError, type ProcessingClientEnv } from '../lib/processing/videosProcessing';
import { logger } from '../lib/logger';
import { apiError } from '../lib/api-error';
import type { AdminBindings, AuthContext } from '../base/types';
import { auditOriginJson } from '../lib/request-origin';

type Env = { Bindings: AdminBindings & ProcessingClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;
const INTERNAL_PATH = '/internal/blur-corrections';
const ID = /^[\w-]{1,64}$/;
const CODES: Record<number, string> = { 400: 'invalid_request', 403: 'forbidden', 404: 'not_found', 409: 'conflict' };

const app = new Hono<Env>();
const actorOf = (c: C) => c.get('auth')!.userId;
const bodyOf = async (c: C) => ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

app.onError((error, c) => {
  if (error instanceof ProcessingApiError && CODES[error.status]) return apiError(c, error.status as 400, CODES[error.status]!, error.reason ? { reason: error.reason } : undefined);
  logger.error('[BlurCorrections] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return apiError(c, 500, 'internal_error');
});
app.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (!auth?.userId || !isReviewer(auth.roles ?? [])) return apiError(c, 403, 'forbidden');
  await next();
  c.header('cache-control', 'no-store');
  return undefined;
});
app.use('/:id/*', async (c, next) => (ID.test(c.req.param('id')) ? next() : apiError(c, 400, 'invalid_request')));

async function audit(c: C, action: string, id: string, metadata: object = {}): Promise<void> {
  await c.env.REPORTS_DB.prepare('INSERT INTO admin_audit_log (id, actor_id, actor_email, action, target_type, target_id, metadata, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), actorOf(c), null, action, 'blur_correction', id, JSON.stringify(metadata), new Date().toISOString(), auditOriginJson())
    .run();
}

app.get('/', async (c) => c.json({ success: true, result: await callVideosInternal(c.env, INTERNAL_PATH, { query: { status: c.req.query('status'), cursor: c.req.query('cursor') } }) }));
app.post('/', async (c) => {
  const { kind, subject } = await bodyOf(c);
  return c.json({ success: true, result: await callVideosInternal(c.env, INTERNAL_PATH, { method: 'POST', json: { kind, subject, actorId: actorOf(c) } }) });
});
app.get('/:id', async (c) => {
  const id = c.req.param('id');
  return ID.test(id) ? c.json({ success: true, result: await callVideosInternal(c.env, `${INTERNAL_PATH}/${id}`) }) : apiError(c, 400, 'invalid_request');
});
app.post('/:id/look', async (c) => {
  const id = c.req.param('id');
  const result = await callVideosInternal(c.env, `${INTERNAL_PATH}/${id}/look`, { method: 'POST', json: { actorId: actorOf(c) } });
  await audit(c, 'blur_correction_looked', id);
  return c.json({ success: true, result });
});
app.post('/:id/decision', async (c) => {
  const id = c.req.param('id');
  const { decision, version, people } = await bodyOf(c);
  const result = await callVideosInternal(c.env, `${INTERNAL_PATH}/${id}/decision`, { method: 'POST', json: { decision, version, people, actorId: actorOf(c) } });
  await audit(c, 'blur_correction_decided', id, { decision });
  return c.json({ success: true, result });
});
app.post('/:id/undo', async (c) => {
  const id = c.req.param('id');
  const { version } = await bodyOf(c);
  const result = await callVideosInternal(c.env, `${INTERNAL_PATH}/${id}/undo`, { method: 'POST', json: { version, actorId: actorOf(c) } });
  await audit(c, 'blur_correction_undone', id);
  return c.json({ success: true, result });
});

export default app;
