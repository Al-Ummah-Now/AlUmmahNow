/**
 * /api/blur-corrections: corrections of the check for women (docs/features/blur-women.md §Corrections). For reviewers,
 * moderators and admins; api-videos does the work (endpoints/media/blurCorrectionsInternal.ts). Who looked at a clear
 * picture, who decided and who had a check tried again is in the audit log before anything is done. What only a senior
 * reviewer may open in the review queue is closed here too, and in no list or number (lib/review/blurred-files.ts).
 */
import { Hono, type Context } from 'hono';
import { isReviewer } from '@al-ummah/shared-types';
import { callVideosInternal, ProcessingApiError, type ProcessingClientEnv } from '../lib/processing/videosProcessing';
import { logger } from '../lib/logger';
import { resolveNames } from '../lib/audit/names';
import { closedFiles, fileRisk } from '../lib/review/blurred-files';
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

class SeniorOnly extends Error {}

app.onError((error, c) => {
  if (error instanceof SeniorOnly) return apiError(c, 403, 'senior_only', { reason: 'senior_only' });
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

const isFile = (file: { kind?: unknown; subject?: unknown }): file is { kind: string; subject: string } => (file.kind === 'video' || file.kind === 'picture') && typeof file.subject === 'string' && !!file.subject;
const hash = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

type FileRef = { kind: string; subject: string; about: string[] };
const fileOf = (env: ProcessingClientEnv, of: { id: string } | { kind: string; subject: string }) => callVideosInternal<FileRef>(env, `${INTERNAL_PATH}/about`, { query: of });
const rolesOf = (c: Context) => (c.get('auth') as AuthContext | undefined)?.roles ?? [];
/** The file of a case, or the one that is named, if this reviewer may open it. Otherwise nothing is read of it, and nothing done. */
async function opened(c: C, of: Parameters<typeof fileOf>[1]): Promise<FileRef> {
  const file = await fileOf(c.env, of);
  if ((await fileRisk(c.env.REPORTS_DB, rolesOf(c), file.about)).closed) throw new SeniorOnly();
  return file;
}
/** A list or the numbers, without what is closed to this reviewer. */
const readWithout = async (c: C, path: string, query?: Record<string, string | undefined>) =>
  c.json({ success: true, result: await callVideosInternal(c.env, `${INTERNAL_PATH}${path}`, { method: 'POST', query, json: { without: await closedFiles(c.env.REPORTS_DB, rolesOf(c)) } }) });

/**
 * Step-up `when` for POST /:id/look: a minor is flagged in a review of the file, as for a reveal in the review queue
 * (revealNeedsStepUp). Who may not open it gets the handler's 403, and what can't be read asks for the sign-in.
 */
export async function lookNeedsStepUp(c: Context): Promise<boolean> {
  const id = c.req.param('id') ?? '';
  const env = c.env as AdminBindings & ProcessingClientEnv;
  if (!ID.test(id) || !isReviewer(rolesOf(c))) return false;
  try {
    const { closed, minor } = await fileRisk(env.REPORTS_DB, rolesOf(c), (await fileOf(env, { id })).about);
    return minor && !closed;
  } catch (error) {
    if (error instanceof ProcessingApiError && error.status === 404) return false;
    logger.warn('[BlurCorrections] Step-up check could not read the reviews', { id, error: error instanceof Error ? error.message : String(error) });
    return true;
  }
}

/**
 * The audit row comes first, so nothing is done that it does not tell, and it names the video, or a picture by its hash, as the
 * case is gone when those are erased. A refusal takes the row away again. Where the answer is unknown it stays, marked.
 */
async function audited<T>(c: C, what: 'look' | 'decision' | 'undo', action: string, json: object, detail: object = {}): Promise<T> {
  const id = c.req.param('id')!;
  const file = await opened(c, { id });
  return auditedFor(c, file, { type: 'blur_correction', id }, `${INTERNAL_PATH}/${id}/${what}`, action, json, detail);
}
async function auditedFor<T>(c: C, { kind, subject }: { kind: string; subject: string }, target: { type: string; id?: string }, path: string, action: string, json: object, detail: object = {}, did: (answer: T) => boolean = () => true): Promise<T> {
  const pictureHash = kind === 'video' ? undefined : await hash(subject);
  const metadata = { kind, ...(pictureHash ? { pictureHash } : { videoId: subject }), ...detail };
  const row = crypto.randomUUID();
  const db = c.env.REPORTS_DB;
  await db.prepare('INSERT INTO admin_audit_log (id, actor_id, actor_email, action, target_type, target_id, metadata, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(row, actorOf(c), null, action, target.type, target.id ?? pictureHash ?? subject, JSON.stringify(metadata), new Date().toISOString(), auditOriginJson())
    .run();
  try {
    const answer = await callVideosInternal<T>(c.env, path, { method: 'POST', json: { ...json, actorId: actorOf(c) } });
    if (!did(answer)) await db.prepare('DELETE FROM admin_audit_log WHERE id = ?').bind(row).run().catch((after) => logger.error('[BlurCorrections] Could not correct the audit row', { error: String(after) }));
    return answer;
  } catch (error) {
    const refused = error instanceof ProcessingApiError && error.status >= 400 && error.status < 500;
    await (refused ? db.prepare('DELETE FROM admin_audit_log WHERE id = ?').bind(row) : db.prepare('UPDATE admin_audit_log SET metadata = ? WHERE id = ?').bind(JSON.stringify({ ...metadata, unconfirmed: true }), row))
      .run()
      .catch((after) => logger.error('[BlurCorrections] Could not correct the audit row', { error: String(after) }));
    throw error;
  }
}

app.get('/', (c) => readWithout(c, '/list', { status: c.req.query('status'), cursor: c.req.query('cursor'), limit: c.req.query('limit') }));
app.post('/', async (c) => {
  const body = await bodyOf(c);
  if (!isFile(body)) return apiError(c, 400, 'invalid_request');
  const { kind, subject } = body;
  await opened(c, { kind, subject });
  return c.json({ success: true, result: await callVideosInternal(c.env, INTERNAL_PATH, { method: 'POST', json: { kind, subject, actorId: actorOf(c) } }) });
});
app.get('/overview', (c) => readWithout(c, '/overview'));
app.get('/files', (c) => readWithout(c, '/files', { list: c.req.query('list'), limit: c.req.query('limit'), cursor: c.req.query('cursor') }));
app.post('/again', async (c) => {
  const body = await bodyOf(c);
  if (!isFile(body)) return apiError(c, 400, 'invalid_request');
  const { kind, subject } = body;
  return c.json({ success: true, result: await auditedFor<{ now: string }>(c, await opened(c, { kind, subject }), { type: kind }, `${INTERNAL_PATH}/again`, 'blur_check_again', { kind, subject }, {}, ({ now }) => now === 'waiting') });
});
app.get('/:id', async (c) => {
  const id = c.req.param('id');
  if (!ID.test(id)) return apiError(c, 400, 'invalid_request');
  await opened(c, { id });
  const one = await callVideosInternal<{ log?: { actorId: string }[] }>(c.env, `${INTERNAL_PATH}/${id}`);
  // With their names, as a reviewer may not ask /api/names; never with an e-mail address
  const { users } = await resolveNames(c.env as never, { users: [...new Set(one.log?.map((l) => l.actorId))], items: [] });
  return c.json({ success: true, result: { ...one, ...(one.log ? { log: one.log.map((l) => ({ ...l, actorName: users[l.actorId]?.name || users[l.actorId]?.userName || null })) } : {}) } });
});
app.post('/:id/look', async (c) => c.json({ success: true, result: await audited(c, 'look', 'blur_correction_looked', {}) }));
app.post('/:id/decision', async (c) => {
  const { decision, version, people } = await bodyOf(c);
  return c.json({ success: true, result: await audited(c, 'decision', 'blur_correction_decided', { decision, version, people }, { decision }) });
});
app.post('/:id/undo', async (c) => {
  const { version } = await bodyOf(c);
  return c.json({ success: true, result: await audited(c, 'undo', 'blur_correction_undone', { version }) });
});

export default app;
