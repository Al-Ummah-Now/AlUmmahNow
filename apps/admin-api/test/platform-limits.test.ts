/**
 * /api/platform-limits (#1430; videos admin → Platform settings): every admin role reads the rate
 * limits and community upload sizes; super admins (ops:manage) change rate limits, admins
 * (settings:manage) change upload sizes; every change is audited before api-videos is called and
 * the row is dropped when api-videos refuses it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY, EDGE_RATE_LIMITS_AUDIT_KEY, edgeRateLimitsView, communityUploadLimitsView } from '@al-ummah/shared-types';
import platformLimitsRouter from '../src/routers/platformLimits.router';
import { sqliteD1 } from './d1-sqlite';

function setup(roles: string[], putStatus = 200) {
  const calls: { path: string; method: string; body: any }[] = [];
  let rate = edgeRateLimitsView(null);
  let community = communityUploadLimitsView(null);
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const url = new URL(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: url.pathname, method, body });
        if (method === 'PUT' && putStatus !== 200) {
          return new Response(JSON.stringify({ success: false, code: 'not_a_choice', field: 'X', error: 'refused' }), { status: putStatus });
        }
        if (url.pathname === '/internal/platform-limits/rate-limits') {
          if (method === 'PUT') rate = edgeRateLimitsView({ limits: body.limits, updatedAt: '2026-12-09T12:00:00.000Z', updatedBy: body.actorId });
          return new Response(JSON.stringify({ success: true, result: rate }));
        }
        if (url.pathname === '/internal/platform-limits/community-uploads') {
          if (method === 'PUT') community = communityUploadLimitsView({ imageMb: body.imageMb, gifMb: body.gifMb, updatedAt: '2026-12-09T12:00:00.000Z', updatedBy: body.actorId });
          return new Response(JSON.stringify({ success: true, result: community }));
        }
        return new Response('{}', { status: 404 });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'user-1', roles } as never);
    await next();
  });
  app.route('/api/platform-limits', platformLimitsRouter);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log').all<any>()).results ?? [];
  return { req, calls, audit };
}

const put = (json: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });

describe('rate limits', () => {
  it('every admin role reads them; canEdit only for super admins', async () => {
    for (const [roles, canEdit] of [[['moderator'], false], [['Admin'], false], [['super_admin'], true]] as const) {
      const res = await setup([...roles]).req('/api/platform-limits/rate-limits');
      assert.equal(res.status, 200);
      const body = (await res.json()) as { result: { canEdit: boolean; rows: unknown[] } };
      assert.equal(body.result.canEdit, canEdit, roles.join());
      assert.ok(body.result.rows.length > 0);
    }
  });

  it('an admin cannot change them; nothing forwarded or audited', async () => {
    const { req, calls, audit } = setup(['Admin']);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }))).status, 403);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
    assert.equal((await audit()).length, 0);
  });

  it('a super admin change is checked, forwarded with the actor and audited old → new', async () => {
    const { req, calls, audit } = setup(['super_admin']);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 7 } }))).status, 400);
    const res = await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }));
    assert.equal(res.status, 200);
    assert.deepEqual(calls.find((c) => c.method === 'PUT')!.body, { limits: { COMMENT_LIMITER: 5 }, actorId: 'user-1' });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, EDGE_RATE_LIMITS_AUDIT_KEY);
    assert.equal(JSON.parse(rows[0].old_value).COMMENT_LIMITER, 10);
    assert.deepEqual(JSON.parse(rows[0].new_value), { COMMENT_LIMITER: 5 });
    const history = (await (await req('/api/platform-limits/history?key=rate-limits')).json()) as { result: { entries: { actorId: string }[] } };
    assert.equal(history.result.entries[0]?.actorId, 'user-1');
  });

  it('drops the audit row when api-videos refuses', async () => {
    const { req, audit } = setup(['super_admin'], 400);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }))).status, 400);
    assert.equal((await audit()).length, 0);
  });
});

describe('community upload sizes', () => {
  it('moderators read them, admins change them (audited), out of range is refused', async () => {
    const mod = setup(['moderator']);
    const view = (await (await mod.req('/api/platform-limits/community-uploads')).json()) as { result: { imageMb: number; gifMb: number; canEdit: boolean } };
    assert.deepEqual([view.result.imageMb, view.result.gifMb, view.result.canEdit], [5, 10, false]);
    assert.equal((await mod.req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 10 }))).status, 403);

    const { req, audit } = setup(['Admin']);
    const bad = await req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 30 }));
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { field: string }).field, 'gifMb');
    const ok = await req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 12 }));
    assert.equal(ok.status, 200);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY);
    assert.deepEqual(JSON.parse(rows[0].old_value), { imageMb: 5, gifMb: 10, isDefault: true });
    assert.deepEqual(JSON.parse(rows[0].new_value), { imageMb: 6, gifMb: 12 });
  });

  it('history needs a known key', async () => {
    const { req } = setup(['moderator']);
    assert.equal((await req('/api/platform-limits/history?key=other')).status, 400);
    assert.equal((await req('/api/platform-limits/history?key=community-uploads')).status, 200);
  });
});
