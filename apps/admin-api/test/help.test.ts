/**
 * /api/help (wiki AUN-ADMIN-HELP AH-22): every admin role reads the guide synced from the wiki (the copy,
 * its bundles, its pictures, Help status); "Sync now" needs help:sync, is audited, and its audit row is
 * dropped when api-videos cannot queue the run.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { adminHelpKeys, type AdminHelpPointer } from '@al-ummah/shared-types';
import router from '../src/routers/help.router';
import { sqliteD1 } from './d1-sqlite';

const keys = adminHelpKeys('videos-admin');
const commit = 'a'.repeat(40);

function bucket(initial: Record<string, string | Uint8Array> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key: string) {
      const v = store.get(key);
      if (v === undefined) return null;
      const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : v;
      return { body: new Blob([bytes]).stream(), json: async () => JSON.parse(new TextDecoder().decode(bytes)) };
    },
  };
}

const pointer: AdminHelpPointer = {
  schema: 1,
  app: 'videos-admin',
  commit,
  commitDate: '2026-12-09T10:00:00Z',
  syncedAt: '2026-12-09T10:05:00Z',
  jobId: 'job-1',
  pages: 3,
  bundles: { en: { key: keys.bundle(commit, 'en'), sha256: 'e'.repeat(64), bytes: 20 }, ar: { key: keys.bundle(commit, 'ar'), sha256: 'f'.repeat(64), bytes: 20 } },
  pictures: {},
  previous: null,
};

function setup(roles: string[], opts: { synced?: boolean; videosDown?: boolean } = {}) {
  const reports = sqliteD1();
  const calls: string[] = [];
  const files: Record<string, string | Uint8Array> = opts.synced === false ? {} : { [keys.current]: JSON.stringify(pointer), [keys.bundle(commit, 'en')]: '{"locale":"en"}', [keys.bundle(commit, 'ar')]: '{"locale":"ar"}', [keys.picture('0123456789abcdef')]: new Uint8Array([82, 73, 70, 70]) };
  const env = {
    REPORTS_DB: reports,
    INTERNAL_API_KEY: 'k',
    global_settings: bucket(files),
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const path = new URL(input).pathname;
        calls.push(`${init?.method ?? 'GET'} ${path}`);
        if (opts.videosDown) return Response.json({ success: false, error: 'down' }, { status: 503 });
        if (path === '/internal/help/status') return Response.json({ success: true, result: { current: pointer, check: { checkedAt: '2026-12-09T10:10:00Z', etag: null, result: 'unchanged', commit, error: null, failures: 0 }, jobs: [], needsActionKey: 'help-sync' } });
        if (path === '/internal/help/sync') return Response.json({ success: true, result: { job: { id: 'job-2' }, existing: false } }, { status: 202 });
        return Response.json({ success: false }, { status: 404 });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/help', router);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => ((await reports.prepare("SELECT key, new_value FROM site_settings_log WHERE key LIKE 'content:help:%'").all<any>()).results ?? []).map((r: any) => ({ key: r.key, action: JSON.parse(r.new_value).action, ...(JSON.parse(r.new_value).details?.failed ? { failed: true } : {}) }));
  return { req, calls, audit };
}

describe('/api/help', () => {
  it('a moderator reads the copy, both bundles and a picture', async () => {
    const { req } = setup(['moderator']);
    const copy = ((await (await req('/api/help/copy')).json()) as any).result;
    assert.equal(copy.commit, commit);
    assert.equal(copy.pages, 3);
    assert.equal(copy.bundles.en.key, undefined, 'storage keys stay on the server');
    const en = await req('/api/help/bundle/en');
    assert.equal(en.status, 200);
    assert.equal(en.headers.get('etag'), `"${'e'.repeat(64)}"`);
    assert.equal(en.headers.get('x-help-commit'), commit);
    assert.deepEqual(await en.json(), { locale: 'en' });
    assert.deepEqual(await (await req('/api/help/bundle/ar')).json(), { locale: 'ar' });
    const pic = await req('/api/help/pictures/0123456789abcdef.webp');
    assert.equal(pic.status, 200);
    assert.equal(pic.headers.get('content-type'), 'image/webp');
    assert.match(String(pic.headers.get('cache-control')), /immutable/);
    assert.equal(pic.headers.get('x-content-type-options'), 'nosniff');
  });

  it('answers 304 for a bundle the browser has, and refuses unknown languages and picture names', async () => {
    const { req } = setup(['admin']);
    assert.equal((await req('/api/help/bundle/en', { headers: { 'If-None-Match': `"${'e'.repeat(64)}"` } })).status, 304);
    // Weak tags, lists and * match too (a proxy may weaken the ETag)
    assert.equal((await req('/api/help/bundle/en', { headers: { 'If-None-Match': `W/"${'e'.repeat(64)}"` } })).status, 304);
    assert.equal((await req('/api/help/bundle/en', { headers: { 'If-None-Match': `"old", W/"${'e'.repeat(64)}"` } })).status, 304);
    assert.equal((await req('/api/help/bundle/en', { headers: { 'If-None-Match': '*' } })).status, 304);
    assert.equal((await req('/api/help/bundle/en', { headers: { 'If-None-Match': `"${'f'.repeat(64)}"` } })).status, 200);
    assert.equal((await req('/api/help/bundle/fr')).status, 400);
    assert.equal((await req('/api/help/pictures/..%2Fcurrent.json')).status, 400);
    assert.equal((await req('/api/help/pictures/ffffffffffffffff')).status, 404);
  });

  it('the copy is always asked again, and Help status and Sync now are never cached', async () => {
    const { req } = setup(['admin']);
    assert.equal((await req('/api/help/copy')).headers.get('cache-control'), 'private, no-cache');
    assert.equal((await req('/api/help/sync')).headers.get('cache-control'), 'private, no-store');
    assert.equal((await req('/api/help/sync', { method: 'POST' })).headers.get('cache-control'), 'private, no-store');
  });

  it('before the first sync: no copy, and the bundles say so', async () => {
    const { req } = setup(['admin'], { synced: false });
    assert.equal(((await (await req('/api/help/copy')).json()) as any).result, null);
    assert.equal((await req('/api/help/bundle/en')).status, 404);
  });

  it('Help status: a moderator sees it without Sync now and cannot sync', async () => {
    const { req, audit, calls } = setup(['moderator']);
    const status = ((await (await req('/api/help/sync')).json()) as any).result;
    assert.equal(status.canSync, false);
    assert.equal(status.copy.commit, commit);
    assert.equal(status.check.result, 'unchanged');
    assert.equal((await req('/api/help/sync', { method: 'POST' })).status, 403);
    assert.deepEqual(await audit(), []);
    assert.ok(!calls.includes('POST /internal/help/sync'));
  });

  it('an admin syncs now: audited and queued on api-videos', async () => {
    const { req, audit, calls } = setup(['admin']);
    assert.equal(((await (await req('/api/help/sync')).json()) as any).result.canSync, true);
    const res = await req('/api/help/sync', { method: 'POST' });
    assert.equal(res.status, 202, await res.clone().text());
    assert.equal(((await res.json()) as any).result.job.id, 'job-2');
    assert.ok(calls.includes('POST /internal/help/sync'));
    assert.deepEqual(await audit(), [{ key: 'content:help:sync', action: 'sync-now' }]);
  });

  it('keeps the audit row, marked failed, when api-videos cannot say it queued the run', async () => {
    const { req, audit } = setup(['super_admin'], { videosDown: true });
    const res = await req('/api/help/sync', { method: 'POST' });
    assert.equal(res.status, 502);
    assert.deepEqual(await audit(), [{ key: 'content:help:sync', action: 'sync-now', failed: true }]);
  });
});
