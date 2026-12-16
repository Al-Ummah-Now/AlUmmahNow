import { Hono } from 'hono';
import { z } from 'zod';
import type { AdminBindings, AuthContext } from '../base/types';
import { apiError } from '../lib/api-error';
import { backoffSeconds } from '../lib/contact-mail-queue';
import { requestReleaseScan } from '../lib/release-notes-index';
import { bilingual, highlights, releaseRepos, releaseTag } from '../lib/release-notes-source';
import { auditOriginJson } from '../lib/request-origin';
import { hasModeratorRole, hasPermission } from '../lib/roles';

type Env = { Bindings: AdminBindings; Variables: { auth?: AuthContext } };
const app = new Hono<Env>();
const editorial = z.object({ summary: bilingual, highlights });
const key = z.object({ repo: z.enum(releaseRepos), tag: z.string().regex(releaseTag), product: z.string().min(1).max(100) });
const limit = 25;
const jobProducts: Record<string, string> = {
  AlUmmahNow: 'site-admin',
  AlUmmahNowAndroid: 'android',
  AlUmmahNowApple: 'apple',
  AlUmmahNowDesktop: 'desktop',
  AlUmmahNowTools: 'tools',
};

function failureKind(reason: string | null) {
  if (!reason) return 'unknown';
  const stage = reason.split(' ', 1)[0];
  if (stage === 'validate') return 'invalidNotes';
  if (stage === 'db') return 'unknown';
  if (/HTTP (?:403|429)/i.test(reason)) return 'rateLimit';
  if (stage === 'assets' || stage === 'fetch' || /HTTP|network|fetch|timeout|AbortError|TypeError/i.test(reason)) return 'upstream';
  if (/schema|invalid/i.test(reason)) return 'invalidNotes';
  if (/queue/i.test(reason)) return 'queue';
  return 'unknown';
}

app.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  const roles = c.get('auth')?.roles;
  if (!hasModeratorRole(roles) || (c.req.method !== 'GET' && !hasPermission(roles, 'settings:manage'))) return apiError(c, 403, 'forbidden');
  return next();
});

