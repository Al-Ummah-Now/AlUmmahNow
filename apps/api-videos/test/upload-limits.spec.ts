/**
 * Creator tiers on the upload and channel-create paths (middleware/upload-limits.ts,
 * lib/creatorTiers.ts, endpoints/creator/creatorAccess.ts). Runs the real
 * middlewares (as mounted in index.ts) and the real TUS proxy router against
 * D1 (node:sqlite with the search migrations), in-memory KV for TUS sessions
 * and a stubbed Bunny.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { CREATOR_ERROR_CODES, CURRENT_CREATOR_TERMS_VERSION, DEFAULT_CREATOR_TIER, forgetFeatureSwitches, syncOwnership, tierUploadLimits, type SearchDb } from '@al-ummah/shared-types';
import {
  continueLimitsOf,
  countReused,
  MAX_BATCH_SIZE,
  refundUploadSession,
  CLIENT_REFUNDS_PER_DAY,
  sessionLimitsOf,
  UPLOAD_CONTINUE_PATHS,
  UPLOAD_SESSION_OPERATION,
  UPLOAD_SESSION_PATHS,
  uploadContinueLimitMiddleware,
  uploadLimitsEnforced,
  uploadSessionLimitMiddleware,
  UPLOADS_BY_INVITATION_MESSAGE,
} from '../src/middleware/upload-limits';
import { assignTier, deleteTier, readTier, readTiers, resolveCreator, saveTier, validateTier } from '../src/lib/creatorTiers';
import { recordCreatorTermsAcceptance } from '../src/lib/creatorTerms';
import { channelCreateGate, creatorAccess, handleAcceptCreatorTerms } from '../src/endpoints/creator/creatorAccess';
import { listCreators } from '../src/lib/admin/creators';
import { createTusRouter } from '../src/endpoints/video/tus/tusProxy';
import { SqliteD1 } from './search-sqlite-d1';

function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    put: async (key: string, value: string) => void data.set(key, value),
    delete: async (key: string) => void data.delete(key),
  };
}

const realFetch = globalThis.fetch;
const realNow = Date.now;
const MB = 1024 * 1024;
/** 5 s into an hour, so advancing a few minutes stays in the same hour and day */
const START = Date.UTC(2026, 10, 9, 10, 0, 5);
let clock = START;
const advance = (seconds: number) => void (clock += seconds * 1000);

/** A small tier so limits are reached in a few requests */
const SMALL = { name: 'Small', perHour: 20, perDay: 50, maxConcurrent: 5, maxChannels: 2 };
const SMALL_LIMITS = sessionLimitsOf({ ...SMALL, id: 'small', unlimited: false, updatedAt: null, updatedBy: null });

interface Options {
  env?: Record<string, unknown>;
  /** user -> tier id assigned before the test (default: alice, bob, mallory hold 'small') */
  tiers?: Record<string, string>;
  /** channel id -> owner, for the channelOwnerId the real channelIdMiddleware sets */
  channels?: Record<string, string>;
  /** false: the channel stand-in does not index ownership (the queue has not run yet) */
  indexChannels?: boolean;
  /** false: do not pre-accept creator Terms for the seeded users */
  acceptTerms?: boolean;
  /** true: turn on the default-off creatorTerms feature switch in feature_switches */
  creatorTermsOn?: boolean;
  /** What the initiate stand-in answers (default: a new video) */
  initiateAnswer?: () => { status: number; body: unknown };
}

