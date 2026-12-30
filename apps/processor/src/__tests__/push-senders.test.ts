/**
 * Real push senders (#414) against a local mock push server: APNs (ES256 provider token,
 * HTTP/2 headers), FCM HTTP v1 (service-account OAuth), WNS (client credentials, toast).
 * Every request goes to 127.0.0.1; nothing reaches Apple, Google or Microsoft.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger } from '@al-ummah/logger';
import { NOTIFICATION_KEYS, pushTextOf } from '@al-ummah/shared-types';
import { LogOnlyPushProvider, resolvePushProviders, type AlertPush, type PushMessage, type PushProvider, type PushTarget } from '../push/provider';
import { brandOf } from '@al-ummah/tenancy';
import { ApnsPushProvider, APNS_TOKEN_RENEW_SECONDS, bundleIdFor, resetApnsTokenCache } from '../push/senders/apns';
import { FcmPushProvider, FCM_SCOPE, resetFcmTokenCache } from '../push/senders/fcm';
import { WnsPushProvider, resetWnsTokenCache, reviewToastXml, wnsTag, xmlEscape } from '../push/senders/wns';
import { isPlaceholder } from '../push/senders/common';
import { handleReviewAlert } from '../review-alerts/consumer';
import { staffNotice } from '../staff-alerts';
import { createSqliteD1, REPORTS_MIGRATIONS_DIR } from './sqlite-d1';

interface Seen {
  host: string;
  path: string;
  method: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type Responder = (req: Seen) => { status: number; body?: unknown; headers?: Record<string, string> };

/** One local server standing in for every push host; the original host is the first path segment. */
class MockPushServer {
  seen: Seen[] = [];
  responders = new Map<string, Responder>();
  private server!: Server;
  port = 0;

