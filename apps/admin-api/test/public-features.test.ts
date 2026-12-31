/**
 * GET /public/features (lib/public-features.ts) and the newsletter's feature_off answers: www hides
 * the newsletter (footer, pages) unless it can actually send; unsubscribe keeps working regardless.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { forgetFeatureSwitches } from '@al-ummah/shared-types';
import { publicFeatures, publicFeaturesRoute } from '../src/lib/public-features';
import newsletterInternal from '../src/endpoints/newsletter/NewsletterInternal';
import { sqliteD1 } from './d1-sqlite';

function featureSwitchesDb() {
  const raw = new DatabaseSync(':memory:');
  const dir = join(process.cwd(), '..', 'api-videos', 'migrations', 'search');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    raw.exec(readFileSync(join(dir, f), 'utf8'));
  }
  const run = (sql: string, args: unknown[]) => {
    const stmt = raw.prepare(sql);
    const params = args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a)) as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: stmt.all(...params).map((r) => ({ ...r })), success: true };
    stmt.run(...params);
    return { results: [], success: true };
  };
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...next: unknown[]) => stmt(sql, next),
    first: async () => (run(sql, args).results[0] as unknown) ?? null,
    all: async () => run(sql, args),
    run: async () => run(sql, args),
  });
  return { raw, d1: { prepare: (sql: string) => stmt(sql) } as unknown as D1Database };
}

const queue = { sendBatch: async () => {} };
const on = { RESEND_API_KEY: 'k', INTERNAL_API_KEY: 'internal-key', CONTACT_MAIL_QUEUE: queue };

describe('publicFeatures', () => {
  it('newsletter is on when Resend, the mail queue and the internal key are all there', async () => {
    assert.deepEqual(await publicFeatures(on as never), { newsletter: true, appDownloads: false });
  });
  it('newsletter is off when any of them is missing or empty', async () => {
    assert.equal((await publicFeatures({ ...on, RESEND_API_KEY: undefined } as never)).newsletter, false);
    assert.equal((await publicFeatures({ ...on, RESEND_API_KEY: '' } as never)).newsletter, false);
    assert.equal((await publicFeatures({ ...on, INTERNAL_API_KEY: undefined } as never)).newsletter, false);
    assert.equal((await publicFeatures({ ...on, CONTACT_MAIL_QUEUE: undefined } as never)).newsletter, false);
  });
  it('reads Secrets Store bindings, and a failing binding counts as missing', async () => {
    const ok = { get: async () => 'secret' };
    const broken = { get: async () => { throw new Error('store down'); } };
    assert.equal((await publicFeatures({ ...on, RESEND_API_KEY: ok, INTERNAL_API_KEY: ok } as never)).newsletter, true);
    assert.equal((await publicFeatures({ ...on, RESEND_API_KEY: broken } as never)).newsletter, false);
  });
});

describe('GET /public/features', () => {
  const app = (env: Record<string, unknown>) => {
    const a = new Hono();
    a.get('/public/features', (c) => publicFeaturesRoute(c as never));
    return (path: string) => a.request(path, {}, env);
  };
  it('answers cached briefly at the edge', async () => {
    const res = await app(on)('/public/features');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=30');
    assert.deepEqual(await res.json(), { newsletter: true, appDownloads: false });
  });
  it('says off when unconfigured', async () => {
    const res = await app({})('/public/features');
    assert.deepEqual(await res.json(), { newsletter: false, appDownloads: false });
  });
  it('names the store pages on production, whatever the downloads switch says, and none elsewhere', async () => {
    const res = await app({ ...on, ENVIRONMENT: 'production' })('/public/features');
    const play = 'https://play.google.com/store/apps/details?id=net.alummahnow.app';
    assert.deepEqual(await res.json(), {
      newsletter: true,
      appDownloads: false,
      stores: [{ app: 'viewer', store: 'googlePlay', url: { en: `${play}&hl=en`, ar: `${play}&hl=ar` } }],
    });
    for (const ENVIRONMENT of ['qa', 'stage']) {
      assert.deepEqual(await (await app({ ...on, ENVIRONMENT })('/public/features')).json(), { newsletter: true, appDownloads: false });
    }
  });
  it('hides appDownloads when the switch is on but the catalogue is empty, and shows it once non-empty', async () => {
    forgetFeatureSwitches();
    const { raw, d1 } = featureSwitchesDb();
    raw.exec("INSERT OR REPLACE INTO feature_switches (key, enabled, updated_at, updated_by) VALUES ('appDownloads', 1, '2026-12-02T00:00:00Z', 'test')");
    const emptyRes = await app({
      ...on,
      SEARCH_DB: d1,
      VIDEOS: { fetch: async () => new Response(JSON.stringify({ success: false, code: 'feature_off' }), { status: 404 }) },
    })('/public/features');
    assert.equal(((await emptyRes.json()) as any).appDownloads, false);

    const populatedRes = await app({
      ...on,
      SEARCH_DB: d1,
      VIDEOS: { fetch: async () => new Response(JSON.stringify({ updatedAt: null, files: [{ app: 'viewer' }] }), { status: 200 }) },
    })('/public/features');
    assert.equal(((await populatedRes.json()) as any).appDownloads, true);
    forgetFeatureSwitches();
  });
});

describe('/internal/newsletter while the newsletter is off', () => {
  const call = async (path: string, body: unknown, env: Record<string, unknown>) => {
    const a = new Hono();
    a.route('/internal/newsletter', newsletterInternal as never);
    return a.request(`/internal/newsletter${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': 'internal-key' }, body: JSON.stringify(body) }, env);
  };
  const off = { REPORTS_DB: sqliteD1(), ENVIRONMENT: 'production', INTERNAL_API_KEY: 'internal-key', TURNSTILE_MODE: 'off', CONTACT_MAIL_QUEUE: queue };
  const token = 'a'.repeat(40);

  it('subscribe and confirm answer 404 feature_off', async () => {
    for (const [path, body] of [['/subscribe', { email: 'person@example.org', locale: 'en' }], ['/confirm', { token }]] as const) {
      const res = await call(path, body, off);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { success: false, code: 'feature_off' });
    }
  });
  it('unsubscribe still works', async () => {
    const res = await call('/unsubscribe', { token }, off);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { result: { status: string } }).result.status, 'invalid');
  });
  it('still needs the internal key first', async () => {
    const a = new Hono();
    a.route('/internal/newsletter', newsletterInternal as never);
    const res = await a.request('/internal/newsletter/subscribe', { method: 'POST', body: '{}' }, off);
    assert.equal(res.status, 401);
  });
});
