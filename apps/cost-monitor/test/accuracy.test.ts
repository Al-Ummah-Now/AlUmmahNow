/**
 * COSTS-ACCURACY: Workers AI as Cloudflare measures it, plans from subscriptions, per-day access
 * rows (measured, final, no access with the credential and permission) and the old account's days.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sealCostCredential, type CostProvider } from '@al-ummah/shared-types';
import { sqliteD1 } from './d1-sqlite';
import { AI_QUERY, daysToFinalize, fetchAiUsage, fetchPlans, movedFrom, recordSourceDay } from '../src/accuracy';
import { GRAPHQL_URL } from '../src/graphql';
import { ProductFetchError } from '../src/products';
import { runProductJob, type JobsEnv } from '../src/jobs';
import { runJob } from '../src/index';

const INTERNAL = 'qa-internal-api-key-0123456789';
const CURRENT = 'a07e4399d69a72b0953f1c71eee97359';
const OLD = '0e4b6e7f9faf280c3c9bf95995edc64f';

async function store(db: D1Database, provider: CostProvider, value: string) {
  const s = await sealCostCredential(provider, value, { INTERNAL_API_KEY: INTERNAL });
  await db
    .prepare('INSERT INTO cost_credentials (provider, ciphertext, iv, key_id, last4, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(provider, s.ciphertext, s.iv, s.key_id, s.last4, 'admin', '2026-12-06T00:00:00Z')
    .run();
}

const env = (extra: Partial<JobsEnv> = {}): JobsEnv => ({ COSTS_DB: sqliteD1(), INTERNAL_API_KEY: INTERNAL, CLOUDFLARE_ACCOUNT_ID: CURRENT, COLLECT_ENVS: 'production,stage,qa', ...extra });

const sourceRows = async (db: D1Database, source: string) =>
  ((await db.prepare('SELECT day, account_id, state, credential, reason, permission FROM cost_source_days WHERE source = ? ORDER BY day').bind(source).all()).results ?? []) as {
    day: string;
    account_id: string;
    state: string;
    credential: string | null;
    reason: string | null;
    permission: string | null;
  }[];

/** A GraphQL that answers the Workers AI query for any day with two models; records accounts and tokens asked. */
function aiFetch(answer?: (vars: { a: string; s: string }) => Response): typeof fetch & { asked: { account: string; day: string; token: string }[] } {
  const asked: { account: string; day: string; token: string }[] = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    assert.equal(String(input), GRAPHQL_URL);
    const body = JSON.parse(String(init?.body)) as { query: string; variables: { a: string; s: string } };
    assert.equal(body.query, AI_QUERY);
    const day = body.variables.s.slice(0, 10);
    asked.push({ account: body.variables.a, day, token: String((init?.headers as Record<string, string>).Authorization) });
    if (answer) return answer(body.variables);
    return Response.json({
      data: {
        viewer: {
          accounts: [
            {
              ai: [
                { count: 12, dimensions: { date: day, modelId: '@cf/openai/whisper-large-v3-turbo' }, sum: { totalNeurons: 8000.5 } },
                { count: 3, dimensions: { date: day, modelId: '@cf/google/gemma-4-26b-a4b-it' }, sum: { totalNeurons: 4500 } },
                { count: 1, dimensions: { date: day, modelId: '@cf/google/gemma-4-26b-a4b-it' }, sum: { totalNeurons: 500 } },
              ],
            },
          ],
        },
      },
    });
  }) as typeof fetch & { asked: typeof asked };
  f.asked = asked;
  return f;
}

