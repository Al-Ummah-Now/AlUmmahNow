/**
 * The content management endpoints through the real router: which role may
 * do what, the audit row each change writes (and drops when api-videos
 * refuses), the report counts added to lists, and the call made to api-videos.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import contentRouter from '../src/routers/content.router';
import { sqliteD1 } from './d1-sqlite';
import { assertKeptAsFailed } from './audit-failed';

interface LogRow { id: string; key: string; old_value: string | null; new_value: string; actor_id: string; created_at: string }
interface ReportRow { id: string; entity_type: string; entity_id: string; reporter_id: string; reason: string; description: string | null; status: string; action: string | null; created_at: string }

/** Just enough D1 for site_settings_log and reports. */
function fakeDb(reports: ReportRow[] = []) {
  const log: LogRow[] = [];
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    async run() {
      if (sql.startsWith('INSERT INTO site_settings_log')) {
        const [id, key, old_value, new_value, actor_id, created_at] = args as string[];
        log.push({ id, key, old_value, new_value, actor_id, created_at });
      } else if (sql.startsWith('UPDATE site_settings_log SET old_value')) {
        const row = log.find((r) => r.id === args[1]);
        if (row) row.old_value = args[0] as string;
      } else if (sql.startsWith('UPDATE site_settings_log SET key')) {
        const row = log.find((r) => r.id === args[1]);
        if (row) row.key = args[0] as string;
      } else if (sql.includes('json_set(new_value')) {
        // The mark itself is tested on SQLite (audit-settle.test.ts)
        const row = log.find((r) => r.id === args[0]);
        if (row) {
          const value = JSON.parse(row.new_value);
          row.new_value = JSON.stringify({ ...value, details: { ...value.details, failed: true } });
        }
      } else if (sql.startsWith('DELETE FROM site_settings_log')) {
        const index = log.findIndex((r) => r.id === args[0]);
        if (index >= 0) log.splice(index, 1);
      }
    },
    async all() {
      if (sql.includes('FROM site_settings_log')) {
        const rows = sql.includes('key = ?')
          ? log.filter((r) => r.key === args[0])
          : log.filter((r) => r.key >= (args[0] as string) && r.key < (args[1] as string));
        return { results: [...rows].reverse().slice(0, args[args.length - 1] as number) };
      }
      if (sql.includes('COUNT(*)')) {
        const [type, ...ids] = args as string[];
        const counts = new Map<string, number>();
        for (const r of reports) {
          if (r.entity_type === type && ids.includes(r.entity_id) && ['pending', 'reviewing'].includes(r.status)) counts.set(r.entity_id, (counts.get(r.entity_id) ?? 0) + 1);
        }
        return { results: [...counts].map(([entity_id, n]) => ({ entity_id, n })) };
      }
      if (sql.includes('MAX(created_at)')) {
        const [type] = args as string[];
        return { results: [...new Set(reports.filter((r) => r.entity_type === type && ['pending', 'reviewing'].includes(r.status)).map((r) => r.entity_id))].map((entity_id) => ({ entity_id })) };
      }
      const [type, ...rest] = args as string[];
      const ids = rest.slice(0, -1);
      return { results: reports.filter((r) => r.entity_type === type && ids.includes(r.entity_id)) };
    },
  });
  return { db: { prepare: (sql: string) => statement(sql) } as unknown as D1Database, log };
}

interface VideosCallRecord { method: string; path: string; search: string; actor: string | null; key: string | null; body: unknown }

/** api-videos behind the service binding: records calls, answers from `routes`. */
function fakeVideos(routes: Record<string, (call: VideosCallRecord) => { status?: number; body: unknown }> = {}) {
  const calls: VideosCallRecord[] = [];
  const fetcher = {
    async fetch(input: string, init: RequestInit = {}) {
      const url = new URL(input);
      const headers = new Headers(init.headers);
      const call: VideosCallRecord = {
        method: init.method ?? 'GET',
        path: url.pathname.replace('/internal/admin', ''),
        search: url.search,
        actor: headers.get('X-Admin-Actor'),
        key: headers.get('X-API-Key'),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body ?? null,
      };
      calls.push(call);
      const handler = routes[`${call.method} ${call.path}`];
      const answer = handler ? handler(call) : { body: { success: true, result: { ok: true } } };
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
    },
  };
  return { fetcher, calls };
}

function appFor(env: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    // Mirrors authMiddleware + adminMiddleware: the verified user and normalized roles
    const roles = c.req.header('x-test-roles') ?? '';
    c.set('auth' as never, { userId: c.req.header('x-test-user') ?? 'admin-1', roles: roles ? roles.split(',') : [] } as never);
    await next();
  });
  app.route('/api/content', contentRouter);
  return (path: string, init: RequestInit & { roles: string; user?: string; json?: unknown } ) => {
    const { roles, user = 'admin-1', json, ...rest } = init;
    const headers: Record<string, string> = { 'x-test-roles': roles, 'x-test-user': user };
    if (json !== undefined) headers['content-type'] = 'application/json';
    return app.request(path, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body }, { INTERNAL_API_KEY: 'internal-key', ...env });
  };
}

const channelDetail = { id: 'ch_1', name: 'Old name', handle: 'old', description: 'd', ownerId: 'usr_owner', channels: [] };

describe('a video’s caption versions', () => {
  it('come with the video page; the page shows without them when they cannot be read', async () => {
    const { db } = fakeDb();
    const versions = [{ id: 'cv_01KCJ00000000000000000000A', number: 1, provider: 'workers-ai' }];
    const read = async (status: number) => {
      const { fetcher } = fakeVideos({
        'GET /videos/v_1': () => ({ body: { success: true, result: { id: 'v_1', title: 'Talk' } } }),
        'GET /videos/v_1/caption-versions': () => ({ status, body: status === 200 ? { success: true, result: { versions } } : { success: false } }),
      });
      const res = await appFor({ REPORTS_DB: db, VIDEOS: fetcher })('/api/content/videos/v_1', { roles: 'admin' });
      assert.equal(res.status, 200);
      return ((await res.json()) as { result: { title: string; captionVersions?: unknown } }).result;
    };
    assert.deepEqual((await read(200)).captionVersions, versions);
    const without = await read(500);
    assert.deepEqual([without.title, 'captionVersions' in without], ['Talk', false]);
  });
});

