/**
 * Who may do what on the realtime host, through the worker's own entry: a guest, an ordinary account, the
 * video's owner, an admin and the service key. Clients only listen; statistics and publishing need the service key.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import { __setJwksForTests } from '../src/auth.ts';
import { MAX_CHANNELS_PER_SOCKET, WebSocketDurableObject } from '../src/websocket.ts';
import { ISSUER, WEB_CLIENT, makeSigner, type Signer } from './helpers.ts';
import { FakeNamespace, FakeSocket, OPEN_VIDEOS, installWorkerGlobals, restoreWorkerGlobals } from './fakes.ts';

const KEY = 'k'.repeat(40);
const ROLES: Record<string, string[]> = { admin: ['Admin'] };
const WHO = [undefined, 'ali', 'owner', 'admin'] as const;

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

function setup() {
  const ns = new FakeNamespace<any>((ctx, env) => new WebSocketDurableObject(ctx as any, env));
  const env = { Issuer: ISSUER, ALLOWED_CLIENT_IDS: WEB_CLIENT, ENVIRONMENT: 'production', VIDEOS: OPEN_VIDEOS, WEBSOCKET_DO: ns, SOCKET_SHARDS: 2, INTERNAL_API_KEY: KEY };
  ns.env = env;
  const http = (path: string, init?: RequestInit) =>
    (worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(new Request(`https://realtime.test${path}`, init), env, { waitUntil: () => undefined });
  const sockets = () => [...ns.objects].flatMap(([name, entry]) => entry.ctx.accepted.map(({ ws }) => ({ name, ws })));
  const connect = async (user?: string, path = '/ws') => {
    const known = new Set(sockets().map((s) => s.ws));
    assert.equal((await http(path, { headers: { Upgrade: 'websocket' } })).status, 101);
    const { name, ws } = sockets().find((s) => !known.has(s.ws))!;
    const raw = async (frame: string) => {
      await ns.call(name, (o) => o.webSocketMessage(ws, frame));
      return ws.last() as any;
    };
    const send = (message: unknown) => raw(JSON.stringify(message));
    if (user) {
      const token = await signer.sign({ properties: { id: user, ...(ROLES[user] ? { roles: ROLES[user] } : {}) } });
      assert.equal((await send({ type: 'authenticate', token })).type, 'authenticated');
    }
    const state = () => ns.instance(name).sockets.get(ws);
    return { ws, send, raw, state };
  };
  const publish = (channel: string, type: string, key?: string) => http('/broadcast', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
    body: JSON.stringify({ channel, message: { type, channel, data: { type } } }),
  });
  return { ns, http, connect, publish };
}
const heard = (ws: FakeSocket, type: string) => ws.sent.filter((m) => m.type === type).length;

test('statistics need the service key, however the path is written', async () => {
  const t = setup();
  const ali = await t.connect('ali');
  await ali.send({ type: 'subscribe', channel: 'video:v1' });
  const token = await signer.sign({ properties: { id: 'admin', roles: ROLES.admin } });
  for (const headers of [{}, { 'X-API-Key': '' }, { 'X-API-Key': 'wrong' }, { 'X-API-Key': KEY.slice(0, -1) }, { 'X-API-Key': `${KEY}x` }, { Authorization: `Bearer ${token}` }] as Array<Record<string, string>>) {
    for (const path of ['/stats', '/%73tats', '/stats?x=1', '/ws/../stats']) {
      const res = await t.http(path, { headers });
      assert.equal(res.status, 401, `${path} ${JSON.stringify(headers)}`);
      assert.deepEqual(Object.keys(await res.json() as object), ['error']);
    }
  }
  const stats = await (await t.http('/stats', { headers: { 'X-API-Key': KEY } })).json() as any;
  assert.deepEqual([stats.connections, stats.sessions, stats.channels], [1, 1, 2]);
});

test('no other answer names a channel', async () => {
  const t = setup();
  const ali = await t.connect('ali');
  await ali.send({ type: 'subscribe', channel: 'video:v1' });
  for (const path of ['/', '/health', '/presence/ali', '/presence', '/topic/ready', '/stats/', '//stats', '/ws', '/%77s', '/ws/stats', '/ws%2f..%2fstats', '/internal/stats']) {
    const res = await t.http(path);
    // The stand-in Response keeps its body as the text it was given
    const text = (res as unknown as { body: unknown }).body;
    assert.equal(typeof text, 'string', path);
    assert.doesNotMatch(text as string, /user:ali|video:v1/, path);
  }
  assert.equal((await t.http('/presence/ali')).status, 401);
  assert.equal((await t.http('/presence/%61li')).status, 401);
});

test('clients cannot publish on any channel; the socket stays open and keeps its channels', async () => {
  const t = setup();
  const viewer = await t.connect();
  await viewer.send({ type: 'subscribe', channel: 'video:v1' });
  const channels = ['video:v1', 'user:ali', 'user:owner', 'channel:c1', 'live:s1', 'live-streams', 'notifications', 'system:i18n', 'admin:jobs', 'test:x'];
  for (const user of WHO) {
    const s = await t.connect(user);
    await s.send({ type: 'subscribe', channel: 'video:v1' });
    for (const channel of channels) {
      const sends = s.ws.sends;
      const answer = await s.send({ type: 'message', channel, data: { n: 1 } });
      assert.deepEqual([answer.type, answer.code], ['error', 'FORBIDDEN'], `${user} ${channel}`);
      assert.equal(s.ws.sends, sends + 1, 'one answer, nothing delivered');
    }
    assert.equal(s.ws.closed, undefined);
    assert.ok(s.state().channels.includes('video:v1'));
    assert.equal((await s.send({ type: 'ping', timestamp: 1 })).type, 'pong');
  }
  assert.equal(heard(viewer.ws, 'message'), 0);
});

test('the service key publishes, and everyone listening hears it', async () => {
  const t = setup();
  const all: Array<Awaited<ReturnType<typeof t.connect>>> = [];
  for (const user of [undefined, 'ali', 'owner']) {
    const s = await t.connect(user);
    await s.send({ type: 'subscribe', channel: 'video:v1' });
    all.push(s);
  }
  for (const key of [undefined, 'wrong']) assert.equal((await t.publish('video:v1', 'comment_added', key)).status, 401);
  assert.deepEqual(all.map((s) => heard(s.ws, 'comment_added')), [0, 0, 0]);
  assert.equal((await t.publish('video:v1', 'comment_added', KEY)).status, 200);
  assert.deepEqual(all.map((s) => heard(s.ws, 'comment_added')), [1, 1, 1]);
  assert.equal((await t.publish('user:ali', 'notification', KEY)).status, 200);
  assert.deepEqual(all.map((s) => heard(s.ws, 'notification')), [0, 1, 0], 'a notification is its person’s');
});

test('who may subscribe to what', async () => {
  const t = setup();
  const may: Record<string, Array<string | undefined>> = {
    'video:v1': [undefined, 'ali', 'owner', 'admin'],
    'user:owner': ['owner'],
    'user:ali': ['ali'],
    'admin:jobs': ['admin'],
    'admin:unknown': [],
    'live-streams': ['ali', 'owner', 'admin'],
    // No stream to read it from: nobody
    'live:s1': [],
  };
  for (const user of WHO) {
    const s = await t.connect(user);
    for (const [channel, allowed] of Object.entries(may)) {
      assert.equal((await s.send({ type: 'subscribe', channel })).type === 'subscribed', allowed.includes(user), `${user} ${channel}`);
    }
  }
});

test('an app’s ping without a time is answered, and tells it that its sign-in has expired', async () => {
  const s = await setup().connect('ali');
  assert.equal((await s.send({ type: 'ping' })).type, 'pong');
  s.state().authExpiresAt = 1;
  const before = s.ws.sent.length;
  await s.send({ type: 'ping' });
  assert.deepEqual(s.ws.sent.slice(before).map((m) => m.code ?? m.type), ['AUTH_EXPIRED', 'pong']);
  assert.deepEqual(s.state().channels, []);
});

test('size, rate and channel limits answer with an error and keep the socket', async () => {
  const s = await setup().connect('ali');
  assert.equal((await s.raw('x'.repeat(100_001))).code, 'PAYLOAD_TOO_LARGE');
  for (let i = 0; i < MAX_CHANNELS_PER_SOCKET - 1; i++) assert.equal((await s.send({ type: 'subscribe', channel: `video:v${i}` })).type, 'subscribed');
  assert.equal((await s.send({ type: 'subscribe', channel: 'video:more' })).code, 'SUBSCRIBE_FAILED');
  s.state().rl.count = 100;
  // A refused frame counts like any other
  assert.equal((await s.send({ type: 'message', channel: 'video:v1', data: 1 })).code, 'RATE_LIMIT');
  assert.equal(s.ws.closed, undefined);
});
