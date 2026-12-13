/**
 * /api/ops/jobs/* — the jobs dashboard (Operations → Jobs, docs/admin/JOBS-DASHBOARD.md). Reads the projection in
 * REPORTS_DB (migration 0068); the sources are never asked. Needs `ops:read`; child safety jobs exist only for
 * super admins, in totals too. Off with the `jobsDashboard` switch (shared-types feature-routes.ts).
 *
 *   GET /summary?zone=                         the tiles and the 16 pipelines; "today" starts at midnight in `zone`
 *   GET /?pipeline&state&channelId&from&to     newest first; also kind, targetKind + targetId, cursor, limit
 *   GET /:id                                   the job, its current attempt's log, what may be done and where it leads
 *   GET /:id/attempts?before=                  the attempts before the current one
 *   GET /:id/attempts/:seq/events?after=       one attempt's log
 *   GET /:id/export                            everything kept about it, as a file; audited
 *   GET|PUT /actions                           which pipelines have Retry and Cancel; PUT: super admins, audited
 *   POST /:id/retry|cancel                     { generation, revision } + Idempotency-Key → 202, run from the queue; audited
 *   POST /retry-failed/preview                 { pipeline, channelId?, from? } → how many, kept for ten minutes
 *   POST /retry-failed                         { previewId } → 202; GET /retry-failed/:id says how it goes; audited
 *
 * Retry and Cancel also need the `jobsDashboardActions` switch, the job's pipeline in /actions, `errors:manage` and
 * what the job's own page asks for (lib/jobs-dashboard/actions.ts).
 */
import { Hono, type Context } from 'hono';
import { isJobPipeline, JOB_PIPELINES, type JobActionBlock, type JobActionName, type JobDetail, type JobHead, type JobPipeline, type JobScope } from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { writeAudit } from '../lib/content/audit';
import { actionBlock, actionStates, commandByKey, commandInsert, commandView, isPending, latestCommand, readActionPipelines, readActionSettings, sendCommands, tooManyCommands, writeActionPipelines } from '../lib/jobs-dashboard/actions';
import { bulkView, previewBulk, readBulk } from '../lib/jobs-dashboard/bulk';
import { errorsLink, itemLink, sourceLink } from '../lib/jobs-dashboard/links';
import { boundSources } from '../lib/jobs-dashboard/project';
import { BadJobsQuery, exportJob, parseJobsQuery, readAttemptLog, readAttempts, readHead, readList, readSummary, startsComplete, validZone, withNames } from '../lib/jobs-dashboard/read';
import { apiError } from '../lib/api-error';
import { logger } from '../lib/logger';
import { hasPermission, normalizeRoles } from '../lib/roles';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const rolesOf = (c: C) => normalizeRoles(c.get('auth')?.roles);
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const scopesOf = (c: C): JobScope[] => (rolesOf(c).includes('super_admin') ? ['admin', 'super'] : ['admin']);
const ok = (c: C, result: unknown) => c.json({ success: true, result }, 200, { 'Cache-Control': 'private, no-store' });
const gone = (c: C) => apiError(c, 404, 'not_found');

app.use('*', async (c, next) => {
  if (!hasPermission(rolesOf(c), 'ops:read')) return apiError(c, 403, 'forbidden');
  return next();
});

app.onError((error, c) => {
  if (error instanceof BadJobsQuery) return apiError(c, 400, 'bad_request', { error: error.message });
  if (/no such table/i.test(String((error as Error)?.message))) return apiError(c, 503, 'jobs_not_ready');
  logger.error('[Jobs] Request failed', { path: c.req.path, error });
  return apiError(c, 500, 'internal_error');
});

app.get('/summary', async (c) => {
  const zone = validZone(c.req.query('zone') ?? 'UTC');
  if (!zone) throw new BadJobsQuery('zone is not a time zone');
  return ok(c, await readSummary(c.env.REPORTS_DB, scopesOf(c), zone, boundSources(c.env)));
});

app.get('/', async (c) => ok(c, await readList(c.env.REPORTS_DB, c.env.SEARCH_DB, scopesOf(c), parseJobsQuery(c.req.query()))));

const problem = (c: C, status: 400 | 403 | 404 | 409 | 422 | 429 | 503, code: string, error: string, more: Record<string, unknown> = {}) => c.json({ success: false, code, error, ...more }, status, status === 429 ? { 'Retry-After': '60' } : {});
const accepted = (c: C, result: unknown) => c.json({ success: true, result }, 202, { 'Cache-Control': 'private, no-store' });
const input = async (c: C): Promise<Record<string, unknown>> => {
  const value: unknown = await c.req.json().catch(() => null);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};
const keyOf = (c: C): string | null => {
  const key = c.req.header('Idempotency-Key') ?? '';
  return /^[A-Za-z0-9_-]{8,100}$/.test(key) ? key : null;
};

