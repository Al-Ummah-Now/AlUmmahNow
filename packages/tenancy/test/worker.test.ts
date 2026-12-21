import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerTestTenant } from '../src/index.ts';
import { currentTenantId, installTenantProcessEnv, objectRunsForTenant, otherTenantEnv, platformStore, TENANT_HEADER, tenantEnv, tenantIdOf, tenantObjectEnv, tenantOfKey, withTenancy } from '../src/worker/index.ts';
import { testTenant } from './fixture.ts';

const T = 'testbrand';

class FakeKv {
  data = new Map<string, string>();
  async get(key: string | string[]) { return Array.isArray(key) ? new Map(key.map((k) => [k, this.data.get(k) ?? null])) : (this.data.get(key) ?? null); }
  async getWithMetadata(key: string) { return { value: this.data.get(key) ?? null, metadata: null }; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list({ prefix = '' }: { prefix?: string } = {}) { return { keys: [...this.data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, expiration: 9 })), list_complete: true }; }
  async futureMethod() { return this.data; }
}

const fakeQueue = () => ({
  sent: [] as { body: unknown; contentType?: string }[],
  async send(body: unknown, options?: { contentType?: string }) { this.sent.push({ body, ...options }); },
  async sendBatch(messages: { body: unknown; contentType?: string }[]) { this.sent.push(...messages); },
});

const fakeNamespace = () => ({
  idFromName: (name: string) => ({ name }),
  idFromString: (id: string) => ({ id }),
  newUniqueId: () => ({}),
  get: (id: { name?: string }) => ({ id }),
});

function plainEnv() {
  return {
    SEARCH_DB: { db: 'aun' } as object,
    SEARCH_DB__TESTBRAND: { db: 'brand' } as object,
    REPORTS_DB: { db: 'aun reports' } as object,
    COSTS_DB: { db: 'costs' } as object,
    API_URL: 'https://videos.api.alummahnow.net',
    API_URL__TESTBRAND: 'https://api.testbrand.test',
    SOMETHING_NEW: 'aun only',
    APP_CONFIG: new FakeKv(),
    JOBS_QUEUE: fakeQueue(),
    COST_JOBS_QUEUE: fakeQueue(),
    VIEW_COUNTER: fakeNamespace(),
    SEARCH_LIMITER: { keys: [] as string[], async limit({ key }: { key: string }) { this.keys.push(key); return { success: true }; } },
    VIDEOS: { seen: [] as { input: unknown; headers: Headers }[], async fetch(input: unknown, init?: RequestInit) { this.seen.push({ input, headers: new Headers(init?.headers) }); return new Response('ok'); } },
  };
}

let remove = () => {};
beforeEach(() => { remove = registerTestTenant(testTenant()); });
afterEach(() => remove());

