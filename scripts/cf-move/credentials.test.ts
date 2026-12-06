import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { adminStores, auditReport, auditSecrets, moveTargets, probeConfig, storeTurnstile, TURNSTILE_SITEKEY, TURNSTILE_TEST_SECRET, turnstileVerdict, zoneId, type ProbeReply } from './credentials.ts';

const TARGET = 'a07e4399d69a72b0953f1c71eee97359';
const STORE = '985716794e4f441c9fea0474e9601aa1';

function maps(overrides: Partial<Record<'prod' | 'stage' | 'qa', object>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'credentials-test-'));
  mkdirSync(dir, {recursive: true});
  for (const env of ['prod', 'stage', 'qa'] as const) {
    writeFileSync(join(dir, env + '.json'), JSON.stringify({
      version: 1, env, sourceAccount: 'b'.repeat(32), targetAccount: TARGET,
      ids: {['f'.repeat(32)]: STORE, ['k' + env]: 'c'.repeat(31) + env.length}, queues: {}, widgets: {old: 'new-sitekey'},
      ...overrides[env],
    }));
  }
  return dir;
}

test('the store is the one target id every map shares that the target account lists as a store', () => {
  assert.deepEqual(moveTargets([STORE, 'other'], maps()), {account: TARGET, store: STORE, sitekey: 'new-sitekey'});
  assert.throws(() => moveTargets(['other'], maps()), /one Secrets Store/);
  assert.throws(() => moveTargets([STORE], maps({qa: {targetAccount: 'd'.repeat(32)}})), /different target accounts/);
});

test('the committed id maps name the shared store, the new zones and one widget', () => {
  const targets = moveTargets([STORE]);
  assert.equal(targets.store, STORE);
  assert.equal(targets.account, TARGET);
  assert.equal(zoneId('alummahnow.net'), 'c4bb47f0b975e752345d0f3700998e09');
  assert.match(zoneId('alummahnow.org'), /^[a-f0-9]{32}$/);
});

test('the probe binds the account-bound store entries and admin-api override stores of every env, nothing else', () => {
  const config = probeConfig('al-ummah-cf-move-audit-1-1', TARGET, STORE);
  assert.deepEqual(config.secrets_store_secrets.map(s => s.secret_name).sort(),
    ['cloudflare-token-manager', 'media-cdn-api-token', 'sites-saas-token', 'turnstile-secret', 'turnstile-secret-test']);
  assert.ok(config.secrets_store_secrets.every(s => s.store_id === STORE));
  assert.deepEqual(config.d1_databases.map(d => d.binding).sort(),
    ['COSTS_PRODUCTION', 'COSTS_QA', 'COSTS_STAGE', 'REPORTS_PRODUCTION', 'REPORTS_QA', 'REPORTS_STAGE']);
  assert.deepEqual(adminStores().r2.map(b => b.bucket_name).sort(), ['global-settings', 'global-settings-qa', 'global-settings-stage']);
  assert.equal(config.workers_dev, true);
  assert.equal(config.logpush, false);
});

const nonce = 'n'.repeat(64);
const digest = (value: string) => createHmac('sha256', nonce).update(value).digest('hex');
const none = {present: false};
const overrides = {
  production: {'admin: Costs → Connections (Cloudflare)': {present: true}},
  stage: {'admin: Costs → Connections (Cloudflare)': none},
  qa: {'admin: Costs → Connections (Cloudflare)': {present: null, error: 'no table'}},
};

test('the report fails refused checks and a mismatched Turnstile secret, not optional inventory reads', () => {
  const reply: ProbeReply = {
    checks: [
      {secret: 'media-cdn-api-token', check: 'token verify (user)', ok: true, status: 200, codes: []},
      {secret: 'media-cdn-api-token', check: 'cache purge of one nonexistent URL', ok: false, status: 401, codes: [10000]},
      {secret: 'media-cdn-api-token', check: 'zone analytics (alummahnow.net)', ok: false, status: 200, codes: [], refused: true},
      {secret: 'media-cdn-api-token', check: 'inventory: Containers Read', ok: false, status: 403, codes: [10000], optional: true},
    ],
    digests: {'turnstile-secret': digest('old-widget-secret'), 'turnstile-secret-test': digest(TURNSTILE_TEST_SECRET)},
    overrides,
  };
  const {markdown, failed} = auditReport(reply, nonce, 'new-widget-secret');
  assert.equal(failed, 3);
  assert.match(markdown, /cache purge of one nonexistent URL \| FAILED \| 401 \| 10000/);
  assert.match(markdown, /REFUSED \(not authorized\)/);
  assert.match(markdown, /Containers Read \| missing \(optional\)/);
  assert.match(markdown, /turnstile-secret \| equals the target widget's secret \| MISMATCH/);
  assert.match(markdown, /turnstile-secret-test \| equals Cloudflare's always-pass test secret \| ok/);
  assert.match(markdown, /production \| admin: Costs → Connections \(Cloudflare\) \| yes/);
  assert.match(markdown, /qa \| admin: Costs → Connections \(Cloudflare\) \| unknown \(no table\)/);
  assert.doesNotMatch(markdown, /new-widget-secret|old-widget-secret/);
});

test('audit-secrets deploys the probe, waits out a cold workers.dev, reports and always deletes the probe', async () => {
  const calls: string[][] = [];
  const target = new Cloudflare(TARGET, 'move-token', (async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    const result = path.endsWith('/secrets_store/stores') ? [{id: STORE}]
      : path.includes('/challenges/widgets/') ? {secret: 'widget-secret'}
      : path.endsWith('/workers/subdomain') ? {subdomain: 'alummahnow-a07e4399'} : null;
    return new Response(JSON.stringify({success: true, result}));
  }) as typeof fetch, async () => {});
  let posts = 0;
  const post = (async (url: string | URL, init?: RequestInit) => {
    posts++;
    assert.match(String(url), /^https:\/\/al-ummah-cf-move-audit-7-1\.alummahnow-a07e4399\.workers\.dev\/probe$/);
    if (posts === 1) return new Response('', {status: 404});
    const sent = JSON.parse(String(init?.body)) as {nonce: string; mediaZone: string};
    assert.equal(sent.mediaZone, 'c4bb47f0b975e752345d0f3700998e09');
    const sign = (value: string) => createHmac('sha256', sent.nonce).update(value).digest('hex');
    return new Response(JSON.stringify({
      checks: [{secret: 'media-cdn-api-token', check: 'token verify (user)', ok: true, status: 200, codes: []}],
      digests: {'turnstile-secret': sign('widget-secret'), 'turnstile-secret-test': sign(TURNSTILE_TEST_SECRET)},
      overrides,
    } satisfies ProbeReply));
  }) as typeof fetch;
  const lines: string[] = [];
  const failed = await auditSecrets(target, (_side, args) => void calls.push(args), '7-1', line => lines.push(line), post, async () => {});
  assert.equal(failed, 0);
  assert.equal(posts, 2);
  assert.deepEqual(calls.map(args => args[0]), ['deploy', 'secret', 'delete']);
  assert.match(lines.join('\n'), /Every required check passed/);
});

test('the probe is deleted when the probe call fails for good', async () => {
  const calls: string[][] = [];
  const target = new Cloudflare(TARGET, 'move-token', (async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    const result = path.endsWith('/secrets_store/stores') ? [{id: STORE}] : path.endsWith('/workers/subdomain') ? {subdomain: 's'} : {};
    return new Response(JSON.stringify({success: true, result}));
  }) as typeof fetch, async () => {});
  await assert.rejects(auditSecrets(target, (_side, args) => void calls.push(args), '8-1', () => {},
    (async () => new Response('', {status: 400})) as typeof fetch, async () => {}), /Probe call failed \(HTTP 400\)/);
  assert.equal(calls.at(-1)?.[0], 'delete');
});