async function harness(opts: Options = {}) {
  forgetFeatureSwitches();
  const db = new SqliteD1();
  const d1 = db as unknown as D1Database;
  if (opts.creatorTermsOn) {
    db.db
      .prepare(
        `INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at)
         VALUES ('creatorTerms', 1, 1, 'test', '2026-11-24T00:00:00Z')`,
      )
      .run();
  }
  await saveTier(d1, 'small', SMALL, 'test', { create: true });
  const seededTiers = opts.tiers ?? { alice: 'small', bob: 'small', mallory: 'small' };
  for (const [user, tier] of Object.entries(seededTiers)) {
    await assignTier(d1, user, tier, 'test');
    if (opts.acceptTerms !== false) {
      await recordCreatorTermsAcceptance(d1, user);
    }
  }
  const tusKv = memoryKv();
  const created: string[] = [];
  const app = new Hono();
  // Stand-ins for authMiddleware and channelIdMiddleware
  app.use('*', async (c, next) => {
    const user = c.req.header('x-test-user');
    if (user) {
      c.set('userId' as never, user as never);
      const roles = c.req.header('x-test-roles')?.split(',');
      c.set('auth' as never, { userId: user, payload: { sub: user, roles } } as never);
    }
    const channelId = c.req.header('channelId');
    if (channelId && opts.channels?.[channelId]) c.set('channelOwnerId' as never, opts.channels[channelId] as never);
    await next();
  });
  const limiter = uploadSessionLimitMiddleware();
  for (const path of UPLOAD_SESSION_PATHS) app.use(path, limiter);
  const continueLimiter = uploadContinueLimitMiddleware();
  for (const path of UPLOAD_CONTINUE_PATHS) app.use(path, continueLimiter);
  app.post('/api/me/creator/terms', handleAcceptCreatorTerms);
  app.use('/api/channels', channelCreateGate);
  // Stand-in for ChannelCreate. The real one indexes ownership from the queue
  // (later); indexChannels: false leaves the index behind, x-test-fail fails it.
  const channelsCreated: string[] = [];
  app.post('/api/channels', async (c) => {
    if (c.req.header('x-test-fail')) return c.json({ success: false, error: 'boom' }, 500);
    // A tick between the gate and the store, where a parallel create could slip in
    await new Promise((r) => setTimeout(r, 5));
    const id = `ch-${Math.random().toString(36).slice(2)}`;
    channelsCreated.push(id);
    if (opts.indexChannels !== false) {
      db.db.prepare("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('channel', ?, ?)").run(id, c.get('userId' as never) as string);
    }
    return c.json({ success: true, result: { channel: { id } } });
  });
  // Stand-ins for the direct video create, live stream create and the video list
  app.post('/api/videos', (c) => c.json({ success: true }));
  app.post('/api/live-streams', (c) => c.json({ success: true }));
  app.get('/api/videos', (c) => c.json({ success: true }));
  const indexChannel = (id: string, owner: string) =>
    db.db.prepare("INSERT INTO content_ownership (kind, id, owner_id) VALUES ('channel', ?, ?)").run(id, owner);
  const deleteChannel = (id: string) => db.db.prepare("UPDATE content_ownership SET is_deleted = 1 WHERE kind = 'channel' AND id = ?").run(id);
  /** What DELETE /api/channels/:id leaves in the index: no row, a tombstone (syncOwnership) */
  const removeChannel = async (id: string) => syncOwnership(db as unknown as SearchDb, 'channel', id, null, clock);
  // Stand-ins for the initiate handlers: each records the video it would create
  app.post('/api/videos/upload/initiate', (c) => {
    if (opts.initiateAnswer) {
      const answer = opts.initiateAnswer();
      return c.json(answer.body as object, answer.status as 200);
    }
    created.push(`video-${created.length + 1}`);
    return c.json({ success: true, result: { videoId: `video-${created.length}` } });
  });
  app.post('/api/videos/upload/batch/initiate', async (c) => {
    const { videos } = (await c.req.json()) as { videos: unknown[] };
    const allowance = c.get('uploadAllowance' as never) as { allowed: number; retryAfter: number } | undefined;
    const started = allowance ? videos.slice(0, allowance.allowed) : videos;
    for (const _ of started) created.push(`video-${created.length + 1}`);
    return c.json({
      success: true,
      result: started.map((_, i) => ({ videoId: `b-${i}` })),
      ...(started.length < videos.length ? { deferred: { count: videos.length - started.length, retryAfter: allowance?.retryAfter } } : {}),
    });
  });
  app.post('/api/videos/upload/complete', (c) => c.json({ success: true }));
  app.route('/api/videos/tus', createTusRouter());

  const channelRecords = new Map<string, unknown>();
  const uploaders = new Map<string, string>();
  const fullEnv = {
    UPLOAD_RATE_LIMIT: 'on',
    // The videos the uploads are for (the proxy reads them on every step)
    videos: { get: async (id: string) => (id.startsWith('vid-') ? { json: async () => ({ id, userId: uploaders.get(id), channelId: null, uploadStatus: 'uploading' }) } : null) },
    channels: { get: async (id: string) => (channelRecords.has(id) ? { json: async () => channelRecords.get(id) } : null) },
    ...opts.env,
    SEARCH_DB: db,
    TUS_SESSIONS: tusKv,
    'bunny-stream-key': 'test-key',
    bunny_stream_library_id: '123',
  };
  const request = (user: string, path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { 'x-test-user': user, ...(init.headers as Record<string, string>) } }, fullEnv);
  const json = { 'content-type': 'application/json' };
  const initiate = (user: string, headers: Record<string, string> = {}) =>
    request(user, '/api/videos/upload/initiate', { method: 'POST', body: '{}', headers: { ...json, ...headers } });
  const batch = (user: string, count: number, headers: Record<string, string> = {}) =>
    request(user, '/api/videos/upload/batch/initiate', {
      method: 'POST',
      body: JSON.stringify({ videos: Array.from({ length: count }, (_, i) => ({ title: `v${i}` })) }),
      headers: { ...json, ...headers },
    });
  const chunk = (user: string, uploadId: string, offset: number) =>
    request(user, `/api/videos/tus/${uploadId}`, {
      method: 'PATCH',
      body: new Uint8Array(16),
      headers: { 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset), 'tus-resumable': '1.0.0' },
    });
  const startUpload = (user: string, uploadId: string, fileSize = 2048 * MB) =>
    uploaders.set(`vid-${uploadId}`, user) && tusKv.put(
      `tus:upload:${uploadId}`,
      JSON.stringify({ uploadId, userId: user, videoId: `vid-${uploadId}`, fileSize, uploadOffset: 0, bunnyUploadUrl: `https://video.bunnycdn.com/tusupload/${uploadId}` }),
    );
  const tusCreate = (user: string, headers: Record<string, string> = {}) =>
    request(user, '/api/videos/tus', { method: 'POST', headers: { 'tus-resumable': '1.0.0', 'upload-length': '10', ...headers } });
  const complete = (user: string) => request(user, '/api/videos/upload/complete', { method: 'POST', body: '{}', headers: json });
  const createChannel = (user: string, headers: Record<string, string> = {}) =>
    request(user, '/api/channels', { method: 'POST', body: '{"name":"x"}', headers: { ...json, ...headers } });
  const hour = (user: string) =>
    Number(
      (db.db.prepare("SELECT count FROM upload_rate_windows WHERE user_id = ? AND operation = ? AND period = 'hour'").get(user, UPLOAD_SESSION_OPERATION) as
        | { count: number }
        | undefined)?.count ?? 0,
    );
  /** What initiate leaves in TUS_SESSIONS: the uploader and the channel the upload is for */
  const issueSession = (sessionId: string, userId: string, channelId: string, extra: Record<string, unknown> = {}) =>
    tusKv.put(`tus:session:${sessionId}`, JSON.stringify({ videoId: `vid-${sessionId}`, userId, channelId, tusEndpoint: 'https://video.bunnycdn.com/tusupload', tusHeaders: {}, ...extra }));
  const continueHour = (user: string) =>
    Number(
      (db.db.prepare("SELECT count FROM upload_rate_windows WHERE user_id = ? AND operation = 'video_upload_continue' AND period = 'hour'").get(user) as
        | { count: number }
        | undefined)?.count ?? 0,
    );
  return { db, d1, request, initiate, batch, chunk, startUpload, tusCreate, complete, createChannel, created, hour, continueHour, channelsCreated, indexChannel, deleteChannel, removeChannel, channelRecords, issueSession };
}