describe('tenantEnv', () => {
  it("gives Al Ummah Now the plain env, and refuses a tenant that doesn't exist", () => {
    const env = plainEnv();
    assert.equal(tenantEnv(env, 'default'), env);
    assert.equal(tenantIdOf(env), 'default');
    assert.throws(() => tenantEnv(env, 'nobody'), /Unknown tenant "nobody"/);
  });

  it('leads to the tenant\'s own databases and values, and throws naming a missing one', () => {
    const view = tenantEnv(plainEnv(), T);
    assert.deepEqual(view.SEARCH_DB, { db: 'brand' });
    assert.equal(view.API_URL, 'https://api.testbrand.test');
    assert.throws(() => view.REPORTS_DB, /has no binding REPORTS_DB__TESTBRAND/);
    assert.throws(() => view.SOMETHING_NEW, /SOMETHING_NEW__TESTBRAND/, 'an unclassified name never leads to another tenant');
    assert.equal((view as { NOT_BOUND?: unknown }).NOT_BOUND, undefined);
    assert.deepEqual(view.COSTS_DB, { db: 'costs' });
    assert.ok(!Object.keys(view).some((name) => name.includes('__')));
  });

  it('survives a copy, and never turns into another tenant', () => {
    const env = { ...plainEnv(), REPORTS_DB__TESTBRAND: {}, SOMETHING_NEW__TESTBRAND: '' };
    const copy = { ...tenantEnv(env, T) };
    assert.equal(tenantIdOf(copy), T);
    assert.deepEqual(copy.SEARCH_DB, { db: 'brand' });
    assert.equal(tenantEnv(env, T), tenantEnv(env, T));
    assert.throws(() => tenantEnv(copy, 'default'), /can't become tenant "default"/);
  });

  it('keeps KV keys apart and hides the prefix', async () => {
    const env = plainEnv();
    await env.APP_CONFIG.put('a:1', 'aun');
    const kv = tenantEnv(env, T).APP_CONFIG;
    await kv.put('a:1', 'brand');
    await kv.put('b:1', 'brand');
    assert.equal(await env.APP_CONFIG.get('a:1'), 'aun');
    assert.equal(await kv.get('a:1'), 'brand');
    assert.equal((await kv.getWithMetadata('a:1')).value, 'brand');
    assert.deepEqual([...((await kv.get(['a:1', 'x'])) as Map<string, unknown>)], [['a:1', 'brand'], ['x', null]]);
    assert.deepEqual((await kv.list()).keys, [{ name: 'a:1', expiration: 9 }, { name: 'b:1', expiration: 9 }]);
    assert.deepEqual((await kv.list({ prefix: 'b' })).keys.map((k) => k.name), ['b:1']);
    await kv.delete('a:1');
    assert.equal(await kv.get('a:1'), null);
    assert.equal(await env.APP_CONFIG.get('a:1'), 'aun');
    assert.throws(() => kv.futureMethod(), /no tenant support/);
    assert.equal((Object.getPrototypeOf(kv) as object).constructor.name, 'FakeKv');
  });

  it('puts the tenant in object names, limiter keys, messages and service requests', async () => {
    const env = plainEnv();
    const view = tenantEnv(env, T);
    const name = (view.VIEW_COUNTER.idFromName('views:1') as { name: string }).name;
    assert.equal(tenantOfKey(name), T);
    assert.ok(name.endsWith('/views:1'));
    assert.equal((view.VIEW_COUNTER as unknown as { getByName(n: string): { id: { name: string } } }).getByName('views:1').id.name, name);
    assert.throws(() => view.VIEW_COUNTER.newUniqueId(), /can't know its tenant/);
    await view.SEARCH_LIMITER.limit({ key: 'ip' });
    assert.equal(tenantOfKey(env.SEARCH_LIMITER.keys[0]), T);

    await view.JOBS_QUEUE.send({ a: 1 }, { contentType: 'json' });
    await view.JOBS_QUEUE.sendBatch([{ body: 'text', contentType: 'text' }]);
    await view.COST_JOBS_QUEUE.send({ c: 1 });
    assert.deepEqual(env.JOBS_QUEUE.sent, [
      { body: { __aunTenant: T, v: 1, body: { a: 1 } }, contentType: 'json' },
      { body: { __aunTenant: T, v: 1, body: 'text' }, contentType: 'json' },
    ]);
    assert.deepEqual(env.COST_JOBS_QUEUE.sent, [{ body: { c: 1 } }]);

    await view.VIDEOS.fetch('https://videos.internal/a', { headers: { [TENANT_HEADER]: 'default', 'X-API-Key': 'k' } });
    await view.VIDEOS.fetch(new Request('https://videos.internal/b', { headers: { 'X-API-Key': 'r' } }));
    assert.deepEqual(env.VIDEOS.seen.map((s) => [s.headers.get(TENANT_HEADER), s.headers.get('X-API-Key')]), [[T, 'k'], [T, 'r']]);
  });
});

describe('platform-wide values in a tenant\'s store', () => {
  const bucket = (files: Record<string, string>) => ({
    files,
    async get(key: string) { return this.files[key] ?? null; },
    async head(key: string) { return this.files[key] ? { key } : null; },
    async put(key: string, value: string) { this.files[key] = value; },
    async delete(keys: string | string[]) { for (const key of [keys].flat()) delete this.files[key]; },
    async list() { return Object.keys(this.files); },
  });

  it('a platform key in KV is read from the one copy, and only the platform changes it', async () => {
    const env = plainEnv();
    await env.APP_CONFIG.put('maintenance:write-freeze', 'on');
    await env.APP_CONFIG.put('versions', 'aun');
    const kv = tenantEnv(env, T).APP_CONFIG;
    assert.equal(await kv.get('maintenance:write-freeze'), 'on');
    assert.equal(await kv.get('versions'), null);
    assert.deepEqual([...((await kv.get(['maintenance:write-freeze', 'versions'])) as Map<string, unknown>).values()], ['on', null]);
    await assert.rejects(kv.put('maintenance:write-freeze', 'off'), /only the platform may change it/);
    await assert.rejects(kv.delete('releases'), /only the platform may change it/);
    assert.equal(await env.APP_CONFIG.get('maintenance:write-freeze'), 'on');
  });

  it('a platform key in a bucket too', async () => {
    const plain = bucket({ 'ops/media-transcode-limit.json': '4', 'credentials/cloudflare-media.json': 'sealed', 'ops/edge-rate-limits.json': 'aun' });
    const own = bucket({ 'ops/media-transcode-limit.json': 'stray' });
    const view = tenantEnv({ global_settings: plain, global_settings__TESTBRAND: own }, T).global_settings;
    assert.equal(await view.get('ops/media-transcode-limit.json'), '4');
    assert.equal(await view.get('credentials/cloudflare-media.json'), 'sealed');
    assert.equal(await view.get('ops/edge-rate-limits.json'), null);
    await assert.rejects(view.put('credentials/cloudflare-media.json', 'x'), /only the platform/);
    await assert.rejects(view.delete(['mine', 'ops/cost-rates.json']), /only the platform/);
    await view.put('ops/edge-rate-limits.json', 'brand');
    assert.equal(own.files['ops/edge-rate-limits.json'], 'brand');
    assert.equal(plain.files['ops/edge-rate-limits.json'], 'aun');
  });

  it('platformStore gives the plain binding, for the listed ones only, from a copy too', () => {
    const env = { ...plainEnv(), REPORTS_DB__TESTBRAND: {}, SOMETHING_NEW__TESTBRAND: '' };
    assert.equal(platformStore({ ...tenantEnv(env, T) }, 'REPORTS_DB'), env.REPORTS_DB);
    assert.equal(platformStore(env, 'REPORTS_DB'), env.REPORTS_DB);
    assert.throws(() => platformStore(tenantEnv(env, T), 'SEARCH_DB'), /holds nothing platform-wide/);
  });

  it('otherTenantEnv opens another brand from any brand\'s env, a copy included', () => {
    const env = { ...plainEnv(), REPORTS_DB__TESTBRAND: {}, SOMETHING_NEW__TESTBRAND: '' };
    const mine = tenantEnv(env, T);
    assert.equal(otherTenantEnv(mine, 'default'), env);
    assert.equal(otherTenantEnv({ ...mine }, 'default').SEARCH_DB, env.SEARCH_DB);
    assert.equal(otherTenantEnv(env, T).SEARCH_DB, env.SEARCH_DB__TESTBRAND);
    assert.equal(otherTenantEnv(mine, T), mine);
  });
});

describe('requests', () => {
  const seen: { tenant: string; env: string; header: string | null }[] = [];
  const worker = withTenancy({
    async fetch(request: Request, env: unknown, _ctx: unknown) {
      seen.push({ tenant: currentTenantId()!, env: tenantIdOf(env), header: request.headers.get(TENANT_HEADER) });
      return new Response('ok');
    },
  });
  const ask = async (url: string, header?: string) => {
    seen.length = 0;
    const response = await worker.fetch(new Request(url, header ? { headers: { [TENANT_HEADER]: header } } : {}), plainEnv(), {});
    return [response.status, seen[0]?.tenant, seen[0]?.env];
  };

  it('finds the tenant by host and refuses an unknown one', async () => {
    for (const host of ['videos.alummahnow.net', 'videos.qa.alummahnow.net', 'localhost:3086', '127.0.0.1', 'pr-1-al-ummah-now-preview.me.workers.dev']) assert.deepEqual(await ask(`https://${host}/x`), [200, 'default', 'default'], host);
    assert.deepEqual(await ask('https://api.testbrand.test/'), [200, T, T]);
    assert.deepEqual(await ask('https://unknown.com/'), [421, undefined, undefined]);
  });

  it('believes the tenant header between Workers only, and drops it from a visitor', async () => {
    assert.deepEqual(await ask('https://videos.alummahnow.net/', T), [200, 'default', 'default']);
    assert.equal(seen[0].header, null);
    assert.deepEqual(await ask('https://videos.internal/', T), [200, T, T]);
    assert.deepEqual(await ask('https://videos.internal/'), [200, 'default', 'default']);
    assert.deepEqual(await ask('https://videos.internal/', 'nobody'), [421, undefined, undefined]);
  });

  it('answers 503 on a paused tenant\'s hosts, and still serves other Workers for it', async () => {
    remove();
    remove = registerTestTenant(testTenant('paused'));
    assert.deepEqual(await ask('https://testbrand.test/'), [503, undefined, undefined]);
    assert.deepEqual(await ask('https://videos.internal/', T), [200, T, T]);
  });

  it('shows visitors of a paused brand a "back soon" page in their language, and everything else the bare 503', async () => {
    remove();
    remove = registerTestTenant(testTenant('paused'));
    const answer = async (url: string, headers: Record<string, string> = {}, method = 'GET') => {
      const res = await worker.fetch(new Request(url, { headers, method }), plainEnv(), {});
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
      return { text: await res.text(), language: res.headers.get('Content-Language') };
    };
    const html = { Accept: 'text/html,*/*;q=0.8' };
    const english = await answer('https://testbrand.test/', html);
    assert.equal(english.language, 'en');
    assert.match(english.text, /lang="en" dir="ltr".*Test Brand.*Back soon.*href="\/ar"/);
    const arabic = await answer('https://testbrand.test/ar/watch/1', { ...html, 'Accept-Language': 'en' });
    assert.match(arabic.text, /lang="ar" dir="rtl".*علامة اختبار.*سنعود قريبًا.*href="\/en"/);
    assert.equal((await answer('https://testbrand.test/', { ...html, 'Accept-Language': 'fr-FR, ar;q=0.8, en;q=0.5' })).language, 'ar');
    assert.equal((await answer('https://testbrand.test/', html, 'HEAD')).text, '');
    // The brand's look, and nothing to fetch
    assert.match(english.text, /--bg:#eef4f8;--text:#10202c;--accent:#0b5c8c.*prefers-color-scheme:dark.*--bg:#0c1a24/);
    assert.match(english.text, /<p class="name">Test Brand<\/p>/, 'no mark: the name');
    assert.doesNotMatch(english.text, /(?:src|href)="(?:https?:)?\/\/|url\(/);
    for (const [url, headers, method] of [['https://testbrand.test/app.js', {}, 'GET'], ['https://testbrand.test/', html, 'POST'], ['https://api.testbrand.test/api/videos', html, 'GET']] as const) {
      assert.equal((await answer(url, headers, method)).text, 'Service Unavailable');
    }
  });

  it('a paused brand\'s admin stays open to platform admins only; everyone else gets the 503', async () => {
    remove();
    remove = registerTestTenant(testTenant('paused'));
    const asked: (string | null)[] = [];
    const admin = withTenancy({ fetch: async (_r: Request, env: unknown, _ctx: unknown) => new Response(`${currentTenantId()} ${tenantIdOf(env)}`) }, {
      pausedAccess: async (request, env) => {
        asked.push(`${currentTenantId()} ${tenantIdOf(env)}`);
        if (request.headers.has('X-Broken')) throw new Error('keys unavailable');
        return request.headers.get('Authorization') === 'Bearer platform-admin';
      },
    });
    const answer = async (url: string, headers: Record<string, string> = {}, method = 'GET') => {
      const res = await admin.fetch(new Request(url, { headers, method }), plainEnv(), {});
      return [res.status, await res.text()];
    };
    const platformAdmin = { Authorization: 'Bearer platform-admin' };
    for (const host of ['admin.testbrand.test', 'admin-api.testbrand.test']) {
      assert.deepEqual(await answer(`https://${host}/`, platformAdmin), [200, `${T} ${T}`], host);
      assert.deepEqual(await answer(`https://${host}/`, { Authorization: 'Bearer brand-admin' }), [503, 'Service Unavailable'], host);
      assert.deepEqual(await answer(`https://${host}/`), [503, 'Service Unavailable'], host);
      assert.deepEqual(await answer(`https://${host}/`, { ...platformAdmin, 'X-Broken': '1' }), [503, 'Service Unavailable'], `${host}: unknown is no`);
    }
    // A browser that isn't a platform admin's sees the "back soon" page on the admin site
    const [status, page] = await answer('https://admin.testbrand.test/', { Accept: 'text/html' });
    assert.equal(status, 503);
    assert.match(String(page), /Back soon/);
    // A CORS preflight carries no sign-in; the request after it is checked
    assert.equal((await answer('https://admin-api.testbrand.test/api/x', {}, 'OPTIONS'))[0], 200);
    // The site and its API stay closed, even to a platform admin
    for (const host of ['testbrand.test', 'api.testbrand.test']) assert.equal((await answer(`https://${host}/`, platformAdmin))[0], 503);
    assert.ok(asked.every((who) => who === `${T} ${T}`), 'asked for the brand, with its env');
    // Without the option a paused admin is closed to everyone
    assert.deepEqual(await (async () => { const res = await worker.fetch(new Request('https://admin.testbrand.test/', { headers: platformAdmin }), plainEnv(), {}); return res.status; })(), 503);
  });

  it('lets the entry rewrite or refuse the request first', async () => {
    const next = withTenancy({ fetch: async (_r: Request, env: unknown, _ctx: unknown) => new Response(tenantIdOf(env)) }, {
      incoming: async (request) => (request.url.includes('bad') ? null : new Request('https://testbrand.test/')),
    });
    assert.equal(await (await next.fetch(new Request('https://v1-web.me.workers.dev/'), plainEnv(), {})).text(), T);
    assert.equal((await next.fetch(new Request('https://v1-web.me.workers.dev/bad'), plainEnv(), {})).status, 421);
  });

  it('has a rule for every handler it wraps', () => {
    assert.throws(() => withTenancy({ email: () => undefined }), /no rule for a "email" handler/);
  });
});

describe('queues', () => {
  const message = (id: string, body: unknown, tenant?: string) => {
    const log: string[] = [];
    return { id, attempts: 1, timestamp: new Date(0), body: tenant ? { __aunTenant: tenant, v: 1, body } : body, log, ack: () => void log.push('ack'), retry: (o?: { delaySeconds?: number }) => void log.push(`retry${o?.delaySeconds ?? ''}`) };
  };
  type Msg = ReturnType<typeof message>;
  type Batch = { queue: string; messages: Msg[]; ackAll(): void; retryAll(): void };
  const batchOf = (...messages: Msg[]): Batch => ({ queue: 'q', messages, ackAll() {}, retryAll() {} });

  it("hands Al Ummah Now's batch over untouched", async () => {
    const batch = batchOf(message('1', { a: 1 }));
    let got: unknown;
    await withTenancy({ queue: (b: Batch, _e: unknown, _c: unknown) => { got = b; } }).queue(batch, plainEnv(), {});
    assert.equal(got, batch);
  });

  it('splits by tenant, and one tenant\'s failure retries only what it left undecided', async () => {
    const ms = [message('1', 'a'), message('2', 'b', T), message('3', 'c'), message('4', 'd', T), message('5', 'e', 'gone')];
    const calls: unknown[] = [];
    await withTenancy({
      queue: async (b: Batch, env: unknown, _c: unknown) => {
        calls.push([tenantIdOf(env), currentTenantId(), b.messages.map((m) => m.body)]);
        b.messages[0].ack();
        if (tenantIdOf(env) === T) throw new Error('down');
      },
    }).queue(batchOf(...ms), plainEnv(), {});
    assert.deepEqual(calls, [['default', 'default', ['a', 'c']], [T, T, ['b', 'd']]]);
    assert.deepEqual(ms.map((m) => m.log), [['ack'], ['ack'], ['ack'], ['retry'], ['retry3600']]);
  });

  it('lets a batch of one tenant fail as a whole, and a message keep its own delay', async () => {
    const one = message('1', 'a', T);
    await assert.rejects(async () => withTenancy({ queue: async (_b: Batch, _e: unknown, _c: unknown) => { throw new Error('down'); } }).queue(batchOf(one), plainEnv(), {}), /down/);
    assert.deepEqual(one.log, []);
    await withTenancy({ queue: async (b: Batch, _e: unknown, _c: unknown) => b.messages[0].retry({ delaySeconds: 5 }) }).queue(batchOf(one), plainEnv(), {});
    assert.deepEqual(one.log, ['retry5']);
  });
});

describe('schedules', () => {
  it('run once per active tenant, and one failure does not stop the next', async () => {
    const ran: string[] = [];
    const scheduled = async (_c: unknown, env: unknown, _x: unknown) => {
      ran.push(tenantIdOf(env));
      if (tenantIdOf(env) === 'default') throw new Error('down');
    };
    await assert.rejects(withTenancy({ scheduled }).scheduled({}, plainEnv(), {}), /down/);
    assert.deepEqual(ran, ['default', T]);
    ran.length = 0;
    await assert.rejects(withTenancy({ scheduled }, { platform: true }).scheduled({}, plainEnv(), {}));
    assert.deepEqual(ran, ['default'], 'a platform Worker runs once');
    remove();
    remove = registerTestTenant(testTenant('paused'));
    ran.length = 0;
    await assert.rejects(withTenancy({ scheduled }).scheduled({}, plainEnv(), {}));
    assert.deepEqual(ran, ['default'], 'a paused tenant has no schedules');
  });
});

describe('Durable Objects', () => {
  const object = (name: string | undefined, kv = new Map<string, unknown>()) => ({ id: { name }, storage: { kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => void kv.set(k, v) } }, kv });

  it('read their tenant from the name, and keep it for a start without one', () => {
    const first = object('aun-t/testbrand/views:1');
    assert.equal(tenantIdOf(tenantObjectEnv(first, plainEnv())), T);
    assert.equal(tenantIdOf(tenantObjectEnv(object(undefined, first.kv), plainEnv())), T);
  });

  it('run every method for their tenant, the runtime\'s calls to a base class too', async () => {
    const seen: string[] = [];
    const hook = () => (globalThis as { [key: symbol]: (() => string | null) | undefined })[Symbol.for('aun.currentTenant')]?.();
    class Base {
      env: unknown;
      constructor(env: unknown) { this.env = env; }
      async alarm() { await Promise.resolve(); seen.push(`alarm ${currentTenantId()}`); }
    }
    class Counter extends Base {
      get size() { return 1; }
      async add(n: number) { await Promise.resolve(); seen.push(`add ${currentTenantId()} ${hook()}`); return this.double(n); }
      private double(n: number) { return n * 2; }
    }
    objectRunsForTenant(Counter);
    const mine = new Counter(tenantEnv(plainEnv(), T));
    const theirs = new Counter(plainEnv());
    assert.deepEqual(await Promise.all([mine.add(2), theirs.add(3)]), [4, 6]);
    await mine.alarm();
    assert.equal(mine.size, 1);
    assert.deepEqual(seen.sort(), ['add default default', `add ${T} ${T}`, `alarm ${T}`]);
    await new Base(tenantEnv(plainEnv(), T)).alarm();
    assert.equal(seen.at(-1), 'alarm null', 'the base class itself is left alone');
  });

  it("store nothing for Al Ummah Now's, with a name or without", () => {
    const env = plainEnv();
    for (const ctx of [object('views:1'), object(undefined), object('aun-t/')]) {
      assert.equal(tenantObjectEnv(ctx, env), env);
      assert.equal(ctx.kv.size, 0);
    }
  });
});

describe('process.env', () => {
  it("gives a tenant its own values during its request, and keeps its writes out of everyone's", async () => {
    const before = process.env;
    process.env = { ...before, API_URL: 'aun', NODE_ENV: 'test' };
    try {
      const env = { ...plainEnv(), API_URL: 'aun' };
      installTenantProcessEnv(env);
      const read = withTenancy({
        fetch: async (_r: Request, _e: unknown, _c: unknown) => {
          const value = `${process.env.API_URL} ${process.env.NODE_ENV}`;
          process.env.API_URL = 'written';
          return new Response(value);
        },
      });
      assert.equal(await (await read.fetch(new Request('https://testbrand.test/'), env, {})).text(), 'https://api.testbrand.test test');
      assert.equal(process.env.API_URL, 'aun');
    } finally {
      process.env = before;
    }
  });
});
