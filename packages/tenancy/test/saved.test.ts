import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { brandLink, brandOf, brandOfEnv, brandScript, registerTestTenant, reloadSavedSettings, savedLegalLink, savedSettingsOf, setSavedSettingsForTest, type SavedTenantSettings } from '../src/index.ts';
import { tenantEnv, withTenancy } from '../src/worker/index.ts';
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