describe('creator tiers: who may upload', () => {
  let bunnyPatches = 0;
  beforeEach(() => {
    clock = START;
    Date.now = () => clock;
    bunnyPatches = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).startsWith('https://video.bunnycdn.com/tusupload/') && init?.method === 'PATCH') {
        bunnyPatches++;
        const offset = Number((init.headers as Record<string, string>)['Upload-Offset'] ?? 0) + (init.body as Uint8Array).length;
        return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset) } });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  });

  it('a user with no tier cannot initiate, batch, TUS-create or complete: 403 uploads_by_invitation, nothing created or counted', async () => {
    const h = await harness();
    for (const res of [await h.initiate('nobody'), await h.batch('nobody', 3), await h.tusCreate('nobody'), await h.complete('nobody'),
      await h.request('nobody', '/api/videos/upload', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })]) {
      assert.equal(res.status, 403);
      const body = (await res.json()) as { code: string; error: string };
      assert.equal(body.code, CREATOR_ERROR_CODES.uploadsByInvitation);
      assert.equal(body.error, UPLOADS_BY_INVITATION_MESSAGE);
    }
    assert.equal(h.created.length, 0);
    assert.equal(h.db.count('upload_rate_windows'), 0);
    // The tier gate applies even where limits are not counted (development, "off")
    const dev = await harness({ env: { UPLOAD_RATE_LIMIT: 'off' } });
    assert.equal((await dev.initiate('nobody')).status, 403);
    assert.equal((await dev.initiate('alice')).status, 200);
  });

  it('a user with no tier creating a live stream gets 404 feature_off (live is hidden), nothing counted', async () => {
    const h = await harness();
    const res = await h.request('nobody', '/api/live-streams', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { success: false, code: 'feature_off', feature: 'live' });
    assert.equal(h.db.count('upload_rate_windows'), 0);
    assert.equal((await h.request('alice', '/api/live-streams', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 200);
  });

  it('assigning a tier lets the user upload at once; moving them to Free blocks the next request (no re-sign-in)', async () => {
    const h = await harness();
    await recordCreatorTermsAcceptance(h.d1, 'carol');
    assert.equal((await h.initiate('carol')).status, 403);
    await assignTier(h.d1, 'carol', 'creator', 'admin-1');
    assert.equal((await h.initiate('carol')).status, 200);
    await assignTier(h.d1, 'carol', 'member', 'admin-1');
    assert.equal((await h.initiate('carol')).status, 403);
    assert.equal((await h.tusCreate('carol')).status, 403, 'an upload in progress cannot start its TUS upload after revocation');
  });

  it('counts an upload of many chunks once', async () => {
    const h = await harness();
    assert.equal((await h.initiate('alice')).status, 200);
    await h.startUpload('alice', 'up-1');
    const chunks = SMALL.perHour + 5;
    for (let i = 0; i < chunks; i++) assert.equal((await h.chunk('alice', 'up-1', i * 5 * MB)).status, 204, `chunk ${i}`);
    assert.equal(bunnyPatches, chunks);
    const next = await h.initiate('alice');
    assert.equal(next.status, 200);
    assert.equal(next.headers.get('X-RateLimit-Remaining-Hour'), String(SMALL.perHour - 2));
  });

  it('past the tier\'s hourly limit: a friendly 429 upload_limit with retryAfter, a warning record for the admin, no video', async () => {
    const h = await harness();
    for (let i = 0; i < SMALL.perHour; i++) assert.equal((await h.initiate('alice')).status, 200);
    const refused = await h.initiate('alice');
    assert.equal(refused.status, 429);
    const body = (await refused.json()) as { code: string; error: string; retryAfter: number; retryAt: string; limitExceeded: string; limit: number };
    assert.equal(body.code, CREATOR_ERROR_CODES.uploadLimit);
    assert.doesNotMatch(body.error, /Rate limit exceeded/);
    assert.equal(body.limitExceeded, 'hour');
    assert.equal(body.limit, SMALL.perHour);
    assert.equal(body.retryAfter, 3600 - 5, 'until the hour ends');
    assert.equal(Number(refused.headers.get('Retry-After')), body.retryAfter);
    assert.equal(new Date(body.retryAt).getTime(), clock + body.retryAfter * 1000);
    assert.equal(h.created.length, SMALL.perHour);
    const hits = h.db.db.prepare('SELECT user_id, period, tier_id FROM upload_limit_hits').all() as Array<Record<string, string>>;
    assert.deepEqual(hits.map((r) => ({ ...r })), [{ user_id: 'alice', period: 'hour', tier_id: 'small' }]);
    assert.equal((await h.initiate('bob')).status, 200, 'per user');
  });

  it('retries never count: an initiate that reuses an unfinished upload (reused: true) is refunded', async () => {
    let reused = false;
    const h = await harness({ initiateAnswer: () => ({ status: 200, body: { success: true, result: { videoId: 'same', reused } } }) });
    assert.equal((await h.initiate('alice')).status, 200);
    assert.equal(h.hour('alice'), 1);
    reused = true;
    for (let i = 0; i < SMALL.perHour * 3; i++) assert.equal((await h.initiate('alice')).status, 200, `retry ${i}`);
    assert.equal(h.hour('alice'), 1, 'only the first initiate counted');
  });

  it('a failed initiate gives its sessions back', async () => {
    const h = await harness({ initiateAnswer: () => ({ status: 500, body: { success: false, error: 'Bunny down' } }) });
    for (let i = 0; i < SMALL.perHour + 5; i++) assert.equal((await h.initiate('alice')).status, 500);
    assert.equal(h.hour('alice'), 0);
  });

  it('an upload flagged failed or abandoned gives its session back to the tier holder', async () => {
    const h = await harness();
    for (let i = 0; i < SMALL.perHour; i++) await h.initiate('alice');
    assert.equal((await h.initiate('alice')).status, 429);
    await refundUploadSession(h.d1, 'alice', new Date(clock - 1000).toISOString());
    assert.equal(h.hour('alice'), SMALL.perHour - 1);
    assert.equal((await h.initiate('alice')).status, 200);
    // An upload started in an earlier hour refunds nothing in this one
    await refundUploadSession(h.d1, 'alice', new Date(clock - 2 * 3600_000).toISOString());
    assert.equal(h.hour('alice'), SMALL.perHour);
  });

  it('countReused finds reused entries in single and batch answers', () => {
    assert.equal(countReused({ success: true, result: { videoId: 'a', reused: true } }), 1);
    assert.equal(countReused({ success: true, result: [{ reused: true }, { reused: false }, { reused: true }] }), 2);
    assert.equal(countReused({ success: true, result: { videoId: 'a' } }), 0);
    assert.equal(countReused(null), 0);
  });

  it('a batch that would cross the limit starts as many as fit and defers the rest, with when', async () => {
    const h = await harness();
    for (let i = 0; i < SMALL.perHour - 4; i++) await h.initiate('alice');
    const res = await h.batch('alice', 11);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result: unknown[]; deferred: { count: number; retryAfter: number } };
    assert.equal(body.result.length, 4);
    assert.equal(body.deferred.count, 7);
    assert.equal(body.deferred.retryAfter, 3600 - 5);
    assert.equal(h.hour('alice'), SMALL.perHour);
    // Full now: the next batch is refused whole, with the friendly answer
    const full = await h.batch('alice', 3);
    assert.equal(full.status, 429);
    assert.equal(((await full.json()) as { code: string }).code, CREATOR_ERROR_CODES.uploadLimit);
  });

  it('a batch that fits starts whole and counts once per video', async () => {
    const h = await harness();
    const res = await h.batch('alice', MAX_BATCH_SIZE);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { deferred?: unknown }).deferred, undefined);
    assert.equal(res.headers.get('X-RateLimit-Remaining-Hour'), String(SMALL.perHour - MAX_BATCH_SIZE));
  });

  it("the tier's upload limits (#1429): too big, too long or too many files is a 413 upload_too_large, nothing counted", async () => {
    const h = await harness();
    await saveTier(h.d1, 'small', { ...SMALL, maxFileMb: 100, maxDurationMinutes: 10, maxBatchFiles: 3 }, 'test');
    const post = (path: string, body: unknown) =>
      h.request('alice', path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    const big = await post('/api/videos/upload/initiate', { fileSize: 101 * MB });
    assert.equal(big.status, 413);
    const bigBody = (await big.json()) as { code: string; problem: string; index: number; limits: { maxFileBytes: number } };
    assert.deepEqual([bigBody.code, bigBody.problem, bigBody.index, bigBody.limits.maxFileBytes], [CREATOR_ERROR_CODES.uploadTooLarge, 'file_too_large', 0, 100 * MB]);
    const long = await post('/api/videos/upload/batch/initiate', { videos: [{ fileSize: MB, durationSeconds: 60 }, { fileSize: MB, durationSeconds: 601 }] });
    assert.equal(long.status, 413);
    assert.deepEqual(((await long.json()) as { problem: string; index: number }).index, 1);
    const many = await h.batch('alice', 4);
    assert.equal(many.status, 413);
    assert.equal(((await many.json()) as { problem: string }).problem, 'too_many_files');
    const tus = await h.tusCreate('alice', { 'upload-length': String(101 * MB) });
    assert.equal(tus.status, 413);
    assert.equal(h.hour('alice'), 0);
    assert.equal(h.created.length, 0);
    // Within the limits (or no length reported) it starts as before
    assert.equal((await post('/api/videos/upload/initiate', { fileSize: 100 * MB, durationSeconds: 600 })).status, 200);
    assert.equal((await h.batch('alice', 3)).status, 200);
  });

  it('a tier without upload limits keeps the old behaviour: any size and length, 15 files a batch', async () => {
    const h = await harness();
    const post = (body: unknown) =>
      h.request('alice', '/api/videos/upload/initiate', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    assert.equal((await post({ fileSize: 200_000 * MB, durationSeconds: 86_400 })).status, 200);
    assert.equal((await h.batch('alice', MAX_BATCH_SIZE)).status, 200);
    const tier = await readTier(h.d1, 'small');
    assert.deepEqual([tier?.maxFileMb, tier?.maxDurationMinutes, tier?.maxBatchFiles], [null, null, 15]);
  });

  it('the shipped Creator tier allows 300 an hour, 2,000 a day, 20 at once', async () => {
    const h = await harness({ tiers: { dana: 'creator' } });
    const res = await h.batch('dana', 15);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-RateLimit-Remaining-Hour'), String(300 - 15));
    assert.equal(res.headers.get('X-RateLimit-Remaining-Day'), String(2000 - 15));
    assert.deepEqual(sessionLimitsOf((await readTier(h.d1, 'creator'))!), { perMinute: 300, perHour: 300, perDay: 2000, maxConcurrent: 20 });
  });

  it('super admins are unlimited without a tier: a batch of 15 after 1,000 uploads in the hour still passes', async () => {
    const h = await harness();
    const owner = 'usr_owner';
    await recordCreatorTermsAcceptance(h.d1, owner);
    const superAdmin = { 'x-test-roles': 'Super Admin' };
    for (let i = 0; i < 1000; i++) assert.equal((await h.initiate(owner, superAdmin)).status, 200, `upload ${i + 1}`);
    // Even counters far past every limit do not apply to them
    const now = Math.floor(clock / 1000);
    for (const [period, len] of [['minute', 60], ['hour', 3600], ['day', 86400]] as const) {
      h.db.db
        .prepare('INSERT OR REPLACE INTO upload_rate_windows (user_id, operation, period, window_start, count) VALUES (?, ?, ?, ?, ?)')
        .run(owner, UPLOAD_SESSION_OPERATION, period, now - (now % len), 1000);
    }
    const res = await h.batch(owner, 15, superAdmin);
    assert.equal(res.status, 200);
    assert.equal(h.created.length, 1015);
    const parallel = await Promise.all(Array.from({ length: 40 }, () => h.initiate(owner, superAdmin)));
    assert.deepEqual([...new Set(parallel.map((r) => r.status))], [200], 'no concurrency limit');
    for (let i = 0; i < 100; i++) assert.notEqual((await h.tusCreate(owner, superAdmin)).status, 429);
    assert.equal(h.db.count('upload_rate_leases'), 0);
  });

  it('the Unlimited tier lifts every limit; plain admins without a tier are blocked like anyone', async () => {
    const h = await harness({ tiers: { erin: 'unlimited' } });
    for (let i = 0; i < 200; i++) assert.equal((await h.initiate('erin')).status, 200);
    assert.equal(h.hour('erin'), 0, 'nothing counted');
    assert.equal((await h.initiate('admin-user', { 'x-test-roles': 'Admin' })).status, 403);
  });

  it('managers and editors upload to a tiered owner\'s channel under the owner\'s tier and limits', async () => {
    const h = await harness({ tiers: { owner: 'small' }, channels: { 'ch-1': 'owner' } });
    await recordCreatorTermsAcceptance(h.d1, 'member');
    // The member has no tier of their own
    assert.equal((await h.initiate('member')).status, 403);
    assert.equal((await h.initiate('member', { channelId: 'ch-1' })).status, 200);
    assert.equal(h.hour('owner'), 1, 'counted against the owner');
    assert.equal(h.hour('member'), 0);
    // An untiered owner's channel gives members nothing
    const untiered = await harness({ tiers: {}, channels: { 'ch-2': 'someone' } });
    assert.equal((await untiered.initiate('member', { channelId: 'ch-2' })).status, 403);
  });

  it('an editor without a tier starts the TUS upload of a channel upload under the owner\'s tier (#759)', async () => {
    const h = await harness({ tiers: { owner: 'small' } });
    h.channelRecords.set('ch-1', { id: 'ch-1', userId: 'owner', members: [{ userId: 'editor', role: 'editor' }] });
    await h.issueSession('sess-1', 'editor', 'ch-1');
    const meta = (id: string) => ({ 'upload-metadata': `tusSessionId ${btoa(id)}` });
    // tus-js-client sends no channelId header: the session names the channel
    assert.notEqual((await h.tusCreate('editor', meta('sess-1'))).status, 403);
    assert.equal(h.continueHour('owner'), 1, 'counted against the owner');
    assert.equal(h.continueHour('editor'), 0);
    // Someone else's session does not borrow the owner's tier
    assert.equal((await h.tusCreate('mallory-untiered', meta('sess-1'))).status, 403);
    // A removed member, and an upload to their own (untiered) channel, get nothing
    h.channelRecords.set('ch-1', { id: 'ch-1', userId: 'owner', members: [] });
    assert.equal((await h.tusCreate('editor', meta('sess-1'))).status, 403);
    await h.issueSession('sess-2', 'editor', 'editor');
    assert.equal((await h.tusCreate('editor', meta('sess-2'))).status, 403);
  });

  it('an admin import session (wiki TOOLS-ADMIN TA-5) starts its TUS upload without a tier, uncounted, for its own admin only', async () => {
    const h = await harness({ tiers: { owner: 'small' } });
    h.channelRecords.set('ch-1', { id: 'ch-1', userId: 'owner', members: [] });
    await h.issueSession('imp-1', 'usr_admin', 'ch-1', { adminImport: true });
    const meta = (id: string) => ({ 'upload-metadata': `tusSessionId ${btoa(id)}` });
    for (let i = 0; i < 30; i++) assert.notEqual((await h.tusCreate('usr_admin', meta('imp-1'))).status, 403);
    assert.equal(h.continueHour('owner'), 0, 'never counted against the channel owner');
    assert.equal(h.continueHour('usr_admin'), 0);
    // Another user holding the session id gets the normal gate (untiered: refused)
    assert.equal((await h.tusCreate('mallory-untiered', meta('imp-1'))).status, 403);
    // A session without the flag is a normal upload: the untiered admin is refused
    await h.issueSession('plain-1', 'usr_admin', 'ch-1');
    assert.equal((await h.tusCreate('usr_admin', meta('plain-1'))).status, 403);
    // The initiate paths are never exempt: an untiered admin still cannot initiate there
    assert.equal((await h.initiate('usr_admin', { channelId: 'ch-1' })).status, 403);
  });

  it('a TUS create repeating an Upload-Metadata key never borrows a channel owner\'s tier', async () => {
    const h = await harness({ tiers: { owner: 'small', alice: 'small' } });
    h.channelRecords.set('ch-1', { id: 'ch-1', userId: 'owner', members: [{ userId: 'editor', role: 'editor' }] });
    await h.issueSession('sess-1', 'editor', 'ch-1');
    await h.issueSession('sess-own', 'editor', 'editor');
    // The owner's channel session first, the editor's own (untiered) upload second
    const twice = { 'upload-metadata': `tusSessionId ${btoa('sess-1')},tusSessionId ${btoa('sess-own')}` };
    assert.equal((await h.tusCreate('editor', twice)).status, 403, 'the gate reads no session: the editor\'s own (missing) tier');
    assert.equal(h.continueHour('owner'), 0);
    // A tiered caller gets past the gate; the proxy refuses the header
    assert.equal((await h.tusCreate('alice', { 'upload-metadata': `tusSessionId ${btoa('a')},tusSessionId ${btoa('b')}` })).status, 400);
  });

  it('a D1 failure on the tier lookup refuses (503), never lets the upload through', async () => {
    const broken = { prepare: () => { throw new Error('D1 unavailable'); }, batch: async () => { throw new Error('D1 unavailable'); } };
    const app = new Hono();
    app.use('*', async (c, next) => (c.set('userId' as never, 'alice' as never), next()));
    let handled = 0;
    app.use('/api/videos/upload/initiate', uploadSessionLimitMiddleware());
    app.post('/api/videos/upload/initiate', (c) => (handled++, c.json({ ok: true })));
    const res = await app.request('/api/videos/upload/initiate', { method: 'POST' }, { UPLOAD_RATE_LIMIT: 'on', SEARCH_DB: broken });
    assert.equal(res.status, 503);
    assert.equal(handled, 0);
  });

  it('does not gate or count GET or OPTIONS', async () => {
    const h = await harness();
    await h.request('nobody', '/api/videos/upload/initiate', { method: 'OPTIONS' });
    assert.notEqual((await h.request('nobody', '/api/videos/upload', { method: 'GET' })).status, 403);
    assert.equal(h.db.count('upload_rate_windows'), 0);
  });

  it('TUS create and complete have their own looser bucket, without touching the session quota', async () => {
    const h = await harness();
    const { perMinute } = continueLimitsOf({ ...SMALL, id: 'small', unlimited: false, updatedAt: null, updatedBy: null });
    const statuses: number[] = [];
    for (let i = 0; i < perMinute + 1; i++) statuses.push((await h.tusCreate('alice')).status);
    assert.deepEqual(statuses.slice(0, perMinute), Array(perMinute).fill(400), 'no metadata: the proxy answers 400, still counted');
    assert.equal(statuses[perMinute], 429);
    const next = await h.initiate('alice');
    assert.equal(next.headers.get('X-RateLimit-Remaining-Hour'), String(SMALL.perHour - 1));
  });

  it('rejects a chunk for an unknown upload id or for another user\'s upload, without forwarding it', async () => {
    const h = await harness();
    await h.startUpload('alice', 'up-alice');
    assert.equal((await h.chunk('mallory', 'does-not-exist', 0)).status, 404);
    assert.equal((await h.chunk('mallory', 'up-alice', 0)).status, 403);
    assert.equal(bunnyPatches, 0);
    assert.equal((await h.request('mallory', '/api/videos/tus/up-alice', { method: 'HEAD' })).status, 403);
  });

  it('50 parallel initiations: only the tier\'s maxConcurrent get in at once', async () => {
    const h = await harness();
    const responses = await Promise.all(Array.from({ length: 50 }, () => h.initiate('alice')));
    assert.equal(responses.filter((r) => r.status === 200).length, SMALL_LIMITS.maxConcurrent);
    assert.equal(h.created.length, SMALL_LIMITS.maxConcurrent);
    assert.equal(h.db.count('upload_rate_leases'), 0);
  });

  it('counts limits in production, stage and QA; not where the env opts out', () => {
    assert.equal(uploadLimitsEnforced({ ENVIRONMENT: 'production' }), true);
    assert.equal(uploadLimitsEnforced({ ENVIRONMENT: 'stage' }), true);
    assert.equal(uploadLimitsEnforced({ UPLOAD_RATE_LIMIT: 'on', ENVIRONMENT: 'qa' }), true);
    assert.equal(uploadLimitsEnforced({ ENVIRONMENT: 'preview' }), false);
    assert.equal(uploadLimitsEnforced({}), false);
    assert.equal(uploadLimitsEnforced({ UPLOAD_RATE_LIMIT: 'off', ENVIRONMENT: 'production' }), false);
  });

  it('index.ts gates every session route, TUS create and complete, never chunks or resume', () => {
    const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.match(index, /for \(const path of UPLOAD_SESSION_PATHS\) app\.use\(path, uploadSessionLimit\)/);
    assert.match(index, /for \(const path of UPLOAD_CONTINUE_PATHS\) app\.use\(path, uploadContinueLimit\)/);
    assert.match(index, /app\.use\('\/api\/channels', channelCreateGate\)/);
    assert.ok(!(UPLOAD_CONTINUE_PATHS as readonly string[]).some((p) => p.includes('*')), 'chunks (/tus/*) are never gated per request');
    assert.ok(!(UPLOAD_SESSION_PATHS as readonly string[]).some((p) => p.includes('resume')));
  });
});