app.get('/actions', async (c) => {
  const { on, pipelines } = await readActionSettings(c.env);
  return ok(c, { on, pipelines: [...pipelines], canManage: rolesOf(c).includes('super_admin') });
});
app.put('/actions', async (c) => {
  if (!rolesOf(c).includes('super_admin')) return problem(c, 403, 'forbidden', 'Super admins only');
  const { pipelines } = await input(c);
  if (!Array.isArray(pipelines) || !pipelines.every(isJobPipeline)) throw new BadJobsQuery('pipelines is not a list of pipelines');
  // In the page's order, each once
  await writeActionPipelines(c.env.REPORTS_DB, JOB_PIPELINES.filter((p) => pipelines.includes(p)), actorOf(c));
  return ok(c, { on: (await readActionSettings(c.env)).on, pipelines: await readActionPipelines(c.env.REPORTS_DB), canManage: true });
});

app.post('/retry-failed/preview', async (c) => {
  const body = await input(c);
  if (!isJobPipeline(body.pipeline)) throw new BadJobsQuery('Choose a pipeline');
  if (body.channelId !== undefined && (typeof body.channelId !== 'string' || !body.channelId || body.channelId.length > 200)) throw new BadJobsQuery('channelId is not valid');
  if (body.from !== undefined && !(Number.isSafeInteger(body.from) && (body.from as number) > 0)) throw new BadJobsQuery('from is not valid');
  const settings = await readActionSettings(c.env);
  if (!settings.pipelines.has(body.pipeline)) return refuse(c, 'pipeline_off');
  if (!hasPermission(rolesOf(c), 'errors:manage')) return refuse(c, 'permission');
  return ok(c, await previewBulk(c.env.REPORTS_DB, { pipeline: body.pipeline as JobPipeline, channelId: body.channelId as string | undefined, from: body.from as number | undefined }, actorOf(c), rolesOf(c), settings));
});
app.post('/retry-failed', async (c) => {
  const { previewId } = await input(c);
  const db = c.env.REPORTS_DB;
  const bulk = typeof previewId === 'string' ? await readBulk(db, previewId) : null;
  // Only who saw the count may confirm it
  if (!bulk || bulk.actor_id !== actorOf(c)) return problem(c, 404, 'not_found', 'Count the failed jobs first');
  const view = await bulkView(db, bulk);
  if (view.state === 'expired') return problem(c, 409, 'expired', 'This count is more than ten minutes old');
  // Asked for twice: the same run
  if (view.state !== 'preview') return accepted(c, view);
  const settings = await readActionSettings(c.env);
  if (!settings.pipelines.has(bulk.pipeline)) return refuse(c, 'pipeline_off');
  if (!c.env.JOBS_QUEUE) return problem(c, 503, 'not_ready', 'The jobs queue is not set up here');
  if (!bulk.total) return problem(c, 409, 'nothing_to_retry', 'No failed job here can be retried');
  const claimed = await db.prepare("UPDATE job_bulk SET state = 'queued', updated_ms = ? WHERE id = ? AND state = 'preview'").bind(Date.now(), bulk.id).run();
  if ((claimed.meta as { changes?: number }).changes) {
    await writeAudit(db, { kind: 'job', id: `pipeline:${bulk.pipeline}`, action: 'retry-failed', actorId: actorOf(c), details: { bulkId: bulk.id, count: bulk.total, ...(bulk.channel_id ? { channelId: bulk.channel_id } : {}) } });
    await c.env.JOBS_QUEUE.send({ v: 1, type: 'bulk', id: bulk.id }, { contentType: 'json' }).catch((error: unknown) => logger.warn('[Jobs] Retry all not queued yet; the next tick sends it', { id: bulk.id, error }));
  }
  return accepted(c, await bulkView(db, (await readBulk(db, bulk.id))!));
});
app.get('/retry-failed/:id', async (c) => {
  const bulk = await readBulk(c.env.REPORTS_DB, c.req.param('id'));
  if (!bulk || (bulk.actor_id !== actorOf(c) && !rolesOf(c).includes('super_admin'))) return gone(c);
  return ok(c, await bulkView(c.env.REPORTS_DB, bulk));
});

const REFUSALS: Readonly<Record<JobActionBlock, readonly [403 | 409 | 422, string]>> = {
  permission: [403, 'Your role may not do this'],
  unsupported: [422, 'This job cannot be handled from here'],
  erasure: [422, 'This job always runs to its end'],
  state: [409, 'The job is in another state now'],
  pending: [409, 'Another action is at work on this job'],
  pipeline_off: [409, 'Retry and Cancel are not on for this pipeline'],
  actions_off: [409, 'Retry and Cancel are off'],
};
const refuse = (c: C, why: JobActionBlock) => problem(c, REFUSALS[why][0], why === 'permission' ? 'forbidden' : why, REFUSALS[why][1]);

