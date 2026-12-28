/**
 * /api/platform-limits (#1430; videos admin → Platform settings): every admin role reads the rate
 * limits and community upload sizes; super admins (ops:manage) change rate limits, admins
 * (settings:manage) change upload sizes; every change is audited before api-videos is called and
 * the row is dropped when api-videos refuses it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { COLLABORATOR_LIMIT_AUDIT_KEY, collaboratorLimitView, COMMENT_APPROVAL_AUDIT_KEY, commentApprovalView, COMMUNITY_UPLOAD_LIMITS_AUDIT_KEY, EDGE_RATE_LIMIT_CEILINGS, EDGE_RATE_LIMITS_AUDIT_KEY, edgeRateLimitsView, communityUploadLimitsView } from '@al-ummah/shared-types';
import platformLimitsRouter from '../src/routers/platformLimits.router';
import { sqliteD1 } from './d1-sqlite';

function setup(roles: string[], putStatus = 200, getStatus = 200) {
  const calls: { path: string; method: string; body: any }[] = [];
  let rate = edgeRateLimitsView(null);
  let community = communityUploadLimitsView(null);
  let collaborators = collaboratorLimitView(null);
  let approval = commentApprovalView(null);
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const url = new URL(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: url.pathname, method, body });
        if (method === 'GET' && getStatus !== 200) {
          return new Response(JSON.stringify({ success: false, code: 'storage_unavailable', error: 'unavailable' }), { status: getStatus });
        }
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
        if (url.pathname === '/internal/platform-limits/collaborators') {
          if (method === 'PUT') collaborators = collaboratorLimitView({ max: body.max, updatedAt: '2026-12-28T12:00:00.000Z', updatedBy: body.actorId });
          return new Response(JSON.stringify({ success: true, result: collaborators }));
        }
        if (url.pathname === '/internal/platform-limits/comment-approval') {
          if (method === 'PUT') approval = commentApprovalView({ required: body.required, updatedAt: '2026-12-28T12:00:00.000Z', updatedBy: body.actorId });
          return new Response(JSON.stringify({ success: true, result: approval }));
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
    // Both sides whole: every binding, the ceiling where nothing is stored
    assert.deepEqual(JSON.parse(rows[0].new_value), { ...EDGE_RATE_LIMIT_CEILINGS, COMMENT_LIMITER: 5 });
    assert.deepEqual(JSON.parse(rows[0].old_value), { ...EDGE_RATE_LIMIT_CEILINGS });
    const history = (await (await req('/api/platform-limits/history?key=rate-limits')).json()) as { result: { entries: { actorId: string }[] } };
    assert.equal(history.result.entries[0]?.actorId, 'user-1');
  });

  it('drops the audit row when api-videos refuses', async () => {
    const { req, audit } = setup(['super_admin'], 400);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }))).status, 400);
    assert.equal((await audit()).length, 0);
  });
});

describe('rate limits: saves change only what changed (#2436 S5)', () => {
  it('a partial change keeps the other stored limits', async () => {
    const { req, calls } = setup(['super_admin']);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }))).status, 200);
    const res = await req('/api/platform-limits/rate-limits', put({ limits: { SEARCH_LIMITER: 60 } }));
    assert.equal(((await res.json()) as { changed: boolean }).changed, true);
    const puts = calls.filter((c) => c.method === 'PUT');
    assert.deepEqual(puts[1].body.limits, { COMMENT_LIMITER: 5, SEARCH_LIMITER: 60 });
  });

  it('a value at its ceiling clears that limit back to the default', async () => {
    const { req, calls } = setup(['super_admin']);
    await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5, SEARCH_LIMITER: 60 } }));
    await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 10 } }));
    assert.deepEqual(calls.filter((c) => c.method === 'PUT')[1].body.limits, { SEARCH_LIMITER: 60 });
  });

  it('the same values again are a no-op: nothing forwarded, nothing audited', async () => {
    const { req, calls, audit } = setup(['super_admin']);
    await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }));
    for (const limits of [{ COMMENT_LIMITER: 5 }, {}, { SEARCH_LIMITER: 120 }]) {
      const res = await req('/api/platform-limits/rate-limits', put({ limits }));
      assert.equal(res.status, 200);
      const body = (await res.json()) as { changed: boolean; result: { canEdit: boolean } };
      assert.equal(body.changed, false, JSON.stringify(limits));
      assert.equal(body.result.canEdit, true);
    }
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
    assert.equal((await audit()).length, 1);
  });

  it('going back to the ceiling is audited with the ceiling on the new side (Comments 5 → 10)', async () => {
    const { req, audit } = setup(['super_admin']);
    await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }));
    await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 10 } }));
    const rows = await audit();
    assert.equal(rows.length, 2);
    assert.equal(JSON.parse(rows[1].old_value).COMMENT_LIMITER, 5);
    assert.equal(JSON.parse(rows[1].new_value).COMMENT_LIMITER, 10);
  });

  it('when the stored values can’t be read, a change is refused: nothing merged onto the defaults, nothing audited', async () => {
    const { req, calls, audit } = setup(['super_admin'], 200, 503);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }))).status, 503);
    assert.equal((await req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 12 }))).status, 503);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
    assert.equal((await audit()).length, 0);
    assert.equal((await req('/api/platform-limits/rate-limits')).status, 503, 'the read fails closed too');
  });

  it('a failure on the videos side (5xx) keeps the audit row, marked failed', async () => {
    const { req, audit } = setup(['super_admin'], 503);
    assert.equal((await req('/api/platform-limits/rate-limits', put({ limits: { COMMENT_LIMITER: 5 } }))).status, 503);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0].new_value), { ...EDGE_RATE_LIMIT_CEILINGS, COMMENT_LIMITER: 5, failed: true });
    const history = (await (await req('/api/platform-limits/history?key=rate-limits')).json()) as { result: { entries: { newValue: string }[] } };
    assert.equal(JSON.parse(history.result.entries[0].newValue).failed, true);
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

  it('the sizes in force again are a no-op, like rate limits: the defaults with nothing stored, or the stored sizes', async () => {
    const { req, calls, audit } = setup(['Admin']);
    const defaults = await req('/api/platform-limits/community-uploads', put({ imageMb: 5, gifMb: 10 }));
    assert.equal(defaults.status, 200);
    assert.equal(((await defaults.json()) as { changed: boolean }).changed, false, 'nothing stored: the defaults are already in force');
    assert.equal(((await (await req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 12 }))).json()) as { changed: boolean }).changed, true);
    const again = await req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 12 }));
    assert.equal(((await again.json()) as { changed: boolean }).changed, false);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
    assert.equal((await audit()).length, 1);
  });

  it('a failure on the videos side (5xx) keeps the audit row, marked failed; a refusal drops it', async () => {
    const failed = setup(['Admin'], 500);
    assert.equal((await failed.req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 12 }))).status, 500);
    const rows = await failed.audit();
    assert.deepEqual(JSON.parse(rows[0].new_value), { imageMb: 6, gifMb: 12, failed: true });
    const refused = setup(['Admin'], 400);
    assert.equal((await refused.req('/api/platform-limits/community-uploads', put({ imageMb: 6, gifMb: 12 }))).status, 400);
    assert.equal((await refused.audit()).length, 0);
  });
});

describe('comment approval', () => {
  const PATH = '/api/platform-limits/comment-approval';

  it('every admin role reads it, off until set; only settings:manage changes it', async () => {
    for (const [role, canEdit] of [['moderator', false], ['Admin', true], ['super_admin', true]] as const) {
      const { req, calls, audit } = setup([role]);
      const view = (await (await req(PATH)).json()) as { result: { required: boolean; canEdit: boolean } };
      assert.deepEqual([view.result.required, view.result.canEdit], [false, canEdit], role);
      assert.equal((await req(PATH, put({ required: true }))).status, canEdit ? 200 : 403);
      assert.equal(calls.filter((c) => c.method === 'PUT').length, canEdit ? 1 : 0);
      assert.equal((await audit()).length, canEdit ? 1 : 0);
    }
  });

  it('a change is forwarded with who made it, audited old to new, and in the history; the same value is not', async () => {
    const { req, calls, audit } = setup(['Admin']);
    for (const bad of [{}, { required: 'yes' }, { required: null }]) assert.equal((await req(PATH, put(bad))).status, 400);
    const saved = (await (await req(PATH, put({ required: true }))).json()) as { changed: boolean; result: { required: boolean; updatedBy: string; updatedAt: string } };
    assert.deepEqual([saved.changed, saved.result.required, saved.result.updatedBy, !!saved.result.updatedAt], [true, true, 'user-1', true]);
    assert.deepEqual(calls.find((c) => c.method === 'PUT')!.body, { required: true, actorId: 'user-1' });
    assert.equal(((await (await req(PATH, put({ required: true }))).json()) as { changed: boolean }).changed, false);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].key, JSON.parse(rows[0].old_value), JSON.parse(rows[0].new_value), rows[0].actor_id], [COMMENT_APPROVAL_AUDIT_KEY, { required: false }, { required: true }, 'user-1']);
    const history = (await (await req('/api/platform-limits/history?key=comment-approval')).json()) as { result: { entries: { actorId: string }[] } };
    assert.equal(history.result.entries.length, 1);
  });

  it('nothing is saved while the stored value cannot be read, and a failed save says so in the audit', async () => {
    const unread = setup(['Admin'], 200, 503);
    assert.equal((await unread.req(PATH)).status, 503);
    assert.equal((await unread.req(PATH, put({ required: true }))).status, 503);
    assert.equal((await unread.audit()).length, 0);
    const failed = setup(['Admin'], 503);
    assert.equal((await failed.req(PATH, put({ required: true }))).status, 503);
    assert.deepEqual(JSON.parse((await failed.audit())[0].new_value), { required: true, failed: true });
  });
});

describe('collaborators on one video (AUN-958)', () => {
  const PATH = '/api/platform-limits/collaborators';
  it('every role reads the limit; admins change it within its range, audited; the same value is no change', async () => {
    const { req, calls, audit } = setup(['Admin']);
    const view = (await (await req(PATH)).json()) as { result: { max: number; canEdit: boolean } };
    assert.deepEqual([view.result.max, view.result.canEdit], [10, true]);
    for (const max of [0, 21, 2.5, '5', undefined]) assert.equal((await req(PATH, put({ max }))).status, 400, String(max));
    assert.equal(((await (await req(PATH, put({ max: 10 }))).json()) as { changed: boolean }).changed, false);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 0);
    assert.equal((await req(PATH, put({ max: 5 }))).status, 200);
    assert.equal((await req(PATH, put({ max: 10, undo: true }))).status, 200);
    assert.deepEqual(calls.filter((c) => c.method === 'PUT').map((c) => c.body), [{ max: 5, actorId: 'user-1' }, { max: 10, actorId: 'user-1' }]);
    const rows = await audit();
    assert.deepEqual(rows.map((r: any) => [r.key, JSON.parse(r.old_value), JSON.parse(r.new_value)]), [
      [COLLABORATOR_LIMIT_AUDIT_KEY, { max: 10, isDefault: true }, { max: 5 }],
      [COLLABORATOR_LIMIT_AUDIT_KEY, { max: 5, isDefault: false }, { max: 10, undo: true }],
    ]);
    assert.equal(((await (await req('/api/platform-limits/history?key=collaborators')).json()) as { result: { entries: unknown[] } }).result.entries.length, 2);
  });

  it('a moderator cannot change it, and a refused change leaves no audit row', async () => {
    const moderator = setup(['moderator']);
    assert.equal((await moderator.req(PATH, put({ max: 5 }))).status, 403);
    assert.equal(moderator.calls.length, 0);
    const refused = setup(['Admin'], 400);
    assert.equal((await refused.req(PATH, put({ max: 5 }))).status, 400);
    assert.equal((await refused.audit()).length, 0);
  });
});
