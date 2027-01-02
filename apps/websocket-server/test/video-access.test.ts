/** `video:<id>` is open to whoever may open the video (src/lib/video-access.ts), when joining and while listening. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { __setJwksForTests } from '../src/auth.ts';
import { CACHE_MS } from '../src/lib/video-access.ts';
import { WebSocketDurableObject } from '../src/websocket.ts';
import { ISSUER, WEB_CLIENT, makeSigner, type Signer } from './helpers.ts';
import { FakeCtx, FakeSocket, installWorkerGlobals, restoreWorkerGlobals } from './fakes.ts';

let signer: Signer;
before(async () => {
  signer = await makeSigner();
  __setJwksForTests(ISSUER, signer.getKey);
  installWorkerGlobals();
});
after(() => {
  __setJwksForTests(ISSUER, undefined);
  restoreWorkerGlobals();
});

const SCHEMA = readFileSync(new URL('../../api-videos/migrations/search.schema.snapshot.sql', import.meta.url), 'utf8')
  .split('\n').filter((line) => /^CREATE TABLE (content_ownership|channel_access|videos_bans) /.test(line)).join('\n');
const PEOPLE = [undefined, 'ali', 'owner', 'admin', 'editor', 'moderator', 'banned', 'uploader'] as const;
const TEAM = ['owner', 'admin', 'editor'];

type Video = Record<string, unknown>;

/** Videos as their records say, with the index rows they would have. */
function setup(videos: Record<string, Video>) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(SCHEMA);
  sql.exec(`INSERT INTO content_ownership (kind, id, owner_id) VALUES ('channel', 'ch1', 'owner');
    INSERT INTO channel_access (channel_id, user_id, role) VALUES ('ch1', 'admin', 'admin'), ('ch1', 'editor', 'editor'), ('ch1', 'moderator', 'moderator'), ('ch1', 'banned', 'admin');
    INSERT INTO videos_bans (user_id, banned_by, banned_at) VALUES ('banned', 'x', 'x');`);
  const t = { reads: { index: 0, record: 0 }, down: { index: false, record: false }, gate: null as Promise<void> | null, sql };
  const put = (id: string, video: Video) => {
    videos[id] = video;
    sql.prepare(`INSERT OR REPLACE INTO content_ownership (kind, id, owner_id, channel_id, is_public, is_hidden, is_deleted, upload_status, studio_status) VALUES ('video', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, 'uploader', 'ch1', video.isPublic === false ? 0 : 1, video.isHidden ? 1 : 0, video.isDeleted ? 1 : 0, (video.uploadStatus as string) ?? null, (video.studio as string) ?? 'published');
  };
  for (const [id, video] of Object.entries(videos)) if (!video.unindexed) put(id, video);
  const SEARCH_DB = {
    prepare: (text: string) => {
      let args: never[] = [];
      const s = {
        bind: (...v: never[]) => ((args = v), s),
        run: <T>(read: () => T) => { t.reads.index++; if (t.down.index) throw new Error('D1 down'); return read(); },
        first: async () => { await t.gate; return s.run(() => sql.prepare(text).get(...args) ?? null); },
        all: async () => s.run(() => ({ results: sql.prepare(text).all(...args) })),
      };
      return s;
    },
  };
  const VIDEOS = {
    get: async (id: string) => {
      t.reads.record++;
      if (t.down.record) throw new Error('R2 down');
      return videos[id] ? { json: async () => ({ id, userId: 'uploader', channelId: 'ch1', ...videos[id] }) } : null;
    },
  };
  const durable = new WebSocketDurableObject(new FakeCtx() as any, { Issuer: ISSUER, ALLOWED_CLIENT_IDS: WEB_CLIENT, ENVIRONMENT: 'production', SEARCH_DB, VIDEOS } as any) as any;
  const connect = async (user?: string) => {
    await durable.fetch(new Request('https://realtime.test/ws', { headers: { Upgrade: 'websocket' } }));
    const ws = [...durable.sockets.keys()].at(-1) as FakeSocket;
    const send = async (message: unknown) => {
      await durable.webSocketMessage(ws, JSON.stringify(message));
      return ws.last() as any;
    };
    if (user) await send({ type: 'authenticate', token: await signer.sign({ properties: { id: user } }) });
    const join = async (id: string) => (await send({ type: 'subscribe', channel: `video:${id}` }));
    return { ws, send, join, state: () => durable.sockets.get(ws), heard: () => ws.sent.filter((m) => m.type === 'comment_added').length };
  };
  const publish = async (id: string, broadcastId?: string) => (await (await durable.fetch(new Request('http://internal/broadcast', {
    method: 'POST', headers: broadcastId ? { 'X-Broadcast-Id': broadcastId } : {}, body: JSON.stringify({ channel: `video:${id}`, message: { type: 'comment_added', channel: `video:${id}` } }),
  }))).json()) as { delivered: number; held: string[] };
  /** As if CACHE_MS had passed. */
  const later = () => { for (const entry of durable.videoAccess.known.values()) entry.until -= CACHE_MS; };
  return Object.assign(t, { durable, connect, publish, put, later });
}

test('who may join: anyone what is open, the team what is not yet, nobody what is gone', async () => {
  const all = [...PEOPLE];
  const cases: Record<string, { video: Video; who: ReadonlyArray<string | undefined> }> = {
    public: { video: {}, who: all },
    ready: { video: { uploadStatus: 'ready', review: { status: 'approved' } }, who: all },
    unlisted: { video: { isPublic: false, isUnlisted: true }, who: all },
    notIndexed: { video: { unindexed: true }, who: all },
    private: { video: { isPublic: false }, who: TEAM },
    draft: { video: { isPublic: false, isDraft: true, studio: 'drafts' }, who: TEAM },
    scheduled: { video: { scheduledPublishStatus: 'scheduled', studio: 'scheduled' }, who: TEAM },
    premiere: { video: { premiereHold: { streamId: 's' }, studio: 'scheduled' }, who: TEAM },
    processing: { video: { uploadStatus: 'processing', studio: 'processing' }, who: TEAM },
    held: { video: { review: { status: 'in_review' }, studio: 'in_review' }, who: TEAM },
    unlistedHeld: { video: { isPublic: false, isUnlisted: true, review: { status: 'rejected' }, studio: 'not_approved' }, who: TEAM },
    hidden: { video: { isHidden: true }, who: [] },
    deleted: { video: { isDeleted: true }, who: [] },
    noChannel: { video: { isPublic: false, channelId: null }, who: ['uploader'] },
  };
  const t = setup(Object.fromEntries(Object.entries(cases).map(([id, c]) => [id, c.video])));
  for (const user of PEOPLE) {
    for (const [id, { who }] of Object.entries(cases)) {
      const s = await t.connect(user);
      const answer = await s.join(id);
      assert.equal(answer.type === 'subscribed' ? 'yes' : answer.code, who.includes(user) ? 'yes' : 'FORBIDDEN', `${user} ${id}`);
    }
    for (const id of ['missing', 'livestream.x']) assert.equal((await (await t.connect(user)).join(id)).code, 'FORBIDDEN', `${user} ${id}`);
  }
});

test('a private video follows its channel’s owner now', async () => {
  const t = setup({ v: { isPublic: false } });
  t.sql.exec(`UPDATE content_ownership SET owner_id = 'next' WHERE kind = 'channel'`);
  assert.equal((await (await t.connect('owner')).join('v')).code, 'FORBIDDEN');
  assert.equal((await (await t.connect('next')).join('v')).type, 'subscribed');
});

test('a public video costs one indexed read however many join and however much is sent, and never its record', async () => {
  const t = setup({ v: {} });
  const sockets = [];
  for (let i = 0; i < 20; i++) sockets.push(await t.connect());
  await Promise.all(sockets.map((s) => s.join('v')));
  for (let i = 0; i < 20; i++) assert.equal((await t.publish('v')).delivered, 20);
  assert.deepEqual(t.reads, { index: 1, record: 0 });
  t.later();
  await t.publish('v');
  assert.deepEqual(t.reads, { index: 2, record: 0 });
  await t.publish('nobody-listens');
  assert.deepEqual(t.reads, { index: 2, record: 0 });
});

test('a video made private keeps its team; the others hear nothing more', async () => {
  const t = setup({ v: {} });
  const [guest, ali, owner] = [await t.connect(), await t.connect('ali'), await t.connect('owner')];
  for (const s of [guest, ali, owner]) await s.join('v');
  assert.equal((await t.publish('v')).delivered, 3);
  t.put('v', { isPublic: false });
  t.later();
  assert.equal((await t.publish('v')).delivered, 1);
  assert.deepEqual([guest.heard(), ali.heard(), owner.heard()], [1, 1, 2]);
  assert.deepEqual([guest, ali].map((s) => s.ws.closed), [undefined, undefined]);
  // Removed: nobody, and this shard no longer holds the channel
  t.put('v', { isPublic: false, isDeleted: true });
  t.later();
  assert.deepEqual(await t.publish('v').then(({ delivered, held }) => ({ delivered, held })), { delivered: 0, held: [] });
  t.put('v', {});
  t.later();
  assert.equal((await guest.join('v')).type, 'subscribed', 'open again: joined again');
});

test('an expired sign-in ends a private video, not a public one', async () => {
  const t = setup({ open: {}, closed: { isPublic: false } });
  const s = await t.connect('owner');
  await s.join('open');
  await s.join('closed');
  s.state().authExpiresAt = 1;
  assert.equal((await t.publish('closed')).delivered, 0);
  assert.equal((s.ws.last() as any).code, 'AUTH_EXPIRED');
  assert.equal((await t.publish('open')).delivered, 1);
});

test('unreadable: refused and not remembered; what was open hears nothing meanwhile and goes on after', async () => {
  const t = setup({ v: {}, closed: { isPublic: false } });
  const s = await t.connect('owner');
  await s.join('v');
  t.down.index = true;
  t.later();
  assert.equal((await t.publish('v')).delivered, 1, 'the record says it is public');
  assert.equal((await s.join('closed')).code, 'FORBIDDEN', 'who is on the team cannot be read');
  t.down.record = true;
  t.later();
  assert.equal((await t.publish('v')).delivered, 0);
  assert.equal((await (await t.connect()).join('v')).code, 'FORBIDDEN');
  t.down = { index: false, record: false };
  assert.equal((await t.publish('v')).delivered, 1);
  assert.equal((await s.join('closed')).type, 'subscribed');
});

test('an unsubscribe sent while the video is being read wins; asked again after it, it is joined', async () => {
  const t = setup({ v: {}, w: {} });
  const s = await t.connect();
  let open!: () => void;
  t.gate = new Promise((resolve) => (open = resolve));
  const frame = (type: string, id: string) => s.send({ type, channel: `video:${id}` });
  const sent = [frame('subscribe', 'v'), frame('unsubscribe', 'v'), frame('subscribe', 'w'), frame('unsubscribe', 'w'), frame('subscribe', 'w')];
  await new Promise((resolve) => setTimeout(resolve, 5));
  open();
  await Promise.all(sent);
  assert.deepEqual(s.state().channels, ['video:w']);
});

test('the same broadcast asked twice while the video is being read is delivered once', async () => {
  const t = setup({ v: {} });
  const s = await t.connect();
  await s.join('v');
  t.later();
  await Promise.all([t.publish('v', 'b1'), t.publish('v', 'b1')]);
  assert.equal(s.heard(), 1);
});
