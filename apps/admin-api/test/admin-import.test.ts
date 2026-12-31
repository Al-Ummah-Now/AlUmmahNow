/**
 * /api/admin/import/* (Admin Tools, wiki TOOLS-ADMIN): imports:manage on every route, channels:manage
 * to make a channel, the audit row written first and pointed at the new channel (or dropped when
 * api-videos refuses), the acting admin's profile made on first use, and the encode settings.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { ENCODE_LADDER, PREBUILT_LIMITS } from '@al-ummah/shared-types';
import adminImportRouter, { parseNewChannel, parseNewItem, toolsErrorEvents } from '../src/routers/adminImport.router';
import { sqliteD1 } from './d1-sqlite';

const ADMIN = 'usr_' + 'a'.repeat(32);
const OWNER = 'usr_' + 'b'.repeat(32);

function setup(roles: string[], videos: { noProfile?: boolean; refuse?: { status: number; code: string }; result?: unknown } = {}) {
  const calls: { path: string; method: string; body: any; actor: string | null }[] = [];
  let profileMade = !videos.noProfile;
  const env = {
    REPORTS_DB: sqliteD1(),
    INTERNAL_API_KEY: 'k',
    VIDEOS: {
      async fetch(input: string, init?: RequestInit) {
        const url = new URL(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: url.pathname, method, body, actor: new Headers(init?.headers).get('X-Admin-Actor') });
        const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
        if (url.pathname === '/internal/admin/users/provision') {
          profileMade = true;
          return json(200, { success: true, result: { profile: { id: body.userId }, created: true } });
        }
        if (videos.refuse) return json(videos.refuse.status, { success: false, code: videos.refuse.code, error: 'refused' });
        if (videos.result) return json(200, { success: true, result: videos.result });
        if (!profileMade) return json(404, { success: false, code: 'user_not_found', error: 'The user has no videos profile' });
        return json(200, { success: true, result: { channel: { id: 'ch_new', name: body?.name, handle: body?.handle ?? 'auto' } } });
      },
    },
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth' as never, { userId: ADMIN, email: 'staff@example.com', roles } as never);
    await next();
  });
  app.route('/api/admin/import', adminImportRouter);
  const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
  const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, new_value, actor_id FROM site_settings_log').all<any>()).results ?? [];
  return { req, calls, audit, db: env.REPORTS_DB };
}

const post = (json: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });

describe('/api/admin/import', () => {
  it('refuses moderators on every route before calling api-videos', async () => {
    const { req, calls } = setup(['Moderator']);
    for (const [path, init] of [['/api/admin/import/me'], ['/api/admin/import/encoding'], ['/api/admin/import/quran-index'], ['/api/admin/import/items/i1/edge-hash', post({ sha256: 'a'.repeat(64), edgeHash: 'b'.repeat(64) })], ['/api/admin/import/channels', post({ nameLocalized: { en: 'X', ar: 'س' } })]] as const) {
      const res = await req(path, init);
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).code, 'forbidden');
    }
    assert.equal(calls.length, 0);
  });

  it('tags for a channel: api-videos answers, only with imports:manage, and a lookup that may use a model is audited', async () => {
    const base = '/api/admin/import/channels/ch%201';
    const refused = setup(['Moderator']);
    for (const [path, init] of [[`${base}/tag-suggestions?q=a`], [`${base}/tag-counterparts`, post({ tags: ['Prayer'] })]] as const) {
      assert.equal((await refused.req(path, init)).status, 403, path);
    }
    assert.equal(refused.calls.length, 0);
    assert.equal((await refused.audit()).length, 0);

    const { req, calls, audit } = setup(['Admin']);
    const list = await req(`${base}/tag-suggestions?q=a&limit=5`);
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('Cache-Control'), 'private, no-store');
    assert.equal((await list.json()).success, true);
    assert.equal((await audit()).length, 0, 'typing is not audited');
    assert.equal((await req(`${base}/tag-counterparts`, post({ tags: ['Prayer', 'Fiqh'] }))).status, 200);
    assert.deepEqual(calls.map((x) => [x.method, x.path, x.actor, x.body]), [
      ['GET', '/internal/admin/import/channels/ch%201/tag-suggestions', ADMIN, null],
      ['POST', '/internal/admin/import/channels/ch%201/tag-counterparts', ADMIN, { tags: ['Prayer', 'Fiqh'] }],
    ]);
    const [row] = await audit();
    assert.equal(row.key, 'content:import:ch 1');
    assert.equal(row.actor_id, ADMIN);
    assert.deepEqual(JSON.parse(row.new_value), { action: 'tags:counterparts', details: { tags: 2 } });

    const missing = setup(['Admin'], { refuse: { status: 404, code: 'channel_not_found' } });
    assert.equal((await missing.req(`${base}/tag-counterparts`, post({ tags: ['a'] }))).status, 404);
    assert.equal((await missing.audit()).length, 0);
  });

  it('the videos of a channel and the hashes of its originals: api-videos answers, only with imports:manage', async () => {
    const base = '/api/admin/import/channels/ch%201';
    const refused = setup(['Moderator']);
    for (const [path, init] of [[`${base}/videos`], [`${base}/edge-hashes`, post({ videoIds: ['v1'] })]] as const) assert.equal((await refused.req(path, init)).status, 403, path);
    assert.equal(refused.calls.length, 0);

    const page = { videos: [{ videoId: 'v1', video: 'there', fileSize: 5 }], next: 'v1' };
    const { req, calls } = setup(['Admin'], { result: page });
    const res = await req(`${base}/videos?after=v0&limit=50&other=1`);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await res.json(), { success: true, result: page });
    assert.equal((await req(`${base}/edge-hashes`, post({ videoIds: ['v1'] }))).status, 200);
    assert.deepEqual(calls.map((x) => [x.method, x.path, x.actor, x.body]), [
      ['GET', '/internal/admin/import/channels/ch%201/videos', ADMIN, null],
      ['POST', '/internal/admin/import/channels/ch%201/edge-hashes', ADMIN, { videoIds: ['v1'] }],
    ]);
    const missing = setup(['Admin'], { refuse: { status: 404, code: 'channel_not_found' } });
    assert.equal((await missing.req(`${base}/videos`)).status, 404);
  });

  it('tags from a video: only with imports:manage; one audit entry for each AI job it starts', async () => {
    const path = '/api/admin/import/channels/ch%201/tag-suggestions';
    const body = { videoId: 'v1', title: { en: 'Hajj' } };
    const refused = setup(['Moderator']);
    assert.equal((await refused.req(path, post(body))).status, 403);
    assert.equal(refused.calls.length, 0);

    const suggestions = [{ tag: 'Hajj', language: 'en', source: 'title' }];
    const started = setup(['Admin'], { result: { status: 'pending', suggestions, queued: true } });
    const res = await started.req(path, post(body));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true, result: { status: 'pending', suggestions } });
    assert.deepEqual(started.calls.map((x) => [x.method, x.path, x.actor, x.body]), [['POST', '/internal/admin/import/channels/ch%201/tag-suggestions', ADMIN, body]]);
    const [row] = await started.audit();
    assert.equal(row.key, 'content:import:ch 1');
    assert.equal(row.actor_id, ADMIN);
    assert.deepEqual(JSON.parse(row.new_value), { action: 'tags:suggest', details: { videoId: 'v1' } });

    const waiting = setup(['Admin'], { result: { status: 'done', suggestions, queued: false } });
    assert.equal((await waiting.req(path, post(body))).status, 200);
    assert.equal((await waiting.audit()).length, 0, 'asking again is not a new job');

    // A video of another channel
    const other = setup(['Admin'], { refuse: { status: 404, code: 'video_not_found' } });
    const missing = await other.req(path, post(body));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'video_not_found');
    assert.equal((await other.audit()).length, 0);
  });

  it('GET /me names the admin and what they may do', async () => {
    const { req } = setup(['Admin']);
    const { result } = await (await req('/api/admin/import/me')).json();
    assert.equal(result.userId, ADMIN);
    assert.deepEqual(result.roles, ['admin']);
    assert.ok(result.permissions.includes('imports:manage'));
    assert.ok(!result.permissions.includes('import_sources:manage'), 'social sources are super admin only');
    assert.ok(result.contentPermissions.includes('channels:manage'));
    const sup = await (await setup(['Super Admin']).req('/api/admin/import/me')).json();
    assert.ok(sup.result.permissions.includes('import_sources:manage'));
  });

  it('GET /encoding serves the shared ladder and the pre-encoded upload limits', async () => {
    const { result } = await (await setup(['Admin']).req('/api/admin/import/encoding')).json();
    assert.deepEqual(result.ladder, JSON.parse(JSON.stringify(ENCODE_LADDER)));
    assert.deepEqual(result.prebuiltLimits, JSON.parse(JSON.stringify(PREBUILT_LIMITS)));
  });

  it('GET /quran-index passes the index through as api-videos sends it, never cached', async () => {
    const payload = { success: true, result: { index: { v: 1, version: 'v1', syncedAt: '2026-11-20T00:00:00.000Z', words: 'ابج دهو', locs: [1001001, 1001002] }, expiresAt: '2026-11-27T00:00:00.000Z' } };
    const seen: string[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: ADMIN, roles: ['Admin'] } as never); await next(); });
    app.route('/api/admin/import', adminImportRouter);
    const env = { INTERNAL_API_KEY: 'k', VIDEOS: { async fetch(input: string, init?: RequestInit) { seen.push(`${new URL(input).pathname} ${new Headers(init?.headers).get('X-Admin-Actor')}`); return new Response(JSON.stringify(payload)); } } };
    const res = await app.request('/api/admin/import/quran-index', {}, env as never);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await res.json(), payload);
    assert.deepEqual(seen, [`/internal/admin/import/quran-index ${ADMIN}`]);
  });

  it('GET /quran-index answers 503 quran_index_unavailable while there is no fresh copy', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: ADMIN, roles: ['Admin'] } as never); await next(); });
    app.route('/api/admin/import', adminImportRouter);
    const env = { INTERNAL_API_KEY: 'k', VIDEOS: { fetch: async () => new Response(JSON.stringify({ success: false, code: 'quran_index_unavailable', error: 'x' }), { status: 503, headers: { 'X-Import-Failure-Hop': 'r2' } }) } };
    const { runWithErrorTrail, currentErrorContext } = await import('@al-ummah/shared-types/error-trail');
    await runWithErrorTrail({}, async () => {
      const res = await app.request('/api/admin/import/quran-index', {}, env as never);
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'quran_index_unavailable');
      assert.deepEqual(currentErrorContext()?.upstream, { service: 'r2', status: 503 });
    });
  });

  it('POST /channels makes a channel for a chosen owner, audited under the channel id', async () => {
    const { req, calls, audit } = setup(['Admin']);
    const res = await req('/api/admin/import/channels', post({ nameLocalized: { en: '  Lessons  ', ar: 'دروس' }, handle: 'lessons', ownerId: OWNER }));
    assert.equal(res.status, 201);
    assert.deepEqual((await res.json()).result.channel, { id: 'ch_new', name: 'Lessons', handle: 'lessons' });
    assert.deepEqual(calls, [{ path: `/internal/admin/users/${OWNER}/channels`, method: 'POST', body: { name: 'Lessons', nameLocalized: { en: 'Lessons', ar: 'دروس' }, handle: 'lessons' }, actor: ADMIN }]);
    const [row] = await audit();
    assert.equal(row.key, 'content:import:ch_new');
    assert.equal(row.actor_id, ADMIN);
    assert.deepEqual(JSON.parse(row.new_value), { action: 'channel:create', details: { ownerId: OWNER, name: 'Lessons', handle: 'lessons' } });
  });

  it('POST /channels without an owner makes the admin\'s videos profile first when it is missing', async () => {
    const { req, calls } = setup(['Super Admin'], { noProfile: true });
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'Mine', ar: 'قناتي' } }))).status, 201);
    assert.deepEqual(calls.map((x) => x.path), [`/internal/admin/users/${ADMIN}/channels`, '/internal/admin/users/provision', `/internal/admin/users/${ADMIN}/channels`]);
    assert.deepEqual(calls[1].body, { userId: ADMIN, email: 'staff@example.com' });
  });

  it('POST /channels for a chosen owner without a profile is a 404, never a new profile', async () => {
    const { req, calls, audit } = setup(['Admin'], { noProfile: true });
    const res = await req('/api/admin/import/channels', post({ nameLocalized: { en: 'X', ar: 'س' }, ownerId: OWNER }));
    assert.equal(res.status, 404);
    assert.equal((await res.json()).code, 'user_not_found');
    assert.equal(calls.length, 1);
    assert.equal((await audit()).length, 0, 'the audit row of a refused change is dropped');
  });

  it('POST /channels passes on api-videos refusals (duplicate name) and leaves no audit row', async () => {
    const { req, audit } = setup(['Admin'], { refuse: { status: 409, code: 'duplicate_channel_name' } });
    const res = await req('/api/admin/import/channels', post({ nameLocalized: { en: 'Taken', ar: 'محجوزة' } }));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'duplicate_channel_name');
    assert.equal((await audit()).length, 0);
  });

  it('POST /channels for another owner is allowed to admins, who hold users:manage (as an invite needs)', async () => {
    const { req, calls } = setup(['Admin']);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'X', ar: 'س' }, ownerId: OWNER }))).status, 201);
    assert.equal(calls.length, 1);
  });

  it('validates the new channel before calling api-videos', async () => {
    const { req, calls } = setup(['Admin']);
    assert.equal((await req('/api/admin/import/channels', post({ name: 'Lessons' }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'x'.repeat(101), ar: 'دروس' } }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'X', ar: 'س' }, ownerId: '../admin' }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'Lessons', ar: '' } }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: '', ar: 'دروس' } }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'Lessons', ar: 'دروس' }, descriptionLocalized: { en: 'Only English', ar: '' } }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ name: 'A', nameLocalized: { en: 'B', ar: 'ب' } }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'Lessons', ar: 'دروس' }, description: 'A', descriptionLocalized: { en: 'B', ar: 'ب' } }))).status, 400);
    assert.equal((await req('/api/admin/import/channels', post({ nameLocalized: { en: 'Lessons', ar: 'دروس' }, description: 'd'.repeat(5001) }))).status, 400);
    assert.equal(calls.length, 0);
    assert.deepEqual(parseNewChannel({ name: 'A', nameLocalized: { en: 'A', ar: 'أ' }, handle: ' ', description: 'd' }), { ok: true, value: { name: 'A', nameLocalized: { en: 'A', ar: 'أ' }, description: 'd' } });
    assert.deepEqual(
      parseNewChannel({
        nameLocalized: { en: '  Fiqh Lessons  ', ar: '  دروس الفقه  ' },
        handle: 'fiqh',
        descriptionLocalized: { en: 'Weekly series', ar: 'سلسلة أسبوعية' },
      }),
      {
        ok: true,
        value: {
          name: 'Fiqh Lessons',
          nameLocalized: { en: 'Fiqh Lessons', ar: 'دروس الفقه' },
          handle: 'fiqh',
          description: 'Weekly series',
          descriptionLocalized: { en: 'Weekly series', ar: 'سلسلة أسبوعية' },
        },
      },
    );
    assert.equal(parseNewChannel({ nameLocalized: { en: 'A', ar: 'أ' }, handle: 5 }).ok, false);
    // Refused, never cut
    assert.equal(parseNewChannel({ nameLocalized: { en: 'A', ar: 'أ' }, handle: 'h'.repeat(61) }).ok, false);
    assert.equal(parseNewChannel({ nameLocalized: { en: 'A', ar: 'أ' }, handle: 'h'.repeat(60) }).ok, true);
    assert.equal(parseNewChannel({ nameLocalized: { en: 'A', ar: 'أ' }, description: 5 }).ok, false);
  });

  it('POST /channels forwards nameLocalized and descriptionLocalized to api-videos', async () => {
    const { req, calls } = setup(['Admin']);
    const res = await req(
      '/api/admin/import/channels',
      post({
        name: 'Fiqh Lessons',
        nameLocalized: { en: 'Fiqh Lessons', ar: 'دروس الفقه' },
        description: 'Weekly series',
        descriptionLocalized: { en: 'Weekly series', ar: 'سلسلة أسبوعية' },
        handle: 'fiqh',
      }),
    );
    assert.equal(res.status, 201);
    assert.deepEqual(calls[0]!.body, {
      name: 'Fiqh Lessons',
      nameLocalized: { en: 'Fiqh Lessons', ar: 'دروس الفقه' },
      handle: 'fiqh',
      description: 'Weekly series',
      descriptionLocalized: { en: 'Weekly series', ar: 'سلسلة أسبوعية' },
    });
  });
});

describe('/api/admin/import batches and items (TA-5)', () => {
  const SHA = 'f'.repeat(64);
  const FILE = { sha256: SHA, fileName: 'lesson-01.mp4', fileSize: 4096, mimeType: 'video/mp4', title: 'Lesson 1', fingerprint: { name: 'lesson-01.mp4', size: 4096, lastModified: 1, hash: 'c'.repeat(64) } };

  function importSetup(opts: { refuseInitiate?: boolean; noChannel?: boolean; statusDown?: boolean; reupload?: boolean; deleted?: boolean; gone?: boolean; unreadable?: boolean; otherVideo?: boolean; alreadyFinished?: boolean; sidecarError?: string } = {}) {
    const calls: { path: string; method: string; body: any; actor: string | null }[] = [];
    let n = 0;
    const videos = new Map<string, string>();
    const env = {
      REPORTS_DB: sqliteD1(),
      INTERNAL_API_KEY: 'k',
      VIDEOS: {
        async fetch(input: string, init?: RequestInit) {
          const url = new URL(input);
          const method = init?.method ?? 'GET';
          const body = init?.body instanceof ReadableStream ? await new Response(init.body).text()
            : init?.body ? JSON.parse(String(init.body)) : null;
          calls.push({ path: url.pathname, method, body, actor: new Headers(init?.headers).get('X-Admin-Actor') });
          const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
          if (url.pathname.startsWith('/internal/admin/channels/')) {
            return opts.noChannel ? json(404, { success: false, code: 'channel_not_found', error: 'No such channel' }) : json(200, { success: true, result: { id: 'ch1', name: 'قناة الدروس' } });
          }
          if (url.pathname === '/internal/admin/import/status') {
            if (opts.statusDown) return json(500, { success: false, code: 'internal_error', error: 'down' });
            return json(200, { success: true, result: { items: body.items.map((i: any) => ({ videoId: i.videoId, video: opts.gone || opts.unreadable ? null : { title: `T ${i.videoId}`, processingStatus: 'completed', isDeleted: !!opts.deleted, ...(opts.reupload ? { needsReupload: true } : {}) }, ...(opts.unreadable ? { unreadable: true } : {}), attach: null, captions: [] })) } });
          }
          if (url.pathname.endsWith('/sidecars')) return json(202, { success: true, result: { jobId: 'job-1', status: 'queued' } });
          if (url.pathname.endsWith('/audio-tracks')) {
            if (method === 'GET') {
              assert.equal(url.searchParams.get('language'), 'en-US');
              assert.equal(url.searchParams.get('channelId'), 'ch1');
              return json(200, { success: true, result: { ready: true } });
            }
            return json(200, { success: true, result: { trackId: 'dub-1', offset: 0 } });
          }
          if (url.pathname.endsWith('/audio-tracks/dub-1/upload')) {
            assert.equal(url.searchParams.get('offset'), '0');
            assert.equal(url.searchParams.get('channelId'), 'ch1');
            assert.equal(new Headers(init?.headers).get('Content-Length'), '4');
            assert.equal(body, 'dubs');
            return json(200, { success: true, result: { offset: 4 } });
          }
          if (url.pathname.endsWith('/audio-tracks/dub-1/complete')) {
            assert.equal(url.searchParams.get('channelId'), 'ch1');
            return json(200, { success: true, result: { status: 'processing' } });
          }
          if (url.pathname.endsWith('/existing-sidecar')) {
            if (opts.sidecarError) return json(422, { success: false, code: 'invalid_caption', error: opts.sidecarError });
            return json(200, { success: true, result: { outcome: 'added' } });
          }
          if (url.pathname === '/internal/admin/import/initiate') {
            if (opts.alreadyFinished && body.videoId) return json(409, { success: false, code: 'already_imported', error: 'Already uploaded' });
            if (opts.refuseInitiate) return json(409, { success: false, code: 'channel_suspended', error: 'The channel is suspended' });
            const key = body.fingerprint?.hash ?? String(++n);
            const reused = videos.has(key) && !opts.otherVideo;
            if (!reused) videos.set(key, `vid-${videos.size + 1}`);
            return json(200, { success: true, result: { videoId: videos.get(key), tusSessionId: `sess-${++n}`, chunkSize: 1, resumable: true, reused } });
          }
          return json(404, { success: false, code: 'not_found', error: url.pathname });
        },
      },
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: ADMIN, email: 'staff@example.com', roles: ['Admin'] } as never);
      await next();
    });
    app.route('/api/admin/import', adminImportRouter);
    const req = async (path: string, init?: RequestInit) => {
      const res = await app.request(path, init, env as never);
      return { status: res.status, body: (await res.json()) as any };
    };
    const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, new_value FROM site_settings_log ORDER BY created_at').all<any>()).results ?? [];
    return { req, calls, audit };
  }

  it('a batch for a channel, then a file: the normal upload for the channel, audited under the video', async () => {
    const h = importSetup();
    const made = await h.req('/api/admin/import/batches', post({ channelId: 'ch1', name: 'Archive 2019' }));
    assert.equal(made.status, 201);
    const batchId = made.body.result.batch.id;
    const res = await h.req(`/api/admin/import/batches/${batchId}/items`, post({ ...FILE, description: 'd', ignored: 'x' }));
    assert.equal(res.status, 201);
    assert.equal(res.body.result.item.videoId, 'vid-1');
    assert.equal(res.body.result.upload.tusSessionId.startsWith('sess-'), true);
    const initiate = h.calls.find((x) => x.path === '/internal/admin/import/initiate')!;
    assert.equal(initiate.actor, ADMIN);
    assert.deepEqual(Object.keys(initiate.body).sort(), ['channelId', 'description', 'fileSize', 'fingerprint', 'mimeType', 'sha256', 'title']);
    assert.equal(initiate.body.channelId, 'ch1');
    const keys = (await h.audit()).map((r: any) => r.key).sort();
    assert.deepEqual(keys, [`content:import:batch:${batchId}`, 'content:import:vid-1'].sort());
    const detail = await h.req(`/api/admin/import/batches/${batchId}`);
    assert.equal(detail.body.result.items.length, 1);
    assert.equal(detail.body.result.items[0].state, 'initiated');
  });

  it('the videos admin batch page (TA-8): a page of files, counts, the channel name and each file\'s status', async () => {
    const h = importSetup();
    const batchId = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    for (let i = 0; i < 3; i++) {
      await h.req(`/api/admin/import/batches/${batchId}/items`, post({ ...FILE, sha256: String(i).repeat(64), fingerprint: { ...FILE.fingerprint, hash: String(i).repeat(64) } }));
    }
    const items = (await h.req(`/api/admin/import/batches/${batchId}`)).body.result.items;
    await h.req(`/api/admin/import/items/${items[2].id}/failed`, post({ error: 'The file changed while it was read' }));
    const page = await h.req(`/api/admin/import/batches/${batchId}?page=1`);
    assert.equal(page.status, 200);
    const r = page.body.result;
    assert.equal(r.batch.channelName, 'قناة الدروس');
    assert.equal(r.total, 3);
    assert.equal(r.pageSize, 50);
    assert.deepEqual(r.counts, { initiated: 2, failed: 1 });
    assert.deepEqual(r.items.map((i: any) => i.id), items.map((i: any) => i.id), 'oldest first');
    assert.equal(r.statuses[items[0].id].video.title, `T ${items[0].videoId}`);
    const asked = h.calls.filter((c) => c.path === '/internal/admin/import/status').at(-1)!;
    assert.deepEqual(asked.body.items.map((i: any) => i.attachJobId), [null, null, null]);
    // A state filter, and a page past the end
    const failed = (await h.req(`/api/admin/import/batches/${batchId}?page=1&state=failed`)).body.result;
    assert.deepEqual([failed.total, failed.items.length, failed.state], [1, 1, 'failed']);
    assert.deepEqual((await h.req(`/api/admin/import/batches/${batchId}?page=9`)).body.result.items, []);
    // The Errors page's link: the file of a video, and its page
    const found = await h.req(`/api/admin/import/items/by-video/${items[1].videoId}`);
    assert.deepEqual([found.body.result.item.id, found.body.result.page], [items[1].id, 1]);
    assert.equal((await h.req('/api/admin/import/items/by-video/vid-none')).status, 404);
    assert.equal((await h.req('/api/admin/import/items/by-video/..%2Fx')).status, 400);
    // The list names the channel too
    assert.equal((await h.req('/api/admin/import/batches')).body.result.batches[0].channelName, 'قناة الدروس');
  });

  it('the batch page says "unknown" (statuses null) when api-videos cannot be read, and still lists the files', async () => {
    const h = importSetup({ statusDown: true });
    const batchId = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    await h.req(`/api/admin/import/batches/${batchId}/items`, post(FILE));
    const r = (await h.req(`/api/admin/import/batches/${batchId}?page=1`)).body.result;
    assert.equal(r.items.length, 1);
    assert.equal(r.statuses, null);
  });

  it('the same file again resumes its video, and once uploaded is refused as already imported (any batch)', async () => {
    const h = importSetup();
    const b1 = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const first = await h.req(`/api/admin/import/batches/${b1}/items`, post(FILE));
    const again = await h.req(`/api/admin/import/batches/${b1}/items`, post({ ...FILE, sha256: SHA.toUpperCase() }));
    assert.equal(again.status, 200);
    assert.equal(again.body.result.item.id, first.body.result.item.id);
    assert.equal(again.body.result.upload.reused, true);
    assert.equal((await h.req(`/api/admin/import/items/${first.body.result.item.id}/uploaded`, post({}))).body.result.item.state, 'uploaded');
    const b2 = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const dup = await h.req(`/api/admin/import/batches/${b2}/items`, post(FILE));
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'already_imported');
    assert.equal(dup.body.item.videoId, 'vid-1');
    assert.equal(h.calls.filter((x) => x.path === '/internal/admin/import/initiate').length, 2, 'never initiated a third time');
    // A failed mark cannot undo an upload
    assert.equal((await h.req(`/api/admin/import/items/${first.body.result.item.id}/failed`, post({ error: 'x' }))).status, 409);
    const list = await h.req('/api/admin/import/batches?channelId=ch1');
    assert.deepEqual(list.body.result.batches.map((b: any) => b.counts), [{}, { uploaded: 1 }]);
  });

  it('a file whose bytes did not arrive as sent may come again; the server gets its SHA-256', async () => {
    const opts = { reupload: false };
    const h = importSetup(opts);
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const first = await h.req(`/api/admin/import/batches/${batch}/items`, post(FILE));
    await h.req(`/api/admin/import/items/${first.body.result.item.id}/uploaded`, post({}));
    assert.equal((await h.req(`/api/admin/import/batches/${batch}/items`, post(FILE))).status, 409);
    opts.reupload = true;
    const again = await h.req(`/api/admin/import/batches/${batch}/items`, post(FILE));
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.result.item.id, again.body.result.item.state], [first.body.result.item.id, 'initiated']);
    const sent = h.calls.filter((x) => x.path === '/internal/admin/import/initiate');
    assert.deepEqual(sent.map((x) => x.body.sha256), [SHA, SHA]);
    assert.deepEqual(sent.map((x) => x.body.videoId), [undefined, first.body.result.item.videoId]);
  });

  for (const how of ['deleted', 'gone'] as const) {
    it(`a file whose video is ${how} is imported again as a new video, once`, async () => {
      const opts: Parameters<typeof importSetup>[0] = {};
      const h = importSetup(opts);
      const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
      const items = `/api/admin/import/batches/${batch}/items`;
      const first = (await h.req(items, post(FILE))).body.result.item;
      await h.req(`/api/admin/import/items/${first.id}/uploaded`, post({}));
      assert.equal((await h.req(items, post(FILE))).body.code, 'already_imported', 'the video is there');
      Object.assign(opts, { [how]: true, otherVideo: true });
      const again = await h.req(items, post(FILE));
      assert.equal(again.status, 200);
      assert.deepEqual([again.body.result.item.id, again.body.result.item.state, again.body.result.item.videoId], [first.id, 'initiated', 'vid-2']);
      // The new video is there: the file is protected again
      Object.assign(opts, { [how]: false, otherVideo: false });
      await h.req(`/api/admin/import/items/${first.id}/uploaded`, post({}));
      const dup = await h.req(items, post(FILE));
      assert.deepEqual([dup.status, dup.body.code, dup.body.item.videoId], [409, 'already_imported', 'vid-2']);
    });
  }

  it('with ifDeleted: refuse a deleted video stays deleted; a video that waits for its file still takes it', async () => {
    const opts: Parameters<typeof importSetup>[0] = {};
    const h = importSetup(opts);
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const items = `/api/admin/import/batches/${batch}/items`;
    const careful = post({ ...FILE, ifDeleted: 'refuse' });
    assert.equal((await h.req(items, post({ ...FILE, ifDeleted: 'ignore' }))).status, 400);
    const first = await h.req(items, careful);
    assert.equal(first.status, 201);
    assert.equal('ifDeleted' in h.calls.find((x) => x.path === '/internal/admin/import/initiate')!.body, false, 'not the video API\'s business');
    await h.req(`/api/admin/import/items/${first.body.result.item.id}/uploaded`, post({}));
    assert.equal((await h.req(items, careful)).body.code, 'already_imported');
    const audited = (await h.audit()).length;
    for (const how of ['deleted', 'gone'] as const) {
      Object.assign(opts, { deleted: false, gone: false, [how]: true });
      const refused = await h.req(items, careful);
      assert.deepEqual([refused.status, refused.body.code, refused.body.item.videoId, refused.body.item.state], [409, 'video_deleted', 'vid-1', 'uploaded'], how);
    }
    assert.equal(h.calls.filter((x) => x.path === '/internal/admin/import/initiate').length, 1);
    assert.equal((await h.audit()).length, audited, 'nothing happened, nothing is audited');
    Object.assign(opts, { deleted: false, gone: false, reupload: true });
    assert.equal((await h.req(items, careful)).status, 200);
  });

  it('lists a channel\'s imported files by SHA-256 in pages, with what each video is now', async () => {
    const opts: Parameters<typeof importSetup>[0] = {};
    const h = importSetup(opts);
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const other = (await h.req('/api/admin/import/batches', post({ channelId: 'ch2' }))).body.result.batch.id;
    const send = (to: string, digit: string, name: string) => h.req(`/api/admin/import/batches/${to}/items`, post({ ...FILE, sha256: digit.repeat(64), fileName: name, fingerprint: { ...FILE.fingerprint, hash: digit.repeat(64) } }));
    for (const digit of ['c', 'a', 'b']) {
      const { item } = (await send(batch, digit, `${digit}.mp4`)).body.result;
      if (digit !== 'b') await h.req(`/api/admin/import/items/${item.id}/uploaded`, post({}));
    }
    await send(other, 'd', 'd.mp4');
    const list = (query = '') => h.req(`/api/admin/import/channels/ch1/files${query}`);
    const first = (await list('?limit=2')).body.result;
    assert.deepEqual(first.files.map((f: any) => [f.fileName, f.fileSize, f.video]), [['a.mp4', FILE.fileSize, 'there'], ['b.mp4', FILE.fileSize, 'unfinished']]);
    assert.equal(first.next, 'b'.repeat(64));
    const second = (await list(`?limit=2&after=${first.next}`)).body.result;
    assert.deepEqual([second.files.map((f: any) => f.fileName), second.next], [['c.mp4'], null]);
    for (const [how, video] of [['deleted', 'deleted'], ['gone', 'deleted'], ['reupload', 'needs_file'], ['unreadable', 'unknown']] as const) {
      const now = { deleted: false, gone: false, reupload: false, unreadable: false, [how]: true };
      Object.assign(opts, now);
      assert.equal((await list()).body.result.files[0].video, video, how);
    }
    assert.equal((await list('?after=x')).status, 400);
    Object.assign(opts, { unreadable: false, statusDown: true });
    assert.ok((await list()).status >= 500, 'never a list that hides what could not be read');
  });

  it('keeps the hash of a file\'s first and last MiB and lists it; a file from before has none until it is sent again', async () => {
    const h = importSetup();
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const send = (sha: string, fingerprint: unknown) => h.req(`/api/admin/import/batches/${batch}/items`, post({ ...FILE, sha256: sha.repeat(64), fingerprint }));
    const edges = async () => (await h.req('/api/admin/import/channels/ch1/files')).body.result.files.map((f: any) => f.edgeHash);
    await send('a', { ...FILE.fingerprint, hash: 'e'.repeat(64) });
    await send('b', { ...FILE.fingerprint, hash: 'not a hash' });
    await send('c', undefined);
    assert.deepEqual(await edges(), ['e'.repeat(64), undefined, undefined]);
    // The same file goes on: its hash is filled in, and never taken away
    await send('c', { ...FILE.fingerprint, hash: 'f'.repeat(64) });
    await send('a', undefined);
    assert.deepEqual(await edges(), ['e'.repeat(64), undefined, 'f'.repeat(64)]);
  });

  it('takes the first and last MiB hash of a file from before, only for the same file and only once', async () => {
    const h = importSetup();
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const { item } = (await h.req(`/api/admin/import/batches/${batch}/items`, post({ ...FILE, sha256: 'a'.repeat(64), fingerprint: undefined }))).body.result;
    const note = (body: unknown, id = item.id) => h.req(`/api/admin/import/items/${id}/edge-hash`, post(body));
    const sha256 = 'a'.repeat(64);
    assert.equal((await note({ sha256, edgeHash: 'x' })).status, 400);
    assert.equal((await note({ edgeHash: 'e'.repeat(64) })).status, 400);
    assert.equal((await note({ sha256, edgeHash: 'e'.repeat(64) }, 'nope')).status, 404);
    const other = await note({ sha256: 'b'.repeat(64), edgeHash: 'e'.repeat(64) });
    assert.deepEqual([other.status, other.body.code], [409, 'other_file']);
    assert.deepEqual((await note({ sha256, edgeHash: 'e'.repeat(64) })).body.result, { kept: true });
    assert.deepEqual((await note({ sha256, edgeHash: 'f'.repeat(64) })).body.result, { kept: false });
    assert.equal((await h.req('/api/admin/import/channels/ch1/files')).body.result.files[0].edgeHash, 'e'.repeat(64));
  });

  it('a hash of the first and last MiB that another file has too refuses nothing', async () => {
    const h = importSetup();
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    for (const sha of ['a', 'b']) {
      const { status, body } = await h.req(`/api/admin/import/batches/${batch}/items`, post({ ...FILE, sha256: sha.repeat(64) }));
      assert.equal(status, 201);
      await h.req(`/api/admin/import/items/${body.result.item.id}/uploaded`, post({}));
    }
    assert.equal((await h.req('/api/admin/import/channels/ch1/files')).body.result.files.length, 2);
  });

  it('asks for the videos of a page of 100 files in parts the video API takes', async () => {
    const h = importSetup();
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    for (let n = 0; n < 60; n++) {
      const sha256 = n.toString(16).padStart(64, '0');
      const { item } = (await h.req(`/api/admin/import/batches/${batch}/items`, post({ ...FILE, sha256, fingerprint: { ...FILE.fingerprint, hash: sha256 } }))).body.result;
      await h.req(`/api/admin/import/items/${item.id}/uploaded`, post({}));
    }
    const { files, next } = (await h.req('/api/admin/import/channels/ch1/files?limit=100')).body.result;
    assert.deepEqual([files.length, next, new Set(files.map((f: any) => f.video)).size], [60, null, 1]);
    assert.deepEqual(h.calls.filter((x) => x.path === '/internal/admin/import/status').map((x) => x.body.items.length).sort(), [10, 50]);
  });

  it('a file whose video cannot be read is not imported again: retry', async () => {
    const opts: Parameters<typeof importSetup>[0] = {};
    const h = importSetup(opts);
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const items = `/api/admin/import/batches/${batch}/items`;
    const first = (await h.req(items, post(FILE))).body.result.item;
    await h.req(`/api/admin/import/items/${first.id}/uploaded`, post({}));
    opts.unreadable = true;
    const again = await h.req(items, post(FILE));
    assert.deepEqual([again.status, again.body.code], [503, 'busy']);
    assert.equal(h.calls.filter((x) => x.path === '/internal/admin/import/initiate').length, 1);
    opts.unreadable = false;
    assert.equal((await h.req(items, post(FILE))).body.code, 'already_imported');
  });

  it('can attach one part only after the existing upload is confirmed, including after a lost uploaded response', async () => {
    const h = importSetup({ alreadyFinished: true });
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const items = `/api/admin/import/batches/${batch}/items`;
    const first = await h.req(items, post(FILE));
    const url = `/api/admin/import/items/${first.body.result.item.id}/existing-sidecar`;
    const sidecar = { operationId: 'a'.repeat(32), captions: [{ language: 'en', content: 'Private example caption' }] };
    assert.equal((await h.req(url, post(sidecar))).status, 409);
    const duplicate = await h.req(items, post(FILE));
    assert.equal(duplicate.body.code, 'already_imported');
    assert.deepEqual([duplicate.body.item.id, duplicate.body.item.state], [first.body.result.item.id, 'uploaded']);
    const result = await h.req(url, post(sidecar));
    assert.deepEqual(result.body.result, { outcome: 'added' });
    assert.deepEqual(h.calls.at(-1), {
      path: '/internal/admin/import/videos/vid-1/existing-sidecar', method: 'POST', actor: ADMIN,
      body: { ...sidecar, channelId: 'ch1' },
    });
    assert.doesNotMatch(JSON.stringify(await h.audit()), /Private example caption/);
  });

  it('sends an imported dub to the existing video with the admin identity and streams the audio bytes', async () => {
    const h = importSetup({ alreadyFinished: true });
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const items = `/api/admin/import/batches/${batch}/items`;
    const first = await h.req(items, post(FILE));
    const url = `/api/admin/import/items/${first.body.result.item.id}/audio-tracks`;
    const dub = { language: 'en-US', sha256: 'b'.repeat(64), bytes: 4, fileName: 'dub.m4a' };
    assert.equal((await h.req(url, post(dub))).status, 409);
    assert.equal((await h.req(items, post(FILE))).body.code, 'already_imported');
    assert.deepEqual((await h.req(url + '?language=en-US')).body.result, { ready: true });
    assert.deepEqual((await h.req(url, post({ ...dub, channelId: 'other' }))).body.result, { trackId: 'dub-1', offset: 0 });
    assert.deepEqual(h.calls.at(-1), {
      path: '/internal/admin/import/videos/vid-1/audio-tracks', method: 'POST', actor: ADMIN,
      body: { ...dub, channelId: 'ch1' },
    });
    const chunk = await h.req(url + '/dub-1/upload?offset=0', {
      method: 'PUT', headers: { 'Content-Length': '4', 'Content-Type': 'application/octet-stream' }, body: 'dubs',
    });
    assert.deepEqual(chunk.body.result, { offset: 4 });
    assert.deepEqual((await h.req(url + '/dub-1/complete', post({}))).body.result, { status: 'processing' });
  });

  it('preserves the existing-sidecar 422 code and error detail for Admin Tools', async () => {
    const error = 'Invalid subtitle file: Invalid timing for cue 2: start=3s, end=2s';
    const h = importSetup({ sidecarError: error });
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const item = (await h.req(`/api/admin/import/batches/${batch}/items`, post(FILE))).body.result.item.id;
    await h.req(`/api/admin/import/items/${item}/uploaded`, post({}));
    const res = await h.req(`/api/admin/import/items/${item}/existing-sidecar`, post({
      operationId: 'a'.repeat(32), captions: [{ language: 'en', content: 'Private example caption' }],
    }));
    assert.equal(res.status, 422);
    assert.deepEqual(res.body, { success: false, code: 'invalid_caption', error });
  });

  it('the attach job stays with its video and goes when the file gets another one', async () => {
    const opts = { reupload: true, otherVideo: false };
    const h = importSetup(opts);
    const batch = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const send = () => h.req(`/api/admin/import/batches/${batch}/items`, post(FILE));
    const id = (await send()).body.result.item.id;
    const attached = await h.req(`/api/admin/import/items/${id}/sidecars`, post({ chapters: '0:00 Start' }));
    assert.equal(attached.status, 202);
    const jobId = attached.body.result.jobId;
    await h.req(`/api/admin/import/items/${id}/uploaded`, post({}));
    assert.equal((await send()).body.result.item.attachJobId, jobId);
    opts.otherVideo = true;
    const other = (await send()).body.result.item;
    assert.equal(other.attachJobId, null);
    assert.equal((await h.req(`/api/admin/import/items/${id}/uploaded`, post({}))).body.result.item.attachJobId, null);
  });

  it('a refused initiate leaves the item failed with the reason and no audit row for it', async () => {
    const h = importSetup({ refuseInitiate: true });
    const b = (await h.req('/api/admin/import/batches', post({ channelId: 'ch1' }))).body.result.batch.id;
    const res = await h.req(`/api/admin/import/batches/${b}/items`, post(FILE));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'channel_suspended');
    const [item] = (await h.req(`/api/admin/import/batches/${b}`)).body.result.items;
    assert.equal(item.state, 'failed');
    assert.match(item.error, /suspended/);
    assert.equal((await h.audit()).length, 1, 'only the batch');
  });

  it('validates batches and files, and a batch needs an existing channel', async () => {
    const h = importSetup({ noChannel: true });
    assert.equal((await h.req('/api/admin/import/batches', post({}))).status, 400);
    assert.equal((await h.req('/api/admin/import/batches', post({ channelId: 'nope' }))).status, 404);
    assert.equal((await h.req('/api/admin/import/batches/none/items', post(FILE))).status, 404);
    assert.equal((await h.req('/api/admin/import/items/none/uploaded', post({}))).status, 404);
    for (const fileName of ['C:\\Users\\someone\\lesson-01.mp4', '/home/someone/lesson-01.mp4']) {
      const parsed = parseNewItem({ ...FILE, fileName });
      assert.equal(parsed.ok && parsed.value.fileName, 'lesson-01.mp4');
    }
    assert.equal(parseNewItem({ ...FILE, sha256: 'abc' }).ok, false);
    assert.equal(parseNewItem({ ...FILE, fileSize: 1.5 }).ok, false);
    assert.equal(parseNewItem({ ...FILE, mimeType: 'image/png' }).ok, false);
    assert.equal(parseNewItem({ ...FILE, title: ' ' }).ok, false);
    assert.equal(parseNewItem(FILE).ok, true);
  });
});

describe('/api/admin/import/items/:id/sidecars (TA-6)', () => {
  it('queues the attach job for the item\'s video, audits what arrived (never the contents) and records the job', async () => {
    const db = sqliteD1();
    const calls: { path: string; body: any }[] = [];
    let refuse = false;
    const env = {
      REPORTS_DB: db,
      INTERNAL_API_KEY: 'k',
      VIDEOS: {
        async fetch(input: string, init?: RequestInit) {
          const url = new URL(input);
          calls.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
          if (refuse) return new Response(JSON.stringify({ success: false, code: 'invalid_request', error: 'Nothing to attach' }), { status: 400 });
          return new Response(JSON.stringify({ success: true, result: { jobId: 'job-9', status: 'queued' } }), { status: 200 });
        },
      },
    };
    const t = new Date().toISOString();
    await db.prepare("INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, video_id, state, created_by, created_at, updated_at) VALUES ('it1','b1','ch1',?, 'a.mp4', 1, 'vid-1', 'uploaded', ?, ?, ?)").bind('e'.repeat(64), ADMIN, t, t).run();
    await db.prepare("INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, state, created_by, created_at, updated_at) VALUES ('it2','b1','ch1',?, 'b.mp4', 1, 'failed', ?, ?, ?)").bind('d'.repeat(64), ADMIN, t, t).run();
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: ADMIN, roles: ['Admin'] } as never);
      await next();
    });
    app.route('/api/admin/import', adminImportRouter);
    const send = async (id: string, body: unknown) => {
      const res = await app.request(`/api/admin/import/items/${id}/sidecars`, post(body), env as never);
      return { status: res.status, body: (await res.json()) as any };
    };
    const sidecars = { captions: [{ language: 'ar', content: 'WEBVTT\n\nسر' }], chapters: '0:00 Intro', thumbnail: { data: 'AAAA', mimeType: 'image/png' } };
    const res = await send('it1', sidecars);
    assert.equal(res.status, 202);
    assert.equal(res.body.result.jobId, 'job-9');
    assert.equal(res.body.result.item.attachJobId, 'job-9');
    assert.deepEqual(calls[0], { path: '/internal/admin/import/videos/vid-1/sidecars', body: sidecars });
    const [row] = (await db.prepare("SELECT key, new_value FROM site_settings_log").all<any>()).results ?? [];
    assert.equal(row.key, 'content:import:vid-1');
    assert.deepEqual(JSON.parse(row.new_value).details, { itemId: 'it1', captions: ['ar'], chapters: true, thumbnail: true });
    assert.ok(!row.new_value.includes('WEBVTT') && !row.new_value.includes('AAAA'), 'no file contents in the audit log');
    assert.equal((await send('it2', sidecars)).body.code, 'no_video');
    assert.equal((await send('none', sidecars)).status, 404);
    refuse = true;
    assert.equal((await send('it1', {})).status, 400);
    assert.equal(((await db.prepare("SELECT COUNT(*) AS n FROM site_settings_log").first<any>())).n, 1, 'the refused call left no audit row');
  });
});

// prod 2026-11-30 21:24Z (translations) and 2026-12-01 01:10Z (sidecars): R2 failed for a moment in
// api-videos ("(10001) Please try again") and the importer got a 500. A busy store is a 503 to retry.
describe('/api/admin/import/original-dates', () => {
  const RUN = '11111111-1111-4111-8111-111111111111';
  const BATCH = '22222222-2222-4222-8222-222222222222';
  async function dates(videos: Parameters<typeof setup>[1] = {}) {
    const h = setup(['Admin'], { result: { run: { id: RUN, channelId: 'ch1', batchId: null } }, ...videos });
    const run = (sql: string, ...values: unknown[]) => h.db.prepare(sql).bind(...values).run();
    const T = '2026-12-20T10:00:00.000Z';
    await run("INSERT INTO import_batches (id, channel_id, name, created_by, created_at, updated_at) VALUES (?, 'ch1', 'Lessons', ?, ?, ?)", BATCH, ADMIN, T, T);
    const item = (id: string, batch: string, channel: string, video: string | null) => run(
      `INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, video_id, state, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, 'uploaded', ?, ?, ?)`,
      id, batch, channel, id, `${id}.mp4`, video, ADMIN, T, T);
    await item('i1', BATCH, 'ch1', 'v1');
    await item('i2', 'other', 'ch1', 'v2');
    await item('i3', BATCH, 'ch1', 'v3');
    await item('i4', BATCH, 'ch1', null);
    await item('i5', 'far', 'ch2', 'v5');
    const sent = (id: string, video: string, at: string, action: string, details: Record<string, unknown>) =>
      run('INSERT INTO site_settings_log (id, key, new_value, actor_id, created_at) VALUES (?, ?, ?, ?, ?)', id, `content:import:${video}`, JSON.stringify({ action, details }), ADMIN, at);
    await sent('a1', 'v1', T, 'sidecars:attach', { publishAt: '2020-01-01T00:00:00.000Z' });
    await sent('a2', 'v1', '2026-12-21T10:00:00.000Z', 'sidecars:add-missing', { publishAt: '2020-02-02T00:00:00.000Z' });
    await sent('a3', 'v1', '2026-12-22T10:00:00.000Z', 'sidecars:attach', { thumbnail: true });
    // Ahead when it was sent: a schedule
    await sent('a4', 'v2', T, 'sidecars:attach', { publishAt: '2026-12-25T00:00:00.000Z' });
    return h;
  }

  it('collects the latest original date sent for each imported video, of a channel or one batch', async () => {
    const h = await dates();
    assert.equal((await h.req('/api/admin/import/original-dates', post({ channelId: 'ch1' }))).status, 202);
    const v1 = { videoId: 'v1', date: '2020-02-02T00:00:00.000Z' };
    const byId = (a: any, b: any) => a.videoId.localeCompare(b.videoId);
    assert.deepEqual({ ...h.calls[0]!.body, videos: h.calls[0]!.body.videos.sort(byId) }, { channelId: 'ch1', batchId: null, videos: [v1, { videoId: 'v2', date: null }, { videoId: 'v3', date: null }] });
    assert.equal((await h.req('/api/admin/import/original-dates', post({ channelId: 'ch1', batchId: BATCH }))).status, 202);
    assert.deepEqual(h.calls[1]!.body.videos.sort(byId), [v1, { videoId: 'v3', date: null }]);
    assert.equal((await h.req('/api/admin/import/original-dates', post({ channelId: 'ch2', batchId: BATCH }))).status, 404, 'a batch of another channel');
    assert.equal((await h.req('/api/admin/import/original-dates', post({}))).status, 400);
    assert.equal(h.calls.length, 2);
  });

  it('audits apply and undo on the channel, and drops the row of a refused one', async () => {
    const h = await dates();
    const before = (await h.audit()).length;
    assert.equal((await h.req(`/api/admin/import/original-dates/${RUN}/apply`, post({ includeChosen: true }))).status, 202);
    assert.equal((await h.req(`/api/admin/import/original-dates/${RUN}/undo`, post({}))).status, 202);
    assert.deepEqual(h.calls.map((c) => [c.path, c.body]), [[`/internal/admin/import/original-dates/${RUN}/apply`, { includeChosen: true }], [`/internal/admin/import/original-dates/${RUN}/undo`, {}]]);
    assert.deepEqual((await h.audit()).slice(before).map((r: any) => [r.key, JSON.parse(r.new_value)]), [
      ['content:import:ch1', { action: 'original-dates:apply', details: { runId: RUN, includeChosen: true } }],
      ['content:import:ch1', { action: 'original-dates:undo', details: { runId: RUN } }],
    ]);
    const refused = await dates({ refuse: { status: 409, code: 'original_dates_running' } });
    assert.equal((await refused.req(`/api/admin/import/original-dates/${RUN}/apply`, post({}))).status, 409);
    assert.equal((await refused.audit()).length, before);
  });

  it('adds the file names to a list', async () => {
    const h = await dates({ result: { run: null, list: { name: 'unknown', total: 2, offset: 0, items: [{ videoId: 'v3', title: 'T', from: null, date: null }, { videoId: 'yt', title: 'Y', from: null, date: null }] } } });
    const out = await (await h.req('/api/admin/import/original-dates?channelId=ch1&list=unknown')).json() as any;
    assert.deepEqual(out.result.list.items.map((i: any) => i.fileName), ['i3.mp4', null]);
  });
});

describe('/api/admin/import: a busy store is a 503 with Retry-After, never a 500', () => {
  async function itemApp(videos: (path: string) => Response, failSql?: RegExp) {
    const db = sqliteD1();
    const t = new Date().toISOString();
    await db.prepare("INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, video_id, state, created_by, created_at, updated_at) VALUES ('it1','b1','ch1',?, 'a.mp4', 1, 'vid-1', 'uploaded', ?, ?, ?)").bind('e'.repeat(64), ADMIN, t, t).run();
    // D1 failing for a moment on the audit write
    const flaky = failSql ? { prepare: (sql: string) => { if (failSql.test(sql)) throw new Error('D1_ERROR: Network connection lost.'); return db.prepare(sql); }, batch: (db as any).batch?.bind(db) } : db;
    const env = { REPORTS_DB: flaky, INTERNAL_API_KEY: 'k', VIDEOS: { fetch: async (input: string) => videos(new URL(input).pathname) } };
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth' as never, { userId: ADMIN, roles: ['Admin'] } as never); await next(); });
    app.route('/api/admin/import', adminImportRouter);
    return (path: string, body: unknown) => app.request(`/api/admin/import/items/it1/${path}`, post(body), env as never);
  }
  const busy = () => new Response(JSON.stringify({ success: false, code: 'busy', error: 'Storage is busy for a moment; try again shortly' }), { status: 503, headers: { 'Retry-After': '7' } });

  for (const [path, body] of [['sidecars', { chapters: '0:00 Intro' }], ['translations', { sourceLanguage: 'ar', languages: ['en'] }]] as const) {
    it(`${path}: api-videos' busy reaches the importer as a 503 with its Retry-After`, async () => {
      const res = await (await itemApp(busy))(path, body);
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('Retry-After'), '7');
      assert.equal(res.headers.get('X-Error-Expected'), 'busy');
      assert.equal((await res.json()).code, 'busy');
    });
  }

  it('records only the failing upstream hop and status for an import refusal', async () => {
    const { runWithErrorTrail, currentErrorContext } = await import('@al-ummah/shared-types/error-trail');
    for (const [header, expected] of [['r2', 'r2'], ['timeout', 'timeout'], ['untrusted', 'api-videos']]) {
      const request = await itemApp(() => new Response(null, { status: 503, headers: { 'X-Import-Failure-Hop': header } }));
      await runWithErrorTrail({}, async () => {
        assert.equal((await request('sidecars', { chapters: '0:00 Intro' })).status, 503);
        assert.deepEqual(currentErrorContext()?.upstream, { service: expected, status: 503 });
      });
    }
  });

  it('records a timeout with no upstream HTTP status when the binding never answered', async () => {
    const { runWithErrorTrail, currentErrorContext } = await import('@al-ummah/shared-types/error-trail');
    const request = await itemApp(() => { throw new DOMException('fixture', 'TimeoutError'); });
    await runWithErrorTrail({}, async () => {
      const response = await request('sidecars', { chapters: '0:00 Intro' });
      assert.equal(response.status, 503);
      assert.ok(response.headers.get('Retry-After'));
      assert.deepEqual(currentErrorContext()?.upstream, { service: 'timeout' });
    });
  });

  for (const message of ['Network connection lost.', 'timed out']) {
    it(`attributes a binding drop before headers: ${message}`, async () => {
      const { runWithErrorTrail, currentErrorContext } = await import('@al-ummah/shared-types/error-trail');
      const request = await itemApp(() => { throw new Error(message); });
      await runWithErrorTrail({}, async () => {
        assert.equal((await request('sidecars', { chapters: '0:00 Intro' })).status, 503);
        assert.deepEqual(currentErrorContext()?.upstream, { service: 'api-videos' });
      });
    });
  }
  it('its own store failing for a moment (D1) is a 503 busy too', async () => {
    const res = await (await itemApp(() => new Response('{}'), /INSERT INTO site_settings_log/))('sidecars', { chapters: '0:00 Intro' });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Retry-After'), '5');
    assert.equal((await res.json()).code, 'busy');
  });
});

describe('/api/admin/import/items/:id/transcript and /translations (TA-7)', () => {
  it('forwards a keys-only transcript and translation requests, auditing counts and languages only', async () => {
    const db = sqliteD1();
    const calls: { path: string; body: any }[] = [];
    let answer: () => Response = () => new Response(JSON.stringify({ success: true, result: { status: 'queued', segments: 2 } }), { status: 200 });
    const env = {
      REPORTS_DB: db,
      INTERNAL_API_KEY: 'k',
      VIDEOS: {
        async fetch(input: string, init?: RequestInit) {
          calls.push({ path: new URL(input).pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
          return answer();
        },
      },
    };
    const t = new Date().toISOString();
    await db.prepare("INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, video_id, state, created_by, created_at, updated_at) VALUES ('it1','b1','ch1',?, 'a.mp4', 1, 'vid-1', 'uploaded', ?, ?, ?)").bind('e'.repeat(64), ADMIN, t, t).run();
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: ADMIN, roles: ['Admin'] } as never);
      await next();
    });
    app.route('/api/admin/import', adminImportRouter);
    const send = async (path: string, body: unknown) => {
      const res = await app.request(`/api/admin/import/items/${path}`, post(body), env as never);
      return { status: res.status, body: (await res.json()) as any };
    };
    const transcript = {
      language: 'ar',
      segments: [{ startMs: 0, endMs: 1000, text: 'قال الشيخ' }, { startMs: 1000, endMs: 4000, quran: { range: '112:1:1-112:4:5' } }],
      engine: { provider: 'whisper.cpp' },
    };
    const res = await send('it1/transcript', transcript);
    assert.equal(res.status, 202);
    assert.deepEqual(calls[0], { path: '/internal/admin/import/videos/vid-1/captions/ar/transcript', body: { segments: transcript.segments, engine: transcript.engine } });
    // TA-20: a sidecar published with no draft is the source; which one was used passes through per result
    const results = [
      { language: 'en', jobId: 'j1', status: 'queued', existing: false, source: 'published' },
      { language: 'fr', error: 'source_missing' },
    ];
    answer = () => new Response(JSON.stringify({ success: true, result: { results } }), { status: 200 });
    const tr = await send('it1/translations', { sourceLanguage: 'ar', languages: ['en'] });
    assert.equal(tr.status, 200);
    assert.equal(tr.body.result.results[0].jobId, 'j1');
    assert.deepEqual(tr.body.result.results, results);
    assert.equal(calls[1]!.path, '/internal/admin/import/videos/vid-1/translations');
    const rows = (await db.prepare("SELECT new_value FROM site_settings_log ORDER BY rowid").all<any>()).results ?? [];
    assert.deepEqual(JSON.parse(rows[0].new_value).details, { itemId: 'it1', language: 'ar', segments: 2 });
    assert.deepEqual(JSON.parse(rows[1].new_value).details, { itemId: 'it1', sourceLanguage: 'ar', languages: ['en'] });
    assert.ok(!rows[0].new_value.includes('الشيخ'), 'no transcript text in the audit log');
    // A refusal from api-videos passes through and leaves no audit row
    answer = () => new Response(JSON.stringify({ success: false, code: 'draft_exists', error: 'draft_exists' }), { status: 409 });
    const refused = await send('it1/transcript', transcript);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'draft_exists');
    assert.equal((await send('it1/transcript', { ...transcript, language: '' })).status, 400);
    assert.equal(((await db.prepare("SELECT COUNT(*) AS n FROM site_settings_log").first<any>())).n, 2);
  });
});

describe('/api/admin/import/items/:id/renditions and /delivery (TA-12)', () => {
  const STAGING = '0123456789abcdef';
  async function harness() {
    const db = sqliteD1();
    const calls: { path: string; method: string; type: string | null; length: string | null; bytes: number | null; json: any }[] = [];
    const searches: string[] = [];
    let answer: (path: string, method: string) => Response = (path, method) => {
      if (method === 'PUT') return new Response(null, { status: 204 });
      if (path.endsWith('/delivery')) return Response.json({ success: true, result: { takesRenditions: !path.includes('/channels/chB/') } });
      return Response.json({ success: true, result: { stagingId: STAGING, status: path.endsWith('/complete') ? 'ready' : 'uploading' } }, { status: method === 'POST' && path.endsWith('/renditions') ? 201 : 200 });
    };
    const env = {
      REPORTS_DB: db,
      INTERNAL_API_KEY: 'k',
      VIDEOS: {
        async fetch(input: string, init?: RequestInit) {
          const url = new URL(input);
          const method = init?.method ?? 'GET';
          const headers = new Headers(init?.headers);
          let bytes: number | null = null;
          let json: any = null;
          if (init?.body) {
            const buf = await new Response(init.body).arrayBuffer();
            if (headers.get('Content-Type') === 'application/json') json = JSON.parse(new TextDecoder().decode(buf));
            else bytes = buf.byteLength;
          }
          calls.push({ path: url.pathname, method, type: headers.get('Content-Type'), length: headers.get('Content-Length'), bytes, json });
          searches.push(url.search);
          return answer(url.pathname, method);
        },
      },
    };
    const t = new Date().toISOString();
    await db.prepare("INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, video_id, state, created_by, created_at, updated_at) VALUES ('it1','b1','ch1',?, 'a.mp4', 1, 'vid-1', 'initiated', ?, ?, ?)").bind('e'.repeat(64), ADMIN, t, t).run();
    await db.prepare("INSERT INTO import_items (id, batch_id, channel_id, sha256, file_name, file_size, video_id, state, created_by, created_at, updated_at) VALUES ('it2','b1','ch1',?, 'b.mp4', 1, NULL, 'initiated', ?, ?, ?)").bind('f'.repeat(64), ADMIN, t, t).run();
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: ADMIN, roles: ['Admin'] } as never);
      await next();
    });
    app.route('/api/admin/import', adminImportRouter);
    const req = (path: string, init?: RequestInit) => app.request(`/api/admin/import${path}`, init, env as never);
    const audit = async () => ((await db.prepare('SELECT key, new_value FROM site_settings_log ORDER BY rowid').all<any>()).results ?? []).map((r: any) => ({ key: r.key, ...JSON.parse(r.new_value) }));
    return { req, calls, searches, audit, setAnswer: (a: typeof answer) => (answer = a) };
  }
  const plan = { rungs: ['360p'], files: [{ path: '360p/index.m3u8', bytes: 4 }], encoder: 'libx264' };

  it('stages for the item\'s video (audited: rungs and counts), streams each file, completes, and reads delivery', async () => {
    const h = await harness();
    const staged = await h.req('/items/it1/renditions', post(plan));
    assert.equal(staged.status, 201);
    assert.equal((await staged.json()).result.stagingId, STAGING);
    assert.deepEqual(h.calls[0], { path: '/internal/admin/import/videos/vid-1/renditions', method: 'POST', type: 'application/json', length: null, bytes: null, json: plan });

    const put = await h.req(`/items/it1/renditions/${STAGING}/files/360p/index.m3u8`, { method: 'PUT', body: new Uint8Array(4), headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': '4' } });
    assert.equal(put.status, 204);
    assert.deepEqual(h.calls[1], { path: `/internal/admin/import/videos/vid-1/renditions/${STAGING}/files/360p/index.m3u8`, method: 'PUT', type: 'application/vnd.apple.mpegurl', length: '4', bytes: 4, json: null });

    const done = await h.req(`/items/it1/renditions/${STAGING}/complete`, { method: 'POST' });
    assert.equal((await done.json()).result.status, 'ready');
    const delivery = await (await h.req('/items/it1/delivery')).json();
    assert.equal(delivery.result.takesRenditions, true);
    assert.equal(h.calls[3]!.path, '/internal/admin/import/videos/vid-1/delivery');

    const rows = await h.audit();
    assert.equal(rows.length, 1, 'staging is audited; files, complete and reads are not');
    assert.deepEqual(rows[0], { key: 'content:import:vid-1', action: 'renditions:stage', details: { itemId: 'it1', rungs: ['360p'], files: 1, encoder: 'libx264' } });
  });

  it('takes the shared audio rendition and forwards a single-file rendition\'s parts', async () => {
    const h = await harness();
    const single = { rungs: ['360p', 'audio'], files: [{ path: '360p/index.m3u8', bytes: 4 }, { path: '360p/stream.mp4', bytes: PREBUILT_LIMITS.maxFileBytes + 2 }, { path: 'audio/index.m3u8', bytes: 4 }, { path: 'audio/stream.mp4', bytes: 2 }], encoder: 'libx264' };
    assert.equal((await h.req('/items/it1/renditions', post(single))).status, 201);
    assert.deepEqual(h.calls[0]!.json, single);
    const audio = await h.req(`/items/it1/renditions/${STAGING}/files/audio/stream.mp4`, { method: 'PUT', body: new Uint8Array(2), headers: { 'Content-Type': 'video/mp4', 'Content-Length': '2' } });
    assert.equal(audio.status, 204);
    assert.equal(h.calls[1]!.path, `/internal/admin/import/videos/vid-1/renditions/${STAGING}/files/audio/stream.mp4`);
    assert.equal(h.searches[1], '');
    const part = await h.req(`/items/it1/renditions/${STAGING}/files/360p/stream.mp4?part=2`, { method: 'PUT', body: new Uint8Array(2), headers: { 'Content-Type': 'video/mp4', 'Content-Length': '2' } });
    assert.equal(part.status, 204);
    assert.deepEqual(h.calls[2], { path: `/internal/admin/import/videos/vid-1/renditions/${STAGING}/files/360p/stream.mp4`, method: 'PUT', type: 'video/mp4', length: '2', bytes: 2, json: null });
    assert.equal(h.searches[2], '?part=2');
    for (const bad of ['0x1', '-1', '123456', '']) {
      const refused = await h.req(`/items/it1/renditions/${STAGING}/files/360p/stream.mp4?part=${bad}`, { method: 'PUT', body: new Uint8Array(1), headers: { 'Content-Length': '1' } });
      assert.equal(refused.status, 400, bad);
    }
    assert.equal(h.calls.length, 3);
  });

  it('passes files_missing through with its list, and cancel is audited (dropped when refused)', async () => {
    const h = await harness();
    h.setAnswer(() => Response.json({ success: false, code: 'files_missing', error: 'files_missing', missing: ['360p/index.m3u8'] }, { status: 409 }));
    const early = await h.req(`/items/it1/renditions/${STAGING}/complete`, { method: 'POST' });
    assert.equal(early.status, 409);
    assert.deepEqual(await early.json(), { success: false, code: 'files_missing', error: 'files_missing', missing: ['360p/index.m3u8'] });
    h.setAnswer(() => Response.json({ success: false, code: 'too_late', error: 'too_late' }, { status: 409 }));
    assert.equal((await h.req(`/items/it1/renditions/${STAGING}`, { method: 'DELETE' })).status, 409);
    assert.equal((await h.audit()).length, 0);
    h.setAnswer(() => Response.json({ success: true, result: {} }));
    assert.equal((await h.req(`/items/it1/renditions/${STAGING}`, { method: 'DELETE' })).status, 200);
    assert.equal((await h.audit())[0].action, 'renditions:cancel');
  });

  it('refuses before api-videos: no item, no video yet, a bad staging id, file name or size', async () => {
    const h = await harness();
    assert.equal((await h.req('/items/nope/renditions', post(plan))).status, 404);
    assert.equal((await h.req('/items/it2/renditions', post(plan))).status, 409);
    assert.equal((await h.req('/items/it1/renditions/XYZ/complete', { method: 'POST' })).status, 404);
    for (const path of ['4k/seg.m4s', '360p/.hidden', '360p/a%2Fb']) {
      assert.equal((await h.req(`/items/it1/renditions/${STAGING}/files/${path}`, { method: 'PUT', body: new Uint8Array(1) })).status, 400, path);
    }
    const unsized = await h.req(`/items/it1/renditions/${STAGING}/files/360p/seg_00001.m4s`, { method: 'PUT', body: new Uint8Array(1) });
    assert.equal(unsized.status, 411);
    const big = await h.req(`/items/it1/renditions/${STAGING}/files/360p/seg_00001.m4s`, { method: 'PUT', body: new Uint8Array(1), headers: { 'Content-Length': String(PREBUILT_LIMITS.maxFileBytes + 1) } });
    assert.equal(big.status, 413);
    assert.equal(h.calls.length, 0);
  });

  it('GET /encoding?channelId= says whether the channel takes renditions', async () => {
    const h = await harness();
    assert.equal((await (await h.req('/encoding?channelId=chB')).json()).result.takesRenditions, false);
    assert.equal((await (await h.req('/encoding?channelId=chA')).json()).result.takesRenditions, true);
    assert.equal(h.calls[0]!.path, '/internal/admin/import/channels/chB/delivery');
    assert.equal('takesRenditions' in (await (await h.req('/encoding')).json()).result, false);
  });
});

describe('/api/admin/import/errors (TA-11)', () => {
  function errorsSetup(roles: string[] = ['Admin'], environment = 'production') {
    const sent: any[] = [];
    const env = { REPORTS_DB: sqliteD1(), INTERNAL_API_KEY: 'k', ENVIRONMENT: environment, ERRORS_QUEUE: { async send(msg: unknown) { sent.push(msg); } } };
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: ADMIN, email: 'staff@example.com', roles } as never);
      await next();
    });
    app.route('/api/admin/import', adminImportRouter);
    const req = async (json: unknown, raw?: string) => {
      const res = await app.request('/api/admin/import/errors', { method: 'POST', body: raw ?? JSON.stringify(json), headers: { 'Content-Type': 'application/json', 'User-Agent': 'AlUmmahNowTools/1.0' } }, env as never);
      return { status: res.status, body: (await res.json()) as any };
    };
    return { req, sent };
  }
  const event = (over: Record<string, unknown> = {}) => ({ kind: 'upload', ref: 'ERR-AB12-CD34', message: 'Upload of lesson-01.mp4 failed: 503', release: '1.0.0', ...over });

  it('queues the app\'s reports as app tools, under the token\'s account and never the body\'s', async () => {
    const { req, sent } = errorsSetup();
    const res = await req({ events: [event({ userId: OWNER, app: 'admin-api' })] });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body.result, { accepted: 1, rateLimited: 0 });
    assert.equal(sent.length, 1);
    const [queued] = sent[0].events;
    assert.equal(queued.app, 'tools');
    assert.equal(queued.userId, ADMIN);
    assert.equal(queued.ref, 'ERR-AB12-CD34');
    assert.equal(sent[0].trustedRetry, false, 'the app cannot attach Retry actions');
    assert.equal(sent[0].userAgent, 'AlUmmahNowTools/1.0');
  });

  it('keeps only the app\'s own kinds, gives a reference when none came, and drops needs-action items', () => {
    const events = toolsErrorEvents(
      [event({ ref: undefined }), event({ kind: 'http' }), event({ kind: 'action', action: { key: 'x', source: 'upload', title: 'X' } }), 'nonsense', event({ message: '' })],
      { userId: ADMIN, environment: 'qa' },
    );
    assert.equal(events.length, 1);
    assert.match(events[0].ref, /^ERR-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    assert.equal(events[0].action, undefined);
  });

  it('caps the repeat count and drops the app\'s origin and "shown" claims', () => {
    const [e] = toolsErrorEvents([event({ count: 9999, shown: true, context: { origin: { source: 'search' }, ids: { videoId: 'vid12345' } } })], { userId: ADMIN, environment: 'qa' });
    assert.equal(e.count, 50);
    assert.equal(e.shown, undefined);
    assert.equal((e.context as any)?.origin, undefined);
  });

  it('honours "test" outside production only', () => {
    assert.equal(toolsErrorEvents([event({ test: true })], { userId: ADMIN, environment: 'production' })[0].test, undefined);
    assert.equal(toolsErrorEvents([event({ test: true })], { userId: ADMIN, environment: 'qa' })[0].test, true);
  });

  it('refuses non-staff, bad bodies and too many reports at once', async () => {
    assert.equal((await errorsSetup(['Moderator']).req({ events: [event()] })).status, 403);
    const { req, sent } = errorsSetup();
    assert.equal((await req(null, '{nope')).status, 400);
    assert.equal((await req({ events: [event({ kind: 'http' })] })).status, 400);
    assert.equal((await req({ events: Array.from({ length: 21 }, () => event()) })).status, 413);
    assert.equal((await req(null, JSON.stringify({ events: [event({ message: 'x'.repeat(70 * 1024) })] }))).status, 413);
    assert.equal(sent.length, 0);
  });

  it('applies the per-client minute limit to an account', async () => {
    const { req } = errorsSetup();
    let limited = false;
    for (let i = 0; i < 20 && !limited; i++) {
      const res = await req({ events: Array.from({ length: 20 }, () => event()) });
      if (res.status === 429) limited = true;
      else assert.equal(res.status, 202);
    }
    assert.ok(limited, 'a flood of reports is cut off within the minute');
  });
});

describe('/api/admin/import/sources (TA-9)', () => {
  const SOURCE = 'isrc_' + 'c'.repeat(32);
  function sources(roles: string[], refuse?: { status: number; code: string }, payload: Record<string, unknown> = {}) {
    const calls: { path: string; method: string; body: any; actor: string | null }[] = [];
    const env = {
      REPORTS_DB: sqliteD1(),
      INTERNAL_API_KEY: 'k',
      VIDEOS: {
        async fetch(input: string, init?: RequestInit) {
          const url = new URL(input);
          const method = init?.method ?? 'GET';
          calls.push({ path: url.pathname + url.search, method, body: init?.body ? JSON.parse(String(init.body)) : null, actor: new Headers(init?.headers).get('X-Admin-Actor') });
          const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
          if (refuse) return json(refuse.status, { success: false, code: refuse.code, error: 'refused', message: 'An English sentence from api-videos.', lang: 'en', action: 'none', users: 3 });
          if (method === 'POST' && url.pathname.endsWith('/sync')) return json(202, { success: true, result: { jobId: 'job-1', status: 'queued' } });
          if (method === 'POST' && url.pathname.endsWith('/cancel')) return json(200, { success: true, result: { job: { id: JOB, status: 'cancelled' } } });
          if (method === 'POST' && url.pathname.endsWith('/takeout/files')) return json(202, { success: true, result: { listed: 2, added: 2, jobId: JOB, status: 'queued' } });
          if (method === 'POST' && url.pathname.includes('/takeout/files/')) return json(200, { success: true, result: { file: { id: FILE, state: 'matched' } } });
          if (url.pathname.endsWith('/takeout')) return json(200, { success: true, result: { files: [], counts: {}, jobId: null } });
          if (method === 'POST') return json(201, { success: true, result: { source: { id: SOURCE, auth: 'recorded' } } });
          return json(200, { success: true, result: { sources: [], source: { id: SOURCE }, items: [], deleted: true } });
        },
      },
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth' as never, { userId: ADMIN, email: 'staff@example.com', roles, payload } as never);
      await next();
    });
    app.route('/api/admin/import', adminImportRouter);
    const req = (path: string, init?: RequestInit) => app.request(path, init, env as never);
    const audit = async () => (await env.REPORTS_DB.prepare('SELECT key, new_value, actor_id FROM site_settings_log').all<any>()).results ?? [];
    return { req, calls, audit };
  }
  const JOB = '0b6f7c1e-5d2a-4a8e-9f3c-1d2e3f4a5b6c';
  const FILE = 'tkf_' + 'd'.repeat(32);
  const create = { channelId: 'ch1', network: 'rss', address: 'https://feeds.example.org/a.xml', schedule: 'daily', permission: { by: 'The scholar', note: 'Email of 2026-11-20' } };

  it('is for super admins only: an admin is refused before api-videos is called', async () => {
    const { req, calls } = sources(['Admin']);
    for (const [path, init] of [['/api/admin/import/sources'], ['/api/admin/import/sources', post(create)], [`/api/admin/import/sources/${SOURCE}/sync`, { method: 'POST' }]] as const) {
      const res = await req(path, init);
      assert.equal(res.status, 403, path);
    }
    assert.equal(calls.length, 0);
  });

  it('adds a source with an audit row pointed at it, naming who gave permission', async () => {
    const { req, calls, audit } = sources(['Super Admin']);
    const withMode = { ...create, importMode: 'full_post' };
    const res = await req('/api/admin/import/sources', post(withMode));
    assert.equal(res.status, 201);
    assert.deepEqual([calls[0]!.path, calls[0]!.method, calls[0]!.actor, calls[0]!.body], ['/internal/admin/import/sources', 'POST', ADMIN, withMode]);
    const [row] = await audit();
    assert.ok(String(row.key).includes(SOURCE), 'pointed at the new source');
    assert.equal(row.actor_id, ADMIN);
    const value = JSON.parse(row.new_value);
    assert.equal(JSON.stringify(value).includes('The scholar'), true, 'the permission is in the audit');
    assert.equal(JSON.stringify(value).includes('full_post'), true, 'importMode is in the create audit');

    const patchRes = await req(`/api/admin/import/sources/${SOURCE}`, { method: 'PATCH', body: JSON.stringify({ importMode: 'summary_link' }), headers: { 'Content-Type': 'application/json' } });
    assert.equal(patchRes.status, 200);
    const rows = await audit();
    assert.equal(JSON.stringify(rows.at(-1)).includes('summary_link'), true, 'importMode is in the update audit');
  });

  it('drops the audit row when api-videos refuses', async () => {
    const { req, audit } = sources(['Super Admin'], { status: 403, code: 'permission_required' });
    const res = await req('/api/admin/import/sources', post({ ...create, permission: undefined }));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'permission_required');
    assert.deepEqual(await audit(), []);
  });

  it('leaves api-videos’ English envelope behind, so admin-api’s envelope answers in the caller’s language', async () => {
    const { req } = sources(['Super Admin'], { status: 409, code: 'source_exists' });
    const res = await req('/api/admin/import/sources', post(create));
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'source_exists');
    assert.equal(body.users, 3, 'other details still reach the admin');
    for (const field of ['message', 'lang', 'action']) assert.equal(body[field], undefined, field);
  });

  it('forwards sync, update, delete and items for a well-formed id only, each audited', async () => {
    const { req, calls, audit } = sources(['Super Admin']);
    const sync = await req(`/api/admin/import/sources/${SOURCE}/sync`, { method: 'POST' });
    assert.equal(sync.status, 202);
    assert.equal((await sync.json()).result.jobId, 'job-1');
    await req(`/api/admin/import/sources/${SOURCE}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }), headers: { 'Content-Type': 'application/json' } });
    await req(`/api/admin/import/sources/${SOURCE}`, { method: 'DELETE' });
    await req(`/api/admin/import/sources/${SOURCE}/items?state=posted&limit=50`);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
      `POST /internal/admin/import/sources/${SOURCE}/sync`,
      `PATCH /internal/admin/import/sources/${SOURCE}`,
      `DELETE /internal/admin/import/sources/${SOURCE}`,
      `GET /internal/admin/import/sources/${SOURCE}/items?state=posted&limit=50`,
    ]);
    assert.equal((await audit()).length, 3);
    const bad = await req('/api/admin/import/sources/..%2Fbatches/sync', { method: 'POST' });
    assert.equal(bad.status, 404);
    assert.equal(calls.length, 4);
  });

  it('cancels a job of the source, audited, naming the admin (never their email) for the job log', async () => {
    const { req, calls, audit } = sources(['Super Admin'], undefined, { name: 'Amina Staff' });
    const res = await req(`/api/admin/import/sources/${SOURCE}/cancel`, post({ jobId: JOB }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.job.status, 'cancelled');
    assert.deepEqual([calls[0]!.method, calls[0]!.path, calls[0]!.actor, calls[0]!.body], ['POST', `/internal/admin/import/sources/${SOURCE}/cancel`, ADMIN, { jobId: JOB, byName: 'Amina Staff' }]);
    const [row] = await audit();
    assert.ok(String(row.new_value).includes('source:cancel') || String(row.key).includes(SOURCE));
    const anonymous = sources(['Super Admin']);
    await anonymous.req(`/api/admin/import/sources/${SOURCE}/cancel`, post({ jobId: JOB }));
    assert.equal(anonymous.calls[0]!.body.byName, null, 'no name: never the email');
    const bad = await req(`/api/admin/import/sources/${SOURCE}/cancel`, post({ jobId: '../x' }));
    assert.equal(bad.status, 400);
    const admin = sources(['Admin']);
    assert.equal((await admin.req(`/api/admin/import/sources/${SOURCE}/cancel`, post({ jobId: JOB }))).status, 403);
    assert.equal(admin.calls.length, 0);
  });

  it('forwards Takeout listing, report, confirm, upload and uploaded; audits the changes', async () => {
    const { req, calls, audit } = sources(['Super Admin']);
    const files = [{ name: 'Talk.mp4', size: 10, videoId: 'dQw4w9WgXcQ' }, { name: 'Other.mp4', size: 20 }];
    const listed = await req(`/api/admin/import/sources/${SOURCE}/takeout/files`, post({ files }));
    assert.equal(listed.status, 202);
    assert.equal((await listed.json()).result.jobId, JOB);
    await req(`/api/admin/import/sources/${SOURCE}/takeout?state=ambiguous`);
    await req(`/api/admin/import/sources/${SOURCE}/takeout/files/${FILE}/confirm`, post({ itemId: 'dQw4w9WgXcQ' }));
    await req(`/api/admin/import/sources/${SOURCE}/takeout/files/${FILE}/upload`, { method: 'POST' });
    const uploaded = await req(`/api/admin/import/sources/${SOURCE}/takeout/files/${FILE}/uploaded`, { method: 'POST' });
    assert.equal(uploaded.status, 202);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
      `POST /internal/admin/import/sources/${SOURCE}/takeout/files`,
      `GET /internal/admin/import/sources/${SOURCE}/takeout?state=ambiguous`,
      `POST /internal/admin/import/sources/${SOURCE}/takeout/files/${FILE}/confirm`,
      `POST /internal/admin/import/sources/${SOURCE}/takeout/files/${FILE}/upload`,
      `POST /internal/admin/import/sources/${SOURCE}/takeout/files/${FILE}/uploaded`,
    ]);
    assert.deepEqual(calls[0]!.body, { files });
    assert.deepEqual(calls[2]!.body, { itemId: 'dQw4w9WgXcQ' });
    assert.equal((await audit()).length, 3, 'listing, confirm and upload are audited');
    const badFile = await req(`/api/admin/import/sources/${SOURCE}/takeout/files/x/confirm`, post({ itemId: 'a' }));
    assert.equal(badFile.status, 404);
    const noFiles = await req(`/api/admin/import/sources/${SOURCE}/takeout/files`, post({ files: 'x' }));
    assert.equal(noFiles.status, 400);
    assert.equal(calls.length, 5);
  });
});
