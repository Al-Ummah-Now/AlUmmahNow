/**
 * /api/processing/*: permission, audit-first (dropped when api-videos fails),
 * dry-run preview vs apply, forwarding to api-videos over the VIDEOS binding.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import processingRouter, { PROCESSING_AUDIT_PREFIX } from '../src/routers/processing.router';
import { sqliteD1 } from './d1-sqlite';
import { assertKeptAsFailed } from './audit-failed';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';

function setup(roles: string[], answer: (path: string, body: any) => { status: number; json: unknown } = () => ({ status: 200, json: { success: true, result: { ok: true } } })) {
  const calls: { path: string; method: string; body: any; key: string | null }[] = [];
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const url = new URL(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: url.pathname + url.search, method: init?.method ?? 'GET', body, key: new Headers(init?.headers).get('X-API-Key') });
        const r = answer(url.pathname, body);
        return new Response(JSON.stringify(r.json), { status: r.status });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: 'admin-1', roles } as never);
    await next();
  });
  app.route('/api/processing', processingRouter);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, new_value, actor_id FROM site_settings_log').all<any>()).results ?? [];
  return { req, calls, audit, db: env.REPORTS_DB };
}

const post = (json: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });

describe('/api/processing', () => {
  it('needs videos:processing (moderators are refused)', async () => {
    const { req, calls } = setup(['moderator']);
    const res = await req('/api/processing/videos');
    assert.equal(res.status, 403);
    assert.equal((await res.json() as { code: string }).code, 'forbidden');
    assert.equal(calls.length, 0);
  });

  it('lists stuck videos through the VIDEOS binding using stored state by default, forwarding explicit bunny=1', async () => {
    const { req, calls } = setup(['Admin']);
    const res = await req('/api/processing/videos?status=stuck');
    assert.equal(res.status, 200);
    assert.equal(calls[0].path, '/internal/processing/videos?status=stuck');
    assert.equal(calls[0].key, 'k');

    const live = await req('/api/processing/videos?status=stuck&bunny=1');
    assert.equal(live.status, 200);
    assert.equal(calls[1].path, '/internal/processing/videos?status=stuck&bunny=1');
  });

  it('lists only the videos the reader’s lists show, page by page', async () => {
    const OTHER = '00000000-0000-4000-8000-000000000002';
    for (const [roles, shown] of [[['Admin'], [OTHER]], [['super_admin'], [ID, OTHER]]] as const) {
      const { req, calls, db } = setup([...roles], (path) => ({
        status: 200,
        json: { success: true, result: path.endsWith('/errors') ? { videos: [{ id: ID }, { id: OTHER }], thumbnailFlagged: { items: [{ videoId: ID }, { videoId: OTHER }], total: 2 }, deadLetters: [] } : { items: [{ id: ID }, { id: OTHER }], nextOffset: 200 } },
      }));
      await db.prepare("INSERT INTO csam_cases (id, matched_url, url_key, source, status, detected_at, created_by, created_at, updated_at, item_type, item_id) VALUES ('case-1', 'u', 'k', 'paste', 'contained', 'x', 'a', 'x', 'x', 'video', ?)").bind(ID).run();
      const list = ((await (await req('/api/processing/videos?status=failed&offset=100')).json()) as any).result;
      assert.deepEqual([list.items.map((v: any) => v.id), list.nextOffset], [shown, 200]);
      assert.ok(calls[0].path.includes('offset=100'), calls[0].path);
      const errors = ((await (await req('/api/processing/errors?limit=25&deadLetterOffset=50')).json()) as any).result;
      assert.equal(calls[1].path, '/internal/processing/errors?limit=25&deadLetterOffset=50');
      assert.deepEqual([errors.videos.map((v: any) => v.id), errors.thumbnailFlagged.items.map((v: any) => v.videoId), errors.thumbnailFlagged.total], [shown, shown, shown.length]);
    }
  });

  it('sync dry run previews without an audit row; apply is audited', async () => {
    const { req, calls, audit } = setup(['super_admin']);
    await req('/api/processing/sync', post({ ids: [ID] }));
    assert.deepEqual(calls[0].body, { ids: [ID], dryRun: true });
    assert.equal((await audit()).length, 0);

    await req('/api/processing/sync', post({ ids: [ID], dryRun: false }));
    assert.deepEqual(calls[1].body, { ids: [ID], dryRun: false });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, `${PROCESSING_AUDIT_PREFIX}${ID}`);
    assert.equal(JSON.parse(rows[0].new_value).action, 'sync_from_bunny');
    assert.equal(rows[0].actor_id, 'admin-1');
  });

  it('a failed action keeps its audit row, marked failed, and passes the error on', async () => {
    const { req, audit } = setup(['admin'], () => ({ status: 500, json: { success: false, error: 'boom' } }));
    const res = await req('/api/processing/retry', post({ ids: [ID] }));
    assert.equal(res.status, 500);
    assert.equal((await res.json() as { code: string }).code, 'videos_error');
    assertKeptAsFailed(await audit());
  });

  it('returns an internal error when the rebuild state request throws', async () => {
    const { req } = setup(['super_admin'], () => { throw new Error('binding unavailable'); });
    const res = await req('/api/processing/index-rebuilds');
    assert.equal(res.status, 500);
    assert.equal((await res.json() as { code: string }).code, 'internal_error');
  });

  it('mark failed records the reason; bad ids are refused', async () => {
    const { req, calls, audit } = setup(['admin']);
    await req('/api/processing/mark-failed', post({ ids: [ID], reason: 'Bytes incomplete' }));
    assert.deepEqual(calls[0].body, { ids: [ID], reason: 'Bytes incomplete' });
    assert.deepEqual(JSON.parse((await audit())[0].new_value), { action: 'mark_failed', details: { reason: 'Bytes incomplete' } });
    assert.equal((await req('/api/processing/retry', post({ ids: ['../etc'] }))).status, 400);
    assert.equal((await req('/api/processing/retry', post({ ids: [] }))).status, 400);
  });

  it('audit lists actions newest first, per video', async () => {
    const { req } = setup(['admin']);
    await req('/api/processing/retry', post({ ids: [ID] }));
    const res = (await (await req(`/api/processing/audit?videoId=${ID}`)).json()) as any;
    assert.equal(res.result.entries[0].action, 'retry_processing');
    assert.equal(res.result.entries[0].videoId, ID);
  });
  it('retry keeps the outcome in the audit row and drops the rows of videos it only explained', async () => {
    const OTHER = '00000000-0000-4000-8000-000000000002';
    const { req, audit } = setup(['admin'], () => ({ status: 200, json: { success: true, result: { results: [{ videoId: ID, outcome: 'transcode_queued', jobId: 'job-9' }, { videoId: OTHER, outcome: 'needs_upload' }] } } }));
    const res = (await (await req('/api/processing/retry', post({ ids: [ID, OTHER] }))).json()) as any;
    assert.deepEqual(res.result.results.map((r: any) => r.outcome), ['transcode_queued', 'needs_upload']);
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, `${PROCESSING_AUDIT_PREFIX}${ID}`);
    assert.deepEqual(JSON.parse(rows[0].new_value), { action: 'retry_processing', details: { outcome: 'transcode_queued', jobId: 'job-9' } });
  });

  it('retry all queues the job for a known filter (audited); counts pass through', async () => {
    const { req, calls, audit } = setup(['admin']);
    assert.equal((await req('/api/processing/retry-all', post({ filter: 'nope' }))).status, 400);
    assert.equal((await req('/api/processing/retry-all', post({ filter: 'failed' }))).status, 202);
    assert.deepEqual(calls[0], { path: '/internal/processing/retry-all', method: 'POST', body: { filter: 'failed', actorId: 'admin-1' }, key: 'k' });
    assert.deepEqual(JSON.parse((await audit())[0].new_value), { action: 'retry_all', details: { filter: 'failed' } });
    assert.equal((await req('/api/processing/counts')).status, 200);
    assert.equal(calls[1].path, '/internal/processing/counts');
    const moderator = setup(['moderator']);
    assert.equal((await moderator.req('/api/processing/retry-all', post({ filter: 'failed' }))).status, 403);
  });

  it('thumbnail check: dry run is unaudited, applying is audited under one key', async () => {
    const { req, calls, audit } = setup(['admin']);
    const dry = await req('/api/processing/thumbnails', post({}));
    assert.equal(dry.status, 202);
    assert.equal(calls[0].path, '/internal/processing/thumbnails');
    assert.deepEqual(calls[0].body, { dryRun: true, actorId: 'admin-1' });
    assert.equal((await audit()).length, 0);

    await req('/api/processing/thumbnails', post({ dryRun: false, ids: [ID] }));
    assert.deepEqual(calls[1].body, { dryRun: false, actorId: 'admin-1', ids: [ID] });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, `${PROCESSING_AUDIT_PREFIX}thumbnail-repair`);
    assert.equal(JSON.parse(rows[0].new_value).action, 'repair_thumbnails');
    assert.equal((await req('/api/processing/thumbnails', post({ ids: ['../x'] }))).status, 400);
  });

  it('thumbnail runs list and retry go through to api-videos; moderators are refused', async () => {
    const { req, calls, audit } = setup(['admin']);
    assert.equal((await req('/api/processing/thumbnails')).status, 200);
    assert.equal(calls[0].path, '/internal/processing/thumbnails');
    const job = '0b6c1f9e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    assert.equal((await req(`/api/processing/thumbnails/${job}/retry`, { method: 'POST' })).status, 200);
    assert.equal(calls[1].path, `/internal/processing/thumbnails/${job}/retry`);
    assert.equal(JSON.parse((await audit())[0].new_value).action, 'retry_thumbnail_repair');
    assert.equal((await req('/api/processing/thumbnails/nope/retry', { method: 'POST' })).status, 400);
    const mod = setup(['moderator']);
    assert.equal((await mod.req('/api/processing/thumbnails', post({}))).status, 403);
  });

  /** api-videos as the rebuild routes see it: which kinds a check flagged, and whether a run was already going. */
  const rebuildAnswer = (flagged: string[], existing = false) => (path: string, body: any) =>
    path.endsWith('/index-rebuilds')
      ? { status: 200, json: { success: true, result: { items: ['video', 'playlist', 'search:playlist'].map((kind) => ({ kind, job: null, flagged: flagged.includes(kind) })) } } }
      : { status: existing ? 200 : 202, json: { success: true, result: { job: { id: 'job-1', kind: 'search.rebuild-ownership' }, existing, kind: body?.kind } } };

  it('index rebuild (a flagged index) is audited and goes through to api-videos; bad kinds and moderators are refused', async () => {
    const { req, calls, audit } = setup(['admin'], rebuildAnswer(['video']));
    const res = await req('/api/processing/index-rebuild', post({ kind: 'video' }));
    assert.equal(res.status, 202);
    assert.equal(calls[0].path, '/internal/processing/index-rebuilds', 'an admin: the flag is checked first');
    assert.equal(calls[1].path, '/internal/processing/index-rebuild');
    assert.deepEqual(calls[1].body, { kind: 'video', actorId: 'admin-1' });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, `${PROCESSING_AUDIT_PREFIX}ownership-index`);
    assert.equal(JSON.parse(rows[0].new_value).action, 'rebuild_ownership_index');
    const invalid = await req('/api/processing/index-rebuild', post({ kind: 'posts' }));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as { code: string }).code, 'bad_request');
    assert.equal(calls.length, 2);
    const mod = setup(['moderator']);
    assert.equal((await mod.req('/api/processing/index-rebuild', post({ kind: 'video' }))).status, 403);
  });

  it('a search table rebuild goes through with its search:<entity> kind', async () => {
    const { req, calls } = setup(['admin'], rebuildAnswer(['search:playlist']));
    assert.equal((await req('/api/processing/index-rebuild', post({ kind: 'search:playlist' }))).status, 202);
    assert.deepEqual(calls[1].body, { kind: 'search:playlist', actorId: 'admin-1' });
    assert.equal((await req('/api/processing/index-rebuild', post({ kind: 'search:profile' }))).status, 400);
  });

  it('an admin cannot rebuild an index no check flagged through the flagged Rebuild (409, nothing started or audited)', async () => {
    const { req, calls, audit } = setup(['admin'], rebuildAnswer([]));
    const res = await req('/api/processing/index-rebuild', post({ kind: 'playlist' }));
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).code, 'not_flagged');
    assert.deepEqual(calls.map((c) => c.path), ['/internal/processing/index-rebuilds']);
    assert.equal((await audit()).length, 0);
    // A super admin may: the same route rebuilds any index
    const sup = setup(['super_admin'], rebuildAnswer([]));
    assert.equal((await sup.req('/api/processing/index-rebuild', post({ kind: 'playlist' }))).status, 202);
    assert.deepEqual(sup.calls.map((c) => c.path), ['/internal/processing/index-rebuild'], 'no flag read for a super admin');
  });

  it('a press while a run is going gets that run: 200, and no audit row (nothing was started)', async () => {
    for (const [roles, path] of [[['admin'], '/api/processing/index-rebuild'], [['super_admin'], '/api/processing/index-rebuilds']] as const) {
      const { req, audit } = setup([...roles], rebuildAnswer(['playlist'], true));
      const res = await req(path, post({ kind: 'playlist' }));
      assert.equal(res.status, 200, path);
      assert.equal(((await res.json()) as any).result.existing, true);
      assert.equal((await audit()).length, 0, path);
    }
  });

  it('Index rebuilds (Errors page): super admins read every index and rebuild any of them, audited as the flagged Rebuild', async () => {
    const items = [{ kind: 'playlist', job: null, flagged: false }];
    const { req, calls, audit } = setup(['super_admin'], (path, body) =>
      path.endsWith('/index-rebuilds')
        ? { status: 200, json: { success: true, result: { items } } }
        : { status: 202, json: { success: true, result: { job: { id: 'job-1', kind: 'search.rebuild-ownership' }, existing: false, kind: body?.kind } } },
    );
    const list = await req('/api/processing/index-rebuilds');
    assert.equal(list.status, 200);
    assert.equal(calls[0].path, '/internal/processing/index-rebuilds');
    assert.equal(calls[0].method, 'GET');
    assert.deepEqual(((await list.json()) as any).result.items, items);
    assert.equal((await audit()).length, 0, 'reading writes no audit row');

    // An index no check flagged (the playlist ownership index) is rebuilt through the same job and audit row
    const res = await req('/api/processing/index-rebuilds', post({ kind: 'playlist' }));
    assert.equal(res.status, 202);
    assert.equal(calls[1].path, '/internal/processing/index-rebuild');
    assert.deepEqual(calls[1].body, { kind: 'playlist', actorId: 'admin-1' });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, `${PROCESSING_AUDIT_PREFIX}ownership-index`);
    assert.deepEqual(JSON.parse(rows[0].new_value), { action: 'rebuild_ownership_index', details: { kind: 'playlist' } });
    assert.equal(rows[0].actor_id, 'admin-1');
    for (const kind of ['admin-lists', 'search:post', 'stream']) assert.equal((await req('/api/processing/index-rebuilds', post({ kind }))).status, 202, kind);
    assert.equal((await req('/api/processing/index-rebuilds', post({ kind: 'posts' }))).status, 400);
    assert.equal(calls.length, 5);
  });

  it('Index rebuilds are super admins only: admins keep the flagged Rebuild but get 403 here, with nothing forwarded or audited', async () => {
    for (const roles of [['admin'], ['moderator']]) {
      const { req, calls, audit } = setup(roles);
      assert.equal((await req('/api/processing/index-rebuilds')).status, 403, roles[0]);
      const refused = await req('/api/processing/index-rebuilds', post({ kind: 'playlist' }));
      assert.equal(refused.status, 403, roles[0]);
      assert.equal(((await refused.json()) as any).code, 'forbidden');
      assert.equal(calls.length, 0);
      assert.equal((await audit()).length, 0);
    }
    const admin = setup(['admin'], rebuildAnswer(['video']));
    assert.equal((await admin.req('/api/processing/index-rebuild', post({ kind: 'video' }))).status, 202, 'the flagged Rebuild still works for admins');
  });

  it('index repair retry (one or all) is audited and goes through; bad targets and moderators are refused', async () => {
    const { req, calls, audit } = setup(['admin']);
    assert.equal((await req('/api/processing/index-repairs/retry', post({ entity: 'video', id: 'abc12345' }))).status, 200);
    assert.equal(calls[0].path, '/internal/processing/index-repairs/retry');
    assert.deepEqual(calls[0].body, { entity: 'video', id: 'abc12345' });
    assert.equal((await req('/api/processing/index-repairs/retry', post({}))).status, 200);
    assert.deepEqual(calls[1].body, {});
    const rows = await audit();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].key, `${PROCESSING_AUDIT_PREFIX}index-repairs`);
    assert.equal(JSON.parse(rows[0].new_value).action, 'retry_index_repairs');
    assert.equal((await req('/api/processing/index-repairs/retry', post({ entity: 'comment', id: 'x' }))).status, 400);
    assert.equal((await req('/api/processing/index-repairs/retry', post({ entity: 'video' }))).status, 400);
    assert.equal(calls.length, 2);
    const mod = setup(['moderator']);
    assert.equal((await mod.req('/api/processing/index-repairs/retry', post({}))).status, 403);
  });
});
