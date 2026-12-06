/**
 * Retry every failed admin job of one kind on QA or stage, through the app's own "Retry all failed" path
 * (admin-api POST /api/content/jobs/retry-failed, the Jobs page's button): no D1 row is edited here.
 * Signs in as the env's seeded super admin with the same headless OAuth flow the admin-web E2E suite uses.
 *
 *   tsx scripts/ops/retry-failed-jobs.ts --env stage --kind user.erase-media            # count only
 *   tsx scripts/ops/retry-failed-jobs.ts --env stage --kind user.erase-media --apply    # retry and follow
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
  options: { env: { type: 'string' }, kind: { type: 'string' }, apply: { type: 'boolean', default: false }, 'request-id': { type: 'string' } },
});
const env = values.env as Env;
if (!(env in HOSTS)) throw new Error(`--env must be qa or stage (got ${values.env ?? 'nothing'})`);
const kind = values.kind ?? '';
if (!/^[a-z0-9.-]+$/.test(kind)) throw new Error('--kind is required (an admin job kind, e.g. user.erase-media)');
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

  const before = await failedCount();
  console.log(`${env}: ${before} failed ${kind} job(s) this super admin may retry`);
  if (!values.apply) {
    console.log('Count only. Pass --apply to retry them.');
    return;
  }
  if (!before) return;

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