describe('Workers AI from Cloudflare (aiInferenceAdaptiveGroups)', () => {
  it('sums a day per model', async () => {
    const rows = await fetchAiUsage('tok', CURRENT, '2026-12-05', aiFetch());
    assert.deepEqual(
      rows.sort((a, b) => a.model.localeCompare(b.model)),
      [
        { day: '2026-12-05', model: '@cf/google/gemma-4-26b-a4b-it', neurons: 5000, requests: 4 },
        { day: '2026-12-05', model: '@cf/openai/whisper-large-v3-turbo', neurons: 8000.5, requests: 12 },
      ],
    );
  });

  it('a 403, a "not authorized" error and an empty accounts list are refusals, a 500 is retryable', async () => {
    await assert.rejects(fetchAiUsage('t', CURRENT, '2026-12-05', aiFetch(() => new Response('{}', { status: 403 }))), (e: unknown) => e instanceof ProductFetchError && e.status === 403 && !e.retryable);
    await assert.rejects(
      fetchAiUsage('t', CURRENT, '2026-12-05', aiFetch(() => Response.json({ data: null, errors: [{ message: 'not authorized for that account' }] }))),
      (e: unknown) => e instanceof ProductFetchError && e.refusal,
    );
    await assert.rejects(
      fetchAiUsage('t', CURRENT, '2026-12-05', aiFetch(() => Response.json({ data: { viewer: { accounts: [] } } }))),
      (e: unknown) => e instanceof ProductFetchError && e.refusal && /wrong account/.test(e.message),
    );
    await assert.rejects(fetchAiUsage('t', CURRENT, '2026-12-05', aiFetch(() => new Response('{}', { status: 500 }))), (e: unknown) => e instanceof ProductFetchError && e.retryable);
  });

  it('the job stores the day (re-runs replace it) and records it measured today, final once closed', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-12-06T10:10:00Z');
    assert.equal((await runProductJob({ v: 1, job: 'ai', at: now.toISOString(), day: '2026-12-06' }, e, aiFetch(), now)).status, 'ok');
    assert.equal((await runProductJob({ v: 1, job: 'ai', at: now.toISOString(), day: '2026-12-06' }, e, aiFetch(), now)).status, 'ok');
    const total = await e.COSTS_DB.prepare('SELECT COUNT(*) AS n, SUM(neurons) AS neurons FROM cf_ai_usage_daily WHERE day = ?').bind('2026-12-06').first<{ n: number; neurons: number }>();
    assert.deepEqual({ ...total }, { n: 2, neurons: 13000.5 });
    const later = new Date('2026-12-07T03:30:00Z');
    await runProductJob({ v: 1, job: 'ai', at: later.toISOString(), day: '2026-12-06' }, e, aiFetch(), later);
    assert.deepEqual((await sourceRows(e.COSTS_DB, 'workers_ai')).map((r) => [r.day, r.state, r.credential]), [['2026-12-06', 'final', 'cloudflare']]);
    // A late hourly pass never turns a final day back into "so far"
    await recordSourceDay(e.COSTS_DB, { source: 'workers_ai', accountId: CURRENT, day: '2026-12-06', state: 'measured' }, later);
    assert.equal((await sourceRows(e.COSTS_DB, 'workers_ai'))[0]!.state, 'final');
  });

  it("a refused token is recorded as no access naming the permission, and the job fails for good (flagged)", async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-12-06T10:10:00Z');
    const out = await runProductJob({ v: 1, job: 'ai', at: now.toISOString(), day: '2026-12-06' }, e, aiFetch(() => new Response('{}', { status: 403 })), now);
    assert.equal(out.status, 'failed');
    assert.equal(out.permanent, true);
    assert.deepEqual((await sourceRows(e.COSTS_DB, 'workers_ai')).map((r) => [r.state, r.credential, r.reason, r.permission]), [['no_access', 'cloudflare', 'missing_permission', 'analytics']]);
  });
});

