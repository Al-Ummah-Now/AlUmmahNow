/**
 * COST-1: credentials sealed by admin-api and opened here, product pulls on API fixtures
 * (Containers GraphQL, Bunny billing, Resend emails), and the job queue: planning, retry with
 * backoff, flagging on the Errors page with Retry, the DLQ backstop and the no-token path.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sealCostCredential, openCostCredential, cloudflareBillingPeriod, type CostProvider } from '@al-ummah/shared-types';
import { sqliteD1 } from './d1-sqlite';
import { cloudflareToken, storedCredential } from '../src/credentials';
import { accountUsageRows, bunnyDayRow, containerAppDays, countResendEmails, fetchAccountUsage, fetchContainers, priceContainers, resendDayRow, BUNNY_BILLING_URL, RESEND_EMAILS_URL } from '../src/products';
import { GRAPHQL_URL } from '../src/graphql';
import { CF_API } from '../src/discover';
import { backoffSeconds, consumeJobs, handleJob, isCostJob, isCredentialRefusal, jobKey, MAX_ATTEMPTS, refusedKey, plannedJobs, planJobs, runProductJob, type CostJob, type JobsEnv } from '../src/jobs';
import { runJob } from '../src/index';

const fixture = (name: string) => readFileSync(join(process.cwd(), 'test', 'fixtures', name), 'utf8');
const INTERNAL = 'qa-internal-api-key-0123456789';
const ACCOUNT = 'a07e4399d69a72b0953f1c71eee97359';

async function store(db: D1Database, provider: CostProvider, value: string, key = INTERNAL) {
  const s = await sealCostCredential(provider, value, { INTERNAL_API_KEY: key });
  await db
    .prepare('INSERT INTO cost_credentials (provider, ciphertext, iv, key_id, last4, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(provider, s.ciphertext, s.iv, s.key_id, s.last4, 'admin-1', '2026-11-14T00:00:00Z')
    .run();
}

function jobsEnv(extra: Partial<JobsEnv> = {}): JobsEnv & { posted: Record<string, unknown>[] } {
  return {
    COSTS_DB: sqliteD1(),
    INTERNAL_API_KEY: INTERNAL,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    COLLECT_ENVS: 'production,stage,qa',
    ENVIRONMENT: 'qa',
    ERRORS_INGEST_URL: 'https://admin.api.qa.alummahnow.net/internal/errors',
    posted: [],
    ...extra,
  };
}

/** Routes requests to the fixtures; records error-ingest posts. */
function apiFetch(env: { posted: Record<string, unknown>[] }, opts: { bunnyStatus?: number; containersStatus?: number; billingStatus?: number } = {}): typeof fetch & { calls: string[]; bodies: string[] } {
  const calls: string[] = [];
  const bodies: string[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const h = new Headers(init?.headers);
    if (url === `${CF_API}/accounts/${ACCOUNT}/containers/applications`) {
      assert.equal(h.get('Authorization'), 'Bearer cf-admin-token-abcdefghijklmnop');
      return new Response(fixture('containers-apps.json'), { status: opts.containersStatus ?? 200 });
    }
    if (url === GRAPHQL_URL) {
      bodies.push(String(init?.body));
      return new Response(fixture('containers-usage.json'), { status: 200 });
    }
    if (url === `${CF_API}/accounts/${ACCOUNT}/billable/usage`) {
      assert.equal(init?.method, 'POST');
      const { TimePeriod, Metric, Granularity } = JSON.parse(String(init?.body));
      assert.equal(Metric, 'cost');
      assert.equal(Granularity, 'DAILY');
      assert.ok(Date.parse(TimePeriod.To) - Date.parse(TimePeriod.From) <= 31 * 86400_000);
      return new Response(opts.billingStatus && opts.billingStatus !== 200 ? '{"success":false}' : fixture('billable-usage.json'), { status: opts.billingStatus ?? 200 });
    }
    if (url === BUNNY_BILLING_URL) {
      assert.equal(h.get('AccessKey'), 'bunny-account-key-0123456789abcdef');
      return new Response(opts.bunnyStatus && opts.bunnyStatus !== 200 ? '{}' : fixture('bunny-billing.json'), { status: opts.bunnyStatus ?? 200 });
    }
    if (url.startsWith(RESEND_EMAILS_URL)) {
      return new Response(fixture(url.includes('after=e-0004') ? 'resend-emails-page2.json' : 'resend-emails-page1.json'), { status: 200 });
    }
    if (url.includes('/internal/errors')) {
      env.posted.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 202 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch & { calls: string[]; bodies: string[] };
  f.calls = calls;
  f.bodies = bodies;
  return f;
}

const flush = async (env: { posted: unknown[] }, want = 1) => {
  const until = Date.now() + 2000;
  do await new Promise((r) => setTimeout(r, 20));
  while (env.posted.length < want && Date.now() < until);
};

describe('credentials', () => {
  it('opens what admin-api sealed; a rotated master or another provider row reads as unset', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    assert.equal(await storedCredential(env, 'cloudflare'), 'cf-admin-token-abcdefghijklmnop');
    assert.equal(await storedCredential({ ...env, INTERNAL_API_KEY: 'a-different-internal-key-xyz' }, 'cloudflare'), null);
    const sealed = await sealCostCredential('bunny', 'bunny-account-key-0123456789abcdef', { INTERNAL_API_KEY: INTERNAL });
    assert.equal(await openCostCredential({ ...sealed, provider: 'resend' }, { INTERNAL_API_KEY: INTERNAL }), null);
    assert.equal(sealed.last4, 'cdef');
    assert.ok(!sealed.ciphertext.includes('bunny'));
  });

  it('prefers the admin token, falls back to the bound release token, else none', async () => {
    const env = jobsEnv({ CF_ANALYTICS_TOKEN: 'release-token' });
    assert.deepEqual(await cloudflareToken(env), { token: 'release-token', source: 'release' });
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    assert.equal((await cloudflareToken(env)).source, 'admin');
    assert.deepEqual(await cloudflareToken(jobsEnv()), { token: '', source: 'none' });
  });
});

describe('products', () => {
  it('prices our containers per application and env from the billing dataset, egress included, and drops other projects', async () => {
    const env = jobsEnv();
    const f = apiFetch(env);
    const { apps, rows } = await fetchContainers('cf-admin-token-abcdefghijklmnop', ACCOUNT, '2026-11-13', ['production', 'qa'], f);
    // The usage query asks only for our applications (the account is shared)
    const vars = JSON.parse(f.bodies[0]!).variables as { apps: string[] };
    assert.deepEqual(vars.apps.sort(), ['a1b2c3d4-0000-4000-8000-000000000001', 'a1b2c3d4-0000-4000-8000-000000000002']);
    const byApp = Object.fromEntries(apps.map((a) => [a.app, a]));
    assert.deepEqual(Object.keys(byApp).sort(), ['al-ummah-now-media-qa-transcoder', 'al-ummah-now-media-transcoder']);
    const prod = byApp['al-ummah-now-media-transcoder']!;
    assert.equal(prod.env, 'production');
    assert.equal(prod.vcpuS, 1200);
    assert.equal(prod.memoryGibS, 1440);
    assert.equal(prod.diskGbS, 2000);
    // 4 GB sent from Ashburn (North America and Europe), 1 GB from Singapore (everywhere else)
    assert.deepEqual(prod.egressGb, { na_eu: 4, oc_kr_tw: 0, other: 1 });
    // 1200 vCPU-s × 0.00002 + 1440 GiB-s × 0.0000025 + 2000 GB-s × 0.00000007 + 4 GB × 0.025 + 1 GB × 0.04
    assert.equal(prod.cost, 0.16774);
    const byEnv = Object.fromEntries(rows.map((r) => [r.env, r]));
    assert.deepEqual(Object.keys(byEnv).sort(), ['production', 'qa']);
    assert.equal(byEnv.production!.cost, 0.16774);
    assert.equal(byEnv.qa!.cost, 0.019435);
    assert.equal(byEnv.production!.quantity, 1200);
    assert.equal(priceContainers('2026-11-14', []).length, 0);
    assert.equal(containerAppDays('2026-11-14', [], new Map()).length, 0);
  });

  it('a token without Containers Read is a refusal naming the permission, not $0 for the biggest bill line', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-11-14T10:10:00Z');
    const out = await runProductJob({ v: 1, job: 'containers', at: now.toISOString(), day: '2026-11-13' }, env, apiFetch(env, { containersStatus: 403 }), now);
    assert.equal(out.status, 'failed');
    assert.equal(out.permanent, true);
    assert.match(out.detail!, /Containers Read/);
    assert.equal(isCredentialRefusal(out.detail), true);
  });

  it('a 404 on the Containers list fails without retrying instead of returning a silent $0', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-11-14T10:10:00Z');
    const f = apiFetch(env, { containersStatus: 404 });
    const job: CostJob = { v: 1, job: 'containers', at: now.toISOString(), day: '2026-11-13' };
    await assert.rejects(() => fetchContainers('cf-admin-token-abcdefghijklmnop', ACCOUNT, '2026-11-13', ['production'], f), { message: /HTTP 404/ });
    const out = await runProductJob(job, env, f, now);
    assert.equal(out.status, 'failed');
    assert.equal(out.permanent, true);
    assert.match(out.detail!, /404/);
    assert.equal(await handleJob(job, 1, env, undefined, runJob, f), 'ack');
    await flush(env);
    assert.equal(env.posted.length, 1);
  });

  it("reads the whole account's billable usage per day and metric, in the meters' units", async () => {
    const usage = await fetchAccountUsage('cf-admin-token-abcdefghijklmnop', ACCOUNT, '2026-10-14', '2026-11-14', apiFetch(jobsEnv()), new Date('2026-11-13T15:00:00Z'));
    assert.ok(typeof usage === 'object');
    const { rows, bill } = usage;
    assert.equal(bill?.start, '2026-10-21T00:00:00.000Z');
    assert.equal(bill?.end, '2026-11-21T00:00:00.000Z');
    const requests = bill?.lines.find((line) => line.meter === 'workers_requests');
    assert.equal(requests?.used, 150_000);
    assert.equal(requests?.billable, 0);
    assert.equal(requests?.cost, 0);
    const by = Object.fromEntries(rows.map((r) => [r.metricName, r]));
    assert.equal(by['Container vCPU']!.meter, 'containers_vcpu_s');
    assert.equal(by['Container vCPU']!.quantity, 56000);
    // 61 GiB-hours = 219,600 GiB-seconds
    assert.equal(by['Container Memory']!.quantity, 219_600);
    assert.equal(by['Container Egress, North America + Europe']!.meter, 'containers_egress_na_eu_gb');
    assert.equal(by['Regular Twitch Neurons']!.meter, 'workers_ai_neurons');
    // Two records of one metric on one day add up
    assert.equal(by['Workers Standard Requests']!.quantity, 150_000);
    // A line the model does not know is kept, as Cloudflare states it
    assert.equal(by['Stream Minutes Delivered']!.meter, null);
    assert.equal(by['Stream Minutes Delivered']!.unit, 'Minutes');
    assert.equal(accountUsageRows([{ ChargePeriodStart: 'yesterday', ConsumedQuantity: 1, x_BillableMetricName: 'KV Reads' }]).length, 0);
  });

  it('a token without Billing Read skips the account totals and records why; with it the rows are stored', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-11-13T10:10:00Z');
    const job: CostJob = { v: 1, job: 'account', at: now.toISOString(), day: '2026-11-13' };
    const refused = await runProductJob(job, env, apiFetch(env, { billingStatus: 403 }), now);
    assert.equal(refused.status, 'skipped');
    assert.match(refused.detail!, /Billing > Read/);
    const access = await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'account_usage'").first<{ value: string }>();
    assert.equal(JSON.parse(access!.value).access, 'no_billing_read');
    // The endpoint is an alpha, restricted API: an account Cloudflare does not serve it to (404) is skipped too, never flagged
    const unserved = await runProductJob(job, env, apiFetch(env, { billingStatus: 404 }), now);
    assert.equal(unserved.status, 'skipped');
    assert.match(unserved.detail!, /404/);
    assert.equal(JSON.parse((await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'account_usage'").first<{ value: string }>())!.value).access, 'unavailable');
    for (let i = 0; i < 2; i++) assert.equal((await runProductJob(job, env, apiFetch(env), now)).status, 'ok');
    const stored = (await env.COSTS_DB.prepare('SELECT meter, quantity FROM cf_account_usage_daily ORDER BY metric_id').all<{ meter: string | null; quantity: number }>()).results;
    assert.equal(stored.length, 6);
    assert.equal(JSON.parse((await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'account_usage'").first<{ value: string }>())!.value).access, 'ok');
  });

  it('uses account Workers Analytics and the configured cycle when billing is refused', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    await env.COSTS_DB.prepare("INSERT INTO cost_settings (key, value, updated_at) VALUES ('alerts', ?, 'x')")
      .bind(JSON.stringify({ billingCycleStartDay: 23 })).run();
    const now = new Date('2026-12-05T07:10:00Z');
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      if (String(input) !== GRAPHQL_URL) return new Response('{}', { status: 403 });
      const body = JSON.parse(String(init?.body));
      assert.equal(body.variables.s, '2026-11-23T00:00:00.000Z');
      assert.equal(body.variables.e, now.toISOString());
      assert.doesNotMatch(body.query, /scriptName/);
      return Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 8_292_697, cpuTimeUs: 20_000 } }] }] } } });
    }) as typeof fetch;
    await runProductJob({ v: 1, job: 'account', at: now.toISOString(), day: '2026-12-05' }, env, fetchImpl, now);
    const row = await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'account_usage'").first<{ value: string }>();
    const state = JSON.parse(row!.value);
    assert.equal(state.access, 'no_billing_read');
    assert.equal(state.bill.start, '2026-11-23T00:00:00.000Z');
    assert.equal(state.bill.end, '2026-12-23T00:00:00.000Z');
    assert.equal(state.bill.analyticsCycleDay, 23);
    assert.equal(state.bill.lines[0].used, 8_292_697);
    assert.equal(state.bill.lines[0].cost, null);
    assert.equal(state.bill.lines[1].used, 20);
    assert.deepEqual(cloudflareBillingPeriod(new Date('2027-02-28T00:00:00Z'), 31), {
      start: '2027-02-28T00:00:00.000Z', end: '2027-03-31T00:00:00.000Z',
    });
  });

  it("splits Bunny's month-to-date charges into days that add up to Bunny's figure", () => {
    assert.equal(bunnyDayRow('2026-11-14', 18.4321, 15).cost, 3.4321);
    assert.equal(bunnyDayRow('2026-11-14', 10, 12).cost, 0);
  });

  it('counts the day of Resend emails across pages and prices the plan and overage', async () => {
    const env = jobsEnv();
    const f = apiFetch(env);
    const r = await countResendEmails('re_full_access_key_0123456789', '2026-11-13', f, async () => {});
    assert.deepEqual(r, { count: 3, complete: true });
    assert.equal(f.calls.filter((u) => u.startsWith(RESEND_EMAILS_URL)).length, 2);
    // Free plan: $0; Pro: $20 / 30 days, plus 0.9 per 1,000 over 50,000 in the month
    assert.equal(resendDayRow('2026-11-13', 3, 0, 'free').cost, 0);
    assert.equal(resendDayRow('2026-11-13', 2000, 49_000, 'pro').cost, Math.round((20 / 30 + 0.9) * 1e6) / 1e6);
  });
});

