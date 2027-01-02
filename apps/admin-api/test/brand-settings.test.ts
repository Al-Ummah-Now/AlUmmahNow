/**
 * /api/brand-settings and /api/tenants (wiki AUN-TENANTS §4, §5): defaults while nothing is saved, one
 * page's Save and "Use default", every refused value named, the audit row, and one brand never seeing,
 * changing or falling back to another's values.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { PUBLISHED_SETTINGS_KEY, registerTestTenant, TENANT_SETTING_PATHS } from '@al-ummah/tenancy';
import { withTenancy } from '@al-ummah/tenancy/worker';
import brandSettings from '../src/routers/brandSettings.router';
import tenants from '../src/routers/tenants.router';
import { errorEnvelope } from '../src/middleware/error-envelope';
import { sqliteD1 } from './d1-sqlite';
import { testTenant } from '../../../packages/tenancy/test/fixture';
import { assertKeptAsFailed } from './audit-failed';

const AUN = 'https://admin.api.alummahnow.net';
const OTHER = 'https://api.testbrand.test';

/** A brand's search database with every migration applied. */
function searchD1() {
  const raw = new DatabaseSync(':memory:');
  const dir = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(dir, f), 'utf8'));
  let failWrites = false;
  const exec = (sql: string, args: unknown[]) => {
    const stmt = raw.prepare(sql);
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: stmt.all(...(args as never[])).map((r) => ({ ...r })), success: true };
    if (failWrites) throw new Error('D1_ERROR: write failed');
    stmt.run(...(args as never[]));
    return { results: [], success: true };
  };
  const statement = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => exec(sql, args).results[0] ?? null,
    all: async () => exec(sql, args),
    run: async () => exec(sql, args),
    _exec: () => exec(sql, args),
  });
  return {
    raw,
    failWrites: () => void (failWrites = true),
    rows: () => raw.prepare('SELECT path, value, updated_by FROM tenant_settings ORDER BY path').all().map((r) => ({ ...r })),
    prepare: (sql: string) => statement(sql),
    batch: async (list: any[]) => list.map((s) => s._exec()),
  };
}

function setup(roles: string[], extra: Record<string, unknown> = {}) {
  const search = searchD1();
  const reports = sqliteD1();
  const env = { ENVIRONMENT: 'production', SEARCH_DB: search, REPORTS_DB: reports, ...extra };
  const app = new Hono();
  app.use('*', errorEnvelope);
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'usr_admin1', roles } as never);
    await next();
  });
  app.route('/api/brand-settings', brandSettings);
  app.route('/api/tenants', tenants);
  // As the Worker runs it: the host picks the brand, and the routes get that brand's env
  const worker = withTenancy({ fetch: (request: Request, view: unknown) => app.fetch(request, view as never) });
  const call = async (url: string, init?: RequestInit) => {
    const res = await worker.fetch(new Request(url, init), env as never);
    if (res.status === 421) return { status: res.status, body: null as any };
    return { status: res.status, body: (await res.json()) as any };
  };
  const get = (origin = AUN) => call(`${origin}/api/brand-settings`);
  const put = (json: unknown, origin = AUN) => call(`${origin}/api/brand-settings`, { method: 'PUT', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });
  const list = (origin = AUN) => call(`${origin}/api/tenants`);
  const audits = async () => (await reports.prepare("SELECT * FROM site_settings_log WHERE key = 'brand:settings'").all<any>()).results;
  const history = () => call(`${AUN}/api/brand-settings/history`);
  return { search, reports, call, get, put, list, audits, history };
}

let remove: (() => void) | null = null;
const addTestBrand = () => void (remove = registerTestTenant(testTenant()));
afterEach(() => {
  remove?.();
  remove = null;
});

describe('GET /api/brand-settings', () => {
  it("shows Al Ummah Now's own values as defaults while nothing is saved", async () => {
    const { status, body } = await setup(['super_admin']).get();
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.result.settings), [...TENANT_SETTING_PATHS]);
    for (const s of Object.values(body.result.settings) as any[]) {
      assert.deepEqual(s.source, { kind: 'default' });
      assert.equal(s.value, s.default);
    }
    assert.equal(body.result.settings['identity.name.en'].value, 'Al Ummah Now');
    assert.equal(body.result.settings['emails.senderAddress'].value, 'support@alummahnow.net');
    assert.equal(body.result.tenant.id, 'default');
    assert.equal(body.result.tenant.domains.web, 'videos.alummahnow.net');
    assert.equal(body.result.canEdit, true);
  });

  it('an admin reads but may not save; a moderator gets 403; an unknown host never reaches the routes', async () => {
    const admin = setup(['admin']);
    assert.equal((await admin.get()).body.result.canEdit, false);
    assert.equal((await admin.put({ set: { 'identity.name.en': 'X' } })).status, 403);
    assert.deepEqual(admin.search.rows(), []);
    assert.equal((await setup(['moderator']).get()).status, 403);
    const unknown = setup(['super_admin']);
    assert.equal((await unknown.get('https://admin.api.unknown.org')).status, 421);
    assert.equal((await unknown.put({ set: { 'identity.name.en': 'X' } }, 'https://admin.api.unknown.org')).status, 421);
    assert.deepEqual(unknown.search.rows(), []);
  });
});

