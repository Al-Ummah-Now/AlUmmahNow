/**
 * The Google service account key Play Integrity uses (videos admin → Mobile apps → Android): super
 * admins only, sealed into SEARCH_DB service_credentials, never returned or audited (the service
 * account email only), tested by minting a Google token with the Play Integrity scope (mocked: no
 * test calls Google), not removable while Play Integrity relies on it, and required before Play
 * Integrity can be switched on. Keys are made at test time.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { defaultMobileAppsSettings, openServiceCredential, type ServiceCredentialRow } from '@al-ummah/shared-types';
import siteSettingsRouter from '../src/routers/siteSettings.router';
import { registerStepUpRoutes } from '../src/middleware/step-up-routes';
import { sqliteD1 } from './d1-sqlite';
import { brandOf } from '@al-ummah/tenancy';

const INTERNAL = 'qa-internal-api-key-0123456789';
const EMAIL = 'integrity@project-1.iam.gserviceaccount.com';
const BASE = '/api/site-settings/mobile-apps';

async function serviceAccountJson(clientEmail = EMAIL): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pkcs8 = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))).toString('base64');
  return JSON.stringify({ type: 'service_account', project_id: 'project-1', private_key_id: 'abc123', private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n`, client_email: clientEmail }); // secret-scan:allow (a key generated at test time)
}

/** SEARCH_DB with service_credentials (api-videos migrations/search 0169, 0170). */
function searchD1(): { d1: D1Database; rows: () => ServiceCredentialRow[] } {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0169_service_credentials.sql', '0170_service_credentials_play_integrity.sql']) {
    db.exec(readFileSync(join(process.cwd(), '..', 'api-videos', 'migrations', 'search', file), 'utf8'));
  }
  const exec = (sql: string, args: unknown[]) => {
    const stmt = db.prepare(sql);
    const p = args.map((a) => (a === undefined ? null : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: stmt.all(...p), success: true, meta: { changes: 0 } };
    const r = stmt.run(...p);
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  };
  const st = (sql: string, args: unknown[] = []) => ({
    bind: (...n: unknown[]) => st(sql, n),
    first: async <T>() => (exec(sql, args).results[0] as T) ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
  });
  return { d1: { prepare: (sql: string) => st(sql) } as unknown as D1Database, rows: () => db.prepare('SELECT * FROM service_credentials').all() as unknown as ServiceCredentialRow[] };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Google's token endpoint: answers `status`, checks the request is a JWT bearer grant with the Play Integrity scope. */
function google(status = 200): { calls: { iss: string; scope: string }[] } {
  const calls: { iss: string; scope: string }[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const claims = JSON.parse(Buffer.from(form.get('assertion')!.split('.')[1]!, 'base64url').toString());
    calls.push({ iss: claims.iss, scope: claims.scope });
    return status === 200 ? json({ access_token: 'g-token', expires_in: 3600 }) : json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, status);
  }) as typeof fetch;
  return { calls };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function setup(opts: { bound?: boolean; videosDown?: boolean; stepUp?: boolean } = {}) {
  const search = searchD1();
  const REPORTS_DB = sqliteD1();
  const env = {
    SEARCH_DB: search.d1,
    REPORTS_DB,
    INTERNAL_API_KEY: INTERNAL,
    ENVIRONMENT: 'qa',
    VIDEOS: {
      async fetch(url: string) {
        assert.equal(new URL(url).pathname, '/internal/admin/attestation/play-integrity-key');
        if (opts.videosDown) return json({ success: false, error: 'down' }, 503);
        return json({ success: true, result: { bound: opts.bound === true } });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    const roles = (c.req.header('x-test-roles') ?? '').split(',').filter(Boolean);
    c.set('auth' as never, { userId: c.req.header('x-test-user') ?? 'super-1', roles, email: 'owner@example.com', payload: { name: 'Owner' } } as never);
    await next();
  });
  if (opts.stepUp) registerStepUpRoutes(app);
  fromHono(app).route('/api/site-settings', siteSettingsRouter);
  const req = (path: string, init: RequestInit & { roles?: string; json?: unknown } = {}) => {
    const { roles = 'super_admin', json: body, ...rest } = init;
    const headers: Record<string, string> = { 'x-test-roles': roles, 'content-type': 'application/json' };
    return app.request(path, { ...rest, headers, body: body !== undefined ? JSON.stringify(body) : rest.body }, env as never);
  };
  const audit = async () =>
    ((await REPORTS_DB.prepare("SELECT key, old_value, new_value FROM site_settings_log WHERE key LIKE 'content:mobile-apps:%' ORDER BY rowid").all()).results ?? []) as { key: string; old_value: string | null; new_value: string }[];
  return { req, env, rows: search.rows, audit };
}

const settingsWith = (enabled: boolean) => {
  const s = defaultMobileAppsSettings('qa', brandOf().apps);
  s.android.playIntegrity = { enabled, cloudProjectNumber: '123456789012' };
  return s;
};

describe('Play Integrity key: setting it', () => {
  it('super admins only; anyone signed in reads its state', async () => {
    const { req } = setup();
    const key = await serviceAccountJson();
    for (const roles of ['admin', 'moderator']) {
      const res = await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: key }, roles });
      assert.equal(res.status, 403, roles);
      assert.equal(((await res.json()) as { code: string }).code, 'forbidden');
    }
    assert.equal((await req(`${BASE}/play-integrity-key/test`, { method: 'POST', roles: 'admin' })).status, 403);
    assert.equal((await req(`${BASE}/play-integrity-key`, { method: 'DELETE', roles: 'admin' })).status, 403);
    const read = await req(`${BASE}/play-integrity-key`, { roles: 'moderator' });
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as { result: { playIntegrityKey: { set: boolean } } }).result.playIntegrityKey.set, false);
  });

  it('refuses what is not a service account key, without echoing it', async () => {
    const { req, rows } = setup();
    const key = JSON.parse(await serviceAccountJson());
    const cases: [unknown, string][] = [
      ['', 'empty'],
      ['{not json', 'not_json'],
      [JSON.stringify({ ...key, type: 'authorized_user' }), 'not_service_account'],
      [JSON.stringify({ ...key, client_email: undefined }), 'no_client_email'],
      [JSON.stringify({ ...key, private_key: 'hunter2' }), 'no_private_key'],
    ];
    for (const [value, reason] of cases) {
      const res = await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value } });
      assert.equal(res.status, 400, reason);
      const text = await res.text();
      assert.equal(JSON.parse(text).reason, reason);
      assert.ok(!text.includes('hunter2') && !text.includes('PRIVATE KEY'));
    }
    assert.equal(rows().length, 0);
  });

  it('seals the key, tests it, and never returns, stores in the clear or audits it', async () => {
    const { req, rows, audit } = setup();
    const { calls } = google();
    const key = await serviceAccountJson();
    const privateKey = JSON.parse(key).private_key.split('\n')[1] as string;
    const res = await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: key } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(privateKey) && !text.includes('PRIVATE KEY') && !text.includes('abc123'), 'the key is never sent back');
    const { result } = JSON.parse(text) as { result: { playIntegrityKey: Record<string, unknown>; test: { ok: boolean; code: string } } };
    assert.equal(result.playIntegrityKey.set, true);
    assert.equal(result.playIntegrityKey.clientEmail, EMAIL);
    assert.equal(result.playIntegrityKey.source, 'admin');
    assert.equal(result.playIntegrityKey.updatedByName, 'Owner');
    assert.deepEqual(result.test, { ok: true, code: 'ok', status: 200 });
    assert.deepEqual(calls, [{ iss: EMAIL, scope: 'https://www.googleapis.com/auth/playintegrity' }]);

    // Sealed at rest: the row holds no part of the key and opens only with INTERNAL_API_KEY
    const [row] = rows();
    assert.equal(row!.provider, 'play_integrity');
    assert.equal(row!.label, EMAIL);
    assert.equal(row!.last4, '');
    assert.ok(!JSON.stringify(row).includes(privateKey) && !JSON.stringify(row).includes('PRIVATE KEY'));
    assert.equal(await openServiceCredential(row!, INTERNAL), key);
    assert.equal(row!.test_ok, 1);

    // Reading it back: the same view, never the key
    const read = await (await req(`${BASE}/play-integrity-key`)).text();
    assert.ok(!read.includes(privateKey) && !read.includes('PRIVATE KEY'));
    const page = await (await req(BASE)).text();
    assert.ok(!page.includes(privateKey) && !page.includes('PRIVATE KEY'));
    assert.equal(JSON.parse(page).result.playIntegrityKey.clientEmail, EMAIL);

    // Audited with the email only
    const rowsAudit = await audit();
    assert.equal(rowsAudit.length, 1);
    assert.equal(rowsAudit[0]!.key, 'content:mobile-apps:play-integrity-key');
    assert.deepEqual(JSON.parse(rowsAudit[0]!.new_value), { action: 'play-integrity-key-set', details: { clientEmail: EMAIL } });

    // Replacing it records the email it replaced
    google();
    const other = await serviceAccountJson('second@project-1.iam.gserviceaccount.com');
    assert.equal((await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: other } })).status, 200);
    const replaced = (await audit())[1]!;
    assert.deepEqual(JSON.parse(replaced.new_value), { action: 'play-integrity-key-replace', details: { clientEmail: 'second@project-1.iam.gserviceaccount.com' } });
    assert.deepEqual(JSON.parse(replaced.old_value!), { clientEmail: EMAIL });
    assert.ok(!(await audit()).some((a) => a.new_value.includes('PRIVATE KEY') || (a.old_value ?? '').includes('PRIVATE KEY')));
  });

  it('a key Google refuses is still stored, with the reason', async () => {
    const { req, rows } = setup();
    google(400);
    const res = await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });
    assert.equal(res.status, 200);
    const { result } = (await res.json()) as { result: { test: { ok: boolean; code: string }; playIntegrityKey: { test: { ok: boolean; code: string } } } };
    assert.deepEqual(result.test, { ok: false, code: 'refused', status: 400 });
    assert.equal(result.playIntegrityKey.test.code, 'refused');
    assert.equal(rows()[0]!.test_ok, 0);
  });

  it('setting and removing it ask for a step-up; Test does not', async () => {
    const { req, rows } = setup({ stepUp: true });
    const put = await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });
    assert.equal(put.status, 401);
    assert.equal(((await put.json()) as { code?: string }).code, 'step_up_required');
    assert.equal((await req(`${BASE}/play-integrity-key`, { method: 'DELETE' })).status, 401);
    assert.equal(rows().length, 0, 'nothing was stored');
    assert.equal((await req(`${BASE}/play-integrity-key/test`, { method: 'POST' })).status, 404, 'no key to test, but no step-up asked');
  });
});

