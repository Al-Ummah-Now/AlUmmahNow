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
 */
import { Hono, type Context } from 'hono';
import type { JobDetail, JobHead, JobScope } from '@al-ummah/shared-types';
import type { AdminBindings, AuthContext } from '../base/types';
import { writeAudit } from '../lib/content/audit';
import { errorsLink, itemLink, sourceLink } from '../lib/jobs-dashboard/links';
import { boundSources } from '../lib/jobs-dashboard/project';
import { BadJobsQuery, exportJob, parseJobsQuery, readAttemptLog, readAttempts, readHead, readList, readSummary, startsComplete, validZone, withNames } from '../lib/jobs-dashboard/read';
import { logger } from '../lib/logger';
import { hasPermission, normalizeRoles } from '../lib/roles';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();
const rolesOf = (c: C) => normalizeRoles(c.get('auth')?.roles);
const actorOf = (c: C) => c.get('auth')?.userId ?? 'unknown';
const scopesOf = (c: C): JobScope[] => (rolesOf(c).includes('super_admin') ? ['admin', 'super'] : ['admin']);
const ok = (c: C, result: unknown) => c.json({ success: true, result }, 200, { 'Cache-Control': 'private, no-store' });
const gone = (c: C) => c.json({ success: false, code: 'not_found', error: 'This job does not exist, or its 30 days are over' }, 404);

app.use('*', async (c, next) => {
  if (!hasPermission(rolesOf(c), 'ops:read')) return c.json({ success: false, code: 'forbidden', error: 'The ops:read permission is required' }, 403);
  return next();
});

app.onError((error, c) => {
  if (error instanceof BadJobsQuery) return c.json({ success: false, code: 'bad_request', error: error.message }, 400);
  if (/no such table/i.test(String((error as Error)?.message))) return c.json({ success: false, code: 'not_ready', error: 'The jobs dashboard is not set up here yet' }, 503);
  logger.error('[Jobs] Request failed', { path: c.req.path, error });
  return c.json({ success: false, code: 'internal_error', error: 'Internal error' }, 500);
});

app.get('/summary', async (c) => {
  const zone = validZone(c.req.query('zone') ?? 'UTC');
  if (!zone) throw new BadJobsQuery('zone is not a time zone');
  return ok(c, await readSummary(c.env.REPORTS_DB, scopesOf(c), zone, boundSources(c.env)));
});

app.get('/', async (c) => ok(c, await readList(c.env.REPORTS_DB, c.env.SEARCH_DB, scopesOf(c), parseJobsQuery(c.req.query()))));

const head = (c: C): Promise<JobHead | null> => readHead(c.env.REPORTS_DB, scopesOf(c), c.req.param('id') ?? '');

async function detail(c: C, h: JobHead): Promise<JobDetail> {
  const db = c.env.REPORTS_DB;
  const [current, complete, errors, [job]] = await Promise.all([
    readAttemptLog(db, h.id, h.attempt_seq),
    startsComplete(db, h.id),
    errorsLink(db, c.env.ENVIRONMENT || 'development', h),
    withNames(c.env.SEARCH_DB, [h]),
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
    actions: { retry: { allowed: false, why: 'actions_off' }, cancel: { allowed: false, why: 'actions_off' } },
    command: null,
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
  const file = await exportJob(c.env.REPORTS_DB, c.env.SEARCH_DB, h);
  // Recorded before it leaves: an export nobody can trace does not happen
  await writeAudit(c.env.REPORTS_DB, { kind: 'job', id: h.id, action: 'export', actorId: actorOf(c), details: { pipeline: h.pipeline, kind: h.kind, attempts: file.attempts.length } });
  return ok(c, file);
});

export default app;
