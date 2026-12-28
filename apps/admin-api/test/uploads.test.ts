/** GET /api/uploads: who may read it, and that a hidden video never shows (routers/uploads.router.ts). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import uploadsRouter from '../src/routers/uploads.router';
import { sqliteD1 } from './d1-sqlite';

const HIDDEN = '912859ed-e618-4d04-8438-874a74a251dd';
const OTHER = '00000000-0000-4000-8000-000000000002';

function setup(roles: string[], status = 200) {
  const calls: { path: string; method: string; body: any }[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const url = new URL(input);
        calls.push({ path: url.pathname + url.search, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
        // An api-videos that forgot to leave the hidden one out
        return Response.json(status === 200 ? { success: true, result: { items: [{ videoId: HIDDEN }, { videoId: OTHER }], nextCursor: 'c' } } : { success: false, error: 'down' }, { status });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/uploads', uploadsRouter as never);
  return { calls, db: env.REPORTS_DB, get: (query = '') => app.request(`/api/uploads${query}`, {}, env as never) };
}

describe('GET /api/uploads', () => {
  it('needs videos:uploads', async () => {
    const { get, calls } = setup(['moderator']);
    assert.equal((await get()).status, 403);
    assert.equal(calls.length, 0);
  });

  it('leaves out a video under a takedown for an admin, before the page is cut and after; a super admin sees it', async () => {
    for (const [roles, shown, asked] of [
      [['Admin'], [OTHER], { path: '/internal/uploads/list', method: 'POST', body: { limit: 10, cursor: 'x', hide: [HIDDEN] } }],
      [['super_admin'], [HIDDEN, OTHER], { path: '/internal/uploads/list?limit=10&cursor=x', method: 'GET', body: null }],
    ] as const) {
      const { get, calls, db } = setup([...roles]);
      await db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('case-1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', ?)").bind(HIDDEN).run();
      const { result } = (await (await get('?limit=10&cursor=x')).json()) as any;
      assert.deepEqual([result.items.map((i: any) => i.videoId), result.nextCursor], [shown, 'c'], roles.join());
      assert.deepEqual(calls, [asked]);
    }
  });

  it('answers an error as an error, never an empty list', async () => {
    const res = await setup(['Admin'], 503).get();
    assert.deepEqual([res.status, ((await res.json()) as any).success], [503, false]);
  });
});
