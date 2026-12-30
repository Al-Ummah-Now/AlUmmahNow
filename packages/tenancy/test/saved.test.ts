import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { brandLink, brandOf, brandOfEnv, brandScript, PUBLISHED_SETTINGS_KEY, PUBLISHED_SETTINGS_TTL_S, publishSavedSettings, registerTestTenant, reloadSavedSettings, savedLegalLink, savedSettingsOf, setSavedSettingsForTest, type SavedTenantSettings } from '../src/index.ts';
import { savedSettingsFromAdminApi, tenantEnv, withTenancy } from '../src/worker/index.ts';
import { testTenant } from './fixture.ts';

const T = 'testbrand';
const at = '2026-12-20T00:00:00.000Z';
const set = (values: Record<string, string>): SavedTenantSettings => Object.fromEntries(Object.entries(values).map(([path, value]) => [path, { value, by: 'u1', at }]));
const plainEnv = () => ({ SEARCH_DB: { db: 'aun' }, SEARCH_DB__TESTBRAND: { db: 'brand' } });

let remove = () => {};
beforeEach(() => {
  remove = registerTestTenant(testTenant());
  setSavedSettingsForTest();
});
afterEach(() => {
  setSavedSettingsForTest();
  remove();
});

describe('saved brand settings', () => {
  it("give each tenant its own saved brand, and leave Al Ummah Now's registry entry alone", () => {
    const env = tenantEnv(plainEnv(), T);
    const before = brandOfEnv(env);
    setSavedSettingsForTest(T, set({ 'identity.name.en': 'Saved Brand', 'emails.replyTo': 'team@example.org', 'legal.terms': 'https://legal.example.org/{lang}/terms' }));
    const brand = brandOfEnv(env);
    assert.equal(brand.name.en, 'Saved Brand');
    assert.equal(brand.name.ar, before.name.ar);
    assert.equal(brand.email.replyTo, 'team@example.org');
    assert.equal(brandLink(brand, 'terms', 'ar'), 'https://legal.example.org/ar/terms');
    assert.equal(savedLegalLink(brand, 'terms', 'en'), 'https://legal.example.org/en/terms');
    assert.equal(savedLegalLink(brand, 'privacy', 'en'), null);
    // Same values, same object: filled copy stays cached
    assert.equal(brandOfEnv(env), brand);
    assert.equal(brandOfEnv({}), brandOf());
    assert.equal(brandOfEnv(plainEnv()), brandOf());
  });

  it("with nothing saved Al Ummah Now's pages stay as they were; with a saved name they carry it", () => {
    setSavedSettingsForTest('default', {});
    assert.equal(brandOfEnv({}), brandOf());
    assert.equal(brandScript(brandOfEnv({})), null);
    setSavedSettingsForTest('default', set({ 'identity.name.en': 'Ummah Renamed' }));
    assert.match(brandScript(brandOfEnv({})) ?? '', /Ummah Renamed/);
  });

  it('keeps the last values when a read fails, and an unchanged read keeps its object', async () => {
    const first = set({ 'identity.name.en': 'First' });
    await reloadSavedSettings(T, async () => first, 0);
    const saved = savedSettingsOf(T);
    assert.equal(reloadSavedSettings(T, async () => set({}), 1), null, 'not due yet');
    await reloadSavedSettings(T, async () => set({ 'identity.name.en': 'First' }), Number.MAX_SAFE_INTEGER);
    assert.equal(savedSettingsOf(T), saved);
    const error = console.error;
    console.error = () => {};
    try {
      await reloadSavedSettings(T, async () => { throw new Error('D1 down'); }, Number.MAX_SAFE_INTEGER);
    } finally {
      console.error = error;
    }
    assert.equal(savedSettingsOf(T), saved);
  });

  it("withTenancy reads them from the tenant's own env before its first request", async () => {
    const asked: unknown[] = [];
    const worker = withTenancy({
      async fetch(_request: Request, env: unknown) {
        return new Response(brandOfEnv(env).name.en);
      },
    }, {
      async brandSettings(env: { SEARCH_DB: unknown }, tenantId) {
        asked.push([tenantId, env.SEARCH_DB]);
        return tenantId === T ? set({ 'identity.name.en': 'Read Brand' }) : {};
      },
    });
    const waited: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waited.push(p) };
    assert.equal(await (await worker.fetch(new Request('https://testbrand.test/'), plainEnv(), ctx)).text(), 'Read Brand');
    assert.equal(await (await worker.fetch(new Request('https://videos.alummahnow.net/'), plainEnv(), ctx)).text(), brandOf().name.en);
    assert.deepEqual(asked, [[T, { db: 'brand' }], ['default', { db: 'aun' }]]);
    // A second request within the minute reads nothing
    await worker.fetch(new Request('https://testbrand.test/'), plainEnv(), ctx);
    assert.equal(asked.length, 2);
    assert.equal(waited.length, 0);
  });

  it('reads what else the first request needs beside the brand settings, once per isolate and tenant, and never for a preflight', async () => {
    const order: string[] = [];
    let answerSettings = () => {};
    const worker = withTenancy({
      async fetch(_request: Request, _env: unknown) {
        order.push('handler');
        return new Response('ok');
      },
    }, {
      brandSettings: () => new Promise<SavedTenantSettings>((resolve) => { order.push('settings'); answerSettings = () => resolve({}); }),
      async besideFirstRead(_request: Request, env: { SEARCH_DB: unknown }) {
        order.push(`beside ${JSON.stringify(env.SEARCH_DB)}`);
        throw new Error('the handler reads again');
      },
    });
    const ask = (method = 'GET') => worker.fetch(new Request('https://testbrand.test/', { method }), plainEnv(), { waitUntil: () => {} });
    const preflight = ask('OPTIONS');
    answerSettings();
    await preflight;
    assert.deepEqual(order.splice(0), ['settings', 'handler']);
    setSavedSettingsForTest();
    const first = ask();
    assert.deepEqual(order, ['settings', 'beside {"db":"brand"}'], 'both started before either has answered');
    answerSettings();
    assert.equal(await (await first).text(), 'ok');
    await ask();
    assert.deepEqual(order, ['settings', 'beside {"db":"brand"}', 'handler', 'handler']);
  });

  it('never shares an in-flight I/O Promise across concurrent requests (Cloudflare Workers Error 1101)', async () => {
    // Cold start: two concurrent requests each get their own Promise (never shared across request I/O contexts)
    const resolvers: Array<(v: SavedTenantSettings) => void> = [];
    const load = () => new Promise<SavedTenantSettings>((resolve) => { resolvers.push(resolve); });
    const p1 = reloadSavedSettings(T, load, 0);
    const p2 = reloadSavedSettings(T, load, 0);
    assert.ok(p1 && p2);
    assert.notEqual(p1, p2, 'cold concurrent calls must not share an I/O Promise');
    assert.equal(resolvers.length, 2);
    resolvers[0]!(set({ 'identity.name.en': 'Cold Brand' }));
    resolvers[1]!(set({ 'identity.name.en': 'Cold Brand' }));
    await Promise.all([p1, p2]);
    assert.equal(savedSettingsOf(T)?.['identity.name.en']?.value, 'Cold Brand');

    // Warm refresh: first stale request claims the refresh lease; concurrent requests get null (no shared Promise)
    const warmResolvers: Array<(v: SavedTenantSettings) => void> = [];
    const warmLoad = () => new Promise<SavedTenantSettings>((resolve) => { warmResolvers.push(resolve); });
    const staleNow = Date.now() + 120_000;
    const r1 = reloadSavedSettings(T, warmLoad, staleNow);
    const r2 = reloadSavedSettings(T, warmLoad, staleNow);
    assert.ok(r1, 'first stale request starts its own background refresh');
    assert.equal(r2, null, 'concurrent warm request returns null instead of sharing the first request Promise');
    assert.equal(warmResolvers.length, 1);
    warmResolvers[0]!(set({ 'identity.name.en': 'Refreshed Brand' }));
    await r1;
    assert.equal(savedSettingsOf(T)?.['identity.name.en']?.value, 'Refreshed Brand');
  });

  it('withTenancy skips brandSettings on /_next/static/ chunk requests', async () => {
    let calls = 0;
    const worker = withTenancy({
      async fetch() {
        return new Response('ok');
      },
    }, {
      async brandSettings() {
        calls++;
        return {};
      },
    });
    const ctx = { waitUntil: () => {} };
    await worker.fetch(new Request('https://testbrand.test/_next/static/chunks/app.js'), plainEnv(), ctx);
    assert.equal(calls, 0);
    await worker.fetch(new Request('https://testbrand.test/dashboard'), plainEnv(), ctx);
    assert.equal(calls, 1);
  });
});