describe('creator tiers: channels, access and admin', () => {
  beforeEach(() => {
    clock = START;
    Date.now = () => clock;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  it('logs the redacted cause of a failed tier lookup and returns a retryable 503', async (t) => {
    const email = 'private@example.test';
    const token = 'sensitive-test-token';
    const cause = new Error(`database timed out for ${email} (Bearer ${token})`);
    const error = new Error('D1_ERROR', { cause });
    const db = {
      prepare: () => ({ bind: () => ({ first: async () => { throw error; } }) }),
    };
    const warn = t.mock.method(console, 'warn', () => {});
    const app = new Hono<{ Variables: { userId: string } }>();
    app.use('*', async (c, next) => {
      c.set('userId', email);
      await next();
    });
    app.post('/api/channels', channelCreateGate, (c) => c.json({ success: true }));

    const response = await app.request('/api/channels', { method: 'POST' }, { SEARCH_DB: db });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Retry-After'), '30');
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'creator_access_unavailable',
      error: 'This is briefly unavailable; try again shortly',
      retryAfter: 30,
    });
    assert.equal(warn.mock.callCount(), 1);
    const [entry] = warn.mock.calls[0].arguments as unknown as [{
      level: string;
      operation: string;
      error: { message: string; cause: { name: string; message: string } };
    }];
    assert.equal(entry.level, 'warn');
    assert.equal(entry.operation, 'channel_create_gate');
    assert.equal(entry.error.message, 'D1_ERROR');
    assert.equal(entry.error.cause.name, 'Error');
    assert.match(entry.error.cause.message, /database timed out/);
    const logged = JSON.stringify(entry);
    assert.ok(!logged.includes(email));
    assert.ok(!logged.includes(token));
  });

  it('no tier: channel create answers 403 uploads_by_invitation; a tier allows up to its channel limit', async () => {
    const h = await harness();
    const none = await h.createChannel('nobody');
    assert.equal(none.status, 403);
    assert.equal(((await none.json()) as { code: string }).code, CREATOR_ERROR_CODES.uploadsByInvitation);
    assert.equal((await h.createChannel('alice')).status, 200);
    assert.equal((await h.createChannel('alice')).status, 200);
    const third = await h.createChannel('alice');
    assert.equal(third.status, 403);
    const body = (await third.json()) as { code: string; maxChannels: number; channelsOwned: number };
    assert.deepEqual([body.code, body.maxChannels, body.channelsOwned], [CREATOR_ERROR_CODES.channelLimit, SMALL.maxChannels, 2]);
    // Unlimited and super admins have no channel limit
    await assignTier(h.d1, 'alice', 'unlimited', 'admin');
    assert.equal((await h.createChannel('alice')).status, 200);
    await recordCreatorTermsAcceptance(h.d1, 'owner');
    for (let i = 0; i < 5; i++) assert.equal((await h.createChannel('owner', { 'x-test-roles': 'Super Admin' })).status, 200);
  });

  it('channel limit holds for parallel creates and before the ownership index catches up', async () => {
    const h = await harness({ indexChannels: false });
    const answers = await Promise.all(Array.from({ length: 6 }, () => h.createChannel('alice')));
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 403, 403, 403, 403], 'only the tier\'s 2 slots are taken');
    // Sequential, index still behind: still full
    assert.equal((await h.createChannel('alice')).status, 403);
    // Indexed: counted once (the reservation stops counting), still full
    for (const id of h.channelsCreated) h.indexChannel(id, 'alice');
    const full = await h.createChannel('alice');
    assert.equal(full.status, 403);
    assert.equal(((await full.json()) as { channelsOwned: number }).channelsOwned, 2);
    // A deleted channel frees its slot
    h.deleteChannel(h.channelsCreated[0]);
    assert.equal((await h.createChannel('alice')).status, 200);
  });

  it('a channel deleted the day it was created frees its slot at once (its reservation does not count again)', async () => {
    const h = await harness();
    assert.equal((await h.createChannel('alice')).status, 200);
    assert.equal((await h.createChannel('alice')).status, 200);
    assert.equal((await h.createChannel('alice')).status, 403);
    // The delete removes the index row and leaves a tombstone; the settled reservation is still within its 24 h
    await h.removeChannel(h.channelsCreated[0]);
    assert.equal((await creatorAccess(h.d1, 'alice', [])).channelsOwned, 1);
    assert.equal((await h.createChannel('alice')).status, 200);
    assert.equal((await h.createChannel('alice')).status, 403);
  });

  it('a failed channel create gives its slot back', async () => {
    const h = await harness({ indexChannels: false });
    for (let i = 0; i < 3; i++) assert.equal((await h.createChannel('alice', { 'x-test-fail': '1' })).status, 500);
    assert.equal((await h.createChannel('alice')).status, 200);
    assert.equal((await h.createChannel('alice')).status, 200);
    assert.equal((await h.createChannel('alice')).status, 403);
  });

  it('direct video create (POST /api/videos) and live stream create need a tier and count as sessions', async () => {
    const h = await harness();
    for (const path of ['/api/videos', '/api/live-streams']) {
      const res = await h.request('nobody', path, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      // Live is hidden without a tier (404 feature_off); a direct video create says uploads are off
      const live = path === '/api/live-streams';
      assert.equal(res.status, live ? 404 : 403, path);
      assert.equal(((await res.json()) as { code: string }).code, live ? 'feature_off' : CREATOR_ERROR_CODES.uploadsByInvitation);
      assert.equal((await h.request('alice', path, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 200, path);
    }
    assert.equal(h.hour('alice'), 2);
    // Listing videos is not gated
    assert.equal((await h.request('nobody', '/api/videos')).status, 200);
  });

  it('client-reported failures are refunded up to a daily cap; failures the sweep finds always are', async () => {
    const h = await harness();
    for (let i = 0; i < SMALL.perHour; i++) await h.initiate('alice');
    const started = new Date(clock - 1000).toISOString();
    let refunded = 0;
    for (let i = 0; i < CLIENT_REFUNDS_PER_DAY + 5; i++) {
      if (await refundUploadSession(h.d1, 'alice', started, { source: 'client', nowMs: clock })) refunded++;
    }
    assert.equal(refunded, CLIENT_REFUNDS_PER_DAY);
    assert.equal(await refundUploadSession(h.d1, 'alice', started, { source: 'sweep', nowMs: clock }), true);
    // The next day the client allowance starts over
    assert.equal(await refundUploadSession(h.d1, 'alice', started, { source: 'client', nowMs: clock + 86_400_000 }), true);
  });

  it('GET /api/me/creator says what the user may do', async () => {
    const h = await harness();
    const none = await creatorAccess(h.d1, 'nobody', []);
    // No assignment: the default Member tier, which allows neither (wiki AUN-TIER-REQUESTS)
    assert.deepEqual([none.canUpload, none.canCreateChannel, none.tier?.id, none.via, none.maxChannels], [false, false, 'member', 'none', 0]);
    await h.initiate('alice');
    const alice = await creatorAccess(h.d1, 'alice', []);
    assert.deepEqual([alice.canUpload, alice.canCreateChannel, alice.tier?.id, alice.maxChannels], [true, true, 'small', SMALL.maxChannels]);
    assert.deepEqual(alice.usage, { hour: 1, day: 1 });
    assert.deepEqual(alice.limits, { perHour: 20, perDay: 50, maxConcurrent: 5 });
    const owner = await creatorAccess(h.d1, 'owner', ['Super Admin']);
    assert.deepEqual([owner.via, owner.tier?.unlimited, owner.limits, owner.maxChannels], ['super_admin', true, null, null]);
  });

  it('a super admin gets a stored Unlimited row on first sight; it counts only while the role is held and is removed once revoked; admin-set tiers are kept', async () => {
    const h = await harness();
    const first = await creatorAccess(h.d1, 'boss', ['Super Admin']);
    assert.deepEqual([first.canUpload, first.via], [true, 'super_admin']);
    const stored = () => h.db.db.prepare("SELECT assigned_by FROM creator_tier_assignments WHERE user_id = 'boss'").get() as { assigned_by: string } | undefined;
    assert.equal(stored()?.assigned_by, 'system:super-admin');
    // Role revoked: nothing left, and the automatic row is gone
    const revoked = await creatorAccess(h.d1, 'boss', []);
    assert.deepEqual([revoked.canUpload, revoked.tier?.id, revoked.via], [false, 'member', 'none']);
    assert.equal(stored(), undefined);
    // An admin-set tier is never overwritten or removed by the role logic
    await assignTier(h.d1, 'boss2', 'creator', 'admin-1');
    await creatorAccess(h.d1, 'boss2', ['super_admin']);
    assert.equal((await creatorAccess(h.d1, 'boss2', [])).tier?.id, 'creator');
  });

  it("lists the channels a member may upload to under the owner's tier, never owned ones without a tier (#759)", async () => {
    const h = await harness({ tiers: { alice: 'small' } });
    const role = (channel: string, user: string, r: string) =>
      h.db.db.prepare('INSERT INTO channel_access (channel_id, user_id, role) VALUES (?, ?, ?)').run(channel, user, r);
    h.indexChannel('ch-alice', 'alice');
    h.indexChannel('ch-bob', 'bob');
    h.indexChannel('ch-alice-2', 'alice');
    h.indexChannel('ch-ed-own', 'ed');
    role('ch-alice', 'ed', 'editor');
    role('ch-bob', 'ed', 'admin');
    role('ch-alice-2', 'ed', 'moderator');
    const ed = await creatorAccess(h.d1, 'ed', []);
    // Alice has a tier, Bob none; a moderator can't upload; ed owns a channel but holds only the default (Free)
    assert.deepEqual([ed.canUpload, ed.tier?.id, ed.tier?.uploads, ed.uploadChannelIds, ed.canCreateChannel], [true, 'member', false, ['ch-alice'], false]);
    // A deleted channel is left out
    h.deleteChannel('ch-alice');
    const later = await creatorAccess(h.d1, 'ed', []);
    assert.deepEqual([later.canUpload, later.uploadChannelIds], [false, []]);
    // The owner's own answer lists no member channels
    assert.deepEqual((await creatorAccess(h.d1, 'alice', [])).uploadChannelIds, []);
  });

  it("each member channel carries its owner's upload limits, for the upload page's checks (#1429)", async () => {
    const h = await harness({ tiers: { alice: 'small', bob: 'creator' } });
    await saveTier(h.d1, 'small', { ...SMALL, maxFileMb: 100, maxDurationMinutes: 10, maxBatchFiles: 3 }, 'test');
    const role = (channel: string, user: string, r: string) =>
      h.db.db.prepare('INSERT INTO channel_access (channel_id, user_id, role) VALUES (?, ?, ?)').run(channel, user, r);
    h.indexChannel('ch-alice', 'alice');
    h.indexChannel('ch-bob', 'bob');
    h.indexChannel('ch-carol', 'carol');
    role('ch-alice', 'ed', 'editor');
    role('ch-bob', 'ed', 'editor');
    role('ch-carol', 'ed', 'editor');
    const ed = await creatorAccess(h.d1, 'ed', []);
    const bobLimits = tierUploadLimits((await readTier(h.d1, 'creator'))!);
    assert.deepEqual(ed.uploadChannelIds, ['ch-alice', 'ch-bob']);
    assert.deepEqual(ed.channelUploadLimits, {
      'ch-alice': { maxFileBytes: 100 * MB, maxDurationSeconds: 600, maxBatchFiles: 3 },
      'ch-bob': bobLimits,
    });
    // ed's own (Free) limits are separate from the channels'; a channel with no uploading tier lists none
    assert.deepEqual(ed.uploadLimits, tierUploadLimits((await readTier(h.d1, 'member'))!));
    assert.equal('ch-carol' in (ed.channelUploadLimits ?? {}), false);
    // The owner's plan changes: the next answer follows it
    await saveTier(h.d1, 'small', { ...SMALL, maxFileMb: 150 }, 'test');
    assert.equal((await creatorAccess(h.d1, 'ed', [])).channelUploadLimits?.['ch-alice']?.maxFileBytes, 150 * MB);
  });

  it('roles unknown (null or undefined) never drop or overwrite the automatic super admin row; known roles still reconcile', async () => {
    const h = await harness();
    await creatorAccess(h.d1, 'boss', ['Super Admin']);
    const stored = () => h.db.db.prepare("SELECT tier_id, assigned_by FROM creator_tier_assignments WHERE user_id = 'boss'").get() as { tier_id: string; assigned_by: string } | undefined;
    for (const roles of [null, undefined]) {
      const out = await resolveCreator(h.d1, { userId: 'boss', roles });
      assert.deepEqual([out.subjectId, out.via, out.tier?.unlimited], ['boss', 'super_admin', true]);
      assert.deepEqual({ ...stored() }, { tier_id: 'unlimited', assigned_by: 'system:super-admin' });
    }
    // A caller's own roles (known, without Super Admin) still remove it, as before
    await resolveCreator(h.d1, { userId: 'boss', roles: [] });
    assert.equal(stored(), undefined);
  });

  it("an automatic super admin row never grants on someone else's channel", async () => {
    const h = await harness();
    await creatorAccess(h.d1, 'boss', ['Super Admin']);
    const manager = await resolveCreator(h.d1, { userId: 'helper', roles: [], channelOwnerId: 'boss' });
    assert.deepEqual([manager.tier?.id, manager.tier?.uploads, manager.via], ['member', false, 'none']);
    // and a manager acting there doesn't remove the owner's row
    assert.ok(h.db.db.prepare("SELECT 1 FROM creator_tier_assignments WHERE user_id = 'boss'").get());
  });

  it('tier definitions fall back to the shipped defaults, validate, and cannot be deleted while held', async () => {
    const h = await harness();
    h.db.db.exec("DELETE FROM creator_tiers WHERE id IN ('member', 'creator', 'unlimited')");
    const fallback = await readTiers(h.d1);
    assert.equal(fallback.find((t) => t.id === 'creator')?.perHour, DEFAULT_CREATOR_TIER.perHour);
    assert.equal(fallback.find((t) => t.id === 'unlimited')?.unlimited, true);
    assert.equal(fallback.find((t) => t.id === 'member')?.uploads, false, 'Free falls back to no uploads, never to more');
    // D1 down: still the defaults
    const down = await readTiers({ prepare: () => { throw new Error('down'); } } as unknown as D1Database);
    assert.deepEqual(down.map((t) => t.id).sort(), ['creator', 'member', 'unlimited']);

    await saveTier(h.d1, 'creator', { perHour: 500 }, 'admin-1');
    assert.equal((await readTier(h.d1, 'creator'))?.perHour, 500);
    assert.equal((await readTier(h.d1, 'creator'))?.perDay, DEFAULT_CREATOR_TIER.perDay, 'unchanged fields keep their value');
    assert.throws(() => validateTier('x1', { name: 'X', perHour: 0, perDay: 1, maxConcurrent: 1 }), /perHour/);
    assert.throws(() => validateTier('x1', { name: 'X', perHour: 10, perDay: 5, maxConcurrent: 1 }), /perDay/);
    assert.equal(validateTier('unlimited', { name: 'U', unlimited: false }).unlimited, true, 'Unlimited stays unlimited');
    await assert.rejects(deleteTier(h.d1, 'small'), /users are on this tier; move them first/);
    await assert.rejects(deleteTier(h.d1, 'creator'), /cannot be deleted/);
    await assert.rejects(deleteTier(h.d1, 'member'), /cannot be deleted/);
    assert.equal(validateTier('member', { name: 'M', unlimited: true, perHour: 1, perDay: 1, maxConcurrent: 1 }).unlimited, true, 'Free (the minimum) is fully editable');
    await assert.rejects(assignTier(h.d1, 'zed', 'missing', 'admin'), /tier_not_found/);
  });

  it('records the assignment source so subscriptions can grant tiers later', async () => {
    const h = await harness();
    const { assignment, previous } = await assignTier(h.d1, 'alice', 'creator', 'billing', 'subscription');
    assert.equal(previous?.tierId, 'small');
    assert.equal(assignment?.source, 'subscription');
    const resolved = await resolveCreator(h.d1, { userId: 'alice' });
    assert.equal(resolved.tier?.id, 'creator');
  });

  it('the Creators list shows every videos user, flags users with content but no tier (Needs tier), with usage and limit hits', async () => {
    const h = await harness({ tiers: { alice: 'small' } });
    const add = (kind: string, id: string, owner: string) =>
      h.db.db.prepare('INSERT INTO content_ownership (kind, id, owner_id) VALUES (?, ?, ?)').run(kind, id, owner);
    add('channel', 'ch-migrated', 'usr_migrated');
    add('video', 'v-migrated', 'usr_migrated');
    add('video', 'v-alice', 'alice');
    add('profile', 'usr_viewer', 'usr_viewer');
    for (let i = 0; i < SMALL.perHour + 1; i++) await h.initiate('alice');
    const profiles = { get: async () => null } as unknown as R2Bucket;
    const page = await listCreators({ SEARCH_DB: h.d1, profiles }, {});
    const byId = new Map(page.items.map((r) => [r.userId, r]));
    assert.equal(byId.get('usr_viewer')?.needsTier, false, 'every videos user is listed; a viewer without content does not need a tier');
    assert.equal(byId.get('usr_migrated')?.needsTier, true);
    assert.equal(byId.get('usr_migrated')?.channels, 1);
    assert.equal(byId.get('alice')?.needsTier, false);
    assert.equal(byId.get('alice')?.tierName, 'Small');
    assert.deepEqual(byId.get('alice')?.usage, { hour: SMALL.perHour, day: SMALL.perHour });
    assert.equal(byId.get('alice')?.limitHits7d, 1);
    assert.equal(page.items[0].userId, 'usr_migrated', 'Needs tier first');
    assert.equal(page.needsTier, 1);
    assert.equal(page.limitHits24h, 1);
    assert.equal(page.limitHits7d, 1);
    const needs = await listCreators({ SEARCH_DB: h.d1, profiles }, { filter: 'needs_tier' });
    assert.deepEqual(needs.items.map((r) => r.userId), ['usr_migrated']);
  });

  it('leaves uploads and channel create open when creatorTerms switch is off (default), and enforces when on', async () => {
    // 1. Default (switch off): no enforcement, /api/me/creator omits termsAccepted
    const offH = await harness({ tiers: { alice: 'small' }, acceptTerms: false, creatorTermsOn: false });
    assert.equal((await offH.initiate('alice')).status, 200, 'initiate allowed when creatorTerms switch is off');
    assert.equal((await offH.request('alice', '/api/channels', { method: 'POST', body: '{}' })).status, 200, 'channel create allowed when switch is off');
    assert.equal((await offH.request('alice', '/api/live-streams', { method: 'POST', body: '{}' })).status, 200, 'live create allowed when switch is off');
    const offAccess = await creatorAccess(offH.d1, 'alice', undefined, { SEARCH_DB: offH.d1 });
    assert.equal(offAccess.termsAccepted, undefined, 'termsAccepted omitted when switch is off');

    // 2. Switch on: enforces on session starts & channel create
    const h = await harness({
      tiers: { alice: 'small', bob: 'small' },
      channels: { 'ch-alice': 'alice' },
      acceptTerms: false,
      creatorTermsOn: true,
    });
    const expectTermsRequired = async (res: Response, label: string) => {
      assert.equal(res.status, 403, `${label}: expected 403`);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, CREATOR_ERROR_CODES.termsRequired, `${label}: expected terms_required`);
    };

    await expectTermsRequired(await h.initiate('alice'), 'POST /api/videos/upload/initiate');
    await expectTermsRequired(await h.request('alice', '/api/videos/upload', { method: 'POST', body: '{}' }), 'POST /api/videos/upload');
    await expectTermsRequired(await h.batch('alice', 2), 'POST /api/videos/upload/batch/initiate');
    await expectTermsRequired(await h.request('alice', '/api/videos', { method: 'POST', body: '{}' }), 'POST /api/videos');
    await expectTermsRequired(await h.request('alice', '/api/live-streams', { method: 'POST', body: '{}' }), 'POST /api/live-streams');
    await expectTermsRequired(await h.request('alice', '/api/channels', { method: 'POST', body: '{}' }), 'POST /api/channels');

    // Super admins accept Terms like any other creator when uploading
    await expectTermsRequired(
      await h.request('admin-uploader', '/api/videos/upload/initiate', {
        method: 'POST',
        headers: { 'x-test-roles': 'Super Admin' },
        body: '{}',
      }),
      'super admin upload initiate requires terms',
    );

    // Older accepted version is also refused with 403 terms_required
    await recordCreatorTermsAcceptance(h.d1, 'alice', '2025-01-01');
    await expectTermsRequired(await h.initiate('alice'), 'older version row refused');

    // In-flight uploads (/api/videos/upload/complete & TUS create for an existing session) must not be cut off
    await h.issueSession('sess-in-flight', 'alice', 'ch-alice');
    const completeRes = await h.request('alice', '/api/videos/upload/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tusSessionId: 'sess-in-flight' }),
    });
    assert.equal(completeRes.status, 200, 'in-flight upload complete is allowed for unaccepted user');

    // TUS create for an already-initiated session is exempt from the Terms gate (uploadContinueLimitMiddleware)
    const tusCreate = await h.tusCreate('alice', {
      'upload-metadata': `tusSessionId ${btoa('sess-in-flight')}`,
    });
    assert.notEqual(tusCreate.status, 403, 'TUS create for existing session is not blocked by terms_required');
    assert.equal(h.continueHour('alice'), 2, 'complete + TUS create both counted through uploadContinueLimitMiddleware');

    // Admin-import TUS create bypasses BOTH tier and Terms gates (charlie has NO tier and NO terms)
    await h.issueSession('sess-admin-import', 'charlie', 'ch-alice', { adminImport: true });
    const adminTus = await h.tusCreate('charlie', {
      'upload-metadata': `tusSessionId ${btoa('sess-admin-import')}`,
    });
    assert.notEqual(adminTus.status, 403, 'admin-import TUS create bypasses tier and Terms gates for non-creator staff');
    assert.equal(h.continueHour('charlie'), 0, 'admin-import TUS create is uncounted');
    const nonAdminTus = await h.tusCreate('charlie', {
      'upload-metadata': `tusSessionId ${btoa('sess-in-flight')}`,
    });
    assert.equal(nonAdminTus.status, 403, 'without adminImport flag, charlie is refused');

    // Channel member uploading under owner's tier: uploader (bob) must accept per account; owner (alice) accepting does not accept for bob
    const acceptAlice = await h.request('alice', '/api/me/creator/terms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: CURRENT_CREATOR_TERMS_VERSION }),
    });
    assert.equal(acceptAlice.status, 200);
    await expectTermsRequired(
      await h.request('bob', '/api/videos/upload/initiate', { method: 'POST', headers: { channelId: 'ch-alice' }, body: '{}' }),
      'channel member bob must accept Terms even when owner alice accepted',
    );
    assert.equal(
      (await h.request('bob', '/api/me/creator/terms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: CURRENT_CREATOR_TERMS_VERSION }),
      })).status,
      200,
    );
    assert.equal(
      (await h.request('bob', '/api/videos/upload/initiate', { method: 'POST', headers: { channelId: 'ch-alice' }, body: '{}' })).status,
      200,
    );

    // Accepting Terms unlocks all session creation & channel create paths for alice
    assert.equal((await h.initiate('alice')).status, 200);
    assert.equal((await h.request('alice', '/api/live-streams', { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await h.request('alice', '/api/channels', { method: 'POST', body: '{}' })).status, 200);

    // D1 error when reading creator_terms_acceptances fails closed with 503 during enforcement
    h.db.db.exec('DROP TABLE creator_terms_acceptances');
    const broken = await h.initiate('alice');
    assert.equal(broken.status, 503, 'D1 terms lookup failure fails closed with 503');
  });
});
