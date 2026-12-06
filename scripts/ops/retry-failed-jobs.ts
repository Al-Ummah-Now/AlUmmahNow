/**
 * Retry every failed admin job of one kind on QA or stage, through the app's own "Retry all failed" path
 * (admin-api POST /api/content/jobs/retry-failed, the Jobs page's button): no D1 row is edited here.
 * Signs in as the env's seeded super admin with the same headless OAuth flow the admin-web E2E suite uses.
 *
 *   tsx scripts/ops/retry-failed-jobs.ts --env stage --kind user.erase-media            # count only
 *   tsx scripts/ops/retry-failed-jobs.ts --env stage --kind user.erase-media --apply    # retry and follow
 *   ... --apply --batch 10 --gap 120     # at most 10 at a time, each through the job's own Retry, 120 s between batches
 *
 * Env: SEED_PASSWORD (the env's seed password; never printed). Run from .github/workflows/admin-jobs-retry.yml.
 * Production is refused: its admins sign in with their own accounts and use the Jobs page.
 */
import { parseArgs } from 'node:util';

type Env = 'qa' | 'stage';
const HOSTS: Record<Env, { auth: string; adminWeb: string; adminApi: string; clientId: string; superadmin: string }> = {
  qa: {
    auth: 'https://auth.qa.alummahnow.net',
    adminWeb: 'https://admin.qa.alummahnow.net',
    adminApi: 'https://admin.api.qa.alummahnow.net',
    clientId: 'b24e39de-601d-463b-b50d-37a0a94e986b',
    superadmin: 'qa-superadmin@delivered.resend.dev',
  },
  stage: {
    auth: 'https://auth.stage.alummahnow.net',
    adminWeb: 'https://admin.stage.alummahnow.net',
    adminApi: 'https://admin.api.stage.alummahnow.net',
    clientId: 'a24e39de-601d-463b-b50d-37a0a94e986b',
    superadmin: 'qa-superadmin@e2e.alummahnow.net',
  },
};

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    kind: { type: 'string' },
    apply: { type: 'boolean', default: false },
    'request-id': { type: 'string' },
    batch: { type: 'string' },
    gap: { type: 'string' },
  },
});
const env = values.env as Env;
if (!(env in HOSTS)) throw new Error(`--env must be qa or stage (got ${values.env ?? 'nothing'})`);
const kind = values.kind ?? '';
if (!/^[a-z0-9.-]+$/.test(kind)) throw new Error('--kind is required (an admin job kind, e.g. user.erase-media)');
// Batches: for work that spends a shared budget (the zone's cache purge rate limit), so the jobs do not all run at once
const batch = values.batch ? Number(values.batch) : 0;
if (values.batch && !(Number.isInteger(batch) && batch >= 1 && batch <= 10)) throw new Error('--batch must be 1 to 10');
const gap = values.gap ? Number(values.gap) : 120;
if (!(Number.isInteger(gap) && gap >= 0 && gap <= 900)) throw new Error('--gap must be 0 to 900 seconds');
const password = process.env.SEED_PASSWORD;
if (!password) throw new Error('SEED_PASSWORD is not set');
const host = HOSTS[env];

// The E2E helpers read their targets from the environment: point them at this env before they load.
process.env.OPENAUTH_URL = host.auth;
process.env.ADMIN_WEB_URL = host.adminWeb;
process.env.ADMIN_API_URL = host.adminApi;
process.env.ADMIN_OPENAUTH_CLIENT_ID = host.clientId;
delete process.env.E2E_RUN_ID;
delete process.env.E2E_ENV;