describe('profile emails', () => {
  it('super admins only; a start is audited and passed on, the report is read by page', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'GET /profile-emails/jobs': () => ({ body: { success: true, result: { items: [] } } }),
      'POST /profile-emails/jobs': () => ({ body: { success: true, result: { job: { id: 'job_1' } } } }),
      'GET /profile-emails/jobs/job_1/report': () => ({ body: { success: true, result: { entries: [], noAccount: [] } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const paths: [string, string, unknown?][] = [
      ['GET', '/api/content/profile-emails/jobs'],
      ['POST', '/api/content/profile-emails/jobs', { mode: 'repair', checkJobId: 'job_0' }],
      ['GET', '/api/content/profile-emails/jobs/job_1/report?page=2'],
    ];
    for (const roles of ['admin', 'moderator']) for (const [method, path, json] of paths) assert.equal((await call(path, { method, roles, json })).status, 403, `${roles} ${method} ${path}`);
    assert.equal(calls.length, 0);
    for (const [method, path, json] of paths) assert.equal((await call(path, { method, roles: 'super_admin', json })).status, 200, path);
    const start = calls.find((c) => c.method === 'POST')!;
    assert.deepEqual(start.body, { mode: 'repair', checkJobId: 'job_0' });
    assert.equal(log.length, 1, 'one audit row');
  });
});

describe('transcribe videos without captions', () => {
  it('super admins only; reads pass their page on, a start and a retry are audited, a refusal leaves no row', async () => {
    const { db, log } = fakeDb();
    const path = '/api/content/channels/ch_1/transcribe-missing';
    const jobId = 'a'.repeat(64);
    let start: { status?: number; body: unknown } = { body: { success: true, result: { run: { id: jobId }, existing: false } } };
    const { fetcher, calls } = fakeVideos({ 'POST /channels/ch_1/transcribe-missing': () => start });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const input = { operationId: 'op', language: 'auto' };
    const all: [string, string, unknown?][] = [['GET', path], ['GET', `${path}/preview?cursor=50_v_1`], ['POST', path, input], ['POST', `${path}/${jobId}/retry`]];
    for (const roles of ['admin', 'moderator']) for (const [method, url, json] of all) assert.equal((await call(url, { method, roles, json })).status, 403, `${roles} ${method} ${url}`);
    assert.equal(calls.length, 0);

    for (const [method, url, json] of all) assert.equal((await call(url, { method, roles: 'super_admin', json })).status, 200, url);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}${c.search}`), [
      'GET /channels/ch_1/transcribe-missing', 'GET /channels/ch_1/transcribe-missing/preview?cursor=50_v_1',
      'POST /channels/ch_1/transcribe-missing', `POST /channels/ch_1/transcribe-missing/${jobId}/retry`,
    ]);
    assert.deepEqual([calls[2].body, calls[2].actor], [input, 'admin-1']);
    const rows = log.map((r) => JSON.parse(r.new_value));
    assert.deepEqual(rows.map((r) => [r.action, r.details]), [
      ['channel:transcribe-missing', { language: 'auto' }],
      ['channel:transcribe-missing-retry', { jobId }],
    ]);

    start = { status: 404, body: { success: false, code: 'feature_off', error: 'transcription is off' } };
    const off = await call(path, { method: 'POST', roles: 'super_admin', json: input });
    assert.equal(off.status, 404);
    assert.equal(((await off.json()) as { code: string }).code, 'feature_off');
    assert.equal(log.length, 2);
  });
});

describe('content endpoints: permissions', () => {
  const changes: [string, string, unknown?][] = [
    ['PATCH', '/api/content/channels/ch_1', { name: 'New' }],
    ['POST', '/api/content/channels/ch_1/suspend', { reason: 'spam' }],
    ['POST', '/api/content/channels/ch_1/unsuspend'],
    ['POST', '/api/content/channels/ch_1/design/reset', { reason: 'Colours imitate an official body' }],
    ['POST', '/api/content/channels/ch_1/transfer', { newOwnerId: 'usr_2' }],
    ['DELETE', '/api/content/channels/ch_1'],
    ['PATCH', '/api/content/videos/v_1', { title: 'T' }],
    ['POST', '/api/content/videos/v_1/move', { channelId: 'ch_2' }],
    ['POST', '/api/content/videos/v_1/unpublish'],
    ['POST', '/api/content/videos/v_1/republish'],
    ['POST', '/api/content/videos/v_1/reprocess'],
    ['DELETE', '/api/content/videos/v_1'],
    ['DELETE', '/api/content/videos/v_1/comments/c_1'],
    ['DELETE', '/api/content/playlists/p_1'],
    ['DELETE', '/api/content/posts/ch_1/post_1'],
    ['PATCH', '/api/content/users/usr_1', { displayName: 'X' }],
    ['POST', '/api/content/users/usr_1/ban', { reason: 'abuse' }],
    ['POST', '/api/content/users/usr_1/unban'],
    ['POST', '/api/content/users/usr_1/delete-data'],
    ['POST', '/api/content/deletions/video/v_1/restore'],
    ['POST', '/api/content/deletions/video/v_1/purge'],
  ];

  it('a moderator can read every list and detail but change nothing, and leaves no audit row', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }),
      'GET /channels': () => ({ body: { success: true, result: { items: [], total: 0, page: 1, pageSize: 20, indexComplete: true } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const path of ['/api/content/channels', '/api/content/channels/ch_1', '/api/content/comments', '/api/content/playlists', '/api/content/posts', '/api/content/users']) {
      assert.equal((await call(path, { roles: 'moderator' })).status, 200, path);
    }
    const reads = calls.length;
    for (const [method, path, json] of changes) {
      const res = await call(path, { method, roles: 'moderator', json });
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(((await res.json()) as { code: string }).code, 'forbidden');
    }
    assert.equal(calls.length, reads, 'no change reached api-videos');
    assert.equal(log.length, 0);
  });

  it('an admin can make every change except a channel transfer', async () => {
    const { db } = fakeDb();
    const { fetcher } = fakeVideos({
      'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }),
      'GET /videos/v_1': () => ({ body: { success: true, result: { id: 'v_1', title: 'Old', channelId: 'ch_1', ownerId: 'usr_owner' } } }),
      'GET /users/usr_1': () => ({ body: { success: true, result: { id: 'usr_1', displayName: 'Old', channels: [] } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const [method, path, json] of changes) {
      const res = await call(path, { method, roles: 'admin', json });
      const expected = path.endsWith('/transfer') ? 403 : 200;
      assert.equal(res.status, expected, `${method} ${path}`);
    }
  });

  it('only a super admin transfers a channel', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({ 'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/channels/ch_1/transfer', { method: 'POST', roles: 'super_admin', user: 'super-1', json: { newOwnerId: 'usr_2', reason: 'Owner asked by email', keepPreviousOwnerAsAdmin: true } });
    assert.equal(res.status, 200);
    const transfer = calls.find((c) => c.path === '/channels/ch_1/transfer')!;
    assert.deepEqual(transfer.body, { newOwnerId: 'usr_2', reason: 'Owner asked by email', keepPreviousOwnerAsAdmin: true, keepContactEmail: false });
    assert.equal(transfer.actor, 'super-1');
    assert.equal(transfer.key, 'internal-key');
    assert.equal(log.length, 1);
    assert.deepEqual(JSON.parse(log[0].new_value), {
      action: 'transfer',
      details: { newOwnerId: 'usr_2', reason: 'Owner asked by email', keepPreviousOwnerAsAdmin: true, keepContactEmail: false, officialHandle: null },
    });
    assert.deepEqual(JSON.parse(log[0].old_value!), { ownerId: 'usr_owner' });
  });

  it('an official handle may go with the channel to staff, or with the second tick (AUN-CHANNEL-CLAIM §3.5)', async () => {
    const db = sqliteD1();
    const staff = (id: string, role: string, active: number) =>
      db.prepare("INSERT INTO admin_staff (user_id, role, active, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, 'x', 'x', 'x')").bind(id, role, active).run();
    await staff('usr_mod', 'moderator', 1);
    await staff('usr_left', 'admin', 0);
    const { fetcher, calls } = fakeVideos({
      'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }),
      'GET /users/search': () => ({ body: { success: true, result: { items: [{ id: 'usr_mod' }, { id: 'usr_left' }, { id: 'usr_2' }] } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const sent = async (newOwnerId: string, officialHandle?: unknown) => {
      calls.length = 0;
      const res = await call('/api/content/channels/ch_1/transfer', { method: 'POST', roles: 'super_admin', json: { newOwnerId, reason: 'Owner asked by email', anyOfficialHandle: true, ...(officialHandle === undefined ? {} : { officialHandle }) } });
      assert.equal(res.status, 200);
      const body = calls.find((c) => c.path === '/channels/ch_1/transfer')!.body as { officialHandle?: string; anyOfficialHandle?: boolean };
      return [body.officialHandle, body.anyOfficialHandle];
    };
    assert.deepEqual(await sent('usr_2'), [undefined, undefined], 'never because the request says so');
    for (const tick of [true, '', ' ', null, 7]) assert.deepEqual(await sent('usr_2', tick), [undefined, undefined], 'only a handle');
    assert.deepEqual(await sent('usr_2', ' Ummah '), ['Ummah', undefined]);
    assert.deepEqual(await sent('usr_mod'), [undefined, true], 'staff of any site role');
    assert.deepEqual(await sent('usr_left'), [undefined, undefined], 'no longer staff');
    // The tick is in the audit log; being staff is not a tick
    const details = (await db.prepare("SELECT new_value FROM site_settings_log WHERE key = 'content:channel:ch_1' ORDER BY rowid").all<{ new_value: string }>()).results.map((r) => (JSON.parse(r.new_value) as { details: { officialHandle: string | null } }).details.officialHandle);
    assert.deepEqual(details, [null, null, null, null, null, null, 'Ummah', null, null]);
    // The picker says who is staff
    const found = (await (await call('/api/content/users/search?q=a', { roles: 'super_admin' })).json()) as { result: { items: Array<{ id: string; isStaff?: boolean }> } };
    assert.deepEqual(found.result.items.map((i) => [i.id, i.isStaff]), [['usr_mod', true], ['usr_left', false], ['usr_2', false]]);
    // A staff list that can't be read is nobody's: the tick is asked for
    const broken = appFor({ VIDEOS: fetcher, REPORTS_DB: { ...db, prepare: (sql: string) => { if (sql.includes('admin_staff')) throw new Error('down'); return db.prepare(sql); } } });
    calls.length = 0;
    assert.equal((await broken('/api/content/channels/ch_1/transfer', { method: 'POST', roles: 'super_admin', json: { newOwnerId: 'usr_mod', reason: 'Owner asked by email' } })).status, 200);
    assert.ok(!('anyOfficialHandle' in (calls.find((c) => c.path === '/channels/ch_1/transfer')!.body as object)));
    const unread = (await (await broken('/api/content/users/search?q=a', { roles: 'super_admin' })).json()) as { result: { items: Array<{ isStaff?: boolean }> } };
    assert.ok(unread.result.items.every((i) => !i.isStaff));
  });

  it('a transfer needs a reason of 10 to 500 characters, checked before anything is audited (AUN-CHANNEL-CLAIM CC-3)', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos();
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const reason of [undefined, '', 'too short', 'x'.repeat(501)]) {
      const res = await call('/api/content/channels/ch_1/transfer', { method: 'POST', roles: 'super_admin', json: { newOwnerId: 'usr_2', reason } });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { code: string }).code, 'transfer_reason_required');
    }
    assert.equal(calls.length, 0);
    assert.equal(log.length, 0);
  });

  it('a refused transfer keeps a transfer-refused audit row with the code (AUN-CHANNEL-CLAIM §3.7)', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({
      'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }),
      'POST /channels/ch_1/transfer': () => ({ status: 409, body: { success: false, code: 'new_owner_channel_limit', error: 'No room' } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/channels/ch_1/transfer', { method: 'POST', roles: 'super_admin', json: { newOwnerId: 'usr_2', reason: 'Owner asked by email' } });
    assert.equal(res.status, 409);
    assert.equal(log.length, 1);
    const row = JSON.parse(log[0].new_value);
    assert.equal(row.action, 'transfer-refused');
    assert.equal(row.details.code, 'new_owner_channel_limit');
  });

  it('stopping an owner\'s channel offer is super admin only, needs a reason, is audited and passes refusals on (CC-6)', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'POST /channels/ch_1/move-offers/gone/stop': () => ({ status: 404, body: { success: false, code: 'offer_not_found', error: 'This offer is no longer open' } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/channels/ch_1/move-offers/off_1/stop', { method: 'POST', roles: 'admin', json: { reason: 'Owner reported a scam' } })).status, 403);
    const noReason = await call('/api/content/channels/ch_1/move-offers/off_1/stop', { method: 'POST', roles: 'super_admin', json: {} });
    assert.equal(((await noReason.json()) as { code: string }).code, 'transfer_reason_required');
    assert.equal(calls.length, 0);
    const stopped = await call('/api/content/channels/ch_1/move-offers/off_1/stop', { method: 'POST', roles: 'super_admin', json: { reason: 'Owner reported a scam' } });
    assert.equal(stopped.status, 200);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /channels/ch_1/move-offers/off_1/stop']);
    assert.deepEqual(log.map((r) => JSON.parse(r.new_value).action), ['move-offer-stop']);
    assert.match(log[0].key, /channel.*ch_1$/, 'the row is the channel’s history, not the offer’s');
    const gone = await call('/api/content/channels/ch_1/move-offers/gone/stop', { method: 'POST', roles: 'super_admin', json: { reason: 'Owner reported a scam' } });
    assert.equal(gone.status, 404);
    assert.equal(((await gone.json()) as { code: string }).code, 'offer_not_found');
    assert.equal(log.length, 1, 'a refused stop leaves no audit row');
  });

  it('a channel\'s open offer is read by super admins only (CC-7b)', async () => {
    const { db } = fakeDb();
    const offers = [{ id: 'off_1', status: 'offered' }];
    const { fetcher, calls } = fakeVideos({ 'GET /channels/ch_1/move-offers': () => ({ body: { success: true, result: { offers } } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const roles of ['admin', 'moderator']) assert.equal((await call('/api/content/channels/ch_1/move-offers', { roles })).status, 403, roles);
    assert.equal(calls.length, 0);
    const res = await call('/api/content/channels/ch_1/move-offers', { roles: 'super_admin' });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { result: unknown }).result, { offers });
  });

  it('handle tools are super admin only, need a reason and are audited (AUN-CHANNEL-CLAIM CC-4)', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos();
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const path of ['/api/content/channels/ch_1/handle/take', '/api/content/channels/ch_1/handle/release']) {
      assert.equal((await call(path, { method: 'POST', roles: 'admin', json: { handle: 'lamahat', reason: 'Official name back' } })).status, 403);
      const noReason = await call(path, { method: 'POST', roles: 'super_admin', json: { handle: 'lamahat' } });
      assert.equal(((await noReason.json()) as { code: string }).code, 'transfer_reason_required');
    }
    assert.equal(calls.length, 0);
    assert.equal(log.length, 0);
    const took = await call('/api/content/channels/ch_1/handle/take', { method: 'POST', roles: 'super_admin', json: { handle: '@lamahat', reason: 'Official name back' } });
    assert.equal(took.status, 200);
    assert.deepEqual(calls.at(-1)!.body, { handle: 'lamahat' });
    assert.equal((await call('/api/content/channels/ch_1/handle/release', { method: 'POST', roles: 'super_admin', json: { reason: 'Name is misleading' } })).status, 200);
    assert.deepEqual(log.map((r) => JSON.parse(r.new_value).action), ['handle-take', 'handle-release']);
  });

  it('handle rows keep the previous handle, and the channel a handle was taken from gets its own row (CC-4)', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({
      'POST /channels/ch_1/handle/take': () => ({ body: { success: true, result: { handle: 'lamahat', previousHandle: 'ch1-old', tookFrom: 'ch_2', holderHandle: 'early-bird-1', holderPreviousHandle: 'LamaHat' } } }),
      'POST /channels/ch_1/handle/release': () => ({ body: { success: true, result: { handle: 'ch1-default', previousHandle: 'lamahat' } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/channels/ch_1/handle/take', { method: 'POST', roles: 'super_admin', json: { handle: 'lamahat', reason: 'Official name back' } })).status, 200);
    assert.equal((await call('/api/content/channels/ch_1/handle/release', { method: 'POST', roles: 'super_admin', json: { reason: 'Name is misleading' } })).status, 200);
    const rows = log.map((r) => ({ key: r.key, action: JSON.parse(r.new_value).action, details: JSON.parse(r.new_value).details, old: r.old_value ? JSON.parse(r.old_value) : null }));
    const take = rows.find((r) => r.action === 'handle-take')!;
    assert.deepEqual(take.old, { handle: 'ch1-old' });
    const away = rows.find((r) => r.action === 'handle-taken-away')!;
    assert.match(away.key, /ch_2/);
    assert.deepEqual(away.old, { handle: 'LamaHat' }, 'the casing the holder used');
    assert.deepEqual(away.details, { handle: 'early-bird-1', takenFor: 'ch_1', reason: 'Official name back' });
    assert.deepEqual(rows.find((r) => r.action === 'handle-release')!.old, { handle: 'lamahat' });
  });

  it('a transfer without a user id is refused before anything is audited', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos();
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/channels/ch_1/transfer', { method: 'POST', roles: 'super_admin', json: { newOwnerId: '  ' } });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code: string }).code, 'invalid_new_owner');
    assert.equal(calls.length, 0);
    assert.equal(log.length, 0);
  });

  it('the transfer user search is for super admins and passes the query through', async () => {
    const { fetcher, calls } = fakeVideos({ 'GET /users/search': () => ({ body: { success: true, result: { items: [{ id: 'usr_2' }] } } }) });
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/users/search?q=amina', { roles: 'admin' })).status, 403);
    assert.equal((await call('/api/content/users/search?q=amina', { roles: 'moderator' })).status, 403);
    assert.equal(calls.length, 0);
    const res = await call('/api/content/users/search?q=%40amina&exclude=usr_owner&channelId=ch_1&other=x', { roles: 'super_admin' });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { result: { items: unknown[] } }).result.items, [{ id: 'usr_2', invite: null, isStaff: false }], 'each result says whether the user is invited (null: not)');
    const params = new URLSearchParams(calls[0].search);
    assert.deepEqual(Object.fromEntries(params), { q: '@amina', exclude: 'usr_owner', channelId: 'ch_1' });
  });

  it('the permissions endpoint lists what the caller may do', async () => {
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fakeVideos().fetcher });
    const read = async (roles: string) => ((await (await call('/api/content/permissions', { roles })).json()) as { result: { permissions: string[] } }).result.permissions;
    assert.deepEqual(await read('moderator'), ['users:warn']);
    assert.ok((await read('admin')).includes('users:warn'));
    assert.ok(!(await read('admin')).includes('channels:transfer'));
    assert.ok((await read('super_admin')).includes('channels:transfer'));
  });
});

describe('content endpoints: audit log', () => {
  it('an edit records the action, the new values and the previous ones, and the item history reads it back', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({ 'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/channels/ch_1', { method: 'PATCH', roles: 'admin', user: 'actor-9', json: { name: 'New name' } });
    assert.equal(res.status, 200);
    assert.equal(log.length, 1);
    assert.equal(log[0].key, 'content:channel:ch_1');
    assert.equal(log[0].actor_id, 'actor-9');
    assert.deepEqual(JSON.parse(log[0].new_value), { action: 'edit', details: { name: 'New name' } });
    assert.deepEqual(JSON.parse(log[0].old_value!), { name: 'Old name' });

    const detail = (await (await call('/api/content/channels/ch_1', { roles: 'moderator' })).json()) as { result: { audit: { action: string; actorId: string }[] } };
    assert.deepEqual(detail.result.audit.map((a) => [a.action, a.actorId]), [['edit', 'actor-9']]);

    // The whole log is read at /api/audit (audit:read)
    for (const roles of ['moderator', 'admin', 'super_admin']) assert.equal((await call('/api/content/audit', { roles })).status, 404, roles);
  });

  it('a change api-videos refuses leaves no audit row and passes its error on', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({
      'POST /users/usr_1/ban': () => ({ status: 404, body: { success: false, code: 'not_found', error: 'No such user' } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/users/usr_1/ban', { method: 'POST', roles: 'admin', json: { reason: 'x' } });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { code: string }).code, 'not_found');
    assert.equal(log.length, 0);
  });

  it('a user data delete queues one job and is audited once', async () => {
    const { db, log } = fakeDb();
    const job = { id: 'job_1', kind: 'user.delete-data', targetKind: 'user', targetId: 'usr_1', status: 'queued' };
    const { fetcher, calls } = fakeVideos({ 'POST /users/usr_1/delete-data': () => ({ body: { success: true, result: { job } } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = (await (await call('/api/content/users/usr_1/delete-data', { method: 'POST', roles: 'super_admin', json: { resumeToken: 'ignored' } })).json()) as { result: { job: { id: string } } };
    assert.equal(res.result.job.id, 'job_1', 'the job comes back for the UI to follow');
    assert.deepEqual(log.map((r) => JSON.parse(r.new_value).action), ['delete-data']);
    assert.deepEqual(calls.map((c) => c.body), [{}], 'no resume token is passed on');
  });
});

describe('content endpoints: admin jobs', () => {
  const job = (kind: string, targetKind: string, targetId: string) => ({ id: 'job_9', kind, targetKind, targetId, status: 'failed', lastError: 'Bunny down' });

  it('retrying a failed job needs the permissions of the action it runs, and is audited on the item', async () => {
    const { db, log } = fakeDb();
    let current = job('video.purge', 'video', 'v_1');
    const { fetcher, calls } = fakeVideos({
      'GET /jobs/job_9': () => ({ body: { success: true, result: current } }),
      'POST /jobs/job_9/retry': () => ({ body: { success: true, result: { ...current, status: 'queued' } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/jobs/job_9/retry', { method: 'POST', roles: 'moderator' })).status, 403);
    const retried = await call('/api/content/jobs/job_9/retry', { method: 'POST', roles: 'admin', user: 'actor-3' });
    assert.equal(retried.status, 200);
    assert.equal(((await retried.json()) as { result: { status: string } }).result.status, 'queued');
    assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.new_value).action, JSON.parse(r.new_value).details.jobKind]), [['content:video:v_1', 'job-retry', 'video.purge']]);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1);

    current = job('channel.transfer', 'channel', 'ch_1');
    assert.equal((await call('/api/content/jobs/job_9/retry', { method: 'POST', roles: 'admin' })).status, 403, 'only a super admin re-runs a transfer');
    assert.equal((await call('/api/content/jobs/job_9/retry', { method: 'POST', roles: 'super_admin' })).status, 200);
  });

  it('a takedown\'s jobs reach super admins only: not in an admin\'s list, counts or details', async () => {
    const { db } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'GET /jobs': () => ({ body: { success: true, result: { items: [] } } }),
      'GET /jobs/counts': () => ({ body: { success: true, result: { failed: 0, retrying: 0 } } }),
      'GET /jobs/job_9': () => ({ body: { success: true, result: job('csam.contain', 'video', 'v_1') } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const [roles, shown] of [['admin', 'admins'], ['super_admin', 'all']] as const) {
      calls.length = 0;
      await call('/api/content/jobs?status=failed', { roles });
      await call('/api/content/jobs/counts', { roles });
      assert.deepEqual(calls.map((c) => new URLSearchParams(c.search).get('shown')), [shown, shown], roles);
    }
    const detail = await call('/api/content/jobs/job_9', { roles: 'admin' });
    assert.equal(detail.status, 404);
    assert.doesNotMatch(await detail.text(), /v_1|csam/);
    assert.equal((await call('/api/content/jobs/job_9', { roles: 'super_admin' })).status, 200);
  });

  it('cancelling a job (TA-8) needs the permissions of its action, is audited with the status it had, and a refusal leaves no row', async () => {
    const { db, log } = fakeDb();
    let current = { ...job('video.purge', 'video', 'v_1'), status: 'retrying' };
    let refuse = false;
    const { fetcher } = fakeVideos({
      'GET /jobs/job_9': () => ({ body: { success: true, result: current } }),
      'POST /jobs/job_9/cancel': () => (refuse ? { status: 409, body: { success: false, code: 'job_finished', error: 'The job has already finished' } } : { body: { success: true, result: { ...current, status: 'cancelled' } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/jobs/job_9/cancel', { method: 'POST', roles: 'moderator' })).status, 403);
    const res = await call('/api/content/jobs/job_9/cancel', { method: 'POST', roles: 'admin' });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { result: { status: string } }).result.status, 'cancelled');
    assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.new_value).action, JSON.parse(r.new_value).details.status]), [['content:video:v_1', 'job-cancel', 'retrying']]);
    refuse = true;
    assert.equal((await call('/api/content/jobs/job_9/cancel', { method: 'POST', roles: 'admin' })).status, 409);
    assert.equal(log.length, 1);
    current = { ...job('csam.contain', 'user', 'usr_1'), status: 'queued' };
    refuse = false;
    assert.equal((await call('/api/content/jobs/job_9/cancel', { method: 'POST', roles: 'admin' })).status, 403, 'CSAM jobs: super admins only');
  });

  it('a CSAM job\'s log errors are hidden; an admin who is not a super admin gets no such job at all', async () => {
    const detail = { ...job('csam.contain', 'user', 'usr_1'), log: [{ at: 't', event: 'failed_attempt', attempt: 1, error: 'match https://x' }, { at: 't', event: 'started', attempt: 2 }] };
    const { fetcher } = fakeVideos({ 'GET /jobs/job_9': () => ({ body: { success: true, result: detail } }) });
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/jobs/job_9', { roles: 'admin' })).status, 404);
    const sup = (await (await call('/api/content/jobs/job_9', { roles: 'super_admin' })).json()) as { result: { log: { error?: string }[] } };
    assert.equal(sup.result.log[0].error, 'match https://x');
  });

  it('a refused retry leaves no audit row', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({
      'GET /jobs/job_9': () => ({ body: { success: true, result: job('video.move', 'video', 'v_1') } }),
      'POST /jobs/job_9/retry': () => ({ status: 409, body: { success: false, code: 'job_not_failed', error: 'Only failed jobs can be retried' } }),
    });
    const res = await appFor({ REPORTS_DB: db, VIDEOS: fetcher })('/api/content/jobs/job_9/retry', { method: 'POST', roles: 'admin' });
    assert.equal(res.status, 409);
    assert.equal(log.length, 0);
  });

  it('the stalled-job check: super admins read its last run and run it now (audited); one that fails stays, marked', async () => {
    const { db, log } = fakeDb();
    const last = { at: '2026-12-10T12:00:00.000Z', by: 'admin-1', checked: 3, resent: 2, stopped: 1, more: false };
    let refuse = false;
    const { fetcher, calls } = fakeVideos({
      'GET /jobs/watchdog': () => ({ body: { success: true, result: { last: null } } }),
      'POST /jobs/watchdog': () => (refuse ? { status: 503, body: { success: false, code: 'internal_error', error: 'down' } } : { body: { success: true, result: { last } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const roles of ['admin', 'moderator']) {
      for (const method of ['GET', 'POST']) {
        const res = await call('/api/content/jobs/watchdog', { method, roles });
        assert.equal(res.status, 403, `${method} as ${roles}`);
        assert.equal(((await res.json()) as { code: string }).code, 'forbidden');
      }
    }
    assert.equal(calls.length, 0, 'nothing reaches api-videos for anyone else');
    assert.deepEqual(((await (await call('/api/content/jobs/watchdog', { roles: 'super_admin' })).json()) as { result: unknown }).result, { last: null });
    const res = await call('/api/content/jobs/watchdog', { method: 'POST', roles: 'super_admin' });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { result: unknown }).result, { last });
    assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.new_value).action]), [['content:video:stalled-jobs', 'job-watchdog-run']]);
    refuse = true;
    assert.equal((await call('/api/content/jobs/watchdog', { method: 'POST', roles: 'super_admin' })).status, 503);
    assertKeptAsFailed(log.slice(1));
  });

  describe('retry all failed (Jobs page, Failed view)', () => {
    const bulkJob = (actorId: string) => ({ id: 'retry-failed_req-0000001', kind: 'jobs.retry-failed', targetKind: 'video', targetId: 'failed-jobs', status: 'queued', actorId });
    function setup() {
      const { db, log } = fakeDb();
      let refuse = false;
      let current: Record<string, unknown> = bulkJob('admin-1');
      const { fetcher, calls } = fakeVideos({
        'GET /jobs/retry-failed/count': () => ({ body: { success: true, result: { count: 7 } } }),
        'POST /jobs/retry-failed': () => (refuse ? { status: 503, body: { success: false, code: 'internal_error', error: 'down' } } : { body: { success: true, result: bulkJob('admin-1') } }),
        'GET /jobs/retry-failed_req-0000001': () => ({ body: { success: true, result: current } }),
        'GET /jobs/retry-failed/retry-failed_req-0000001': () => ({ body: { success: true, result: { job: current, queued: 7, succeeded: 2, failed: 1, pending: 4 } } }),
      });
      return { log, calls, call: appFor({ REPORTS_DB: db, VIDEOS: fetcher }), refuse: () => (refuse = true), setCurrent: (j: Record<string, unknown>) => (current = j) };
    }
    const kindsOf = (call: VideosCallRecord) => (call.method === 'GET' ? (new URLSearchParams(call.search).get('kinds') ?? '').split(',') : (call.body as { kinds: string[] }).kinds);

    it('passes on only the kinds the admin\'s own Retry may rerun', async () => {
      const { calls, call } = setup();
      await call('/api/content/jobs/retry-failed/count', { roles: 'admin' });
      await call('/api/content/jobs/retry-failed/count', { roles: 'super_admin' });
      const [admin, sup] = calls.map(kindsOf);
      assert.ok(admin.includes('video.purge'), 'an admin may retry purges');
      for (const kind of ['csam.contain', 'import.source-sync', 'import.takeout-match', 'profiles.repair-emails', 'channel.transfer', 'jobs.retry-failed']) {
        assert.ok(!admin.includes(kind), `not ${kind} for an admin`);
      }
      assert.ok(sup.includes('csam.contain') && sup.includes('channel.transfer'), 'a super admin may retry every kind');
      assert.ok(!sup.includes('jobs.retry-failed'), 'never itself');
    });

    it('keeps to the page\'s filters and refuses an unknown kind', async () => {
      const { calls, call } = setup();
      const res = await call('/api/content/jobs/retry-failed/count?kind=video.purge&targetKind=video&targetId=v_1&page=3', { roles: 'admin' });
      assert.equal(((await res.json()) as { result: { count: number } }).result.count, 7);
      const q = new URLSearchParams(calls[0].search);
      assert.deepEqual([q.get('kind'), q.get('targetKind'), q.get('targetId'), q.get('page')], ['video.purge', 'video', 'v_1', null]);
      assert.equal((await call('/api/content/jobs/retry-failed/count?kind=nope', { roles: 'admin' })).status, 400);
      assert.equal((await call('/api/content/jobs/retry-failed/count?kind=jobs.retry-failed', { roles: 'admin' })).status, 400);
    });

    it('a start is audited once with its filter and passes the request id on; one that fails stays, marked', async () => {
      const { log, calls, call, refuse } = setup();
      const res = await call('/api/content/jobs/retry-failed', { method: 'POST', roles: 'admin', json: { requestId: 'req-0000001', kind: 'video.purge' } });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { result: { id: string } }).result.id, 'retry-failed_req-0000001');
      const post = calls.find((c) => c.method === 'POST')!;
      assert.equal((post.body as { requestId: string }).requestId, 'req-0000001', 'the same request id makes the same job (double click)');
      assert.equal((post.body as { kind: string }).kind, 'video.purge');
      assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.new_value).action, JSON.parse(r.new_value).details.kind]), [['content:video:failed-jobs', 'job-retry-all', 'video.purge']]);
      assert.equal((await call('/api/content/jobs/retry-failed', { method: 'POST', roles: 'admin', json: {} })).status, 400, 'needs a request id');
      refuse();
      assert.equal((await call('/api/content/jobs/retry-failed', { method: 'POST', roles: 'admin', json: { requestId: 'req-0000002' } })).status, 503);
      assertKeptAsFailed(log.slice(1));
    });

    it('an admin with no retryable kinds is refused', async () => {
      const { calls, call } = setup();
      const count = (await (await call('/api/content/jobs/retry-failed/count', { roles: '' })).json()) as { result: { count: number } };
      assert.equal(count.result.count, 0);
      assert.equal((await call('/api/content/jobs/retry-failed', { method: 'POST', roles: '', json: { requestId: 'req-0000003' } })).status, 403);
      assert.equal(calls.length, 0);
    });

    it('progress is for the admin who started it, or a super admin', async () => {
      const { call, setCurrent } = setup();
      const mine = await call('/api/content/jobs/retry-failed/retry-failed_req-0000001', { roles: 'admin', user: 'admin-1' });
      assert.equal(mine.status, 200);
      assert.deepEqual(((await mine.json()) as { result: { queued: number; failed: number } }).result.queued, 7);
      assert.equal((await call('/api/content/jobs/retry-failed/retry-failed_req-0000001', { roles: 'admin', user: 'admin-2' })).status, 403);
      assert.equal((await call('/api/content/jobs/retry-failed/retry-failed_req-0000001', { roles: 'super_admin', user: 'admin-2' })).status, 200);
      setCurrent({ ...bulkJob('admin-1'), kind: 'video.purge' });
      assert.equal((await call('/api/content/jobs/retry-failed/retry-failed_req-0000001', { roles: 'admin', user: 'admin-1' })).status, 404, 'only bulk retries');
    });
  });

  it('job lists and the failed count are readable by every admin role', async () => {
    const { fetcher, calls } = fakeVideos({ 'GET /jobs/counts': () => ({ body: { success: true, result: { failed: 2, retrying: 1 } } }) });
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/jobs?status=failed', { roles: 'moderator' })).status, 200);
    assert.equal(calls[0].search, '?status=failed&shown=admins');
    const counts = (await (await call('/api/content/jobs/counts', { roles: 'moderator' })).json()) as { result: { failed: number } };
    assert.equal(counts.result.failed, 2);
  });

  it('a detail page carries the item\'s latest jobs; when they cannot be read it says unknown, not none', async () => {
    const jobs = [job('channel.sync-holds', 'channel', 'ch_1')];
    let fail = false;
    const { fetcher, calls } = fakeVideos({
      'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }),
      'GET /jobs': () => (fail ? { status: 500, body: { success: false, code: 'internal_error' } } : { body: { success: true, result: { items: jobs } } }),
    });
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fetcher });
    const detail = (await (await call('/api/content/channels/ch_1', { roles: 'moderator' })).json()) as { result: { jobs: unknown[] | null } };
    assert.deepEqual(detail.result.jobs, jobs);
    const params = new URLSearchParams(calls.find((c) => c.path === '/jobs')!.search);
    assert.deepEqual([params.get('targetKind'), params.get('targetId')], ['channel', 'ch_1']);
    fail = true;
    const unknown = (await (await call('/api/content/channels/ch_1', { roles: 'moderator' })).json()) as { result: { jobs: unknown[] | null } };
    assert.equal(unknown.result.jobs, null);
  });
});

describe('content endpoints: reports', () => {
  const report = (id: string, type: string, entity: string, status = 'pending'): ReportRow => ({
    id, entity_type: type, entity_id: entity, reporter_id: 'usr_r', reason: 'spam', description: null, status, action: null, created_at: `2026-11-0${id.length}T00:00:00Z`,
  });

  it('lists carry open report counts, and "reported" narrows the list to reported ids', async () => {
    const { db } = fakeDb([report('r1', 'video', 'v_1'), report('r22', 'video', 'v_1'), report('r333', 'video', 'v_2', 'resolved')]);
    const { fetcher, calls } = fakeVideos({
      'GET /videos': () => ({ body: { success: true, result: { items: [{ id: 'v_1' }, { id: 'v_2' }], total: 2, page: 1, pageSize: 20, indexComplete: true } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const list = (await (await call('/api/content/videos?q=talk', { roles: 'moderator' })).json()) as { result: { items: { id: string; openReports: number }[] } };
    assert.deepEqual(list.result.items.map((i) => [i.id, i.openReports]), [['v_1', 2], ['v_2', 0]]);
    assert.equal(calls[0].search, '?q=talk');

    await call('/api/content/videos?reported=yes&sort=views', { roles: 'moderator' });
    const params = new URLSearchParams(calls[1].search);
    assert.equal(params.get('ids'), 'v_1');
    assert.equal(params.get('sort'), 'views');
    assert.equal(params.get('reported'), null);
  });

  it('passes the R2 state through on the list rows and the video page (epic #687)', async () => {
    const { db } = fakeDb();
    const failure = { stage: 'encode', error: 'ffmpeg exited 1', attempt: 2, elapsedMs: 5000, at: '2026-11-11T10:00:00Z' };
    const r2 = { status: 'failed', jobId: 'j', rev: 'r', access: 'pub', attempts: 2, queuedAt: 'q', error: 'ffmpeg exited 1', failure };
    const { fetcher } = fakeVideos({
      'GET /videos': () => ({ body: { success: true, result: { items: [{ id: 'v_1', r2: { status: 'transcoding', progress: 0.5 } }, { id: 'v_2', r2: null }], total: 2, page: 1, pageSize: 20, indexComplete: true } } }),
      'GET /videos/v_1': () => ({ body: { success: true, result: { id: 'v_1', title: 'Talk', r2 } } }),
      'GET /jobs': () => ({ body: { success: true, result: { items: [] } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const list = (await (await call('/api/content/videos', { roles: 'moderator' })).json()) as { result: { items: { id: string; r2: unknown }[] } };
    assert.deepEqual(list.result.items.map((i) => i.r2), [{ status: 'transcoding', progress: 0.5 }, null]);
    const detail = (await (await call('/api/content/videos/v_1', { roles: 'moderator' })).json()) as { result: { r2: unknown } };
    assert.deepEqual(detail.result.r2, r2);
  });

  it('with nothing reported, the "reported" list is empty without asking api-videos', async () => {
    const { fetcher, calls } = fakeVideos();
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fetcher });
    const res = (await (await call('/api/content/channels?reported=yes', { roles: 'admin' })).json()) as { result: { items: unknown[]; total: number } };
    assert.deepEqual([res.result.items.length, res.result.total], [0, 0]);
    assert.equal(calls.length, 0);
  });

  it('a detail page carries the recent reports against it', async () => {
    const { db } = fakeDb([report('r1', 'channel', 'ch_1'), report('r22', 'channel', 'ch_other')]);
    const { fetcher } = fakeVideos({ 'GET /channels/ch_1': () => ({ body: { success: true, result: channelDetail } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const detail = (await (await call('/api/content/channels/ch_1', { roles: 'moderator' })).json()) as { result: { openReports: number; reports: { id: string }[] } };
    assert.equal(detail.result.openReports, 1);
    assert.deepEqual(detail.result.reports.map((r) => r.id), ['r1']);
  });
});

describe('content endpoints: restore legacy profile fields', () => {
  const USR = 'usr_3a7c71348b164b84a3a4acb3962937e6';
  const USR2 = 'usr_cccccccccccccccccccccccccccccccc';
  const plan = {
    legacyCount: 2,
    pairedCount: 2,
    items: [
      { id: USR, legacyId: '4b623aeb45eb610c8c72cca719e0f6c7', changes: [{ field: 'firstNameLocalized.ar', from: '', to: 'محمود' }, { field: 'lastNameLocalized.ar', from: null, to: 'درويش' }] },
      { id: USR2, legacyId: 'cccccccccccccccccccccccccccccccc', email: 'b@example.com', changes: [{ field: 'bioLocalized.ar', from: '', to: 'نبذة' }] },
    ],
    unmatched: [],
    ambiguousCount: 0,
  };
  const job = { id: 'job_r', kind: 'profiles.restore-legacy', targetKind: 'user', targetId: 'legacy-profiles', status: 'queued' };

  it('the dry run and Run need users:manage; moderators get neither', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({ 'GET /legacy-profiles/plan': () => ({ body: { success: true, result: plan } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/legacy-profiles/plan', { roles: 'moderator' })).status, 403);
    assert.equal((await call('/api/content/legacy-profiles/restore', { method: 'POST', roles: 'moderator', json: {} })).status, 403);
    assert.equal(calls.length, 0);
    const res = await call('/api/content/legacy-profiles/plan', { roles: 'admin' });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { result: unknown }).result, plan);
    assert.equal(log.length, 0, 'the dry run is not audited: it changes nothing');
  });

  it('Run audits every profile with its planned changes, then queues the fresh plan (never a client change list)', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'GET /legacy-profiles/plan': () => ({ body: { success: true, result: plan } }),
      'POST /legacy-profiles/restore': () => ({ body: { success: true, result: { job } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/legacy-profiles/restore', { method: 'POST', roles: 'admin', user: 'actor-7', json: { ids: [USR], approved: [{ id: USR, fields: ['email'] }] } });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { result: { job: { id: string } } }).result.job.id, 'job_r');

    const sent = calls.find((c) => c.method === 'POST')!.body as { runId: string; approved: unknown[] };
    assert.deepEqual(sent.approved, [{ id: USR, legacyId: '4b623aeb45eb610c8c72cca719e0f6c7', fields: ['firstNameLocalized.ar', 'lastNameLocalized.ar'] }]);
    assert.equal(log.length, 1);
    assert.equal(log[0].key, `content:user:${USR}`);
    assert.equal(log[0].actor_id, 'actor-7');
    assert.deepEqual(JSON.parse(log[0].new_value), {
      action: 'restore-legacy-fields',
      details: { runId: sent.runId, legacyId: '4b623aeb45eb610c8c72cca719e0f6c7', changes: [{ field: 'firstNameLocalized.ar', to: 'محمود' }, { field: 'lastNameLocalized.ar', to: 'درويش' }] },
    });
    assert.deepEqual(JSON.parse(log[0].old_value!), { 'firstNameLocalized.ar': '', 'lastNameLocalized.ar': null });
  });

  it('without ids every planned profile is run; a refused job leaves no audit rows', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({
      'GET /legacy-profiles/plan': () => ({ body: { success: true, result: plan } }),
      'POST /legacy-profiles/restore': () => ({ status: 409, body: { success: false, code: 'nothing_to_restore', error: 'Nothing left to restore' } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/legacy-profiles/restore', { method: 'POST', roles: 'super_admin', json: {} });
    assert.equal(res.status, 409);
    assert.equal(log.length, 0);
  });

  it('an empty plan is refused before anything is audited', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({ 'GET /legacy-profiles/plan': () => ({ body: { success: true, result: { ...plan, items: [] } } }) });
    const res = await appFor({ REPORTS_DB: db, VIDEOS: fetcher })('/api/content/legacy-profiles/restore', { method: 'POST', roles: 'admin', json: {} });
    assert.equal(res.status, 409);
    assert.equal(log.length, 0);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  });
});

describe('content endpoints: creator tiers', () => {
  const tiers = { items: [{ id: 'creator', name: 'Creator', unlimited: false, perHour: 300, perDay: 2000, maxConcurrent: 20, maxChannels: 3 }] };

  it('assigning a tier needs creators:manage, is audited with the previous tier, and the user page reads the history back', async () => {
    const { db, log } = fakeDb();
    let assignment: { tierId: string; source: string } | null = null;
    const { fetcher, calls } = fakeVideos({
      'GET /users/usr_1/creator-tier': () => ({ body: { success: true, result: { assignment } } }),
      'PUT /users/usr_1/creator-tier': (call) => {
        const { tierId, source } = call.body as { tierId: string | null; source: string };
        assignment = tierId ? { tierId, source } : null;
        return { body: { success: true, result: { assignment } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const denied = await call('/api/content/users/usr_1/creator-tier', { method: 'PUT', roles: 'moderator', json: { tierId: 'creator' } });
    assert.equal(denied.status, 403);
    assert.ok(!calls.some((c) => c.method === 'PUT'), 'a moderator change never reaches api-videos');

    assert.equal((await call('/api/content/users/usr_1/creator-tier', { method: 'PUT', roles: 'admin', user: 'admin-7', json: { tierId: 'creator' } })).status, 200);
    // Every account has a tier: no "remove"
    const removed = await call('/api/content/users/usr_1/creator-tier', { method: 'PUT', roles: 'super_admin', json: { tierId: null } });
    assert.equal(removed.status, 400);
    assert.equal(((await removed.json()) as { code: string }).code, 'tier_required');
    assert.equal((await call('/api/content/users/usr_1/creator-tier', { method: 'PUT', roles: 'super_admin', json: { tierId: 'member' } })).status, 200);
    assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.new_value), JSON.parse(r.old_value!)]), [
      ['content:user:usr_1', { action: 'creator-tier', details: { tierId: 'creator', source: 'admin' } }, { tierId: null, source: null }],
      ['content:user:usr_1', { action: 'creator-tier', details: { tierId: 'member', source: 'admin' } }, { tierId: 'creator', source: 'admin' }],
    ]);
    assert.equal(log[0].actor_id, 'admin-7');
    const page = (await (await call('/api/content/users/usr_1/creator-tier', { roles: 'moderator' })).json()) as { result: { assignment: unknown; audit: { action: string }[] } };
    assert.deepEqual(page.result.assignment, { tierId: 'member', source: 'admin' });
    assert.equal(page.result.audit.length, 2);
  });

  it('a caption-minute grant or revoke needs creators:manage and a reason, is audited, and the user page reads it back', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'GET /users/usr_1/caption-minutes': () => ({ body: { success: true, result: { usage: { remaining: 60 }, grants: [] } } }),
      'POST /users/usr_1/caption-minutes/grants': (call) =>
        typeof (call.body as { reason?: string }).reason === 'string' && (call.body as { reason: string }).reason
          ? { body: { success: true, result: { grant: { id: 'g1', ...(call.body as object) } } } }
          : { status: 400, body: { success: false, code: 'invalid_grant', error: 'a reason is required' } },
      'POST /users/usr_1/caption-minutes/grants/g1/revoke': () => ({ body: { success: true, result: { grant: { id: 'g1' } } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const grant = { minutes: 120, scope: 'until_used', reason: ' invoice 42 ' };
    assert.equal((await call('/api/content/users/usr_1/caption-minutes/grants', { method: 'POST', roles: 'moderator', json: grant })).status, 403);
    assert.ok(!calls.some((c) => c.method === 'POST'), 'a moderator grant never reaches api-videos');
    assert.equal((await call('/api/content/users/usr_1/caption-minutes/grants', { method: 'POST', roles: 'admin', json: { ...grant, reason: '' } })).status, 400);
    assert.equal(log.length, 0, 'a refused grant leaves no audit row');
    assert.equal((await call('/api/content/users/usr_1/caption-minutes/grants', { method: 'POST', roles: 'admin', user: 'admin-7', json: grant })).status, 200);
    assert.equal((await call('/api/content/users/usr_1/caption-minutes/grants/g1/revoke', { method: 'POST', roles: 'super_admin', json: { reason: 'refunded' } })).status, 200);
    assert.deepEqual(log.map((r) => JSON.parse(r.new_value)), [
      { action: 'caption-grant', details: { minutes: 120, scope: 'until_used', reason: 'invoice 42' } },
      { action: 'caption-grant-revoke', details: { grantId: 'g1', reason: 'refunded' } },
    ]);
    const page = (await (await call('/api/content/users/usr_1/caption-minutes', { roles: 'moderator' })).json()) as { result: { usage: unknown; audit: unknown[] } };
    assert.deepEqual(page.result.usage, { remaining: 60 });
    assert.equal(page.result.audit.length, 2);
  });

  it('editing a tier definition is audited with the previous limits; a refused edit leaves no row', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({
      'GET /creator-tiers': () => ({ body: { success: true, result: tiers } }),
      'PUT /creator-tiers/creator': (call) =>
        (call.body as { perHour: number }).perHour > 0
          ? { body: { success: true, result: { tier: { ...tiers.items[0], ...(call.body as object) } } } }
          : { status: 400, body: { success: false, code: 'invalid_tier', error: 'perHour must be a whole number from 1 to 100000' } },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/creator-tiers/creator', { method: 'PUT', roles: 'moderator', json: { perHour: 500 } })).status, 403);
    assert.equal((await call('/api/content/creator-tiers/creator', { method: 'PUT', roles: 'admin', json: { perHour: 500 } })).status, 200);
    const bad = await call('/api/content/creator-tiers/creator', { method: 'PUT', roles: 'admin', json: { perHour: 0 } });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { code: string }).code, 'invalid_tier');
    assert.equal(log.length, 1);
    assert.equal(log[0].key, 'content:creator-tier:creator');
    assert.deepEqual(JSON.parse(log[0].old_value!), { perHour: 300 });
  });

  it('deleting a tier: pending invites that carry it refuse it with their count (409); the users count from api-videos comes through', async () => {
    const { db: base } = fakeDb();
    // creator_invites on real SQLite (the counts' WHERE clause is what is under test)
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('CREATE TABLE creator_invites (id TEXT PRIMARY KEY, tier_id TEXT, status TEXT, deleted_at TEXT)');
    sqlite.exec("INSERT INTO creator_invites VALUES ('i1', 'pro', 'invited', NULL), ('i2', 'pro', NULL, NULL), ('i3', 'pro', 'active', NULL), ('i4', 'pro', 'invited', 'x'), ('i5', 'gold', 'invited', NULL)");
    const real = (sql: string, args: unknown[] = []) => ({
      bind: (...next: unknown[]) => real(sql, next),
      first: async () => sqlite.prepare(sql).get(...(args as never[])) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    });
    const db = { ...base, prepare: (sql: string) => (sql.includes('creator_invites') ? real(sql) : base.prepare(sql)) } as typeof base;
    const { fetcher, calls } = fakeVideos({
      'GET /creator-tiers': () => ({ body: { success: true, result: { ...tiers, defaultTierId: 'member' } } }),
      'DELETE /creator-tiers/gold-empty': () => ({ status: 409, body: { success: false, code: 'tier_in_use', error: '3 users are on this tier; move them first', users: 3 } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const withInvites = await call('/api/content/creator-tiers/pro', { method: 'DELETE', roles: 'admin', json: {} });
    assert.equal(withInvites.status, 409);
    assert.deepEqual(await withInvites.json(), { success: false, code: 'tier_has_invites', error: '2 pending invites carry this tier; change or revoke them first', invites: 2 });
    assert.ok(!calls.some((c) => c.method === 'DELETE'), 'never reaches api-videos');
    const withUsers = await call('/api/content/creator-tiers/gold-empty', { method: 'DELETE', roles: 'admin', json: {} });
    assert.equal(withUsers.status, 409);
    assert.equal(((await withUsers.json()) as { users: number }).users, 3);
    const list = (await (await call('/api/content/creator-tiers', { roles: 'moderator' })).json()) as { result: { pendingInvites: Record<string, number> } };
    assert.deepEqual(list.result.pendingInvites, { gold: 1, pro: 2 });
  });

  it('reordering the tiers needs creators:manage, is audited with the previous order (Undo), and a refusal leaves no row', async () => {
    const { db, log } = fakeDb();
    let order = ['member', 'creator', 'unlimited'];
    const { fetcher } = fakeVideos({
      'GET /creator-tiers': () => ({ body: { success: true, result: { items: order.map((id) => ({ id })), defaultTierId: 'member' } } }),
      'PUT /creator-tiers/order': (call) => {
        const { ids } = call.body as { ids: string[] };
        if (ids.length !== order.length) return { status: 400, body: { success: false, code: 'invalid_order', error: 'List every tier exactly once' } };
        const previous = order;
        order = ids;
        return { body: { success: true, result: { previous, order } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/creator-tiers/order', { method: 'PUT', roles: 'moderator', json: { ids: ['creator', 'member', 'unlimited'] } })).status, 403);
    const moved = await call('/api/content/creator-tiers/order', { method: 'PUT', roles: 'admin', json: { ids: ['creator', 'member', 'unlimited'] } });
    assert.equal(moved.status, 200);
    assert.equal((await call('/api/content/creator-tiers/order', { method: 'PUT', roles: 'admin', json: { ids: ['member'] } })).status, 400);
    assert.equal((await call('/api/content/creator-tiers/order', { method: 'PUT', roles: 'admin', json: { ids: ['member', 'creator', 'unlimited'], undo: true } })).status, 200);
    assert.deepEqual(log.map((r) => r.key), ['content:creator-tier:order', 'content:creator-tier:order']);
    assert.deepEqual(JSON.parse(log[0].old_value!), { ids: ['member', 'creator', 'unlimited'] });
    assert.deepEqual(JSON.parse(log[1].new_value!).details, { ids: ['member', 'creator', 'unlimited'], undo: true });
  });

  it('setting the default tier needs creators:manage, is audited with the previous default (Undo), and a refusal leaves no row', async () => {
    const { db, log } = fakeDb();
    let defaultTierId = 'member';
    const { fetcher } = fakeVideos({
      'GET /creator-tiers': () => ({ body: { success: true, result: { ...tiers, defaultTierId } } }),
      'PUT /creator-tiers/default': (call) => {
        const { tierId } = call.body as { tierId: string };
        if (tierId === 'gone') return { status: 409, body: { success: false, code: 'default_tier_deleted', error: 'A deleted tier cannot be the default; restore it first' } };
        const previous = defaultTierId;
        defaultTierId = tierId;
        return { body: { success: true, result: { previous, defaultTierId } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/creator-tiers/default', { method: 'PUT', roles: 'moderator', json: { tierId: 'creator' } })).status, 403);
    assert.equal((await call('/api/content/creator-tiers/default', { method: 'PUT', roles: 'admin', json: {} })).status, 400);
    const set = await call('/api/content/creator-tiers/default', { method: 'PUT', roles: 'admin', json: { tierId: 'creator' } });
    assert.equal(set.status, 200);
    assert.deepEqual(((await set.json()) as { result: unknown }).result, { previous: 'member', defaultTierId: 'creator' });
    const refused = await call('/api/content/creator-tiers/default', { method: 'PUT', roles: 'admin', json: { tierId: 'gone' } });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, 'default_tier_deleted');
    assert.equal((await call('/api/content/creator-tiers/default', { method: 'PUT', roles: 'admin', json: { tierId: 'member', undo: true } })).status, 200);
    assert.equal(log.length, 2, 'the refused change left no audit row');
    assert.deepEqual(log.map((r) => r.key), ['content:creator-tier:default', 'content:creator-tier:default']);
    assert.deepEqual(JSON.parse(log[0].old_value!), { tierId: 'member' });
    assert.deepEqual(JSON.parse(log[1].new_value!).details, { tierId: 'member', undo: true });
  });

  it('a super admin\'s automatic Unlimited is not changed without the explicit confirmation, and the override is audited', async () => {
    const { db, log } = fakeDb();
    let assignment: Record<string, unknown> | null = { userId: 'usr_owner', tierId: 'unlimited', source: 'admin', assignedBy: 'system:super-admin', assignedAt: '2026-11-10T00:00:00Z' };
    const { fetcher, calls } = fakeVideos({
      'GET /users/usr_owner/creator-tier': () => ({ body: { success: true, result: { assignment } } }),
      'PUT /users/usr_owner/creator-tier': (call) => {
        const { tierId } = call.body as { tierId: string | null };
        assignment = tierId ? { tierId, source: 'admin', assignedBy: 'admin-1' } : null;
        return { body: { success: true, result: { assignment } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const refused = await call('/api/content/users/usr_owner/creator-tier', { method: 'PUT', roles: 'admin', json: { tierId: 'creator' } });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, 'super_admin_tier');
    assert.ok(!calls.some((c) => c.method === 'PUT'), 'nothing reaches api-videos');
    assert.equal(log.length, 0, 'no audit row for a refused change');

    const confirmed = await call('/api/content/users/usr_owner/creator-tier', { method: 'PUT', roles: 'admin', json: { tierId: 'member', confirmSuperAdmin: true } });
    assert.equal(confirmed.status, 200);
    assert.deepEqual(JSON.parse(log[0].new_value), { action: 'creator-tier', details: { tierId: 'member', source: 'admin', overrodeSuperAdmin: true } });
    assert.deepEqual(JSON.parse(log[0].old_value!), { tierId: 'unlimited', source: 'admin' });
  });

  it('bulk assign: needs creators:manage, audits each user who changes (from the dry run), skips super admins, and marks the rows when api-videos fails', async () => {
    const { db, log } = fakeDb();
    let fail = false;
    const { fetcher, calls } = fakeVideos({
      'POST /creators/tier': (call) => {
        const { userIds, dryRun } = call.body as { userIds: string[]; dryRun?: boolean };
        if (!dryRun && fail) return { status: 503, body: { success: false, code: 'unavailable', error: 'down' } };
        const changed = userIds.filter((id) => id === 'usr_a' || id === 'usr_b').map((userId) => ({ userId, previous: userId === 'usr_b' ? { tierId: 'creator', source: 'admin' } : null }));
        return { body: { success: true, result: { changed, unchanged: userIds.filter((id) => id === 'usr_c'), skippedSuperAdmin: userIds.filter((id) => id === 'usr_owner') } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const userIds = ['usr_a', 'usr_b', 'usr_c', 'usr_owner'];
    assert.equal((await call('/api/content/creators/tier', { method: 'POST', roles: 'moderator', json: { userIds, tierId: 'unlimited' } })).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await call('/api/content/creators/tier', { method: 'POST', roles: 'admin', json: { userIds: [], tierId: 'creator' } })).status, 400);
    assert.equal((await call('/api/content/creators/tier', { method: 'POST', roles: 'admin', json: { userIds } })).status, 400, 'tierId is required (null removes)');

    const res = await call('/api/content/creators/tier', { method: 'POST', roles: 'admin', user: 'admin-7', json: { userIds, tierId: 'unlimited' } });
    assert.equal(res.status, 200);
    const result = ((await res.json()) as { result: { changed: { userId: string }[]; unchanged: string[]; skippedSuperAdmin: string[] } }).result;
    assert.deepEqual(result.changed.map((ch) => ch.userId), ['usr_a', 'usr_b']);
    assert.deepEqual(result.unchanged, ['usr_c']);
    assert.deepEqual(result.skippedSuperAdmin, ['usr_owner']);
    assert.deepEqual(calls.map((c) => (c.body as { dryRun?: boolean }).dryRun ?? false), [true, false], 'plans, then applies');
    assert.deepEqual((calls[1].body as { userIds: string[] }).userIds, ['usr_a', 'usr_b'], 'applies only the planned changes');
    assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.old_value!).tierId, r.actor_id]), [
      ['content:user:usr_a', null, 'admin-7'],
      ['content:user:usr_b', 'creator', 'admin-7'],
    ]);
    const details = JSON.parse(log[0].new_value).details as { tierId: string; bulk: string };
    assert.equal(details.tierId, 'unlimited');
    assert.ok(details.bulk, 'rows of one bulk change share its run id');

    fail = true;
    assert.equal((await call('/api/content/creators/tier', { method: 'POST', roles: 'admin', json: { userIds, tierId: null } })).status, 400, 'no bulk "remove"');
    const failed = await call('/api/content/creators/tier', { method: 'POST', roles: 'admin', json: { userIds, tierId: 'member' } });
    assert.equal(failed.status, 503);
    assertKeptAsFailed(log.slice(2), 2);
  });

  it('Add tier: no id is sent on; the audit row lands on the id api-videos made; a refused create leaves no row', async () => {
    const { db, log } = fakeDb();
    let refuse = false;
    const { fetcher, calls } = fakeVideos({
      'POST /creator-tiers': () => (refuse ? { status: 400, body: { success: false, code: 'invalid_tier', error: 'name' } } : { body: { success: true, result: { previous: null, tier: { id: 'gold-plus', name: 'Gold Plus' } } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/creator-tiers', { method: 'POST', roles: 'admin', json: { id: 'typed', name: 'Gold Plus', perHour: 1, perDay: 2, maxConcurrent: 1 } });
    assert.equal(res.status, 200);
    assert.equal((calls.at(-1)?.body as Record<string, unknown>).id, undefined, 'an id typed anywhere is never passed on');
    assert.deepEqual(log.map((r) => r.key), ['content:creator-tier:gold-plus']);
    assert.equal(JSON.parse(log[0].new_value).action, 'create');
    refuse = true;
    assert.equal((await call('/api/content/creator-tiers', { method: 'POST', roles: 'admin', json: { name: ' ' } })).status, 400);
    assert.equal(log.length, 1);
    assert.equal((await call('/api/content/creator-tiers', { method: 'POST', roles: 'moderator', json: { name: 'X' } })).status, 403);
  });

  it('every admin role reads the Creators list and the tiers; creators:manage is listed for admins only', async () => {
    const { fetcher, calls } = fakeVideos({ 'GET /creator-tiers': () => ({ body: { success: true, result: tiers } }) });
    const call = appFor({ REPORTS_DB: fakeDb().db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/creators?filter=needs_tier', { roles: 'moderator' })).status, 200);
    assert.equal(calls.find((c) => c.path === '/creators')?.search, '?filter=needs_tier');
    assert.equal((await call('/api/content/creator-tiers', { roles: 'moderator' })).status, 200);
    assert.equal(calls.at(-1)?.search, '', 'the overview pages still get the counts');
    assert.equal((await call('/api/content/creator-tiers?counts=0', { roles: 'moderator' })).status, 200);
    assert.equal(calls.at(-1)?.search, '?counts=0', 'a tier picker asks for the definitions only');
    const read = async (roles: string) => ((await (await call('/api/content/permissions', { roles })).json()) as { result: { permissions: string[] } }).result.permissions;
    assert.ok((await read('admin')).includes('creators:manage'));
    assert.ok(!(await read('moderator')).includes('creators:manage'));
  });
});

describe('content endpoints: soft deletes', () => {
  it('a delete passes its reason on and audits it as a soft delete', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos();
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/videos/v_1', { method: 'DELETE', roles: 'admin', json: { reason: '  Copyright  ' } })).status, 200);
    assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]), [['DELETE', '/videos/v_1', { reason: 'Copyright' }]]);
    assert.deepEqual(JSON.parse(log[0].new_value), { action: 'delete', details: { soft: true, reason: 'Copyright' } });
  });

  it('every role may list Recently deleted; the query is passed through', async () => {
    const { db } = fakeDb();
    const { fetcher, calls } = fakeVideos({ 'GET /deletions': () => ({ body: { success: true, result: { items: [], nextCursor: null, lastRun: null } } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/deletions?kind=video', { roles: 'moderator' })).status, 200);
    assert.equal(calls[0].search, '?kind=video');
  });

  it('restore needs content:delete (and users:manage for a user), and is audited', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos();
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/deletions/channel/ch_1/restore', { method: 'POST', roles: 'admin' })).status, 200);
    assert.deepEqual(calls.map((c) => [c.method, c.path]), [['POST', '/deletions/channel/ch_1/restore']]);
    assert.deepEqual([log[0].key, JSON.parse(log[0].new_value).action, log[0].actor_id], ['content:channel:ch_1', 'restore', 'admin-1']);
    assert.equal((await call('/api/content/deletions/user/usr_1/restore', { method: 'POST', roles: 'admin' })).status, 200);
    assert.equal((await call('/api/content/deletions/bogus/x/restore', { method: 'POST', roles: 'admin' })).status, 404);
  });

  it('"Delete permanently now" needs content:purge (admin, super admin), is audited, and only queues the item', async () => {
    const { db, log } = fakeDb();
    const deletion = { kind: 'video', id: 'v_1', status: 'queued' };
    const { fetcher, calls } = fakeVideos({ 'POST /deletions/video/v_1/purge': () => ({ body: { success: true, result: { deletion } } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    assert.equal((await call('/api/content/deletions/video/v_1/purge', { method: 'POST', roles: 'moderator' })).status, 403);
    for (const roles of ['admin', 'super_admin']) {
      const res = await call('/api/content/deletions/video/v_1/purge', { method: 'POST', roles });
      assert.equal(res.status, 200, roles);
      assert.equal(((await res.json()) as { result: { deletion: { status: string } } }).result.deletion.status, 'queued');
    }
    assert.equal(calls.length, 2);
    assert.deepEqual(log.map((r) => JSON.parse(r.new_value).action), ['purge-request', 'purge-request']);
  });

  it('a refused restore (purge already started) leaves no audit row', async () => {
    const { db, log } = fakeDb();
    const { fetcher } = fakeVideos({ 'POST /deletions/video/v_1/restore': () => ({ status: 409, body: { success: false, code: 'purge_in_progress', error: 'x' } }) });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const res = await call('/api/content/deletions/video/v_1/restore', { method: 'POST', roles: 'admin' });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'purge_in_progress');
    assert.equal(log.length, 0);
  });
});

describe('content endpoints: caption and translation settings', () => {
  const view = (settings: Record<string, unknown>) => ({
    settings,
    deeplKeyBound: false,
    editions: [{ language: 'en', id: 20, name: 'Saheeh International', source: 'default' }],
    translations30d: [],
  });

  it('a settings change needs creators:manage, is audited with the previous settings, and the page reads the history back', async () => {
    const { db, log } = fakeDb();
    let settings: Record<string, unknown> = { inline: { enabled: true, dailyItems: 100, monthlyBudgetUsd: 20 }, viewerTitles: { enabled: false } };
    const { fetcher, calls } = fakeVideos({
      'GET /captions/settings': () => ({ body: { success: true, result: view(settings) } }),
      'PUT /captions/settings': (call) => {
        settings = { ...settings, ...(call.body as object) };
        return { body: { success: true, result: { settings } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const pause = { inline: { enabled: false, dailyItems: 100, monthlyBudgetUsd: 20 } };
    assert.equal((await call('/api/content/captions/settings', { method: 'PUT', roles: 'moderator', json: pause })).status, 403);
    assert.ok(!calls.some((c) => c.method === 'PUT'), 'a moderator change never reaches api-videos');

    assert.equal((await call('/api/content/captions/settings', { method: 'PUT', roles: 'admin', user: 'admin-7', json: pause })).status, 200);
    assert.equal(log.length, 1);
    assert.equal(log[0].key, 'content:captions-settings:settings');
    // Only what changed is audited, old and new value per setting (the page sends the whole form)
    assert.deepEqual(JSON.parse(log[0].new_value), { action: 'edit', details: { changes: [{ path: 'inline.enabled', from: true, to: false }] } });
    assert.deepEqual(JSON.parse(log[0].old_value!), { inline: { enabled: true, dailyItems: 100, monthlyBudgetUsd: 20 }, viewerTitles: { enabled: false } });
    const page = (await (await call('/api/content/captions/settings', { roles: 'moderator' })).json()) as { result: { settings: { inline: { enabled: boolean } }; audit: unknown[] } };
    assert.equal(page.result.settings.inline.enabled, false);
    assert.equal(page.result.audit.length, 1);
    // Saving the same form again changes nothing: no audit row, no write
    const writes = calls.filter((c) => c.method === 'PUT').length;
    assert.equal((await call('/api/content/captions/settings', { method: 'PUT', roles: 'admin', user: 'admin-7', json: pause })).status, 200);
    assert.equal(log.length, 1);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, writes);
  });

  it('the page reads the budget spend today and this month, for every admin', async () => {
    const { db } = fakeDb();
    const { fetcher } = fakeVideos({
      'GET /captions/settings': () => ({ body: { success: true, result: view({ monthlyBudgetUsd: 30 }) } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const page = (await (await call('/api/content/captions/settings', { roles: 'moderator' })).json()) as { result: { spend: unknown } };
    assert.ok('spend' in page.result);
  });

  it('viewer caption download is super-admin-only here too, as on the Features page; unchanged values pass', async () => {
    const { db, log } = fakeDb();
    let settings: Record<string, unknown> = { inline: { enabled: true }, viewerDownload: { enabled: false } };
    const { fetcher, calls } = fakeVideos({
      'GET /captions/settings': () => ({ body: { success: true, result: view(settings) } }),
      'PUT /captions/settings': (call) => {
        settings = { ...settings, ...(call.body as object) };
        return { body: { success: true, result: { settings } } };
      },
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const turnOn = { viewerDownload: { enabled: true } };
    const refused = await call('/api/content/captions/settings', { method: 'PUT', roles: 'admin', json: turnOn });
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { feature?: string }).feature, 'viewerCaptionDownload');
    assert.ok(!calls.some((c) => c.method === 'PUT'), 'the refused change never reaches api-videos');
    assert.equal(log.length, 0);

    // The page sends the whole form: an admin saving other fields with the value unchanged passes
    const whole = { inline: { enabled: false }, viewerDownload: { enabled: false } };
    assert.equal((await call('/api/content/captions/settings', { method: 'PUT', roles: 'admin', json: whole })).status, 200);
    assert.equal((await call('/api/content/captions/settings', { method: 'PUT', roles: 'admin,super_admin', json: turnOn })).status, 200);
    assert.deepEqual(settings.viewerDownload, { enabled: true });
  });

  it("the platform's Quran edition: creators:manage, audited with the edition it replaces; a reset is audited too", async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'GET /captions/settings': () => ({ body: { success: true, result: view({}) } }),
      'GET /captions/quran-translations/editions': (call) => ({ body: { success: true, result: { editions: [{ id: 85, name: 'Abdel Haleem', language: new URLSearchParams(call.search).get('language') }] } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const listed = (await (await call('/api/content/captions/quran-translations/editions?language=en', { roles: 'moderator' })).json()) as { result: { editions: Array<{ language: string }> } };
    assert.equal(listed.result.editions[0].language, 'en');
    assert.equal((await call('/api/content/captions/quran-translations/editions', { roles: 'admin' })).status, 400);

    assert.equal((await call('/api/content/captions/quran-translations/en', { method: 'PUT', roles: 'moderator', json: { id: 85 } })).status, 403);
    assert.equal((await call('/api/content/captions/quran-translations/EN!', { method: 'PUT', roles: 'admin', json: { id: 85 } })).status, 400);
    assert.equal((await call('/api/content/captions/quran-translations/en', { method: 'PUT', roles: 'admin', json: { id: 85 } })).status, 200);
    assert.equal((await call('/api/content/captions/quran-translations/en', { method: 'DELETE', roles: 'admin' })).status, 200);
    assert.deepEqual(log.map((r) => [r.key, JSON.parse(r.new_value), r.old_value ? JSON.parse(r.old_value) : null]), [
      ['content:captions-settings:quran-en', { action: 'quran-edition', details: { language: 'en', edition: 85 } }, { edition: 20, name: 'Saheeh International' }],
      ['content:captions-settings:quran-en', { action: 'quran-edition-reset', details: { language: 'en' } }, null],
    ]);
    assert.deepEqual(calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.path, c.body]), [
      ['PUT', '/captions/quran-translations/en', { id: 85 }],
      ['DELETE', '/captions/quran-translations/en', null],
    ]);
  });
});

describe('captions jobs view', () => {
  /** fakeDb plus today's caption spend rows (ai_usage_daily, ai_budget_daily). */
  function withSpend(base: ReturnType<typeof fakeDb>, spend: { usd: number; reserved: number | null }) {
    const prepare = (sql: string) => {
      if (sql.includes('ai_usage_daily') || sql.includes('ai_budget_daily')) {
        const stmt = {
          bind: (..._args: unknown[]) => stmt,
          async first() {
            if (sql.includes('ai_usage_daily')) return { usd: spend.usd };
            return spend.reserved === null ? null : { reserved: spend.reserved };
          },
        };
        return stmt;
      }
      return (base.db as unknown as { prepare(sql: string): unknown }).prepare(sql);
    };
    return { prepare } as unknown as D1Database;
  }
  const page = { jobs: [{ id: 'job_1', status: 'waiting_budget' }], nextCursor: null, counts: { waiting_budget: 1 }, duplicates: 0, dailyCapUsd: 3.33, monthlyBudgetUsd: 100, resetsAt: '2026-12-06T00:00:00.000Z' };

  it('every admin reads the jobs with today\'s spend (charged plus running) against the daily cap; the tab and cursor pass on', async () => {
    const base = fakeDb();
    const { fetcher, calls } = fakeVideos({ 'GET /captions/jobs': () => ({ body: { success: true, result: page } }) });
    // 200,000 reserved neurons = $2.20; $1.50 charged so far
    const call = appFor({ REPORTS_DB: withSpend(base, { usd: 1.5, reserved: 200_000 }), VIDEOS: fetcher });
    const res = await call('/api/content/captions/jobs?filter=failed&limit=25&cursor=abc', { roles: 'moderator' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: typeof page & { spentTodayUsd: number; chargedTodayUsd: number } };
    assert.equal(body.result.dailyCapUsd, 3.33);
    assert.ok(Math.abs(body.result.spentTodayUsd - 2.2) < 1e-9);
    assert.equal(body.result.chargedTodayUsd, 1.5);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].search)), { filter: 'failed', limit: '25', cursor: 'abc' });

    // No budget row yet today: the charged spend; the reports database unreadable: no spend, still the jobs
    const none = appFor({ REPORTS_DB: withSpend(base, { usd: 0.4, reserved: null }), VIDEOS: fetcher });
    assert.equal(((await (await none('/api/content/captions/jobs', { roles: 'admin' })).json()) as { result: { spentTodayUsd: number } }).result.spentTodayUsd, 0.4);
    const broken = appFor({ REPORTS_DB: base.db, VIDEOS: fetcher });
    const read = (await (await broken('/api/content/captions/jobs', { roles: 'admin' })).json()) as { result: { spentTodayUsd: number | null; jobs: unknown[] } };
    assert.equal(read.result.spentTodayUsd, null);
    assert.equal(read.result.jobs.length, 1);
  });

  it('Retry, Cancel and Cancel duplicates need creators:manage and are audited; a refusal drops the audit row', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'POST /captions/jobs/job_1/cancel': () => ({ body: { success: true, result: { job: { id: 'job_1', status: 'cancelled' } } } }),
      'POST /captions/jobs/job_2/retry': () => ({ status: 409, body: { success: false, code: 'job_not_failed', error: 'job_not_failed' } }),
      'POST /captions/jobs/cancel-duplicates': () => ({ body: { success: true, result: { cancelled: 3, skipped: 0, remaining: 0, jobIds: ['a', 'b', 'c'] } } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const path of ['/api/content/captions/jobs/job_1/cancel', '/api/content/captions/jobs/job_1/retry', '/api/content/captions/jobs/cancel-duplicates']) {
      assert.equal((await call(path, { method: 'POST', roles: 'moderator' })).status, 403, path);
    }
    assert.equal(calls.length, 0, 'a moderator action never reaches api-videos');

    assert.equal((await call('/api/content/captions/jobs/job_1/cancel', { method: 'POST', roles: 'admin', user: 'admin-7' })).status, 200);
    assert.equal(log.at(-1)!.key, 'content:caption-job:job_1');
    assert.deepEqual(JSON.parse(log.at(-1)!.new_value), { action: 'cancel' });
    assert.equal(calls.at(-1)!.actor, 'admin-7');

    assert.equal((await call('/api/content/captions/jobs/job_2/retry', { method: 'POST', roles: 'admin' })).status, 409);
    assert.equal(log.length, 1, 'the refused retry leaves no audit row');

    const dup = await call('/api/content/captions/jobs/cancel-duplicates', { method: 'POST', roles: 'admin' });
    assert.equal(((await dup.json()) as { result: { cancelled: number } }).result.cancelled, 3);
    assert.equal(log.at(-1)!.key, 'content:caption-job:duplicates');

    assert.equal((await call('/api/content/captions/jobs/bad%20id/cancel', { method: 'POST', roles: 'admin' })).status, 400);
  });
});

describe('channel design reset (wiki AUN-CHANNEL-DESIGN §14.4)', () => {
  it('needs a reason, is audited with the version it removed, and passes the reason to api-videos', async () => {
    const { db, log } = fakeDb();
    let answer: { status?: number; body: unknown } = { body: { success: true, result: { reset: { at: '2026-12-06T00:00:00.000Z', by: 'admin-1', reason: 'r', version: 3 } } } };
    const { fetcher, calls } = fakeVideos({
      'GET /channels/ch_1/design': () => ({ body: { success: true, result: { entitled: true, published: null, history: [], job: null, reset: null } } }),
      'POST /channels/ch_1/design/reset': () => answer,
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });

    assert.equal((await call('/api/content/channels/ch_1/design', { roles: 'moderator' })).status, 200, 'anyone in the admin reads the panel');
    for (const reason of [undefined, '   short  ', 'x'.repeat(501)]) {
      const res = await call('/api/content/channels/ch_1/design/reset', { method: 'POST', roles: 'admin', json: { reason } });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { code: string }).code, 'invalid_reason');
    }
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal(log.length, 0);

    const res = await call('/api/content/channels/ch_1/design/reset', { method: 'POST', roles: 'admin', json: { reason: '  Colours imitate an official body ' } });
    assert.equal(res.status, 200);
    const reset = calls.find((c) => c.path === '/channels/ch_1/design/reset')!;
    assert.deepEqual(reset.body, { reason: 'Colours imitate an official body' });
    assert.equal(reset.actor, 'admin-1');
    assert.equal(log.length, 1);
    const row = JSON.parse(log[0].new_value);
    assert.equal(row.action, 'channel-design:reset');
    assert.deepEqual(row.details, { reason: 'Colours imitate an official body' });
    assert.deepEqual(JSON.parse(log[0].old_value!), { designVersion: 3 });

    // api-videos refuses: no audit row is left
    answer = { status: 404, body: { success: false, code: 'channel_not_found' } };
    assert.equal((await call('/api/content/channels/ch_1/design/reset', { method: 'POST', roles: 'admin', json: { reason: 'Colours imitate an official body' } })).status, 404);
    assert.equal(log.length, 1);
  });
});

describe('collaborations of a video (AUN-958)', () => {
  it('are read by every role; ending one needs videos:manage, and is audited on the video with the reason and the channel', async () => {
    const { db, log } = fakeDb();
    const ended = { id: 'k1', channel: { id: 'ch_2', name: 'Guest' } };
    let answer: { status?: number; body: unknown } = { body: { success: true, result: ended } };
    const { fetcher, calls } = fakeVideos({
      'GET /videos/v_1/collaborations': () => ({ body: { success: true, result: { items: [], cursor: null } } }),
      'GET /live/streams/s_1/collaborations': () => ({ body: { success: true, result: { items: [], cursor: null } } }),
      'POST /videos/v_1/collaborations/k1/remove': () => answer,
      'POST /live/streams/s_1/collaborations/k1/remove': () => answer,
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    const post = (path: string, json: unknown, roles = 'admin') => call(`/api/content${path}/collaborations/k1/remove`, { method: 'POST', roles, json });

    assert.equal((await call('/api/content/videos/v_1/collaborations?cursor=5%3Ak9', { roles: 'moderator' })).status, 200);
    assert.equal(calls.at(-1)!.search, '?cursor=5%3Ak9');
    for (const reason of ['   short  ', 'x'.repeat(501), 5, null]) {
      const res = await post('/videos/v_1', { reason });
      assert.deepEqual([res.status, ((await res.json()) as { code: string }).code], [400, 'invalid_reason']);
    }
    assert.deepEqual([calls.filter((c) => c.method === 'POST').length, log.length], [0, 0]);

    assert.equal((await post('/videos/v_1', { reason: '  Asked for by both channels ' })).status, 200);
    assert.deepEqual([calls.at(-1)!.body, calls.at(-1)!.actor], [{ reason: 'Asked for by both channels' }, 'admin-1']);
    assert.equal(log[0].key, 'content:video:v_1');
    assert.deepEqual([JSON.parse(log[0].new_value), JSON.parse(log[0].old_value!)], [{ action: 'collaboration-remove', details: { collaborationId: 'k1', reason: 'Asked for by both channels' } }, { channelId: 'ch_2', channelName: 'Guest' }]);

    assert.equal((await post('/live/streams/s_1', {})).status, 200);
    assert.deepEqual([calls.at(-1)!.body, log[1].key, JSON.parse(log[1].new_value).action], [{}, 'content:live-stream:s_1', 'collaboration-cancel']);

    // api-videos refuses: no audit row is left
    answer = { status: 409, body: { success: false, code: 'invitation_closed' } };
    assert.equal((await post('/videos/v_1', {})).status, 409);
    assert.equal(log.length, 2);
  });
});

describe('Shorts jobs (Operations)', () => {
  /** fakeDb plus ai_usage_daily for the range's AI spend; `spend` null = the table is missing. */
  function withAiSpend(base: ReturnType<typeof fakeDb>, spend: { usd: number; neurons: number; calls: number } | null, seen: unknown[][] = []) {
    const prepare = (sql: string) => {
      if (sql.includes('ai_usage_daily')) {
        return {
          bind: (...args: unknown[]) => ({
            async first() {
              seen.push(args);
              if (!spend) throw new Error('no such table: ai_usage_daily');
              return spend;
            },
          }),
        };
      }
      return (base.db as unknown as { prepare(sql: string): unknown }).prepare(sql);
    };
    return { prepare } as unknown as D1Database;
  }
  const summary = { range: { from: '2026-12-07', to: '2026-12-13', days: 7 }, suggest: { runs: 3 }, extract: { total: 1 } };

  it('every admin reads the numbers with the range\'s AI spend from the Costs rows, and the lists with their filters', async () => {
    const base = fakeDb();
    const seen: unknown[][] = [];
    const { fetcher, calls } = fakeVideos({
      'GET /shorts/summary': () => ({ body: { success: true, result: summary } }),
      'GET /shorts/jobs': () => ({ body: { success: true, result: { kind: 'suggest', jobs: [], nextCursor: null, counts: {} } } }),
      'GET /shorts/runs/run_1': () => ({ body: { success: true, result: { job: { id: 'run_1' }, log: [], earlierLogLines: 2 } } }),
      'GET /shorts/extracts/ex_1/log': () => ({ body: { success: true, result: { lines: [], earlier: 0 } } }),
    });
    const call = appFor({ REPORTS_DB: withAiSpend(base, { usd: 0.0123, neurons: 1118, calls: 4 }, seen), VIDEOS: fetcher });
    const res = await call('/api/content/shorts/summary?from=2026-12-07&to=2026-12-13', { roles: 'moderator' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: typeof summary & { aiSpend: { usd: number; neurons: number; calls: number } } };
    assert.deepEqual(body.result.aiSpend, { usd: 0.0123, neurons: 1118, calls: 4 });
    assert.equal(body.result.suggest.runs, 3);
    assert.deepEqual(seen[0], ['shorts_suggest', '2026-12-07', '2026-12-13']);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].search)), { from: '2026-12-07', to: '2026-12-13' });

    const list = await call('/api/content/shorts/jobs?kind=suggest&state=failed&channel=ch1&limit=25&cursor=abc&from=2026-12-07&to=2026-12-13&other=x', { roles: 'admin' });
    assert.equal(list.status, 200);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls.at(-1)!.search)), { from: '2026-12-07', to: '2026-12-13', kind: 'suggest', state: 'failed', channel: 'ch1', limit: '25', cursor: 'abc' });
    assert.equal((await call('/api/content/shorts/runs/run_1', { roles: 'moderator' })).status, 200);
    assert.equal((await call('/api/content/shorts/extracts/ex_1/log', { roles: 'moderator' })).status, 200);

    // No range, a bad kind or id: refused before api-videos
    const before = calls.length;
    assert.equal((await call('/api/content/shorts/summary', { roles: 'admin' })).status, 400);
    assert.equal((await call('/api/content/shorts/jobs?from=2026-12-07', { roles: 'admin' })).status, 400);
    assert.equal((await call('/api/content/shorts/videos/run_1', { roles: 'admin' })).status, 400);
    assert.equal((await call('/api/content/shorts/runs/bad%20id', { roles: 'admin' })).status, 400);
    assert.equal(calls.length, before);

    // The reports database unreadable: no spend, still the numbers
    const broken = appFor({ REPORTS_DB: withAiSpend(base, null), VIDEOS: fetcher });
    const read = (await (await broken('/api/content/shorts/summary?from=2026-12-07&to=2026-12-13', { roles: 'admin' })).json()) as { result: { aiSpend: unknown; suggest: { runs: number } } };
    assert.equal(read.result.aiSpend, null);
    assert.equal(read.result.suggest.runs, 3);
  });

  it('Retry and Cancel need creators:manage, carry the admin and are audited; a refusal drops the audit row', async () => {
    const { db, log } = fakeDb();
    const { fetcher, calls } = fakeVideos({
      'POST /shorts/runs/run_1/retry': () => ({ body: { success: true, result: { state: 'retried', job: { id: 'run_1' } } } }),
      'POST /shorts/extracts/ex_1/cancel': () => ({ status: 409, body: { success: false, code: 'not_active', error: 'not_active' } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });
    for (const path of ['/api/content/shorts/runs/run_1/retry', '/api/content/shorts/extracts/ex_1/cancel']) {
      assert.equal((await call(path, { method: 'POST', roles: 'moderator' })).status, 403, path);
    }
    assert.equal(calls.length, 0);
    const res = await call('/api/content/shorts/runs/run_1/retry', { method: 'POST', roles: 'admin', user: 'admin-7' });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { result: { state: string } }).result.state, 'retried');
    assert.equal(calls.at(-1)!.actor, 'admin-7');
    assert.equal(log.at(-1)!.key, 'content:shorts-job:suggest:run_1');
    assert.deepEqual(JSON.parse(log.at(-1)!.new_value), { action: 'retry' });
    assert.equal((await call('/api/content/shorts/extracts/ex_1/cancel', { method: 'POST', roles: 'admin' })).status, 409);
    assert.equal(log.length, 1, 'the refused cancel leaves no audit row');
  });
});

describe('channel team management', () => {
  it('any admin reads the team; adding, updating, removing members, cancelling invites, and searching candidates require channels:manage and are audited', async () => {
    const { db, log } = fakeDb();
    const team = { members: [{ userId: 'owner_1', role: 'owner', displayName: 'Owner', email: 'o@test.local', avatarUrl: null, addedAt: null }], invites: [], maxMembers: 10 };
    const { fetcher, calls } = fakeVideos({
      'GET /channels/ch_1/team': () => ({ body: { success: true, result: team } }),
      'GET /users/search': () => ({ body: { success: true, result: { items: [{ id: 'usr_2', displayName: 'Sara', email: 'sara@test.local' }] } } }),
      'POST /channels/ch_1/team/members': () => ({ body: { success: true, result: team } }),
      'PUT /channels/ch_1/team/members/usr_2': () => ({ body: { success: true, result: team } }),
      'DELETE /channels/ch_1/team/members/usr_2': () => ({ body: { success: true, result: team } }),
      'DELETE /channels/ch_1/team/invites/inv_1': () => ({ body: { success: true, result: team } }),
    });
    const call = appFor({ REPORTS_DB: db, VIDEOS: fetcher });

    // Read is allowed for moderators
    assert.equal((await call('/api/content/channels/ch_1/team', { roles: 'moderator' })).status, 200);

    // Mutations and candidate search require channels:manage
    assert.equal((await call('/api/content/channels/ch_1/team/candidates?q=sara', { roles: 'moderator' })).status, 403);
    assert.equal((await call('/api/content/channels/ch_1/team/members', { method: 'POST', roles: 'moderator', json: { userId: 'usr_2', role: 'admin' } })).status, 403);
    assert.equal((await call('/api/content/channels/ch_1/team/members/usr_2', { method: 'PUT', roles: 'moderator', json: { role: 'editor' } })).status, 403);
    assert.equal((await call('/api/content/channels/ch_1/team/members/usr_2', { method: 'DELETE', roles: 'moderator' })).status, 403);
    assert.equal((await call('/api/content/channels/ch_1/team/invites/inv_1', { method: 'DELETE', roles: 'moderator' })).status, 403);
    assert.equal(log.length, 0);

    // Admin succeeds and writes audit rows
    assert.equal((await call('/api/content/channels/ch_1/team/candidates?q=sara&exclude=owner_1', { roles: 'admin' })).status, 200);
    assert.equal(calls.at(-1)?.path, '/users/search');
    assert.equal((await call('/api/content/channels/ch_1/team/members', { method: 'POST', roles: 'admin', user: 'admin-1', json: { userId: 'usr_2', role: 'admin' } })).status, 200);
    assert.equal((await call('/api/content/channels/ch_1/team/members/usr_2', { method: 'PUT', roles: 'admin', user: 'admin-1', json: { role: 'editor' } })).status, 200);
    assert.equal((await call('/api/content/channels/ch_1/team/members/usr_2', { method: 'DELETE', roles: 'admin', user: 'admin-1' })).status, 200);
    assert.equal((await call('/api/content/channels/ch_1/team/invites/inv_1', { method: 'DELETE', roles: 'admin', user: 'admin-1' })).status, 200);

    assert.deepEqual(
      log.map((r) => [r.key, JSON.parse(r.new_value).action]),
      [
        ['content:channel:ch_1', 'team-add'],
        ['content:channel:ch_1', 'team-role'],
        ['content:channel:ch_1', 'team-remove'],
        ['content:channel:ch_1', 'team-invite-cancel'],
      ],
    );
  });
});