describe('jobs', () => {
  it('the hourly cron plans collection, containers, Bunny and the account usage; the daily one the final pass and Resend', () => {
    const at = new Date('2026-11-14T03:30:00Z');
    assert.deepEqual(plannedJobs('hourly', at).map((j) => `${j.job}:${j.day ?? ''}`), ['hourly:', 'containers:2026-11-14', 'bunny:2026-11-14', 'account:2026-11-14', 'ai:2026-11-14']);
    assert.deepEqual(plannedJobs('daily', at).map((j) => `${j.job}:${j.day ?? ''}`), ['daily:', 'containers:2026-11-13', 'bunny:2026-11-13', 'resend:2026-11-13', 'resend:2026-11-14', 'account:2026-11-13', 'ai:2026-11-13', 'plans:2026-11-14']);
    for (const j of plannedJobs('daily', at)) assert.ok(isCostJob(j));
    assert.equal(isCostJob({ v: 1, job: 'rm -rf', at: 'x' }), false);
    assert.equal(isCostJob({ v: 1, job: ['hourly'], at: at.toISOString() }), false);
    assert.equal(isCostJob({ v: 1, job: 'hourly', at: 'sometime' }), false);
    assert.equal(isCostJob({ v: 1, job: 'resend', at: at.toISOString(), day: '2026-02-30' }), false);
  });

  it('crons only enqueue when the queue is bound', async () => {
    const sent: unknown[] = [];
    const env = jobsEnv({ COST_JOBS_QUEUE: { sendBatch: async (m) => void sent.push(...m) } });
    await planJobs('hourly', new Date('2026-11-14T05:10:00Z'), env, undefined, async () => assert.fail('must not run inline'));
    assert.equal(sent.length, 5);
  });

  it('with no keys at all every job is skipped, nothing is flagged', async () => {
    const env = jobsEnv();
    const f = apiFetch(env);
    for (const job of plannedJobs('daily', new Date('2026-11-14T03:30:00Z'))) {
      assert.equal(await handleJob(job, 1, env, undefined, runJob, f), 'ack');
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(env.posted.length, 0);
    const runs = (await env.COSTS_DB.prepare('SELECT job, status FROM cost_job_runs ORDER BY job').all<{ job: string; status: string }>()).results;
    assert.ok(runs.every((r) => r.status === 'skipped' || r.job === 'daily'), JSON.stringify(runs));
    assert.equal(f.calls.filter((u) => !u.includes('/internal/errors')).length, 0);
    const state = await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'collector'").first<{ value: string }>();
    assert.equal(JSON.parse(state!.value).tokenSource, 'none');
  });

  it('stores Bunny and Containers rows with stored keys (idempotent on re-run)', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    await store(env.COSTS_DB, 'bunny', 'bunny-account-key-0123456789abcdef');
    const f = apiFetch(env);
    const now = new Date('2026-11-14T10:10:00Z');
    const job = (kind: CostJob['job'], day: string): CostJob => ({ v: 1, job: kind, at: now.toISOString(), day });
    for (let i = 0; i < 2; i++) {
      assert.equal((await runProductJob(job('containers', '2026-11-13'), env, f, now)).status, 'ok');
      assert.equal((await runProductJob(job('bunny', '2026-11-14'), env, f, now)).status, 'ok');
    }
    const rows = (await env.COSTS_DB.prepare('SELECT day, env, product, cost_usd FROM cost_product_daily ORDER BY product, env').all<{ product: string; env: string; cost_usd: number }>()).results;
    assert.deepEqual(rows.map((r) => `${r.product}:${r.env}:${r.cost_usd}`), ['bunny:account:18.4321', 'containers:production:0.16774', 'containers:qa:0.019435']);
    const apps = (await env.COSTS_DB.prepare('SELECT app, env, vcpu_s, memory_gib_s, disk_gb_s, egress_na_eu_gb, egress_other_gb, cost_usd FROM container_usage_daily ORDER BY app').all<Record<string, number | string>>()).results;
    assert.deepEqual(apps.map((a) => `${a.app}:${a.env}:${a.vcpu_s}:${a.memory_gib_s}:${a.disk_gb_s}:${a.egress_na_eu_gb}:${a.egress_other_gb}:${a.cost_usd}`), [
      'al-ummah-now-media-qa-transcoder:qa:300:360:500:0.5:0:0.019435',
      'al-ummah-now-media-transcoder:production:1200:1440:2000:4:1:0.16774',
    ]);
  });

  it('a retryable failure retries with backoff, the last attempt flags the Errors page with Retry', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'bunny', 'bunny-account-key-0123456789abcdef');
    const f = apiFetch(env, { bunnyStatus: 503 });
    const job: CostJob = { v: 1, job: 'bunny', at: '2026-11-14T10:10:00Z', day: '2026-11-14' };
    assert.equal(await handleJob(job, 1, env, undefined, runJob, f), 'retry');
    assert.equal(backoffSeconds(1), 60);
    assert.equal(backoffSeconds(5), 960);
    assert.equal(await handleJob(job, MAX_ATTEMPTS, env, undefined, runJob, f), 'ack');
    await flush(env);
    const action = (env.posted[0] as { events: { action: Record<string, unknown> }[] }).events[0]!.action;
    assert.equal(action.key, jobKey(job));
    assert.equal(action.key, 'cost-job:bunny:2026-11-14');
    assert.deepEqual(action.retry, { kind: 'builtin', handler: 'cost-job', args: { job: 'bunny', at: job.at, day: '2026-11-14' } });
    assert.equal(action.itemUrl, '/costs');
  });

  it('a rate-limited Containers list skips today\'s hourly pass; yesterday\'s daily pass still fails and retries', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-11-18T22:10:00Z');
    const f = apiFetch(env, { containersStatus: 429 });
    const today = await runProductJob({ v: 1, job: 'containers', at: now.toISOString(), day: '2026-11-18' }, env, f, now);
    assert.equal(today.status, 'skipped');
    const yesterday = await runProductJob({ v: 1, job: 'containers', at: now.toISOString(), day: '2026-11-17' }, env, f, now);
    assert.equal(yesterday.status, 'failed');
    assert.equal(yesterday.permanent, false);
  });

  it('the hourly collection is one standing item: every hour updates it, the next good hour resolves it', () => {
    const a: CostJob = { v: 1, job: 'hourly', at: '2026-11-18T21:10:00Z' };
    const b: CostJob = { v: 1, job: 'hourly', at: '2026-11-18T22:10:00Z' };
    assert.equal(jobKey(a), 'cost-job:hourly');
    assert.equal(jobKey(a), jobKey(b));
    assert.equal(jobKey({ v: 1, job: 'containers', at: a.at, day: '2026-11-18' }), 'cost-job:containers:2026-11-18');
  });

  it('a refused key fails for good at once (no pointless retries)', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'bunny', 'bunny-account-key-0123456789abcdef');
    const job: CostJob = { v: 1, job: 'bunny', at: '2026-11-14T10:10:00Z', day: '2026-11-14' };
    assert.equal(await handleJob(job, 1, env, undefined, runJob, apiFetch(env, { bunnyStatus: 401 })), 'ack');
    await flush(env);
    assert.equal(env.posted.length, 1);
  });

  // #2203: stage's dead token gave 378 hourly failures (6 tries an hour) and one Containers item per day
  it('a Containers token Cloudflare refuses on two days gives one standing item, no retries', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const f = apiFetch(env, { containersStatus: 401 });
    for (const day of ['2026-11-29', '2026-11-30']) {
      const job: CostJob = { v: 1, job: 'containers', at: `${day}T03:30:00Z`, day };
      assert.equal(await handleJob(job, 1, env, undefined, runJob, f), 'ack');
    }
    await flush(env, 2);
    const keys = env.posted.map((p) => (p as { events: { action: { key: string } }[] }).events[0]!.action.key);
    assert.deepEqual(keys, ['cost-job:containers:refused', 'cost-job:containers:refused']);
    assert.equal(new Set(keys).size, 1, 'one item, updated, not one per day');
  });

  it('the hourly collection refused with 401 is flagged at once, not retried six times; a good hour resolves it', async () => {
    const env = jobsEnv();
    const f = apiFetch(env);
    const job: CostJob = { v: 1, job: 'hourly', at: '2026-12-01T11:10:00Z' };
    const refused = async () => ({ status: 'failed' as const, detail: 'hourly collection failed: Cloudflare GraphQL answered HTTP 401' });
    assert.equal(await handleJob(job, 1, env, undefined, refused, f), 'ack');
    await flush(env);
    assert.equal((env.posted[0] as { events: { action: { key: string } }[] }).events[0]!.action.key, refusedKey(job));
    // A 5xx or 429 is still retried
    const busy = async () => ({ status: 'failed' as const, detail: 'hourly collection failed: Cloudflare GraphQL answered HTTP 429' });
    assert.equal(await handleJob(job, 1, env, undefined, busy, f), 'retry');
    // The next good hour closes the refused item too
    env.posted.length = 0;
    assert.equal(await handleJob({ ...job, at: '2026-12-01T12:10:00Z' }, 1, env, undefined, async () => ({ status: 'ok' as const, rows: 1 }), f), 'ack');
    await flush(env, 2);
    const resolved = env.posted.map((p) => JSON.stringify(p));
    assert.ok(resolved.some((e) => e.includes('cost-job:hourly:refused')), resolved.join('\n'));
  });

  it('tells a refusal from a passing failure', () => {
    assert.equal(isCredentialRefusal('hourly collection failed: Cloudflare GraphQL answered HTTP 401'), true);
    assert.equal(isCredentialRefusal('containers for 2026-11-26: Containers list answered HTTP 403'), true);
    assert.equal(isCredentialRefusal('Bunny refused the key (HTTP 401)'), true);
    assert.equal(isCredentialRefusal('Cloudflare GraphQL answered HTTP 429'), false);
    assert.equal(isCredentialRefusal('Cloudflare GraphQL answered HTTP 500'), false);
    assert.equal(isCredentialRefusal('GET /d1/database answered HTTP 4013 on page 1'), false);
  });

  it('the consumer retries or acks per message; the DLQ flags and drops malformed bodies', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'bunny', 'bunny-account-key-0123456789abcdef');
    const seen: string[] = [];
    const msg = (body: unknown, attempts = 1) => ({ id: String(seen.length), body, attempts, ack: () => seen.push('ack'), retry: (o?: { delaySeconds?: number }) => seen.push(`retry:${o?.delaySeconds}`) });
    const job: CostJob = { v: 1, job: 'bunny', at: '2026-11-14T10:10:00Z', day: '2026-11-14' };
    await consumeJobs({ queue: 'al-ummah-cost-jobs-qa', messages: [msg(job), msg({ nope: true })] }, env, undefined, runJob, apiFetch(env, { bunnyStatus: 500 }));
    assert.deepEqual(seen, ['retry:60', 'ack']);
    seen.length = 0;
    await consumeJobs({ queue: 'al-ummah-cost-jobs-dlq-qa', messages: [msg(job, 1)] }, env, undefined, runJob, apiFetch(env));
    assert.deepEqual(seen, ['ack']);
    await flush(env);
    assert.match(String((env.posted[0] as { events: { message: string }[] }).events[0]!.message), /dead-lettered/);
  });
});

