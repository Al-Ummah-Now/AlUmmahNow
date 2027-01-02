/**
 * /api/media/* (Delivery comparison, epic #687): media:manage permission,
 * forwarding to api-videos' /internal/media over the VIDEOS binding, audit
 * rows written first and dropped when api-videos fails, input validation.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import mediaRouter, { MEDIA_SETTINGS_AUDIT_KEY, MEDIA_VIDEO_AUDIT_PREFIX, parseSettingsInput } from '../src/routers/media.router';
import { hasPermission } from '../src/lib/roles';
import { SERVICE_RETRIES } from '../src/lib/errors-actions';
import { DEFAULT_MEDIA_SETTINGS } from '@al-ummah/shared-types';
import { sqliteD1 } from './d1-sqlite';
import { assertKeptAsFailed } from './audit-failed';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const SETTINGS = { mode: 'bunny', r2Percent: 10, assign: 'video', transcode: true };

type Answer = (path: string, method: string, body: any) => { status: number; json: unknown };
const ok = (result: unknown) => ({ status: 200, json: { success: true, result } });

function setup(roles: string[], answer: Answer = (path, method, body) => (path.endsWith('/settings') ? ok(method === 'PUT' ? { ...SETTINGS, ...body } : SETTINGS) : ok({ ok: true }))) {
  const calls: { path: string; method: string; body: any; key: string | null }[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const url = new URL(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const method = init?.method ?? 'GET';
        calls.push({ path: url.pathname + url.search, method, body, key: new Headers(init?.headers).get('X-API-Key') });
        const r = answer(url.pathname, method, body);
        return new Response(JSON.stringify(r.json), { status: r.status });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/media', mediaRouter);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, old_value, new_value, actor_id FROM site_settings_log').all<any>()).results ?? [];
  return { req, calls, audit, db: env.REPORTS_DB };
}

const send = (method: string, json: unknown): RequestInit => ({ method, body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });

describe('media:manage', () => {
  it('is granted to admins and super admins only', () => {
    assert.equal(hasPermission(['Admin'], 'media:manage'), true);
    assert.equal(hasPermission(['Super Admin'], 'media:manage'), true);
    assert.equal(hasPermission(['Moderator'], 'media:manage'), false);
    assert.equal(hasPermission([], 'media:manage'), false);
  });
});

describe('/api/media', () => {
  it('refuses moderators before calling api-videos', async () => {
    const { req, calls } = setup(['moderator']);
    for (const path of ['/api/media/summary', '/api/media/jobs', '/api/media/settings']) assert.equal((await req(path)).status, 403);
    assert.equal((await req('/api/media/retry', send('POST', { ids: [ID] }))).status, 403);
    assert.equal(calls.length, 0);
  });

  it('summary forwards a clamped period with the internal key', async () => {
    const { req, calls } = setup(['Admin']);
    assert.equal((await req('/api/media/summary?days=7')).status, 200);
    assert.equal(calls[0].path, '/internal/media/summary?days=7');
    assert.equal(calls[0].key, 'k');
    await req('/api/media/summary?days=9999');
    assert.equal(calls[1].path, '/internal/media/summary?days=120');
    await req('/api/media/summary');
    assert.equal(calls[2].path, '/internal/media/summary?days=30');
  });

  it('playback failures of one video are forwarded; moderators and bad ids never reach api-videos', async () => {
    const result = { split: { viewer: { total: 1, byStatus: { '403': 1 } }, bot: { total: 2, byStatus: {} }, unknown: { total: 0, byStatus: {} } }, items: [] };
    const { req, calls } = setup(['Admin'], () => ok(result));
    const res = await req(`/api/media/playback-failures/${ID}`);
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as any).result, result);
    assert.equal(calls[0].path, `/internal/media/playback/failures/${ID}`);
    assert.equal((await req('/api/media/playback-failures/bad%2F..%2Fx')).status, 400);
    assert.equal(calls.length, 1);
    const mod = setup(['moderator']);
    assert.equal((await mod.req(`/api/media/playback-failures/${ID}`)).status, 403);
    assert.equal(mod.calls.length, 0);
  });

  it('the playback failures list forwards who, refuses other values and keeps the items', async () => {
    const items = [{ videoId: ID, title: 'Tafsir', split: {}, lastAt: '2026-12-20T10:00:00.000Z' }];
    const { req, calls } = setup(['Admin'], () => ok({ items, counts: { videos: 1, viewerAny: 0, botOnly: 1 }, at: '2026-12-20T12:00:00.000Z' }));
    const res = await req('/api/media/playback-failures?who=bot-only');
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as any).result.items, items);
    assert.equal(calls[0].path, '/internal/media/playback/failures?who=bot-only');
    assert.equal((await req('/api/media/playback-failures?who=everyone')).status, 400);
    assert.equal(calls.length, 1);
    // A page at a time: the size and the start go through to api-videos, which checks them
    await req('/api/media/playback-failures?who=viewer&limit=25&offset=50');
    assert.equal(calls[1].path, '/internal/media/playback/failures?who=viewer&limit=25&offset=50');
  });

  it('playback failures: a video under a takedown is left out before the page is cut and from the counts, except for super admins', async () => {
    const taken = 'aaaaaaaa-1111-2222-3333-444444444444';
    const items = [
      { videoId: ID, title: 'Lesson', split: { viewer: { total: 1 } }, lastAt: 'x' },
      { videoId: taken, title: 'Held', split: { viewer: { total: 0 } }, lastAt: 'x' },
    ];
    // api-videos answers as it would: without the hidden videos, counted without them
    const answer = (_path: string, method: string, body: any) => {
      const hide = new Set<string>(method === 'POST' ? body.hide : []);
      const shown = items.filter((i) => !hide.has(i.videoId));
      return ok({ items: shown, counts: { videos: shown.length, viewerAny: shown.filter((i) => i.split.viewer.total > 0).length, botOnly: shown.filter((i) => i.split.viewer.total === 0).length }, at: 'x' });
    };
    for (const [roles, ids, counts, detail, call] of [
      [['admin'], [ID], { videos: 1, viewerAny: 1, botOnly: 0 }, 404, { method: 'POST', body: { who: 'viewer', limit: '10', offset: '20', hide: [taken] } }],
      [['super_admin'], [ID, taken], { videos: 2, viewerAny: 1, botOnly: 1 }, 200, { method: 'GET', body: null }],
    ] as const) {
      const s = setup([...roles], answer);
      await s.db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('case-1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', ?)").bind(taken).run();
      const list = (await (await s.req('/api/media/playback-failures?who=viewer&limit=10&offset=20')).json()) as any;
      assert.deepEqual(list.result.items.map((i: { videoId: string }) => i.videoId), ids, roles[0]);
      assert.deepEqual(list.result.counts, counts, `${roles[0]} counts`);
      assert.equal(s.calls[0].method, call.method, `${roles[0]} method`);
      assert.deepEqual(s.calls[0].body, call.body, `${roles[0]} body`);
      if (call.method === 'GET') assert.equal(s.calls[0].path, '/internal/media/playback/failures?who=viewer&limit=10&offset=20');
      assert.equal((await s.req(`/api/media/playback-failures/${taken}`)).status, detail, `${roles[0]} detail`);
    }
  });

  it('summary passes the live figures through, and asks for them alone with only=live', async () => {
    const live = { transcoding: 1, queued: 3, maxTranscodes: 2, oldestQueuedAt: '2026-11-11T11:45:00.000Z', oldestQueuedSeconds: 900, at: '2026-11-11T12:00:00.000Z' };
    const { req, calls } = setup(['Admin'], (path) => (path.endsWith('/summary') ? ok({ days: 30, jobs: null, qoe: [], costs: [], live }) : ok({})));
    const body = (await (await req('/api/media/summary')).json()) as { result: { live: unknown } };
    assert.deepEqual(body.result.live, live);
    await req('/api/media/summary?only=live');
    assert.equal(calls[1].path, '/internal/media/summary?days=30&only=live');
    await req('/api/media/summary?only=everything');
    assert.equal(calls[2].path, '/internal/media/summary?days=30');
  });

  it('HDR check: reading forwards, starting is audited with the actor, moderators may do neither', async () => {
    const { req, calls, audit } = setup(['admin']);
    assert.equal((await req('/api/media/hdr-check')).status, 200);
    assert.equal(calls[0].path, '/internal/media/hdr-check');
    assert.equal((await req('/api/media/hdr-check', send('POST', {}))).status, 200);
    assert.deepEqual(calls[1].body, { actorId: 'admin-1' });
    assert.equal((await audit()).length, 0, 'a check that did not start is no change');
    const started = setup(['admin'], () => ok({ started: true, run: null }));
    await started.req('/api/media/hdr-check', send('POST', {}));
    assert.deepEqual((await started.audit()).map((r) => [r.key, JSON.parse(r.new_value).action]), [['media:hdr-check', 'hdr_check']]);
    const moderator = setup(['moderator']);
    assert.equal((await moderator.req('/api/media/hdr-check')).status, 403);
    assert.equal((await moderator.req('/api/media/hdr-check', send('POST', {}))).status, 403);
    assert.equal(moderator.calls.length, 0);
    const failing = setup(['admin'], () => ({ status: 500, json: { success: false, error: 'boom' } }));
    assert.equal((await failing.req('/api/media/hdr-check', send('POST', {}))).status, 500);
    assert.equal((await failing.audit()).length, 0);
  });

  it('Make missing MP4s: super admins only; reading forwards, a start is audited, pressing twice is no change', async () => {
    for (const roles of [['admin'], ['moderator']]) {
      const denied = setup(roles);
      assert.equal((await denied.req('/api/media/mp4-missing')).status, 403, roles[0]);
      assert.equal((await denied.req('/api/media/mp4-missing', send('POST', {}))).status, 403, roles[0]);
      assert.equal(denied.calls.length, 0);
    }
    const { req, calls, audit } = setup(['super_admin']);
    assert.equal((await req('/api/media/mp4-missing')).status, 200);
    assert.equal(calls[0].path, '/internal/media/mp4-missing');
    assert.equal((await req('/api/media/mp4-missing', send('POST', {}))).status, 200);
    assert.deepEqual(calls[1].body, { actorId: 'admin-1' });
    assert.equal((await audit()).length, 0, 'a run that did not start (one is going) is no change');
    const started = setup(['super_admin'], () => ok({ started: true, run: { runId: 'mp4m-1' } }));
    const body = (await (await started.req('/api/media/mp4-missing', send('POST', {}))).json()) as any;
    assert.equal(body.result.started, true);
    assert.deepEqual((await started.audit()).map((r) => [r.key, JSON.parse(r.new_value).action]), [['media:mp4-missing', 'mp4_missing']]);
  });

  it('Make missing MP4s: each failure carries its Errors page item, to open and Retry there', async () => {
    const run = { runId: 'mp4m-1', failures: [{ videoId: 'v1', title: 'One', at: 'x', errorKey: 'media-mp4:v1' }, { videoId: 'v2', title: null, at: 'x', errorKey: 'media-mp4:v2' }] };
    const s = setup(['super_admin'], () => ok({ run }));
    await s.db.prepare("INSERT INTO error_groups (id, fingerprint, environment, app, kind, message, first_seen, last_seen, updated_at) VALUES ('eg_1', 'f', 'qa', 'api-videos', 'action', 'm', 'x', 'x', 'x')").run();
    await s.db.prepare("INSERT INTO error_actions (id, group_id, environment, item_key, app, source, title, status, created_at, updated_at) VALUES ('ea_1', 'eg_1', 'qa', 'media-mp4:v1', 'api-videos', 'processing', 't', 'open', 'x', 'x')").run();
    const body = (await (await s.req('/api/media/mp4-missing')).json()) as any;
    assert.deepEqual(body.result.run.failures.map((f: any) => [f.videoId, f.errorGroupId ?? null, f.errorStatus ?? null]), [['v1', 'eg_1', 'open'], ['v2', null, null]]);
  });

  it('HDR check: a video under a takedown is listed for super admins only', async () => {
    const taken = 'aaaaaaaa-1111-2222-3333-444444444444';
    const run = { status: 'done', counts: {}, items: [{ id: ID, title: 'Lesson', kind: 'hlg', rev: 'r', now: 'same' }, { id: taken, title: 'Held', kind: 'hlg', rev: 'r', now: 'same' }] };
    for (const [roles, ids] of [[['admin'], [ID]], [['super_admin'], [ID, taken]]] as const) {
      const s = setup([...roles], () => ok({ run, started: true }));
      await s.db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('case-1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', ?)").bind(taken).run();
      const read = (await (await s.req('/api/media/hdr-check')).json()) as any;
      assert.deepEqual(read.result.run.items.map((i: { id: string }) => i.id), ids, roles[0]);
      const started = (await (await s.req('/api/media/hdr-check', send('POST', {}))).json()) as any;
      assert.deepEqual(started.result.run.items.map((i: { id: string }) => i.id), ids, `${roles[0]} start`);
    }
  });

  it('jobs forwards the status filter and refuses unknown ones', async () => {
    const { req, calls } = setup(['admin']);
    assert.equal((await req('/api/media/jobs?status=failed&limit=20')).status, 200);
    assert.equal(calls[0].path, '/internal/media/jobs?status=failed&limit=20');
    assert.equal((await req('/api/media/jobs?status=weird')).status, 400);
    assert.equal(calls.length, 1);
  });

  it('jobs forwards the video ids (Media › Processing rows) and refuses bad ones', async () => {
    const { req, calls } = setup(['admin']);
    assert.equal((await req('/api/media/jobs?ids=video-0001,video-0002')).status, 200);
    assert.equal(calls[0].path, '/internal/media/jobs?ids=video-0001%2Cvideo-0002');
    assert.equal((await req('/api/media/jobs?ids=')).status, 400);
    assert.equal((await req('/api/media/jobs?ids=a/b')).status, 400);
    assert.equal((await req(`/api/media/jobs?ids=${Array.from({ length: 101 }, (_, i) => `video-${String(i).padStart(4, '0')}`).join(',')}`)).status, 400);
    assert.equal(calls.length, 1);
  });

  it('retry is audited per video before the call', async () => {
    const { req, calls, audit } = setup(['super_admin']);
    const other = 'abcdef12-3456';
    assert.equal((await req('/api/media/retry', send('POST', { ids: [ID, other, ID] }))).status, 200);
    assert.deepEqual(calls[0].body, { ids: [ID, other] });
    assert.equal(calls[0].path, '/internal/media/retry');
    const rows = await audit();
    assert.deepEqual(rows.map((r) => r.key).sort(), [`${MEDIA_VIDEO_AUDIT_PREFIX}${ID}`, `${MEDIA_VIDEO_AUDIT_PREFIX}${other}`].sort());
    assert.equal(JSON.parse(rows[0].new_value).action, 'transcode_again');
    assert.equal(rows[0].actor_id, 'admin-1');
  });

  it('retry keeps the audit row only of the videos it queued', async () => {
    const other = 'abcdef12-3456';
    const { req, audit } = setup(['admin'], () => ok({ results: [{ videoId: ID, queued: true }, { videoId: other, queued: false, why: 'already queued' }] }));
    assert.equal((await req('/api/media/retry', send('POST', { ids: [ID, other] }))).status, 200);
    assert.deepEqual((await audit()).map((r) => r.key), [`${MEDIA_VIDEO_AUDIT_PREFIX}${ID}`]);
  });

  it('retry refuses bad ids; a failed retry keeps its audit row, marked failed', async () => {
    const { req, calls } = setup(['admin']);
    assert.equal((await req('/api/media/retry', send('POST', { ids: ['../etc'] }))).status, 400);
    assert.equal((await req('/api/media/retry', send('POST', { ids: [] }))).status, 400);
    assert.equal(calls.length, 0);
    const failing = setup(['admin'], () => ({ status: 500, json: { success: false, error: 'boom' } }));
    const res = await failing.req('/api/media/retry', send('POST', { ids: [ID] }));
    assert.equal(res.status, 500);
    assert.equal(((await res.json()) as any).error, 'boom');
    assertKeptAsFailed(await failing.audit());
  });

  it('settings change is audited with the old and new value; actorId is the admin', async () => {
    const { req, calls, audit } = setup(['admin']);
    const res = await req('/api/media/settings', send('PUT', { mode: 'split', r2Percent: 25, actorId: 'spoofed' }));
    assert.equal(res.status, 200);
    const put = calls.find((c) => c.method === 'PUT')!;
    assert.deepEqual(put.body, { mode: 'split', r2Percent: 25, actorId: 'admin-1' });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, MEDIA_SETTINGS_AUDIT_KEY);
    assert.deepEqual(JSON.parse(rows[0].old_value), SETTINGS);
    assert.deepEqual(JSON.parse(rows[0].new_value), { ...SETTINGS, mode: 'split', r2Percent: 25 });
  });

  it('a failed settings write keeps its audit row, marked failed; bad input never reaches api-videos', async () => {
    const failing = setup(['admin'], (path, method) => (method === 'PUT' ? { status: 503, json: { success: false, error: 'down' } } : ok(SETTINGS)));
    assert.equal((await failing.req('/api/media/settings', send('PUT', { mode: 'r2' }))).status, 503);
    assertKeptAsFailed(await failing.audit());

    const { req, calls } = setup(['admin']);
    assert.equal((await req('/api/media/settings', send('PUT', { mode: 'everything' }))).status, 400);
    assert.equal((await req('/api/media/settings', send('PUT', {}))).status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('parseSettingsInput', () => {
  it('keeps valid fields and refuses out-of-range ones', () => {
    assert.deepEqual(parseSettingsInput({ mode: 'r2', assign: 'view', transcode: false, r2Percent: 0 }), { ok: true, value: { mode: 'r2', assign: 'view', transcode: false, r2Percent: 0 } });
    assert.equal(parseSettingsInput({ r2Percent: 101 }).ok, false);
    assert.equal(parseSettingsInput({ r2Percent: 12.5 }).ok, false);
    assert.equal(parseSettingsInput({ assign: 'user' }).ok, false);
    assert.equal(parseSettingsInput({ transcode: 'yes' }).ok, false);
  });
});

describe('/api/media/providers (provider settings)', () => {
  const PROVIDERS = { ...DEFAULT_MEDIA_SETTINGS };
  const answer: Answer = (path, method, body) => {
    if (path === '/internal/media/providers') return ok(method === 'PUT' ? { settings: body.settings, problems: [] } : { settings: PROVIDERS, health: null, problems: [] });
    if (path === '/internal/media/health/check') return ok({ providers: {}, checkedAt: 'x' });
    return ok({});
  };

  it('a change is audited (old and new settings) and forwarded with the admin as the actor', async () => {
    const { req, calls, audit } = setup(['Admin'], answer);
    const next = { ...PROVIDERS, playback: { ...PROVIDERS.playback, order: ['r2', 'bunny'] } };
    const res = await req('/api/media/providers', send('PUT', { settings: next, actorId: 'spoofed' }));
    assert.equal(res.status, 200);
    const put = calls.find((c) => c.method === 'PUT')!;
    assert.equal(put.body.actorId, 'admin-1');
    assert.deepEqual(put.body.settings.playback.order, ['r2', 'bunny']);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, MEDIA_SETTINGS_AUDIT_KEY);
    assert.deepEqual(JSON.parse(rows[0].old_value).playback.order, ['bunny']);
    assert.deepEqual(JSON.parse(rows[0].new_value).playback.order, ['r2', 'bunny']);
  });

  it('unsafe settings are refused with their problems before reaching api-videos', async () => {
    const { req, calls } = setup(['Admin'], answer);
    const res = await req('/api/media/providers', send('PUT', { settings: { ...PROVIDERS, providers: { bunny: { enabled: false }, r2: { enabled: false } } } }));
    assert.equal(res.status, 400);
    const body = (await res.json()) as { problems: { problem: string }[] };
    assert.ok(body.problems.some((p) => p.problem === 'no_provider_enabled'));
    assert.equal(calls.length, 0);
    assert.equal((await req('/api/media/providers', send('PUT', { settings: 'r2' }))).status, 400);
  });

  it('api-videos refusing passes its problems through and leaves no audit row', async () => {
    const refusing: Answer = (path, method) =>
      method === 'PUT' ? { status: 400, json: { success: false, error: 'Settings refused', problems: [{ problem: 'ingest_not_playable' }] } } : answer(path, method, null);
    const { req, audit } = setup(['Admin'], refusing);
    const res = await req('/api/media/providers', send('PUT', { settings: PROVIDERS }));
    assert.equal(res.status, 400);
    assert.deepEqual(((await res.json()) as { problems: unknown }).problems, [{ problem: 'ingest_not_playable' }]);
    assert.equal((await audit()).length, 0);
  });

  it('health check is forwarded; moderators get neither route', async () => {
    const { req, calls } = setup(['Admin'], answer);
    assert.equal((await req('/api/media/health/check', { method: 'POST' })).status, 200);
    assert.equal(calls[0]!.path, '/internal/media/health/check');
    const mod = setup(['Moderator'], answer);
    assert.equal((await mod.req('/api/media/providers')).status, 403);
    assert.equal((await mod.req('/api/media/health/check', { method: 'POST' })).status, 403);
  });

  it('the Errors page "Check now" may call the health check', () => {
    assert.ok(SERVICE_RETRIES['api-videos']!.paths.includes('/internal/media/health/check'));
  });
});

describe('/api/media/videos/:id/override (per-video playback)', () => {
  const PATH = `/internal/media/videos/${ID}/override`;
  const answer: Answer = (path, method, body) => (path === PATH && method === 'PUT' ? ok({ override: body.override, media: null }) : ok({}));

  it('is audited per video and forwarded with the admin as the actor', async () => {
    const { req, calls, audit } = setup(['Admin'], answer);
    const res = await req(`/api/media/videos/${ID}/override`, send('PUT', { override: { order: ['r2', 'bunny'] }, actorId: 'spoofed' }));
    assert.equal(res.status, 200);
    assert.equal(calls[0]!.path, PATH);
    assert.equal(calls[0]!.body.actorId, 'admin-1');
    assert.deepEqual(calls[0]!.body.override, { order: ['r2', 'bunny'] });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, `${MEDIA_VIDEO_AUDIT_PREFIX}${ID}`);
    assert.equal(JSON.parse(rows[0].new_value).action, 'playback_override');
  });

  it('null clears; bad ids and bodies never reach api-videos; moderators are refused', async () => {
    const { req, calls } = setup(['Admin'], answer);
    assert.equal((await req(`/api/media/videos/${ID}/override`, send('PUT', { override: null }))).status, 200);
    assert.equal(calls[0]!.body.override, null);
    assert.equal((await req('/api/media/videos/bad!id/override', send('PUT', { override: null }))).status, 400);
    assert.equal((await req(`/api/media/videos/${ID}/override`, send('PUT', { override: ['r2'] }))).status, 400);
    assert.equal((await req(`/api/media/videos/${ID}/override`, send('PUT', {}))).status, 400);
    assert.equal(calls.length, 1);
    const mod = setup(['Moderator'], answer);
    assert.equal((await mod.req(`/api/media/videos/${ID}/override`, send('PUT', { override: null }))).status, 403);
  });

  it('an unplayable override passes the problem through and leaves no audit row', async () => {
    const refusing: Answer = () => ({ status: 400, json: { success: false, error: 'unplayable', problem: 'not_playable', problems: [{ problem: 'not_playable' }] } });
    const { req, audit } = setup(['Admin'], refusing);
    const res = await req(`/api/media/videos/${ID}/override`, send('PUT', { override: { order: ['r2'] } }));
    assert.equal(res.status, 400);
    assert.deepEqual(((await res.json()) as { problems: unknown }).problems, [{ problem: 'not_playable' }]);
    assert.equal((await audit()).length, 0);
  });
});