  async start() {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const [, host, ...rest] = (req.url ?? '').split('/');
        const seen: Seen = { host: host ?? '', path: `/${rest.join('/')}`, method: req.method ?? '', headers: req.headers, body };
        this.seen.push(seen);
        const responder = this.responders.get(seen.host);
        const answer = typeof responder === 'function' ? responder(seen) : { status: 200, body: {} };
        res.writeHead(answer.status, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
        res.end(answer.body === undefined ? '' : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.port = (this.server.address() as AddressInfo).port;
  }
  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
  /** The senders' fetch, pointed at this server. */
  fetch = (input: string, init?: RequestInit) => {
    const u = new URL(input);
    return fetch(`http://127.0.0.1:${this.port}/${u.host}${u.pathname}${u.search}`, init);
  };
  on(host: string): Seen[] {
    return this.seen.filter((s) => s.host === host);
  }
}

const b64urlDecode = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const pem = (der: ArrayBuffer, label = 'PRIVATE KEY') => `-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END ${label}-----\n`;

async function verifyJwt(jwt: string, key: CryptoKey, algorithm: AlgorithmIdentifier | EcdsaParams) {
  const [h, p, sig] = jwt.split('.');
  const ok = await crypto.subtle.verify(algorithm, key, b64urlDecode(sig!), new TextEncoder().encode(`${h}.${p}`));
  return { ok, header: JSON.parse(b64urlDecode(h!).toString()), claims: JSON.parse(b64urlDecode(p!).toString()) };
}

class Counting implements PushProvider {
  readonly name = 'fallback';
  sends = 0;
  alerts = 0;
  async send() {
    this.sends++;
    return { ok: true as const };
  }
  async sendAlert() {
    this.alerts++;
    return { ok: true as const };
  }
  async sendNotice() {
    this.alerts++;
    return { ok: true as const };
  }
}

const APNS_TOKEN = 'ab'.repeat(32);
const target = (over: Partial<PushTarget> = {}): PushTarget => ({ installId: 'install-1', userId: 'u1', app: 'admin', platform: 'ios', provider: 'apns', token: APNS_TOKEN, locale: 'en', ...over });
const alert: AlertPush = { kind: 'alert', reviewId: 'rev-1', title: 'Review queue', body: 'An item is waiting for review.', openLabel: 'Open', claimLabel: 'Claim', actionUrl: '/moderation/review/rev-1', ttlSeconds: 600 };
const clear: AlertPush = { kind: 'clear', reviewId: 'rev-1', ttlSeconds: 3600 };
const notice = staffNotice('site_down', 'en');
const cancelledByTeam: Partial<PushMessage> = { notificationKey: 'collaborationCancelledByTeam', category: 'collaborations', params: { channel: 'Noor', videoTitle: 'Patience' } };
const CANCELLED_BY_TEAM = 'The Al Ummah Now team cancelled the invitation for \u2068Noor\u2069 to collaborate on “\u2068Patience\u2069”.';
const message: PushMessage = { notificationId: 'n-1', notificationKey: 'newVideo', category: 'new_videos', params: { title: 'x' }, actionUrl: '/watch/v1' };

const server = new MockPushServer();
beforeAll(() => server.start());
afterAll(() => server.stop());
beforeEach(() => {
  server.seen = [];
  server.responders.clear();
  resetApnsTokenCache();
  resetFcmTokenCache();
  resetWnsTokenCache();
});

describe('secrets', () => {
  it('missing, empty or placeholder secrets keep every provider log-only (no request)', async () => {
    expect(isPlaceholder('placeholder')).toBe(true);
    expect(isPlaceholder('PLACEHOLDER: owner supplies')).toBe(true);
    expect(isPlaceholder('real')).toBe(false);
    const fallback = new Counting();
    const env = { APNS_KEY_P8: { get: async () => 'placeholder' }, APNS_KEY_ID: 'K', APPLE_TEAM_ID: 'T', APNS_BUNDLE_IDS: '{}', FCM_SERVICE_ACCOUNT: '', WNS_PACKAGE_SID: { get: async () => { throw new Error('no such secret'); } }, WNS_CLIENT_SECRET: 'x' };
    for (const p of [new ApnsPushProvider(env, fallback, server.fetch), new FcmPushProvider(env, fallback, server.fetch), new WnsPushProvider(env, fallback, server.fetch)]) {
      expect(await p.sendAlert(target(), alert)).toEqual({ ok: true });
      expect(await p.send(target(), message)).toEqual({ ok: true });
      expect(await p.sendNotice(target(), notice)).toEqual({ ok: true });
    }
    expect(fallback).toMatchObject({ alerts: 6, sends: 3 });
    expect(server.seen).toEqual([]);
    const providers = resolvePushProviders();
    expect(Object.values(providers).every((p) => p instanceof LogOnlyPushProvider)).toBe(true);
  });
});

describe('APNs', () => {
  let keys: CryptoKeyPair;
  let env: Record<string, string>;
  beforeAll(async () => {
    keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  });
  beforeEach(async () => {
    env = {
      APNS_KEY_P8: pem(await crypto.subtle.exportKey('pkcs8', keys.privateKey)),
      APNS_KEY_ID: 'ABC123DEFG',
      APPLE_TEAM_ID: 'TEAM123456',
      APNS_BUNDLE_IDS: JSON.stringify({ viewer: 'net.alummahnow.app', studio: 'net.alummahnow.studio', admin: { ios: 'net.alummahnow.admin', ipados: 'net.alummahnow.admin', macos: 'net.alummahnow.admin.mac' } }),
    };
  });

  it('review alert: time-sensitive, topic = the app’s bundle id, collapse id = review id, ES256 provider token', async () => {
    const apns = new ApnsPushProvider(env, new Counting(), server.fetch, () => 1_800_000_000_000);
    expect(await apns.sendAlert(target(), alert)).toEqual({ ok: true });
    const [req] = server.on('api.push.apple.com');
    expect(req).toMatchObject({ method: 'POST', path: `/3/device/${APNS_TOKEN}` });
    expect(req!.headers).toMatchObject({ 'apns-topic': 'net.alummahnow.admin', 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': 'rev-1', 'apns-expiration': String(1_800_000_000 + 600) });
    expect(JSON.parse(req!.body)).toEqual({
      aps: { alert: { title: 'Review queue', body: 'An item is waiting for review.' }, sound: 'default', 'interruption-level': 'time-sensitive', 'thread-id': 'review-queue', category: 'REVIEW_HELD' },
      reviewId: 'rev-1',
      url: '/moderation/review/rev-1',
    });
    const jwt = String(req!.headers.authorization).replace(/^bearer /, '');
    const v = await verifyJwt(jwt, keys.publicKey, { name: 'ECDSA', hash: 'SHA-256' });
    expect(v).toEqual({ ok: true, header: { alg: 'ES256', kid: 'ABC123DEFG' }, claims: { iss: 'TEAM123456', iat: 1_800_000_000 } });
  });

  it('a notice that a comment waits goes out as finished text, in the device\'s language; others keep their key', async () => {
    const apns = new ApnsPushProvider(env, new Counting(), server.fetch);
    await apns.send(target({ app: 'viewer' }), { ...message, notificationKey: 'videoCommentHeld', category: 'comments', params: { videoTitle: 'Tafsir' } });
    await apns.send(target({ app: 'viewer', locale: 'ar-SA' }), { ...message, notificationKey: 'postCommentHeld', category: 'comments', params: { channel: 'Channel', channel_ar: 'القناة' } });
    await apns.send(target({ app: 'viewer' }), message);
    expect(server.on('api.push.apple.com').map((r) => JSON.parse(r.body).aps.alert)).toEqual([
      { title: 'Comment waiting for approval', body: 'A comment on your video “Tafsir” is waiting for your approval' },
      { title: 'تعليق بانتظار موافقتك', body: 'تعليق على منشور من القناة بانتظار موافقتك' },
      { 'loc-key': 'notification.newVideo', 'loc-args': ['x'] },
    ]);
  });

  it('a collaboration notice from the team names the site', async () => {
    await new ApnsPushProvider(env, new Counting(), server.fetch).send(target({ app: 'viewer' }), { ...message, ...cancelledByTeam });
    expect(JSON.parse(server.on('api.push.apple.com')[0]!.body).aps.alert).toEqual({ title: 'Invitation cancelled', body: CANCELLED_BY_TEAM });
  });

  it('per app and platform topics: macOS Admin, Studio, viewer; an app without a bundle id stays log-only', async () => {
    const fallback = new Counting();
    const apns = new ApnsPushProvider({ ...env, APNS_BUNDLE_IDS: JSON.stringify({ admin: { macos: 'net.alummahnow.admin.mac' }, studio: 'net.alummahnow.studio' }) }, fallback, server.fetch);
    await apns.sendAlert(target({ platform: 'macos' }), alert);
    await apns.send(target({ app: 'studio' }), message);
    await apns.send(target({ app: 'viewer' }), message);
    expect(server.on('api.push.apple.com').map((r) => r.headers['apns-topic'])).toEqual(['net.alummahnow.admin.mac', 'net.alummahnow.studio']);
    expect(fallback.sends).toBe(1);
    expect(bundleIdFor({ admin: { default: 'd' } }, { app: 'admin', platform: 'ipados' })).toBe('d');
  });

  it.each([
    ['viewer', '', 'net.alummahnow.viewer.mac'],
    ['viewer', '.qa', 'net.alummahnow.viewer.mac.qa'],
    ['studio', '', 'net.alummahnow.studio.mac'],
    ['studio', '.qa', 'net.alummahnow.studio.mac.qa'],
  ] as const)('one id for %s%s: its Mac app gets its own topic, iPhone and iPad keep it', async (app, suffix, mac) => {
    const phone = `net.alummahnow.${app}${suffix}`;
    const apns = new ApnsPushProvider({ ...env, APNS_BUNDLE_IDS: JSON.stringify({ [app]: phone }) }, new Counting(), server.fetch);
    for (const platform of ['macos', 'ios', 'ipados'] as const) await apns.send(target({ app, platform }), message);
    expect(server.on('api.push.apple.com').map((r) => r.headers['apns-topic'])).toEqual([mac, phone, phone]);
  });

  it('an id given for macos wins, and one that is not the brand’s iPhone app is left as it is', () => {
    const brand = brandOf('default');
    const topic = (viewer: string | Record<string, string>) => bundleIdFor({ viewer }, { app: 'viewer', platform: 'macos' }, brand);
    expect(topic({ macos: 'example.mac', default: 'net.alummahnow.viewer' })).toBe('example.mac');
    expect(topic({ default: 'net.alummahnow.viewer' })).toBe('net.alummahnow.viewer.mac');
    expect(topic({ ios: 'net.alummahnow.viewer' })).toBeNull();
    expect(topic('example.viewer')).toBe('example.viewer');
  });

  it('a staff alert replaces the earlier one of its kind; only the site being down is time-sensitive', async () => {
    const apns = new ApnsPushProvider(env, new Counting(), server.fetch);
    expect(await apns.sendNotice(target(), notice)).toEqual({ ok: true });
    expect(await apns.sendNotice(target(), staffNotice('costs', 'ar'))).toEqual({ ok: true });
    const [down, costs] = server.seen;
    expect(down!.headers).toMatchObject({ 'apns-push-type': 'alert', 'apns-collapse-id': 'staff-site_down' });
    expect(JSON.parse(down!.body)).toEqual({
      aps: { alert: { title: 'Site status', body: 'A part of the site is not working.' }, sound: 'default', 'interruption-level': 'time-sensitive', 'thread-id': 'staff-site_down' },
      type: 'staff_alert', alert: 'site_down', url: '/status',
    });
    expect(JSON.parse(costs!.body).aps).toMatchObject({ alert: { title: 'التكاليف' }, 'interruption-level': 'active' });
  });

  it('clear: a silent background push at priority 5', async () => {
    const apns = new ApnsPushProvider(env, new Counting(), server.fetch);
    await apns.sendAlert(target(), clear);
    const [req] = server.on('api.push.apple.com');
    expect(req!.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5' });
    expect(req!.headers['apns-collapse-id']).toBeUndefined();
    const payload = JSON.parse(req!.body);
    expect(payload).toEqual({ aps: { 'content-available': 1 }, type: 'review_clear', reviewId: 'rev-1' });
    // How the released iPhone and iPad app reads it (AUNAdmin AdminPush.swift): it ignores a push without this type,
    // then takes off the alerts of `reviewIds`, or of the one `reviewId`
    const cleared = payload.type === 'review_clear' ? (payload.reviewIds ?? (payload.reviewId ? [payload.reviewId] : [])) : [];
    expect(cleared).toEqual(['rev-1']);
  });

  it('the provider token is cached, renewed after 40 min, and dropped when APNs refuses it', async () => {
    let now = 1_800_000_000_000;
    const apns = new ApnsPushProvider(env, new Counting(), server.fetch, () => now);
    const auth = () => server.on('api.push.apple.com').map((r) => r.headers.authorization);
    await apns.sendAlert(target(), alert);
    now += (APNS_TOKEN_RENEW_SECONDS - 1) * 1000;
    await apns.sendAlert(target(), alert);
    expect(new Set(auth()).size).toBe(1);
    now += 2000;
    await apns.sendAlert(target(), alert);
    expect(new Set(auth()).size).toBe(2);
    server.responders.set('api.push.apple.com', () => ({ status: 403, body: { reason: 'ExpiredProviderToken' } }));
    now += 1000;
    expect(await apns.sendAlert(target(), alert)).toEqual({ ok: false, invalidToken: false, retryable: false, error: '403 ExpiredProviderToken' });
    server.responders.clear();
    await apns.sendAlert(target(), alert);
    expect(new Set(auth()).size).toBe(3);
  });

  it('dead tokens are reported for pruning; a topic mismatch is not', async () => {
    const apns = new ApnsPushProvider(env, new Counting(), server.fetch);
    for (const [status, reason, invalid] of [[410, 'Unregistered', true], [400, 'BadDeviceToken', true], [400, 'DeviceTokenNotForTopic', false], [429, 'TooManyRequests', false]] as const) {
      server.responders.set('api.push.apple.com', () => ({ status, body: { reason } }));
      expect(await apns.sendAlert(target(), alert)).toEqual({ ok: false, invalidToken: invalid, retryable: status === 429, error: `${status} ${reason}` });
    }
  });

  it('APNS_SANDBOX=true uses the development host', async () => {
    await new ApnsPushProvider({ ...env, APNS_SANDBOX: 'true' }, new Counting(), server.fetch).sendAlert(target(), alert);
    expect(server.seen.map((s) => s.host)).toEqual(['api.sandbox.push.apple.com']);
  });
});

describe('FCM HTTP v1', () => {
  let keys: CryptoKeyPair;
  let env: Record<string, string>;
  beforeAll(async () => {
    keys = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  });
  beforeEach(async () => {
    env = { FCM_SERVICE_ACCOUNT: JSON.stringify({ type: 'service_account', project_id: 'alummahnow-test', client_email: 'push@alummahnow-test.iam.gserviceaccount.com', private_key: pem(await crypto.subtle.exportKey('pkcs8', keys.privateKey)), token_uri: 'https://evil.example/token' }) };
    server.responders.set('oauth2.googleapis.com', () => ({ status: 200, body: { access_token: 'ya29.test', expires_in: 3600 } }));
  });

  it('a notice that a comment waits goes out as finished text; others keep their key', async () => {
    const fcm = new FcmPushProvider(env, new Counting(), server.fetch);
    await fcm.send(target({ app: 'viewer', platform: 'android', provider: 'fcm' }), { ...message, notificationKey: 'commentEditHeld', category: 'comments', params: { channel: 'Channel' } });
    await fcm.send(target({ app: 'viewer', platform: 'android', provider: 'fcm' }), message);
    const [held, other] = server.on('fcm.googleapis.com').map((r) => JSON.parse(r.body).message.android.notification);
    expect(held).toMatchObject({ channel_id: 'comments', title: 'Changed comment waiting for approval', body: 'A comment on Channel was changed. The new text is waiting for your approval' });
    expect(held).not.toHaveProperty('body_loc_key');
    expect(other).toMatchObject({ body_loc_key: 'notification_newVideo', body_loc_args: ['x'] });
    expect(other).not.toHaveProperty('body');
  });

  it('a collaboration notice from the team names the site', async () => {
    await new FcmPushProvider(env, new Counting(), server.fetch).send(target({ app: 'viewer', platform: 'android', provider: 'fcm' }), { ...message, ...cancelledByTeam });
    expect(JSON.parse(server.on('fcm.googleapis.com')[0]!.body).message.android.notification).toMatchObject({ title: 'Invitation cancelled', body: CANCELLED_BY_TEAM });
  });

  it('exchanges a signed RS256 assertion once (only at Google), then sends a high-priority alert that the app draws itself', async () => {
    const fcm = new FcmPushProvider(env, new Counting(), server.fetch);
    const t = target({ provider: 'fcm', platform: 'android', token: 'fcm-token' });
    expect(await fcm.sendAlert(t, alert)).toEqual({ ok: true });
    expect(await fcm.sendAlert(t, clear)).toEqual({ ok: true });
    const [tokenReq, ...rest] = server.seen;
    expect(tokenReq!.host).toBe('oauth2.googleapis.com');
    const form = new URLSearchParams(tokenReq!.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const v = await verifyJwt(form.get('assertion')!, keys.publicKey, 'RSASSA-PKCS1-v1_5');
    expect(v.ok).toBe(true);
    expect(v.claims).toMatchObject({ iss: 'push@alummahnow-test.iam.gserviceaccount.com', scope: FCM_SCOPE, aud: 'https://oauth2.googleapis.com/token' });
    expect(rest.map((r) => [r.host, r.path, r.headers.authorization])).toEqual([
      ['fcm.googleapis.com', '/v1/projects/alummahnow-test/messages:send', 'Bearer ya29.test'],
      ['fcm.googleapis.com', '/v1/projects/alummahnow-test/messages:send', 'Bearer ya29.test'],
    ]);
    expect(JSON.parse(rest[0]!.body)).toEqual({
      message: {
        token: 'fcm-token',
        data: { kind: 'review_alert', reviewId: 'rev-1', title: 'Review queue', body: 'An item is waiting for review.', url: '/moderation/review/rev-1' },
        android: { priority: 'HIGH', ttl: '600s', collapse_key: 'rev-1' },
      },
    });
    expect(JSON.parse(rest[1]!.body).message).toEqual({ token: 'fcm-token', data: { kind: 'review_clear', reviewId: 'rev-1' }, android: { priority: 'HIGH', ttl: '3600s' } });
  });

  it('a staff alert goes to its own channel', async () => {
    const fcm = new FcmPushProvider(env, new Counting(), server.fetch);
    expect(await fcm.sendNotice(target({ provider: 'fcm', platform: 'android', token: 'fcm-token' }), notice)).toEqual({ ok: true });
    expect(JSON.parse(server.on('fcm.googleapis.com')[0]!.body).message).toEqual({
      token: 'fcm-token',
      data: { kind: 'staff_alert', alert: 'site_down', url: '/status' },
      android: { priority: 'HIGH', ttl: '3600s', collapse_key: 'staff-site_down', notification: { channel_id: 'staff_alerts', title: 'Site status', body: 'A part of the site is not working.', tag: 'staff-site_down' } },
    });
  });

  it.each([
    ['live', 'live'],
    ['new_videos', 'new_videos'],
    ['posts', 'new_videos'],
    ['uploads', 'new_videos'],
    ['comments', 'comments'],
    ['replies', 'comments'],
    ['subscribers', 'comments'],
    ['account', 'account'],
    ['collaborations', 'account'],
    ['future_category', 'general'],
    ['constructor', 'general'],
  ])('sends category %s on Android channel %s', async (category, channelId) => {
    const fcm = new FcmPushProvider(env, new Counting(), server.fetch);
    const device = target({ provider: 'fcm', platform: 'android', app: 'viewer' });
    expect(await fcm.send(device, { ...message, category: category as PushMessage['category'] })).toEqual({ ok: true });
    const [request] = server.on('fcm.googleapis.com');
    expect(JSON.parse(request!.body).message.android.notification.channel_id).toBe(channelId);
  });

  it('UNREGISTERED tokens are pruned; FCM_PROJECT_ID overrides the JSON’s project', async () => {
    server.responders.set('fcm.googleapis.com', () => ({ status: 404, body: { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } } }));
    const fcm = new FcmPushProvider({ ...env, FCM_PROJECT_ID: 'other-project' }, new Counting(), server.fetch);
    const res = await fcm.sendAlert(target({ provider: 'fcm', platform: 'android', token: 'gone' }), alert);
    expect(res).toMatchObject({ ok: false, invalidToken: true });
    expect(server.on('fcm.googleapis.com')[0]!.path).toBe('/v1/projects/other-project/messages:send');
  });

  it('an OAuth failure is a send failure, not a dead token', async () => {
    server.responders.set('oauth2.googleapis.com', () => ({ status: 400, body: { error: 'invalid_grant' } }));
    const res = await new FcmPushProvider(env, new Counting(), server.fetch).sendAlert(target({ provider: 'fcm', token: 't' }), alert);
    expect(res).toEqual({ ok: false, invalidToken: false, error: 'FCM OAuth token refused (400)' });
  });
});

describe('WNS', () => {
  const env = { WNS_PACKAGE_SID: 'ms-app://s-1-15-2-123', WNS_CLIENT_SECRET: 'secret' };
  const channel = 'https://db5p.notify.windows.com/w/?token=AwYAAAB';
  beforeEach(() => {
    server.responders.set('login.live.com', () => ({ status: 200, body: { access_token: 'EgAcAQMAAAAALYAAY', token_type: 'bearer', expires_in: 86400 } }));
  });

  it('rejects unrecognised channel hosts before requesting a token', async () => {
    const wns = new WnsPushProvider(env, new Counting(), server.fetch);
    const result = await wns.sendAlert(target({ provider: 'wns', token: 'https://other.example.test/channel' }), alert);
    expect(result).toMatchObject({ ok: false, invalidToken: true });
    expect(server.seen).toHaveLength(0);
  });

  it('client-credentials token, then a toast in the review group with a 16-character tag', async () => {
    const wns = new WnsPushProvider(env, new Counting(), server.fetch);
    const t = target({ provider: 'wns', platform: 'windows', token: channel });
    expect(await wns.sendAlert(t, { ...alert, title: 'A & <B>' })).toEqual({ ok: true });
    const [tokenReq, toast] = server.seen;
    expect(Object.fromEntries(new URLSearchParams(tokenReq!.body))).toEqual({ grant_type: 'client_credentials', client_id: env.WNS_PACKAGE_SID, client_secret: 'secret', scope: 'notify.windows.com' });
    expect(toast!.host).toBe('db5p.notify.windows.com');
    expect(toast!.headers).toMatchObject({ authorization: 'Bearer EgAcAQMAAAAALYAAY', 'x-wns-type': 'wns/toast', 'x-wns-group': 'review', 'x-wns-ttl': '600' });
    expect(String(toast!.headers['x-wns-tag'])).toHaveLength(16);
    expect(toast!.headers['x-wns-tag']).toBe(await wnsTag('rev-1'));
    expect(toast!.body).toContain('<text>A &amp; &lt;B&gt;</text>');
    expect(toast!.body).toContain('scenario="urgent"');
    expect(toast!.body).toContain('arguments="claim:rev-1"');
  });

  it('a staff alert is a toast without the review actions, with a tag short enough for Windows', async () => {
    expect(await new WnsPushProvider(env, new Counting(), server.fetch).sendNotice(target({ provider: 'wns', token: channel }), notice)).toEqual({ ok: true });
    const toast = server.seen.at(-1)!;
    expect(toast.headers).toMatchObject({ 'x-wns-type': 'wns/toast', 'x-wns-group': 'staff' });
    expect(String(toast.headers['x-wns-tag'])).toHaveLength(16);
    expect(toast.body).toContain('launch="/status"');
    expect(toast.body).not.toContain('<action');
  });

  it('clear is a raw notification with the tag and group to remove', async () => {
    await new WnsPushProvider(env, new Counting(), server.fetch).sendAlert(target({ provider: 'wns', token: channel }), clear);
    const raw = server.on('db5p.notify.windows.com')[0]!;
    expect(raw.headers['x-wns-type']).toBe('wns/raw');
    expect(JSON.parse(raw.body)).toEqual({ kind: 'review_clear', reviewId: 'rev-1', tag: await wnsTag('rev-1'), group: 'review' });
  });

  it('410 and 404 channels are pruned', async () => {
    const wns = new WnsPushProvider(env, new Counting(), server.fetch);
    for (const [status, invalid] of [[410, true], [404, true], [406, false]] as const) {
      server.responders.set('db5p.notify.windows.com', () => ({ status, headers: { 'x-wns-error-description': 'x' } }));
      expect(await wns.sendAlert(target({ provider: 'wns', token: channel }), alert)).toMatchObject({ ok: false, invalidToken: invalid });
    }
  });

  it('treats a redirect from a WNS channel as a failed send', async () => {
    server.responders.set('db5p.notify.windows.com', () => ({ status: 307, headers: { location: '/other-channel' } }));
    const fetcher = jest.fn(server.fetch);
    const wns = new WnsPushProvider(env, new Counting(), fetcher);
    expect(await wns.sendAlert(target({ provider: 'wns', token: channel }), alert)).toMatchObject({ ok: false, invalidToken: false });
    expect(fetcher).toHaveBeenLastCalledWith(channel, expect.objectContaining({ redirect: 'manual' }));
    expect(server.on('db5p.notify.windows.com')).toHaveLength(1);
  });

  it('review toasts sit under the localised "Admin · Review queue" header (#1307)', async () => {
    const { reviewAlertText } = await import('@al-ummah/shared-types');
    const en = reviewToastXml({ ...alert, ...reviewAlertText('en') });
    const ar = reviewToastXml({ ...alert, ...reviewAlertText('ar') });
    expect(en).toMatch(/^<toast [^>]*><header id="admin-review-queue" title="Admin · Review queue" arguments="review-queue" activationType="foreground"\/><visual>/);
    expect(ar).toContain('<header id="admin-review-queue" title="الإدارة، طابور المراجعة"');
    // The header id is fixed: every review alert joins the one group
    expect(reviewToastXml({ ...alert, reviewId: 'rev-2' })).toContain('<header id="admin-review-queue" title="Admin · Review queue"');
  });

  it('toast XML escapes everything', () => {
    expect(xmlEscape(`"<'&>"`)).toBe('&quot;&lt;&apos;&amp;&gt;&quot;');
    expect(reviewToastXml({ ...alert, openLabel: 'فتح', claimLabel: 'استلام' })).toContain('content="استلام"');
  });
});

describe('end to end: a held item reaches an Admin iPhone through the APNs sender', () => {
  it('pushes the rendered alert to the mock APNs server and records the alert time', async () => {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const db = createSqliteD1();
    const reports = createSqliteD1(REPORTS_MIGRATIONS_DIR);
    reports.raw
      .prepare("INSERT INTO site_settings (key, value, updated_by, updated_at) VALUES ('review-alerts:settings', ?, 'a', 'now')")
      .run(JSON.stringify({ enabled: true, escalateAllAfterSeconds: 120, escalateSeniorsAfterSeconds: 240, owners: [], rota: [{ userId: 'rev', senior: true, timeZone: 'UTC', shifts: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' }] }] }));
    reports.raw.exec(`INSERT INTO admin_staff (user_id, role, last_seen_at, created_at, updated_at) VALUES ('rev', 'moderator', '', '', '');
      INSERT INTO admin_review_push (user_id, kind, enabled) VALUES ('rev', 'review_waiting', 1);
      INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, created_at, updated_at) VALUES ('rev-9', 'video', 'v', 'in_review', 'enforce', '', '')`);
    db.raw.prepare("INSERT INTO push_devices (install_id, user_id, app, platform, provider, token, locale, created_at, updated_at) VALUES ('adm-1', 'rev', 'admin', 'ios', 'apns', ?, 'ar', 0, 0)").run(APNS_TOKEN);
    const env = {
      APNS_KEY_P8: pem(await crypto.subtle.exportKey('pkcs8', keys.privateKey)),
      APNS_KEY_ID: 'KEY',
      APPLE_TEAM_ID: 'TEAM',
      APNS_BUNDLE_IDS: JSON.stringify({ admin: 'net.alummahnow.admin' }),
    };
    const logOnly = new LogOnlyPushProvider();
    const providers = { apns: new ApnsPushProvider(env, logOnly, server.fetch), fcm: logOnly, wns: logOnly, webpush: logOnly };
    const at = Date.now();
    const out = await handleReviewAlert({ NOTIFICATIONS_DB: db, REPORTS_DB: reports }, providers, { event: 'held', reviewId: 'rev-9', reason: 'nsfw', deadlineAt: at + 5 * 60000, at }, createLogger('t', { logLevel: 'error' }), at);
    expect(out.summary).toMatchObject({ sent: 1, reached: ['rev'] });
    const body = JSON.parse(server.on('api.push.apple.com')[0]!.body);
    expect(body.aps.alert).toEqual({ title: 'طابور المراجعة', body: 'عنصر ينتظر المراجعة.' });
    expect((db.raw.prepare("SELECT alerted_at FROM review_alerts WHERE review_id = 'rev-9'").get() as { alerted_at: number }).alerted_at).toBe(at);
  });
});

describe('collaboration notices (AUN-958)', () => {
  const keys = NOTIFICATION_KEYS.filter((key) => key.startsWith('collaboration'));
  const params = { ownerChannel: 'Corner', ownerChannel_ar: 'الركن', channel: 'Noor', channel_ar: 'نور', videoTitle: 'Patience', videoTitle_ar: 'الصبر', reason: 'Asked by email' };

  it('every one goes out as finished text, so an app from before them shows words', () => {
    expect(keys).toHaveLength(10);
    const brand = brandOf('default').name;
    for (const key of keys) {
      for (const locale of ['en', 'ar-SA']) {
        const text = pushTextOf(key, params, locale, brand)!;
        for (const part of [text.title, text.body]) expect(part).toMatch(/^[^{}]+$/);
      }
    }
    expect(pushTextOf('collaborationInvited', params, 'ar', brand)!.body.replace(/[\u2068\u2069]/g, '')).toBe('دعت القناة الركن قناتك نور إلى التعاون على المرئي «الصبر». يمكنك قبول الدعوة أو رفضها.');
  });
});