describe('the account move (CF_MOVED_FROM)', () => {
  it('parses the old account and the first day on the new one; anything else is no move', () => {
    assert.deepEqual(movedFrom({ CF_MOVED_FROM: `${OLD}@2026-12-05` }), { accountId: OLD, day: '2026-12-05' });
    assert.equal(movedFrom({ CF_MOVED_FROM: 'nonsense' }), null);
    assert.equal(movedFrom({}), null);
  });

  it("without the old account's token a day before the move is no access to it (skipped, not flagged); with it, the old account is asked", async () => {
    const e = env({ CF_MOVED_FROM: `${OLD}@2026-12-05` });
    await store(e.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-12-06T03:30:00Z');
    const f = aiFetch();
    const out = await runProductJob({ v: 1, job: 'ai', at: now.toISOString(), day: '2026-12-04' }, e, f, now);
    assert.equal(out.status, 'skipped');
    assert.equal(f.asked.length, 0);
    // The day asked for and the month's earlier days before the move: each says which token is missing
    assert.deepEqual(
      (await sourceRows(e.COSTS_DB, 'workers_ai')).map((r) => [r.day, r.account_id, r.state, r.credential, r.reason]),
      ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((d) => [d, OLD, 'no_access', 'cloudflare_old', 'no_token']),
    );

    await store(e.COSTS_DB, 'cloudflare_old', 'cf-old-account-token-abcdefghijkl');
    const g = aiFetch();
    assert.equal((await runProductJob({ v: 1, job: 'ai', at: now.toISOString(), day: '2026-12-05' }, e, g, now)).status, 'ok');
    // Yesterday (the 5th) on the new account, then the month's days before the move on the old one, oldest first
    assert.deepEqual(g.asked.map((a) => [a.day, a.account]), [['2026-12-05', CURRENT], ['2026-12-01', OLD], ['2026-12-02', OLD], ['2026-12-03', OLD], ['2026-12-04', OLD]]);
    assert.ok(g.asked.slice(1).every((a) => a.token === 'Bearer cf-old-account-token-abcdefghijkl'));
    const rows = await sourceRows(e.COSTS_DB, 'workers_ai');
    assert.deepEqual(rows.map((r) => [r.day, r.state, r.credential]), [
      ['2026-12-01', 'final', 'cloudflare_old'],
      ['2026-12-02', 'final', 'cloudflare_old'],
      ['2026-12-03', 'final', 'cloudflare_old'],
      ['2026-12-04', 'final', 'cloudflare_old'],
      ['2026-12-05', 'final', 'cloudflare'],
    ]);
    // Nothing left to read again
    assert.deepEqual(await daysToFinalize(e.COSTS_DB, 'workers_ai', '2026-12-06', '2026-12-05'), []);
  });

  it('containers before the move without the old token: no access recorded, not $0 read from the new account', async () => {
    const e = env({ CF_MOVED_FROM: `${OLD}@2026-12-05` });
    await store(e.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-12-06T03:30:00Z');
    const out = await runProductJob({ v: 1, job: 'containers', at: now.toISOString(), day: '2026-12-03' }, e, (async () => assert.fail('must not call Cloudflare')) as unknown as typeof fetch, now);
    assert.equal(out.status, 'skipped');
    // The month's earlier days before the move are tried all the same (2026-12-09 review): no access to the old account either
    assert.deepEqual((await sourceRows(e.COSTS_DB, 'containers')).map((r) => [r.day, r.account_id, r.state, r.credential]), ['2026-12-01', '2026-12-02', '2026-12-03'].map((d) => [d, OLD, 'no_access', 'cloudflare_old']));
  });
});

describe('plans (subscriptions, Billing Read)', () => {
  const subs = (result: unknown, status = 200) => (async (input: string | URL) => {
    assert.equal(String(input), `https://api.cloudflare.com/client/v4/accounts/${CURRENT}/subscriptions`);
    return status === 200 ? Response.json({ success: true, result }) : new Response('{}', { status });
  }) as typeof fetch;

  it('reads Workers Paid from the active rate plans (ids only)', async () => {
    const now = new Date('2026-12-06T03:30:00Z');
    const d = await fetchPlans('t', CURRENT, subs([{ rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' }, state: 'Paid', price: 5 }, { rate_plan: { id: 'cf_free' }, state: 'Paid' }]), now);
    assert.deepEqual(d, { access: 'ok', at: now.toISOString(), ratePlans: ['cf_free', 'workers_paid'], plans: { workers_paid: true, r2_paid: false } });
    assert.equal((await fetchPlans('t', CURRENT, subs([{ rate_plan: { id: 'cf_free' }, state: 'Paid' }]), now)).plans.workers_paid, false);
  });

  it('a token without Billing Read records that (the admin sets the plan instead), never a failure', async () => {
    const e = env();
    await store(e.COSTS_DB, 'cloudflare', 'cf-admin-token-abcdefghijklmnop');
    const now = new Date('2026-12-06T03:30:00Z');
    const out = await runProductJob({ v: 1, job: 'plans', at: now.toISOString(), day: '2026-12-06' }, e, subs(null, 403), now);
    assert.equal(out.status, 'skipped');
    const row = await e.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'plans_detected'").first<{ value: string }>();
    assert.equal(JSON.parse(row!.value).access, 'no_billing_read');
  });
});

describe('no access is recorded, never a silent zero', () => {
  it('Bunny and Resend without a key, and the hourly collection without any token', async () => {
    const e = env();
    const now = new Date('2026-12-06T10:10:00Z');
    await runProductJob({ v: 1, job: 'bunny', at: now.toISOString(), day: '2026-12-06' }, e, fetch, now);
    await runProductJob({ v: 1, job: 'resend', at: now.toISOString(), day: '2026-12-06' }, e, fetch, now);
    await runJob({ v: 1, job: 'hourly', at: now.toISOString() }, e, undefined, fetch);
    for (const [source, credential] of [['bunny', 'bunny'], ['resend', 'resend'], ['cloudflare_ops', 'cloudflare']] as const) {
      assert.deepEqual((await sourceRows(e.COSTS_DB, source)).map((r) => [r.state, r.credential, r.reason]), [['no_access', credential, 'no_token']], source);
    }
  });
});