/** A KV namespace, as the runtime answers: null for a missing key. */
function fakeKv(initial: Record<string, unknown> = {}) {
  const store = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const puts: { key: string; options: unknown }[] = [];
  return {
    store,
    puts,
    get: async (key: string, _type: 'json') => (store.has(key) ? JSON.parse(store.get(key)!) as unknown : null),
    put: async (key: string, value: string, options?: unknown) => {
      puts.push({ key, options });
      store.set(key, value);
    },
  };
}

describe("the Next.js sites' brand settings", () => {
  const AUN = 'https://videos.alummahnow.net/en';
  const OTHER = 'https://testbrand.test/en';
  const realFetch = globalThis.fetch;
  let asked: string[] = [];
  let errors: string[] = [];
  /** admin-api: what it answers, or how it fails. The default hangs until the caller gives up, as in the error report. */
  let adminApi: (signal: AbortSignal) => Promise<Response>;
  const hang = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

  beforeEach(() => {
    asked = [];
    errors = [];
    adminApi = hang;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      asked.push(url);
      return adminApi(init.signal!);
    }) as typeof fetch;
    mock.method(console, 'error', (line: string) => void errors.push(line));
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    mock.restoreAll();
  });

  const site = withTenancy({
    async fetch(_request: Request, env: unknown) {
      return new Response(brandOfEnv(env).name.en);
    },
  }, { brandSettings: savedSettingsFromAdminApi });
  const visit = async (env: object, url = AUN) =>
    (await site.fetch(new Request(url), { ADMIN_API_URL: 'https://admin.api.alummahnow.net', ADMIN_API_URL__TESTBRAND: 'https://api.testbrand.test', ...env }, { waitUntil: () => {} })).text();

  it("a cold isolate's first page has the saved brand while admin-api hangs: it reads the published copy", async () => {
    const kv = fakeKv();
    await publishSavedSettings(kv, set({ 'identity.name.en': 'Ummah Renamed', 'emails.replyTo': 'team@example.org' }));
    assert.equal(await visit({ APP_CONFIG: kv }), 'Ummah Renamed');
    assert.deepEqual(asked, [], 'admin-api is not asked');
    assert.deepEqual(errors, []);
    assert.doesNotMatch(kv.store.get(PUBLISHED_SETTINGS_KEY)!, /team@example\.org|u1/, 'the copy has no mail settings and no admin ids');
    assert.deepEqual(kv.puts, [{ key: PUBLISHED_SETTINGS_KEY, options: { expirationTtl: PUBLISHED_SETTINGS_TTL_S } }], 'it ends by itself when nobody renews it');
  });

  it('a copy that says nothing is saved is an answer too', async () => {
    const kv = fakeKv();
    await publishSavedSettings(kv, {});
    assert.equal(await visit({ APP_CONFIG: kv }), brandOf().name.en);
    assert.deepEqual(asked, []);
  });

  it("each tenant reads its own copy, never another's", async () => {
    const kv = fakeKv();
    const plain = { APP_CONFIG: kv };
    await publishSavedSettings(plain.APP_CONFIG, set({ 'identity.name.en': 'Ummah Renamed' }));
    adminApi = async () => Response.json({ 'identity.name.en': 'Asked Brand' });
    // Nothing published for the brand yet: its own admin-api answers, not Al Ummah Now's copy
    assert.equal(await visit(plain, OTHER), 'Asked Brand');
    assert.deepEqual(asked, ['https://api.testbrand.test/public/brand']);
    await publishSavedSettings((tenantEnv(plain, T) as typeof plain).APP_CONFIG, set({ 'identity.name.en': 'Published Brand' }));
    setSavedSettingsForTest();
    assert.equal(await visit(plain, OTHER), 'Published Brand');
    assert.equal(await visit(plain), 'Ummah Renamed');
    assert.equal(asked.length, 1);
  });

  it('asks admin-api while there is no copy, no binding, or KV fails (which is logged)', async () => {
    adminApi = async () => Response.json({ 'identity.name.en': 'Asked' });
    assert.equal(await visit({ APP_CONFIG: fakeKv() }), 'Asked');
    setSavedSettingsForTest();
    assert.equal(await visit({}), 'Asked');
    assert.deepEqual(errors, []);
    setSavedSettingsForTest();
    assert.equal(await visit({ APP_CONFIG: { get: async () => { throw new Error('KV GET failed: 500'); } } }), 'Asked');
    assert.equal(asked.length, 3);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /KV GET failed: 500/);
  });

  it('still logs a real failure, and never waits past a second', async () => {
    const started = Date.now();
    // AbortSignal.timeout does not keep Node running, and nothing else is pending here
    const alive = setTimeout(() => {}, 3000);
    assert.equal(await visit({ APP_CONFIG: { get: () => new Promise(() => {}) } }), brandOf().name.en);
    clearTimeout(alive);
    assert.ok(Date.now() - started < 1900, 'one second for the copy and admin-api together');
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /Brand settings unread; keeping the last ones.*TimeoutError/);
    setSavedSettingsForTest();
    adminApi = async () => new Response('no', { status: 503 });
    assert.equal(await visit({ APP_CONFIG: fakeKv() }), brandOf().name.en);
    assert.match(errors[1]!, /answered 503/);
  });

  it('an admin change shows after the next read', async () => {
    const kv = fakeKv();
    await publishSavedSettings(kv, set({ 'identity.name.en': 'Before' }));
    assert.equal(await visit({ APP_CONFIG: kv }), 'Before');
    await publishSavedSettings(kv, set({ 'identity.name.en': 'After' }));
    await reloadSavedSettings('default', () => savedSettingsFromAdminApi({ ADMIN_API_URL: 'https://admin.api.alummahnow.net', APP_CONFIG: kv }, 'default'), Date.now() + 60_001);
    assert.equal(await visit({ APP_CONFIG: kv }), 'After');
  });

  it("the native apps' association files, which show no brand, read nothing", async () => {
    let reads = 0;
    const env = { APP_CONFIG: { get: async () => (reads++, {}) } };
    for (const path of ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json', '/apple-app-site-association']) await visit(env, `https://videos.alummahnow.net${path}`);
    assert.equal(reads, 0);
    await visit(env);
    assert.equal(reads, 1);
  });
});