app.get('/', async (c) => {
  const db = c.env.REPORTS_DB;
  const canManage = hasPermission(c.get('auth')?.roles, 'settings:manage');
  const tab = c.req.query('product') ?? 'site';
  const platform = c.req.query('platform')?.slice(0, 40);
  const term = c.req.query('q')?.trim().slice(0, 200) ?? '';
  const tag = c.req.query('tag') ?? '';
  const targetApp = c.req.query('app')?.slice(0, 100) ?? '';
  const targetRepo = c.req.query('repo')?.slice(0, 100) ?? '';
  const offset = Number(c.req.query('offset') ?? '0');
  if (!['site', 'admin', 'devices'].includes(tab) || !Number.isSafeInteger(offset) || offset < 0) return apiError(c, 400, 'bad_request');
  const selection = tab === 'devices' ? "repo <> 'AlUmmahNow'" : "repo = 'AlUmmahNow' AND product = ?";
  const bindings = tab === 'devices' ? [] : [tab];
  const result = await db.prepare(`SELECT repo, tag, product, published_at,
      CASE WHEN status = 'live' AND EXISTS (
        SELECT 1 FROM release_notes newer WHERE newer.repo = release_notes.repo AND newer.product = release_notes.product
          AND newer.published_at > release_notes.published_at AND newer.status = 'live'
      ) THEN 'superseded' ELSE status END AS status, payload, editorial
    FROM release_notes WHERE ${selection}
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(payload, '$.platforms') WHERE value = ?))
      AND (? = '' OR instr(lower(tag || ' ' || repo || ' ' || payload || ' ' || COALESCE(editorial, '')), lower(?)) > 0)
    ORDER BY (tag = ? AND (? = '' OR repo = ?) AND (? = '' OR product = ?)) DESC,
      published_at DESC, repo, tag, product LIMIT ? OFFSET ?`)
    .bind(...bindings, platform ?? null, platform ?? null, term, term, tag, targetRepo, targetRepo, targetApp, targetApp, limit + 1, offset)
    .all<{ repo: string; tag: string; product: string; published_at: string; status: string; payload: string; editorial: string | null }>();
  const rows = result.results ?? [];
  const jobParam = c.req.query('jobsPage');
  const allJobs = Boolean(jobParam);
  const jobsOffset = Number(jobParam ?? 0);
  if (!Number.isSafeInteger(jobsOffset) || jobsOffset < 0) return apiError(c, 400, 'bad_request');
  const targetJob = c.req.query('job')?.slice(0, 160) ?? '';
  const [platforms, jobs, jobCount] = await Promise.all([
    tab === 'devices' ? db.prepare("SELECT DISTINCT p.value AS platform FROM release_notes, json_each(payload, '$.platforms') p ORDER BY p.value").all<{ platform: string }>() : null,
    canManage ? db.prepare(`SELECT j.id, j.repo, j.tag, j.state, j.attempt, j.reason, j.updated_at, j.retry_at,
      (SELECT json_group_array(json(log.entry)) FROM
        (SELECT json_object('state', state, 'attempt', attempt, 'reason', reason, 'createdAt', created_at) AS entry
         FROM release_notes_job_log WHERE job_id = j.id AND attempt = j.attempt
           AND seq >= COALESCE((SELECT MAX(seq) FROM release_notes_job_log WHERE job_id = j.id AND state = 'running'), 0)
         ORDER BY seq DESC LIMIT 12) log) AS logs
      FROM release_notes_jobs j
      WHERE (? OR j.id = ? OR j.id = 'scan' OR j.state <> 'succeeded')
      ORDER BY (j.id = ?) DESC, (j.id = 'scan') DESC, j.updated_at DESC, j.id LIMIT ? OFFSET ?`)
      .bind(Number(allJobs), targetJob, targetJob, allJobs ? 26 : 5, jobsOffset).all<{ repo: string | null; state: string; attempt: number; reason: string | null; updated_at: string; retry_at: string | null; logs: string }>() : null,
    canManage ? db.prepare('SELECT COUNT(*) AS count FROM release_notes_jobs').first<{ count: number }>() : null,
  ]);
  return c.json({ success: true, result: {
    releases: rows.slice(0, limit).map(({ payload, editorial: edit, published_at, ...row }) => ({
      ...JSON.parse(payload), ...row, publishedAt: published_at, ...(edit ? JSON.parse(edit) : {}),
    })),
    next: rows.length > limit ? offset + limit : null,
    platforms: platforms?.results?.map(({ platform }) => platform) ?? [],
    jobCount: jobCount?.count ?? 0,
    nextJobs: allJobs && (jobs?.results?.length ?? 0) > 25 ? jobsOffset + 25 : null,
    jobs: jobs?.results?.slice(0, allJobs ? 25 : 5).map(({ logs, reason, retry_at: retryAt, ...job }) => ({
      ...job,
      product: job.repo ? jobProducts[job.repo] ?? 'devices' : 'scan',
      failureKind: failureKind(reason),
      nextRetryAt: job.state === 'retrying' && job.attempt < 5
        ? retryAt ?? new Date(Date.parse(job.updated_at) + backoffSeconds(job.attempt) * 1000).toISOString()
        : null,
      logs: JSON.parse(logs),
    })) ?? [],
  } });
});

app.post('/check', async (c) => {
  if (!c.env.RELEASE_NOTES_QUEUE) return apiError(c, 503, 'service_unavailable');
  await requestReleaseScan(c.env, true);
  return c.json({ success: true, result: { queued: true } }, 202);
});

app.put('/copy', async (c) => {
  const parsed = key.merge(editorial).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return apiError(c, 400, 'bad_request');
  const { repo, tag, product, summary, highlights } = parsed.data;
  const db = c.env.REPORTS_DB;
  const edit = JSON.stringify({ summary, highlights });
  const [, updated] = await db.batch([
    db.prepare(`INSERT INTO site_settings_log (id, key, old_value, new_value, actor_id, created_at, origin)
      SELECT ?, ?, COALESCE(editorial, json_object('summary', json_extract(payload, '$.summary'), 'highlights', json_extract(payload, '$.highlights'))), ?, ?, ?, ?
      FROM release_notes WHERE repo = ? AND tag = ? AND product = ?`)
      .bind(crypto.randomUUID(), `release-notes:${repo}:${tag}:${product}`, edit, c.get('auth')!.userId, new Date().toISOString(), auditOriginJson(), repo, tag, product),
    db.prepare('UPDATE release_notes SET editorial = ? WHERE repo = ? AND tag = ? AND product = ?').bind(edit, repo, tag, product),
  ]);
  if (!(updated.meta as { changes?: number } | undefined)?.changes) return apiError(c, 404, 'not_found');
  return c.json({ success: true, result: { summary, highlights } });
});

export default app;