for (const action of ['retry', 'cancel'] as const satisfies readonly JobActionName[]) {
  app.post(`/:id/${action}`, async (c) => {
    const db = c.env.REPORTS_DB;
    const key = keyOf(c);
    if (!key) throw new BadJobsQuery('An Idempotency-Key header is required');
    const body = await input(c);
    if (!Number.isSafeInteger(body.generation) || !Number.isSafeInteger(body.revision)) throw new BadJobsQuery('generation and revision are required');
    const h = await head(c);
    if (!h) return gone(c);
    const asked = await commandByKey(db, actorOf(c), key);
    if (asked) return asked.job_id === h.id && asked.action === action ? accepted(c, commandView(asked)) : problem(c, 409, 'key_reused', 'This Idempotency-Key was used for something else');
    if (!c.env.JOBS_QUEUE) return problem(c, 503, 'not_ready', 'The jobs queue is not set up here');
    const why = actionBlock(h, action, rolesOf(c), await readActionSettings(c.env), isPending(await latestCommand(db, h.id)));
    if (why) return refuse(c, why);
    // A cancel is about the run, whatever step it is at now; a retry is about the failure that was read
    if (h.generation !== body.generation || (action === 'retry' && h.revision !== body.revision)) return problem(c, 409, 'stale', 'The job has changed since it was read', { generation: h.generation, revision: h.revision });
    if (await tooManyCommands(db, actorOf(c))) return problem(c, 429, 'rate_limited', 'Too many actions at once. Wait a minute');
    const id = crypto.randomUUID();
    // Recorded before it runs: an action nobody can trace does not happen
    await writeAudit(db, { kind: 'job', id: h.id, action, actorId: actorOf(c), details: { commandId: id, pipeline: h.pipeline, kind: h.kind, state: h.state } });
    await commandInsert(db, { id, actorId: actorOf(c), key, jobId: h.id, action, generation: h.generation, roles: rolesOf(c) }, Date.now()).run();
    // Two at once with one key: the first is the command
    const command = (await commandByKey(db, actorOf(c), key))!;
    if (command.id === id) await sendCommands(c.env, [id]);
    return accepted(c, commandView(command));
  });
}

const head = (c: C): Promise<JobHead | null> => readHead(c.env.REPORTS_DB, scopesOf(c), c.req.param('id') ?? '');

async function detail(c: C, h: JobHead): Promise<JobDetail> {
  const db = c.env.REPORTS_DB;
  const [current, complete, errors, [job], settings, command] = await Promise.all([
    readAttemptLog(db, h.id, h.attempt_seq),
    startsComplete(db, h.id),
    errorsLink(db, c.env.ENVIRONMENT || 'development', h),
    withNames(c.env.SEARCH_DB, [h]),
    readActionSettings(c.env),
    latestCommand(db, h.id),
  ]);
  return {
    ...job!,
    asOf: Date.now(),
    generation: h.generation,
    revision: h.revision,
    spendMicros: h.spend,
    current,
    previousAttempts: Math.max(0, h.attempt_seq - 1),
    partial: !complete,
    actions: actionStates(h, rolesOf(c), settings, isPending(command)),
    command: command && command.generation === h.generation ? commandView(command) : null,
    links: { item: itemLink(h), errors, source: sourceLink(h) },
  };
}

app.get('/:id', async (c) => {
  const h = await head(c);
  return h ? ok(c, await detail(c, h)) : gone(c);
});

const whole = (text: string | undefined, what: string): number | undefined => {
  if (text === undefined) return undefined;
  if (!/^\d{1,9}$/.test(text)) throw new BadJobsQuery(`${what} is not valid`);
  return Number(text);
};

app.get('/:id/attempts', async (c) => {
  const before = whole(c.req.query('before'), 'before');
  const h = await head(c);
  return h ? ok(c, await readAttempts(c.env.REPORTS_DB, h, before)) : gone(c);
});

app.get('/:id/attempts/:seq/events', async (c) => {
  const seq = whole(c.req.param('seq'), 'attempt')!;
  const h = await head(c);
  const log = h ? await readAttemptLog(c.env.REPORTS_DB, h.id, seq, c.req.query('after') || undefined) : null;
  return log ? ok(c, log) : gone(c);
});

app.get('/:id/export', async (c) => {
  const h = await head(c);
  if (!h) return gone(c);
  const file = await exportJob(c.env.REPORTS_DB, h);
  // Recorded before it leaves: an export nobody can trace does not happen
  await writeAudit(c.env.REPORTS_DB, { kind: 'job', id: h.id, action: 'export', actorId: actorOf(c), details: { pipeline: h.pipeline, kind: h.kind, attempts: file.attempts.length } });
  return ok(c, file);
});

export default app;