describe('PUT /api/brand-settings', () => {
  it('stores only what changed, says who and when, audits it, and goes back to the default', async () => {
    const t = setup(['super_admin']);
    const saved = await t.put({ set: { 'identity.name.en': '  Al Ummah  ', 'identity.name.ar': 'الأمة الآن' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.changed, true);
    // The Arabic name equals its default, so it stays "Default"
    assert.deepEqual(t.search.rows(), [{ path: 'identity.name.en', value: 'Al Ummah', updated_by: 'usr_admin1' }]);
    const name = saved.body.result.settings['identity.name.en'];
    assert.equal(name.value, 'Al Ummah');
    assert.equal(name.default, 'Al Ummah Now');
    assert.equal(name.source.kind, 'admin');
    assert.equal(name.source.by.id, 'usr_admin1');
    assert.ok(Date.parse(name.source.at));

    const back = await t.put({ reset: ['identity.name.en'] });
    assert.deepEqual(back.body.result.settings['identity.name.en'].source, { kind: 'default' });
    assert.equal(back.body.result.settings['identity.name.en'].value, 'Al Ummah Now');
    assert.deepEqual(t.search.rows(), []);
    assert.equal((await t.audits()).length, 2);

    const history = await t.call(`${AUN}/api/brand-settings/history`);
    assert.deepEqual(
      history.body.result.entries.map((e: any) => e.changes),
      [
        [{ path: 'identity.name.en', from: 'Al Ummah', to: 'Al Ummah Now', reset: true }],
        [{ path: 'identity.name.en', from: 'Al Ummah Now', to: 'Al Ummah' }],
      ],
    );
  });

  it('a save that changes nothing writes nothing', async () => {
    const t = setup(['super_admin']);
    const { body } = await t.put({ set: { 'identity.name.en': 'Al Ummah Now' }, reset: ['emails.replyTo'] });
    assert.equal(body.changed, false);
    assert.deepEqual(await t.audits(), []);
  });

  it('names every refused field and saves none of them', async () => {
    const t = setup(['super_admin']);
    const { status, body } = await t.put({
      set: { 'identity.name.en': 'Good', 'emails.senderAddress': 'hello@elsewhere.test', 'legal.terms': 'javascript:alert(1)', 'identity.colour': 'red' },
      reset: ['identity.name.en', 'nope'],
    });
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_setting');
    assert.deepEqual(body.fields, {
      'emails.senderAddress': 'not_on_brand_domain',
      'legal.terms': 'not_a_url',
      'identity.colour': 'unknown_setting',
      'identity.name.en': 'set_and_reset',
      nope: 'unknown_setting',
    });
    assert.deepEqual(t.search.rows(), []);
    assert.equal((await t.put('x')).body.code, 'invalid_request');
  });

  it('a failed save keeps its audit row, marked failed', async () => {
    const t = setup(['super_admin']);
    t.search.failWrites();
    assert.equal((await t.put({ set: { 'identity.name.en': 'X' } })).status, 500);
    assertKeptAsFailed(await t.audits());
    assert.equal((await t.history()).body.result.entries[0].failed, true, 'the history says so');
  });
});

describe('two brands', () => {
  it("a change in one brand leaves the other's value alone", async () => {
    addTestBrand();
    const other = searchD1();
    const t = setup(['super_admin'], { SEARCH_DB__TESTBRAND: other, REPORTS_DB__TESTBRAND: sqliteD1() });
    assert.equal((await t.put({ set: { 'identity.name.en': 'New Name' } }, OTHER)).status, 200);
    assert.equal((await t.get(OTHER)).body.result.settings['identity.name.en'].value, 'New Name');
    assert.equal((await t.get()).body.result.settings['identity.name.en'].value, 'Al Ummah Now');
    assert.deepEqual(t.search.rows(), []);
    // What the other brand doesn't have is missing, never Al Ummah Now's
    assert.ok(!JSON.stringify((await t.get(OTHER)).body).toLowerCase().includes('alummahnow'));
  });

  it("a brand without its own database is an error, never Al Ummah Now's data", async () => {
    addTestBrand();
    const t = setup(['super_admin']);
    assert.equal((await t.get(OTHER)).status, 500);
    assert.equal((await t.put({ set: { 'identity.name.en': 'X' } }, OTHER)).status, 500);
    assert.deepEqual(t.search.rows(), []);
  });
});

describe('GET /api/tenants', () => {
  it('a platform admin gets every brand, anyone else only the open one', async () => {
    addTestBrand();
    const extra = { SEARCH_DB__TESTBRAND: searchD1() };
    const all = (await setup(['super_admin', 'platform_admin'], extra).list()).body.result;
    assert.equal(all.platformAdmin, true);
    assert.deepEqual(all.tenants.map((b: any) => [b.id, b.current, b.adminUrl, b.settingsRead]), [
      ['default', true, 'https://admin.alummahnow.net', true],
      ['testbrand', false, 'https://admin.testbrand.test', true],
    ]);
    const own = (await setup(['super_admin'], extra).list()).body.result;
    assert.equal(own.platformAdmin, false);
    assert.deepEqual(own.tenants.map((b: any) => b.id), ['default']);
    // From the other brand's admin too: each brand is read from its own database
    const t = setup(['super_admin', 'platform_admin'], { ...extra, REPORTS_DB__TESTBRAND: sqliteD1() });
    assert.equal((await t.put({ set: { 'identity.name.en': 'Home' } })).status, 200);
    assert.equal((await t.put({ set: { 'identity.name.en': 'Other' } }, OTHER)).status, 200);
    const fromOther = (await t.list(OTHER)).body.result;
    assert.deepEqual(fromOther.tenants.map((b: any) => [b.id, b.current, b.name.en, b.settingsRead]), [
      ['default', false, 'Home', true],
      ['testbrand', true, 'Other', true],
    ]);
  });

  it("shows saved names, and still lists a brand whose database can't be read", async () => {
    addTestBrand();
    const t = setup(['super_admin', 'platform_admin']);
    await t.put({ set: { 'identity.name.en': 'Renamed' } });
    const [first, second] = (await t.list()).body.result.tenants;
    assert.equal(first.name.en, 'Renamed');
    assert.equal(second.settingsRead, false);
    assert.equal(second.name.en, 'Test Brand');
  });
});

describe("the copy the sites read (APP_CONFIG)", () => {
  /** A KV namespace as the plain env has it; a brand's keys carry its prefix. */
  const fakeKv = () => {
    const store = new Map<string, string>();
    return { store, put: async (key: string, value: string) => void store.set(key, value) };
  };

  it("a save publishes the brand's page settings under its own key, without the mail ones", async () => {
    addTestBrand();
    const kv = fakeKv();
    const other = searchD1();
    const { put } = setup(['super_admin'], { APP_CONFIG: kv, SEARCH_DB__TESTBRAND: other, REPORTS_DB__TESTBRAND: sqliteD1() });
    assert.equal((await put({ set: { 'identity.name.en': 'Ummah Renamed', 'emails.replyTo': 'replies@example.org' } })).status, 200);
    assert.deepEqual([...kv.store], [[PUBLISHED_SETTINGS_KEY, JSON.stringify({ 'identity.name.en': 'Ummah Renamed' })]]);
    assert.equal((await put({ set: { 'identity.name.en': 'Other Renamed' } }, OTHER)).status, 200);
    assert.equal(kv.store.size, 2);
    assert.equal(kv.store.get(PUBLISHED_SETTINGS_KEY), JSON.stringify({ 'identity.name.en': 'Ummah Renamed' }));
    const [otherKey] = [...kv.store.keys()].filter((key) => key !== PUBLISHED_SETTINGS_KEY);
    assert.ok(otherKey!.endsWith(PUBLISHED_SETTINGS_KEY));
    assert.equal(kv.store.get(otherKey!), JSON.stringify({ 'identity.name.en': 'Other Renamed' }));
    // Back to the default: the copy says so
    assert.equal((await put({ reset: ['identity.name.en'] })).status, 200);
    assert.equal(kv.store.get(PUBLISHED_SETTINGS_KEY), '{}');
  });

  it('a save stands when KV refuses the copy', async () => {
    const { put, search } = setup(['super_admin'], { APP_CONFIG: { put: async () => { throw new Error('KV PUT failed: 429'); } } });
    const { status, body } = await put({ set: { 'identity.name.en': 'Kept' } });
    assert.equal(status, 200);
    assert.equal(body.changed, true);
    assert.equal(search.rows().length, 1);
  });
});