describe('containers backfill', () => {
  it('fetches the month’s earlier days that have a containers cost but no per-app rows, once', async () => {
    const env = jobsEnv();
    await store(env.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    // Collected before container_usage_daily: env totals only
    for (const day of ['2026-11-11', '2026-11-12']) {
      await env.COSTS_DB.prepare("INSERT INTO cost_product_daily (day, env, product, quantity, unit, cost_usd, source, updated_at) VALUES (?, 'production', 'containers', 1, 'vCPU-s', 0.5, 'cloudflare-graphql', 'x')").bind(day).run();
    }
    // The hourly pass for today leaves it to the daily pass
    const hourly = apiFetch(env);
    const today = new Date('2026-11-13T10:10:00Z');
    assert.doesNotMatch((await runProductJob({ v: 1, job: 'containers', at: today.toISOString(), day: '2026-11-13' }, env, hourly, today)).detail!, /backfilled/);
    assert.equal(hourly.bodies.length, 1);
    const now = new Date('2026-11-14T03:30:00Z');
    const f = apiFetch(env);
    const out = await runProductJob({ v: 1, job: 'containers', at: now.toISOString(), day: '2026-11-13' }, env, f, now);
    assert.equal(out.status, 'ok');
    assert.match(out.detail!, /backfilled 2 day/);
    // The fixture answers for the 13th only, so the earlier days stay as they were; the next run does not ask again for days now filled
    const days = f.bodies.map((b) => (JSON.parse(b).variables as { s: string }).s.slice(0, 10));
    assert.deepEqual(days, ['2026-11-13', '2026-11-11', '2026-11-12']);
  });
});