test('siteverify of an impossible token tells a working secret from a refused one', () => {
  assert.equal(turnstileVerdict(['invalid-input-response']), undefined);
  assert.match(turnstileVerdict(['invalid-input-secret']) ?? '', /refused/);
  assert.match(turnstileVerdict(['invalid-input-response', 'missing-input-secret']) ?? '', /refused/);
  assert.match(turnstileVerdict(['unexpected-success']) ?? '', /unexpected answer/);
  assert.match(turnstileVerdict([]) ?? '', /no error codes/);
});

/** A target account with the shared store, the production widget and one turnstile-secret entry; records writes. */
function turnstileTarget(writes: {method: string; path: string; body: unknown}[], secrets = [{id: 'sec-1', name: 'turnstile-secret'}, {id: 'sec-2', name: 'turnstile-secret-test'}]) {
  return new Cloudflare(TARGET, 'move-token', (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      writes.push({method, path, body: JSON.parse(String(init?.body))});
      return new Response(JSON.stringify({success: true, result: {}}));
    }
    const result = path.endsWith('/secrets_store/stores') ? [{id: STORE}]
      : path.endsWith('/challenges/widgets/' + TURNSTILE_SITEKEY) ? {secret: 'widget-secret'}
      : path.endsWith('/workers/subdomain') ? {subdomain: 's'}
      : path.endsWith('/secrets') ? secrets : null;
    return new Response(JSON.stringify({success: true, result, result_info: {total_pages: 1}}));
  }) as typeof fetch, async () => {});
}

const turnstileProbe = (codes: string[]) => (async (url: string | URL) => {
  assert.match(String(url), /\/turnstile$/);
  return new Response(JSON.stringify({codes}));
}) as typeof fetch;

test('store-turnstile writes the widget secret only after siteverify accepts it, and deletes its probe', async () => {
  const writes: {method: string; path: string; body: unknown}[] = [];
  const calls: string[][] = [];
  const lines: string[] = [];
  const done = await storeTurnstile(turnstileTarget(writes), (_side, args) => void calls.push(args), '9-1', true, line => lines.push(line),
    turnstileProbe(['invalid-input-response']), async () => {});
  assert.equal(done, true);
  assert.deepEqual(writes, [{method: 'PATCH', path: `/client/v4/accounts/${TARGET}/secrets_store/stores/${STORE}/secrets/sec-1`,
    body: {value: 'widget-secret', scopes: ['workers'], comment: 'Turnstile widget secret (target account), set by cf-move store-turnstile'}}]);
  assert.deepEqual(calls.map(args => args[0]), ['deploy', 'secret', 'delete']);
  assert.doesNotMatch(lines.join('\n'), /widget-secret/);
});

test('store-turnstile refuses to write when siteverify refuses the secret, and a check run writes nothing', async () => {
  const writes: {method: string; path: string; body: unknown}[] = [];
  const calls: string[][] = [];
  await assert.rejects(storeTurnstile(turnstileTarget(writes), (_side, args) => void calls.push(args), '9-2', true, () => {},
    turnstileProbe(['invalid-input-secret']), async () => {}), /secret is refused\. Nothing was written/);
  assert.equal(calls.at(-1)?.[0], 'delete');
  assert.equal(await storeTurnstile(turnstileTarget(writes), () => {}, '9-3', false, () => {}, turnstileProbe(['invalid-input-response']), async () => {}), false);
  await assert.rejects(storeTurnstile(turnstileTarget(writes, []), () => {}, '9-4', true, () => {}, turnstileProbe(['invalid-input-response']), async () => {}),
    /found 0\. Nothing was written/);
  assert.deepEqual(writes, []);
});