describe('Play Integrity key: Test', () => {
  it('mints a token with the stored key and records the result; a rotated INTERNAL_API_KEY reads as unreadable', async () => {
    const { req, env, audit } = setup();
    assert.equal((await req(`${BASE}/play-integrity-key/test`, { method: 'POST' })).status, 404);
    google();
    await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });

    google(401);
    const refused = (await (await req(`${BASE}/play-integrity-key/test`, { method: 'POST' })).json()) as { result: { test: { code: string } } };
    assert.equal(refused.result.test.code, 'refused');
    const { calls } = google();
    const ok = (await (await req(`${BASE}/play-integrity-key/test`, { method: 'POST' })).json()) as { result: { test: { ok: boolean }; playIntegrityKey: { test: { ok: boolean } } } };
    assert.equal(ok.result.test.ok, true);
    assert.equal(ok.result.playIntegrityKey.test.ok, true);
    assert.equal(calls[0]!.scope, 'https://www.googleapis.com/auth/playintegrity');
    const tests = (await audit()).filter((a) => a.new_value.includes('play-integrity-key-test'));
    assert.deepEqual(JSON.parse(tests[1]!.new_value), { action: 'play-integrity-key-test', details: { clientEmail: EMAIL, ok: true, code: 'ok' } });

    env.INTERNAL_API_KEY = 'rotated-internal-api-key-000000';
    globalThis.fetch = (async () => assert.fail('an unreadable key is never sent to Google')) as typeof fetch;
    const res = (await (await req(`${BASE}/play-integrity-key/test`, { method: 'POST' })).json()) as { result: { test: { code: string }; playIntegrityKey: { unreadable?: boolean; source: string | null } } };
    assert.equal(res.result.test.code, 'unreadable');
    assert.equal(res.result.playIntegrityKey.unreadable, true);
    assert.equal(res.result.playIntegrityKey.source, null);
  });
});