async function main(): Promise<void> {
  const { getAccessToken } = await import('../../apps/admin-web/e2e/support/oauth');

  const token = await getAccessToken({ role: 'superadmin', email: host.superadmin, password });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${host.adminApi}/api/content${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
    });
    const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: T; error?: string; code?: string };
    if (!response.ok || body.success === false) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${body.code ?? ''} ${body.error ?? ''}`.trim());
    return body.result as T;
  }

  const failedCount = async () => (await api<{ count: number }>(`/jobs/retry-failed/count?kind=${encodeURIComponent(kind)}`)).count;

  type Job = { id: string; status: string; lastError?: string | null };
  const finished = (status: string) => status === 'succeeded' || status === 'failed' || status === 'cancelled';

  /** `batch` failed jobs at a time, each through its own Retry (POST /jobs/:id/retry), until none is left or a batch frees none. */
  async function inBatches(): Promise<void> {
    const tried = new Set<string>();
    let succeeded = 0;
    for (let round = 1; ; round++) {
      const failed = (await api<{ items: Job[] }>(`/jobs?kind=${encodeURIComponent(kind)}&status=failed&limit=100`)).items ?? [];
      // A job that failed again in this run is tried once more only after every other one had its turn
      const next = [...failed.filter((j) => !tried.has(j.id)), ...failed.filter((j) => tried.has(j.id))].slice(0, batch);
      if (!next.length) break;
      for (const j of next) {
        await api(`/jobs/${encodeURIComponent(j.id)}/retry`, { method: 'POST' });
        tried.add(j.id);
      }
      const deadline = Date.now() + 15 * 60_000;
      let states: Job[] = [];
      for (;;) {
        states = await Promise.all(next.map((j) => api<Job>(`/jobs/${encodeURIComponent(j.id)}`)));
        if (states.every((j) => finished(j.status)) || Date.now() > deadline) break;
        await sleep(15_000);
      }
      const ok = states.filter((j) => j.status === 'succeeded').length;
      succeeded += ok;
      console.log(`batch ${round}: ${next.length} retried, ${ok} succeeded, ${states.filter((j) => j.status === 'failed').length} failed again, ${states.filter((j) => !finished(j.status)).length} still running`);
      for (const j of states.filter((x) => x.status === 'failed')) console.log(`  failed again: ${(j.lastError ?? '').replace(/[0-9a-f]{8,}|[A-Za-z0-9_-]{20,}/g, '<id>').slice(0, 160)}`);
      // Every failed job had a turn and this batch freed none: more batches would not either
      if (!ok && failed.every((j) => tried.has(j.id))) break;
      if (round >= 40) break;
      await sleep(gap * 1000);
    }
    const after = await failedCount();
    console.log(`${env}: ${succeeded} succeeded in batches; ${after} failed ${kind} job(s) left (was ${before})`);
    if (after > 0) {
      console.error(`::error::${after} failed ${kind} job(s) left`);
      process.exitCode = 1;
    }
  }

  const before = await failedCount();
  console.log(`${env}: ${before} failed ${kind} job(s) this super admin may retry`);
  if (!values.apply) {
    console.log('Count only. Pass --apply to retry them.');
    return;
  }
  if (!before) return;

  if (batch) {
    await inBatches();
    return;
  }

  // One request id per workflow run: a re-run of the same attempt finds its own job instead of starting a second
  const requestId = values['request-id'] ?? `ops-${env}-${Date.now()}`;
  const job = await api<{ id: string; status: string }>('/jobs/retry-failed', { method: 'POST', body: JSON.stringify({ requestId, kind }) });
  console.log(`Started ${job.id} (${job.status})`);

  type Progress = { job: { status: string; lastError?: string | null }; queued: number; succeeded: number; failed: number; pending: number };
  const deadline = Date.now() + 40 * 60_000;
  let progress: Progress | null = null;
  for (;;) {
    progress = await api<Progress>(`/jobs/retry-failed/${encodeURIComponent(job.id)}`);
    const { status } = progress.job;
    console.log(`${status}: queued ${progress.queued}, succeeded ${progress.succeeded}, failed ${progress.failed}, pending ${progress.pending}`);
    const done = status === 'failed' || status === 'cancelled' || (status === 'succeeded' && progress.pending === 0);
    if (done || Date.now() > deadline) break;
    await sleep(30_000);
  }

  const after = await failedCount();
  console.log(`${env}: ${after} failed ${kind} job(s) left (was ${before})`);
  if (progress?.job.status !== 'succeeded' || progress.pending > 0 || progress.failed > 0 || after > 0) {
    console.error(`::error::The retry did not finish clean: run ${job.id} ${progress?.job.status}, ${progress?.failed ?? '?'} failed again, ${progress?.pending ?? '?'} pending, ${after} failed left`);
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