describe('Play Integrity key: removing it', () => {
  it('cannot go while Play Integrity is on and relies on it; can once it is off, or when the worker secret takes over', async () => {
    const { req, rows } = setup();
    google();
    await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });
    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) } })).status, 200);

    const blocked = await req(`${BASE}/play-integrity-key`, { method: 'DELETE' });
    assert.equal(blocked.status, 409);
    assert.equal(((await blocked.json()) as { code: string }).code, 'in_use');
    assert.equal(rows().length, 1);

    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(false) } })).status, 200);
    const removed = await req(`${BASE}/play-integrity-key`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as { result: { playIntegrityKey: { set: boolean } } }).result.playIntegrityKey.set, false);
    assert.equal(rows().length, 0);
    assert.equal((await req(`${BASE}/play-integrity-key`, { method: 'DELETE' })).status, 404);
  });

  it('with the worker secret bound on the videos API, removing it while on is allowed: the secret takes over', async () => {
    const { req } = setup({ bound: true });
    google();
    await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });
    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) } })).status, 200);
    const res = await req(`${BASE}/play-integrity-key`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { result: { playIntegrityKey: { set: boolean; source: string } } }).result.playIntegrityKey.source, 'binding');
  });
});

describe('Mobile apps save: switching Play Integrity on', () => {
  const issues = async (res: Response) => ((await res.json()) as { issues?: { path: string }[] }).issues?.map((i) => i.path) ?? [];

  it('is refused without a key, and allowed once one is set here', async () => {
    const { req } = setup();
    const res = await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) }, roles: 'admin' });
    assert.equal(res.status, 400);
    assert.deepEqual(await issues(res), ['android.playIntegrity.key']);
    google();
    await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });
    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) }, roles: 'admin' })).status, 200);
  });

  it('a worker secret on the videos API counts as the key', async () => {
    const { req } = setup({ bound: true });
    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) }, roles: 'admin' })).status, 200);
    const page = (await (await req(BASE)).json()) as { result: { playIntegrityKey: { set: boolean; source: string } } };
    assert.deepEqual([page.result.playIntegrityKey.set, page.result.playIntegrityKey.source], [false, 'binding']);
  });

  it('still needs the Cloud project number with a key', async () => {
    const { req } = setup({ bound: true });
    const s = settingsWith(true);
    s.android.playIntegrity.cloudProjectNumber = '';
    const res = await req(BASE, { method: 'PUT', json: { settings: s }, roles: 'admin' });
    assert.equal(res.status, 400);
    assert.deepEqual(await issues(res), ['android.playIntegrity.enabled']);
  });

  it('when the videos API cannot be asked, a document already on still saves other edits; switching on is refused', async () => {
    const { req } = setup({ videosDown: true });
    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) } })).status, 400);
    google();
    await req(`${BASE}/play-integrity-key`, { method: 'PUT', json: { value: await serviceAccountJson() } });
    assert.equal((await req(BASE, { method: 'PUT', json: { settings: settingsWith(true) } })).status, 200);
  });
});
