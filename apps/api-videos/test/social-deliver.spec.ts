/**
 * Social auto-post (wiki AUN-SOCIAL, SOC-1; owner 2026-11-14: X, Telegram, Bluesky, Mastodon, no Meta):
 * planning an event into deliveries, one attempt per delivery against mocked network APIs, the admin kill
 * switch, the X spend cap, reconnects, and the signed outgoing webhooks. No real network calls.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
	X_LINK_POST_COST_MICROS,
	X_POST_COST_MICROS,
	composePostText,
	normalizeSocialSettings,
	verifyWebhookSignature,
	spendMonth,
	socialFailureReason,
} from '@al-ummah/shared-types';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { sealJson, sealText } from '../src/lib/social/crypto';
import { deliveryView, listDeliveries, readDelivery, readAccount, readSpend, saveRule, saveTemplate, upsertAccount, writeSetting, readWebhook, readMastodonLimits, MASTODON_LIMIT_TTL_MS } from '../src/lib/social/store';
import { mastodonCharLimit } from '../src/lib/social/limits';
import { attemptPost, attemptWebhook, composePost, giveUpPost, planEvent, requeueWebhookDelivery, wakeXCapDeliveries, webhookSecretBound, X_CAP_WAITING, X_CAP_WAKE_PAGE } from '../src/lib/social/deliver';
import { tokenBound } from '../src/lib/social/connect';
import { writeCredentials, type SocialEnv } from '../src/lib/social/platform';
import type { SocialContent } from '../src/lib/social/content';
import { socialInternalRouter, socialRouter } from '../src/routers/social.router';

const KEK = `1:${Buffer.alloc(32, 7).toString('base64')}`;
const WEB = 'https://videos.example.test';

interface Call {
	url: string;
	method: string;
	body: string;
	headers: Record<string, string>;
}

/** A fetch that answers by URL prefix and records every call. */
function fakeFetch(routes: Array<[string | RegExp, (call: Call) => Response | Promise<Response>]>) {
	const calls: Call[] = [];
	const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = String(input);
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((v, k) => (headers[k] = v));
		const body = typeof init.body === 'string' ? init.body : init.body ? '[binary]' : '';
		const call = { url, method: init.method ?? 'GET', body, headers };
		calls.push(call);
		const hit = routes.find(([p]) => (typeof p === 'string' ? url.startsWith(p) : p.test(url)));
		if (!hit) return new Response('not mocked', { status: 599 });
		return hit[1](call);
	}) as typeof fetch;
	return { f, calls };
}

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } });

function makeEnv() {
	const db = new SqliteD1();
	const queue = new MemoryQueue();
	const channels = new MemoryBucket({ ch1: { id: 'ch1', name: 'Noor Channel', nameLocalized: { ar: 'قناة نور' }, handle: 'noor' } });
	const videos = new MemoryBucket({
		v1: videoFixture({ id: 'v1', channelId: 'ch1', title: 'Friday reminder', titleLocalized: { ar: 'تذكير الجمعة' }, duration: 120, encodeProgress: 100, status: 4, isEncoded: true }),
		priv: videoFixture({ id: 'priv', channelId: 'ch1', title: 'Hidden', isPublic: false }),
	});
	const env = {
		SEARCH_DB: db,
		SOCIAL_TOKEN_KEK: KEK,
		queue,
		channels,
		videos,
		VIDEOS_WEB_URL: WEB,
		ENVIRONMENT: 'test',
	} as unknown as SocialEnv;
	return { env, db, queue, channels, videos };
}

async function connect(env: SocialEnv, network: 'x' | 'telegram' | 'bluesky' | 'mastodon', extra: Record<string, unknown> = {}, expiresAt: number | null = null) {
	const a = await upsertAccount(env, {
		channelId: 'ch1',
		network,
		remoteId: network === 'telegram' ? '-100123' : `${network}-remote`,
		handle: network === 'telegram' ? '@noorchan' : 'noor',
		displayName: 'Noor',
		instance: network === 'mastodon' ? 'masto.example' : null,
		language: 'en',
		tokenCiphertext: null,
		tokenExpiresAt: expiresAt,
		connectedBy: 'owner',
	});
	if (network !== 'telegram') {
		const tokens = { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt, ...(network === 'mastodon' ? { instance: 'masto.example' } : {}), ...extra };
		await env.SEARCH_DB!.prepare('UPDATE social_accounts SET token_ciphertext = ? WHERE id = ?').bind(await sealJson(env, tokens, tokenBound(a.id)), a.id).run();
	}
	return a;
}

async function enableAll(env: SocialEnv, xCap = 0) {
	await writeSetting(env, 'platform', JSON.stringify(normalizeSocialSettings({ networks: { x: { enabled: true } }, xMonthlyCapUsd: xCap })), 'admin');
}

describe('planning an event', () => {
	let t: ReturnType<typeof makeEnv>;
	beforeEach(() => (t = makeEnv()));

	it('plans one delivery per enabled rule, queues it, and never twice for the same event', async () => {
		const m = await connect(t.env, 'mastodon');
		const tg = await connect(t.env, 'telegram');
		await saveRule(t.env, m.id, { event: 'video', enabled: true, format: 'link', includeLink: true });
		await saveRule(t.env, tg.id, { event: 'video', enabled: false, format: 'link', includeLink: true });
		await saveRule(t.env, tg.id, { event: 'short', enabled: true, format: 'link', includeLink: true });

		assert.deepEqual(await planEvent(t.env, 'ch1', 'video', 'v1'), { posts: 1, webhooks: 0 });
		assert.equal(t.queue.messages.length, 1);
		assert.equal(t.queue.messages[0].payload.kind, 'post');
		// A redelivered queue message plans nothing new
		assert.deepEqual(await planEvent(t.env, 'ch1', 'video', 'v1'), { posts: 0, webhooks: 0 });
		assert.equal(t.queue.messages.length, 1);
	});

	it('plans nothing for content that is not public', async () => {
		const m = await connect(t.env, 'mastodon');
		await saveRule(t.env, m.id, { event: 'video', enabled: true, format: 'link', includeLink: true });
		assert.deepEqual(await planEvent(t.env, 'ch1', 'video', 'priv'), { posts: 0, webhooks: 0 });
		assert.deepEqual(await planEvent(t.env, 'ch1', 'video', 'missing'), { posts: 0, webhooks: 0 });
	});
});

describe('posting', () => {
	let t: ReturnType<typeof makeEnv>;
	beforeEach(() => (t = makeEnv()));

	async function planned(network: 'x' | 'telegram' | 'bluesky' | 'mastodon', rule: { format?: 'link' | 'video'; includeLink?: boolean } = {}, expiresAt: number | null = null) {
		const a = await connect(t.env, network, {}, expiresAt);
		await saveRule(t.env, a.id, { event: 'video', enabled: true, format: rule.format ?? 'link', includeLink: rule.includeLink ?? true });
		await planEvent(t.env, 'ch1', 'video', 'v1');
		return { account: a, deliveryId: t.queue.messages.at(-1).payload.deliveryId as string };
	}

	it('Mastodon: posts the default template with the short link and an idempotency key', async () => {
		const { deliveryId } = await planned('mastodon');
		const net = fakeFetch([['https://masto.example/api/v1/statuses', () => json({ id: '777', url: 'https://masto.example/@noor/777' })]]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const call = net.calls.find((c) => c.url.endsWith('/statuses'))!;
		const body = JSON.parse(call.body);
		assert.match(body.status, /^Friday reminder\n\nhttps?:\/\//);
		assert.equal(body.visibility, 'public');
		assert.equal(call.headers['idempotency-key'], deliveryId);
		assert.equal(call.headers.authorization, 'Bearer at-1');
		const d = (await readDelivery(t.env, deliveryId))!;
		assert.equal(d.status, 'sent');
		assert.equal(d.remote_url, 'https://masto.example/@noor/777');
		// Sent is final: another attempt (a duplicate queue message) does nothing
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'skipped' });
	});

	it("Mastodon: the post is cut to the instance's own limit, read once and cached (#1593)", async () => {
		const { deliveryId } = await planned('mastodon');
		await saveTemplate(t.env, 'ch1', { event: 'video', lang: 'en', body: `${'long text '.repeat(70)}{url}` }, 'owner');
		const net = fakeFetch([
			['https://masto.example/api/v2/instance', () => json({ configuration: { statuses: { max_characters: 1000 } } })],
			['https://masto.example/api/v1/statuses', () => json({ id: '1' })],
		]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const status = JSON.parse(net.calls.find((c) => c.url.endsWith('/statuses'))!.body).status as string;
		// 700 characters of text + the link: over the default 500, within this instance's 1,000, so nothing is cut
		assert.ok(!status.includes('…'), 'not cut at 500');
		assert.ok(status.length > 500);
		assert.equal((await readMastodonLimits(t.env, ['masto.example'])).get('masto.example')?.maxChars, 1000);
		// Cached: the next post doesn't ask the instance again
		const again = fakeFetch([['https://masto.example/api/v1/statuses', () => json({ id: '2' })]]);
		assert.equal(await mastodonCharLimit(t.env, 'masto.example', again.f), 1000);
		assert.equal(again.calls.length, 0);
	});

	it('Mastodon: a smaller instance limit cuts the post to it; an unknown limit keeps the default 500', async () => {
		const small = fakeFetch([['https://small.example/api/v2/instance', () => json({ configuration: { statuses: { max_characters: 300 } } })]]);
		assert.equal(await mastodonCharLimit(t.env, 'small.example', small.f), 300);
		const silent = fakeFetch([['https://silent.example/api/v2/instance', () => json({}, 503)]]);
		assert.equal(await mastodonCharLimit(t.env, 'silent.example', silent.f), null);
		const values = { title: 'word '.repeat(150).trim(), channel: 'Noor', url: 'https://s.example/v/v1', text: '' };
		const base = { template: '{title}\n\n{url}', values, network: 'mastodon' as const, event: 'video' as const, format: 'link' as const, includeLink: false };
		const cut300 = composePostText({ ...base, limit: 300 });
		assert.equal(cut300.limit, 300);
		assert.ok(cut300.cut && cut300.length <= 300);
		assert.equal(composePostText({ ...base, limit: null }).limit, 500);
		// A stale cache is read again; if the instance can't be reached, the last known limit stays
		const later = Date.now() + MASTODON_LIMIT_TTL_MS + 1;
		const down = fakeFetch([]);
		assert.equal(await mastodonCharLimit(t.env, 'small.example', down.f, later), 300);
		assert.equal(down.calls.length, 1);
	});

	it('Arabic accounts post the Arabic title and the Arabic template', async () => {
		const { account, deliveryId } = await planned('mastodon');
		await t.env.SEARCH_DB!.prepare("UPDATE social_accounts SET language = 'ar' WHERE id = ?").bind(account.id).run();
		await saveTemplate(t.env, 'ch1', { event: 'video', lang: 'ar', body: 'جديد: {title}\n{url}' }, 'owner');
		const net = fakeFetch([['https://masto.example/api/v1/statuses', () => json({ id: '1' })]]);
		await attemptPost(t.env, deliveryId, net.f);
		const body = JSON.parse(net.calls.find((c) => c.url.endsWith('/statuses'))!.body);
		assert.match(body.status, /^جديد: تذكير الجمعة\n/);
		assert.equal(body.language, 'ar');
	});

	it("Telegram: the bot sends the video's cover as the photo, the text and link as its caption", async () => {
		await writeCredentials(t.env, 'telegram', { botToken: '123:abc', botUsername: 'aun_bot', webhookSecret: 's' } as never, 'admin');
		const { deliveryId } = await planned('telegram');
		const net = fakeFetch([
			[`${WEB}/thumb/v1.jpg`, () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]), { status: 200, headers: { 'content-type': 'image/jpeg' } })],
			['https://api.telegram.org/bot123:abc/sendPhoto', () => json({ ok: true, result: { message_id: 55, chat: { id: -100123, username: 'noorchan' } } })],
		]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		assert.deepEqual(net.calls.map((c) => c.url), [`${WEB}/thumb/v1.jpg`, 'https://api.telegram.org/bot123:abc/sendPhoto']);
		const row = (await readDelivery(t.env, deliveryId))!;
		assert.equal(row.remote_url, 'https://t.me/noorchan/55');
		assert.equal(row.last_error, null);
	});

	it('Telegram: no cover to download falls back to the large link preview, and the sent delivery says why', async () => {
		await writeCredentials(t.env, 'telegram', { botToken: '123:abc', botUsername: 'aun_bot', webhookSecret: 's' } as never, 'admin');
		const { deliveryId } = await planned('telegram');
		const net = fakeFetch([['https://api.telegram.org/bot123:abc/sendMessage', () => json({ ok: true, result: { message_id: 56, chat: { id: -100123, username: 'noorchan' } } })]]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		assert.deepEqual(net.calls.map((c) => c.url), [`${WEB}/thumb/v1.jpg`, `${WEB}/og/v/v1.jpg`, 'https://api.telegram.org/bot123:abc/sendMessage']);
		const body = JSON.parse(net.calls[2]!.body);
		assert.equal(body.chat_id, '-100123');
		assert.equal(body.link_preview_options.prefer_large_media, true);
		const row = (await readDelivery(t.env, deliveryId))!;
		assert.equal(row.status, 'sent');
		assert.equal(row.remote_url, 'https://t.me/noorchan/56');
		assert.match(row.last_error ?? '', /^cover_not_sent: cover 1: .*HTTP 599; cover 2: .*HTTP 599; sent with Telegram's link preview$/);
	});

	it('Telegram: a bot that lost its rights marks the connection for reconnecting', async () => {
		await writeCredentials(t.env, 'telegram', { botToken: '123:abc', botUsername: 'aun_bot', webhookSecret: 's' } as never, 'admin');
		const { account, deliveryId } = await planned('telegram');
		const net = fakeFetch([['https://api.telegram.org/', () => json({ ok: false, error_code: 403, description: 'Forbidden: bot is not a member of the channel chat' }, 403)]]);
		const r = await attemptPost(t.env, deliveryId, net.f);
		assert.equal(r.outcome, 'failed');
		assert.match(r.error!, /^reconnect_needed/);
		assert.equal((await readAccount(t.env, account.id))!.status, 'needs_reconnect');
	});

	it("a network's 429 is retried with its Retry-After", async () => {
		const { deliveryId } = await planned('mastodon');
		const net = fakeFetch([['https://masto.example/', () => json({ error: 'Too many requests' }, 429, { 'retry-after': '120' })]]);
		const r = await attemptPost(t.env, deliveryId, net.f);
		assert.equal(r.outcome, 'retry');
		assert.equal(r.retryAfterSeconds, 120);
		// The next attempt may claim it again
		const ok = fakeFetch([['https://masto.example/', () => json({ id: '9' })]]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, ok.f), { outcome: 'sent' });
		assert.equal((await readDelivery(t.env, deliveryId))!.attempts, 2);
	});

	it('the admin kill switch blocks posting without calling the network', async () => {
		const { deliveryId } = await planned('mastodon');
		await writeSetting(t.env, 'platform', JSON.stringify({ enabled: false }), 'admin');
		const net = fakeFetch([]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'blocked', error: 'paused_by_admin' });
		assert.equal(net.calls.length, 0);
	});

	it('content made private after planning is never posted', async () => {
		const { deliveryId } = await planned('mastodon');
		const v = JSON.parse(t.videos.store.get('v1')!);
		t.videos.store.set('v1', JSON.stringify({ ...v, isPublic: false }));
		const net = fakeFetch([]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'skipped' });
		assert.equal((await readDelivery(t.env, deliveryId))!.status, 'cancelled');
		assert.equal(net.calls.length, 0);
	});

	it('the last failure is kept for Studio', async () => {
		const { deliveryId } = await planned('mastodon');
		const net = fakeFetch([['https://masto.example/', () => json({ error: 'down' }, 503)]]);
		await attemptPost(t.env, deliveryId, net.f);
		const d = (await giveUpPost(t.env, deliveryId, 'Mastodon post: HTTP 503 down'))!;
		assert.equal(d.status, 'failed');
		assert.match(d.last_error!, /HTTP 503/);
	});

	it('the admin overview names the channel and gives the reason, keeping the raw text', async () => {
		const { deliveryId } = await planned('mastodon');
		await giveUpPost(t.env, deliveryId, 'media is 112 MB; mastodon takes up to 40 MB');
		const res = await socialInternalRouter.request('/admin', {}, t.env as never);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { recentFailures: Array<Record<string, unknown>> };
		const f = body.recentFailures.find((r) => r.id === deliveryId)!;
		assert.equal(f.channel_name, 'Noor Channel');
		assert.deepEqual(f.channel_name_localized, { ar: 'قناة نور' });
		assert.equal(f.reason, 'video_too_large');
		assert.match(String(f.last_error), /112 MB/);
	});
});

describe('failures explained (Studio and the admin page)', () => {
	it('maps stored errors to a reason, never shows raw codes', () => {
		assert.equal(socialFailureReason('reconnect_needed: token revoked'), 'reconnect_needed');
		assert.equal(socialFailureReason('x publish: HTTP 401 Unauthorized'), 'reconnect_needed');
		assert.equal(socialFailureReason('auth: token expired'), 'reconnect_needed');
		assert.equal(socialFailureReason('media is 112 MB; bluesky takes up to 50 MB'), 'video_too_large');
		assert.equal(socialFailureReason('x_budget_reached'), 'x_budget_reached');
		assert.equal(socialFailureReason('Mastodon post: HTTP 503 down'), 'generic');
		assert.equal(socialFailureReason(null), 'generic');
	});
});

describe('X: paid posts under the admin cap', () => {
	let t: ReturnType<typeof makeEnv>;
	beforeEach(() => (t = makeEnv()));

	async function xDelivery(cap: number, rule: { format: 'link' | 'video'; includeLink: boolean } = { format: 'link', includeLink: true }) {
		await enableAll(t.env, cap);
		await writeCredentials(t.env, 'x', { clientId: 'cid', clientSecret: 'cs' }, 'admin');
		const a = await connect(t.env, 'x', {}, Date.now() + 3600_000);
		await saveRule(t.env, a.id, { event: 'video', enabled: true, ...rule });
		await planEvent(t.env, 'ch1', 'video', 'v1');
		return { account: a, deliveryId: t.queue.messages.at(-1).payload.deliveryId as string };
	}

	it('X is off and the cap is $0 until an admin sets them', async () => {
		const a = await connect(t.env, 'x');
		await saveRule(t.env, a.id, { event: 'video', enabled: true, format: 'link', includeLink: true });
		await planEvent(t.env, 'ch1', 'video', 'v1');
		const r = await attemptPost(t.env, t.queue.messages[0].payload.deliveryId, fakeFetch([]).f);
		assert.deepEqual(r, { outcome: 'blocked', error: 'paused_by_admin' });
	});

	it('a link post costs the link price and is recorded against the month', async () => {
		const { deliveryId } = await xDelivery(10);
		const net = fakeFetch([['https://api.x.com/2/tweets', () => json({ data: { id: '1850' } })]]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		assert.deepEqual(await readSpend(t.env, 'x'), { costMicros: X_LINK_POST_COST_MICROS, posts: 1 });
		assert.equal((await readDelivery(t.env, deliveryId))!.remote_url, 'https://x.com/noor/status/1850');
	});

	it('a spent cap keeps the post queued, waiting: the creator sees "Waiting" and never the cap; it calls nothing', async () => {
		const { deliveryId } = await xDelivery(0.1);
		const net = fakeFetch([]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'waiting', error: 'x_budget_reached', flagAdmin: true });
		assert.equal(net.calls.length, 0);
		assert.deepEqual(await readSpend(t.env, 'x'), { costMicros: 0, posts: 0 });
		// Stored for the admin (Jobs, Errors): queued with the reason
		const row = (await readDelivery(t.env, deliveryId))!;
		assert.equal(row.status, 'queued');
		assert.equal(row.last_error, 'x_budget_reached');
		// Studio: waiting, no reason, no word of a cap
		const [shown] = await listDeliveries(t.env, 'ch1');
		assert.equal(shown!.status, 'queued');
		assert.equal(shown!.error, undefined);
		// A post held 'blocked' by the cap before posts waited queued reads the same
		const old = deliveryView({ ...row, status: 'blocked' });
		assert.equal(old.status, 'queued');
		assert.equal(old.error, undefined);
		// Another reason is still shown as it is
		assert.equal(deliveryView({ ...row, status: 'blocked', last_error: 'paused_by_admin' }).status, 'blocked');
	});

	it('posts waiting for the cap go out on their own once it has room: nothing while it is spent, then oldest first', async () => {
		const { deliveryId } = await xDelivery(0.1);
		await attemptPost(t.env, deliveryId, fakeFetch([]).f);
		const sent = () => t.queue.messages.filter((m: { payload?: { deliveryId?: string } }) => m.payload?.deliveryId === deliveryId).length;
		const before = sent();
		// Still spent (the month's posts used the whole cap): nothing is sent on
		await t.env.SEARCH_DB!.prepare('UPDATE social_spend SET cost_micros = ? WHERE month = ? AND network = ?').bind(100_000, spendMonth(), 'x').run();
		assert.deepEqual(await wakeXCapDeliveries(t.env), { woken: 0, waiting: 1 });
		assert.equal(sent(), before);
		// A post held 'blocked' by the cap before this change waits too, and is woken the same way
		await t.env.SEARCH_DB!.prepare("UPDATE social_deliveries SET status = 'blocked' WHERE id = ?").bind(deliveryId).run();
		// The admin raises the cap (or a new month starts): it is sent on once, as a queued post
		await enableAll(t.env, 10);
		assert.deepEqual(await wakeXCapDeliveries(t.env, { minAgeMs: 30 * 60_000, now: Date.now() + 3600_000 }), { woken: 1, waiting: 1 });
		assert.equal(sent(), before + 1);
		assert.equal((await readDelivery(t.env, deliveryId))!.status, 'queued');
		// Woken again before it ran (a second cron): it is already sent on, nothing twice
		assert.deepEqual(await wakeXCapDeliveries(t.env, { minAgeMs: 30 * 60_000 }), { woken: 0, waiting: 1 });
		// It runs and posts
		const net = fakeFetch([['https://api.x.com/2/tweets', () => json({ data: { id: '1851' } })]]);
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		assert.deepEqual(await wakeXCapDeliveries(t.env), { woken: 0, waiting: 0 });
	});

	it('a wake takes the posts waiting longest since their last try first, so link posts held from 90% never keep others behind them', async () => {
		const { deliveryId } = await xDelivery(0.1);
		await attemptPost(t.env, deliveryId, fakeFetch([]).f);
		const db = t.env.SEARCH_DB!;
		const row = (await readDelivery(t.env, deliveryId))!;
		// A full page of older posts, all tried a moment ago; the newer one has waited an hour since its try
		const now = Date.now();
		for (let i = 0; i < X_CAP_WAKE_PAGE; i++) {
			await db
				.prepare(
					`INSERT INTO social_deliveries (id, channel_id, account_id, network, event, entity_id, format, include_link, status, last_error, created_at, updated_at)
					 VALUES (?, ?, ?, 'x', 'video', ?, 'link', 1, 'queued', ?, ?, ?)`,
				)
				.bind(`old${i}`, row.channel_id, row.account_id, `vold${i}`, X_CAP_WAITING, row.created_at - 86_400_000, now - 1_000)
				.run();
		}
		await db.prepare('UPDATE social_deliveries SET updated_at = ? WHERE id = ?').bind(now - 3600_000, deliveryId).run();
		await enableAll(t.env, 10);
		const before = t.queue.messages.length;
		assert.deepEqual(await wakeXCapDeliveries(t.env, { now }), { woken: X_CAP_WAKE_PAGE, waiting: X_CAP_WAKE_PAGE + 1 });
		assert.equal(t.queue.messages[before].payload.deliveryId, deliveryId);
	});

	it('raising the X cap in the admin settings sends the waiting posts on at once', async () => {
		const { deliveryId } = await xDelivery(0.1);
		await attemptPost(t.env, deliveryId, fakeFetch([]).f);
		const res = await socialInternalRouter.request(
			'/admin/settings',
			{ method: 'PUT', headers: { 'content-type': 'application/json', 'X-Admin-Actor': 'admin' }, body: JSON.stringify({ networks: { x: { enabled: true } }, xMonthlyCapUsd: 10 }) },
			t.env,
		);
		assert.equal(res.status, 200);
		assert.deepEqual(((await res.json()) as { xWake?: unknown }).xWake, { woken: 1, waiting: 1 });
	});

	it('from 90% of the cap link posts pause first', async () => {
		const { deliveryId } = await xDelivery(1);
		await t.env.SEARCH_DB!.prepare('INSERT INTO social_spend (month, network, cost_micros, posts) VALUES (?, ?, ?, 1)').bind(spendMonth(), 'x', 750_000).run();
		const r = await attemptPost(t.env, deliveryId, fakeFetch([]).f);
		assert.equal(r.error, 'x_budget_reached');
	});

	it('a failed post gives its reservation back', async () => {
		const { deliveryId } = await xDelivery(10);
		const net = fakeFetch([['https://api.x.com/2/tweets', () => json({ title: 'Service Unavailable' }, 503)]]);
		assert.equal((await attemptPost(t.env, deliveryId, net.f)).outcome, 'retry');
		assert.equal((await readSpend(t.env, 'x')).costMicros, 0);
	});

	it('an expired token is refreshed and saved before posting', async () => {
		await enableAll(t.env, 10);
		await writeCredentials(t.env, 'x', { clientId: 'cid', clientSecret: 'cs' }, 'admin');
		const a = await connect(t.env, 'x', {}, Date.now() + 30_000);
		await saveRule(t.env, a.id, { event: 'video', enabled: true, format: 'link', includeLink: true });
		await planEvent(t.env, 'ch1', 'video', 'v1');
		const net = fakeFetch([
			['https://api.x.com/2/oauth2/token', () => json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 7200, scope: 'tweet.write' })],
			['https://api.x.com/2/tweets', () => json({ data: { id: '1' } })],
		]);
		assert.deepEqual(await attemptPost(t.env, t.queue.messages[0].payload.deliveryId, net.f), { outcome: 'sent' });
		assert.match(net.calls[0].body, /grant_type=refresh_token/);
		assert.match(net.calls[0].body, /refresh_token=rt-1/);
		assert.equal(net.calls[1].headers.authorization, 'Bearer at-2');
		assert.ok((await readAccount(t.env, a.id))!.token_expires_at! > Date.now() + 3600_000);
	});

	it('a refused refresh asks the creator to reconnect', async () => {
		await enableAll(t.env, 10);
		await writeCredentials(t.env, 'x', { clientId: 'cid', clientSecret: 'cs' }, 'admin');
		const a = await connect(t.env, 'x', {}, Date.now() - 1000);
		await saveRule(t.env, a.id, { event: 'video', enabled: true, format: 'link', includeLink: true });
		await planEvent(t.env, 'ch1', 'video', 'v1');
		const net = fakeFetch([['https://api.x.com/2/oauth2/token', () => json({ error: 'invalid_grant', error_description: 'Value passed for the token was invalid.' }, 400)]]);
		const r = await attemptPost(t.env, t.queue.messages[0].payload.deliveryId, net.f);
		assert.match(r.error!, /^reconnect_needed/);
		assert.equal((await readAccount(t.env, a.id))!.status, 'needs_reconnect');
		assert.equal((await readSpend(t.env, 'x')).costMicros, 0);
	});
});

describe('composing a post', () => {
	const content: SocialContent = {
		event: 'video',
		entityId: 'v1',
		channelId: 'ch1',
		channel: { id: 'ch1', name: { en: 'Noor', ar: 'نور' }, url: `${WEB}/en/@noor` },
		title: { en: 'Friday reminder', ar: 'تذكير الجمعة' },
		url: { en: 'https://s.example/v/v1', ar: 'https://s.example/v/v1?lang=ar' },
		canonicalUrl: { en: `${WEB}/en/video/v1`, ar: `${WEB}/ar/video/v1` },
		thumbnailUrl: `${WEB}/thumb/v1.jpg`,
		video: { url: 'https://media.example/v1.mp4', durationSeconds: 120, width: 1920, height: 1080 },
	};
	const d = (o: Record<string, unknown>) => ({ id: 'sd_1', network: 'x', format: 'video', include_link: 0, event: 'video', ...o }) as never;

	it('an X video post leaves the link out (the cheaper price) unless the rule adds it', async () => {
		const plain = await composePost(content, d({}), 'en', '{title}\n\n{url}', async () => 1000);
		assert.equal(plain.request.text, 'Friday reminder');
		assert.equal(plain.hasUrl, false);
		assert.ok(plain.request.video);
		const linked = await composePost(content, d({ include_link: 1 }), 'en', '{title}\n\n{url}', async () => 1000);
		assert.equal(linked.hasUrl, true);
	});

	it('a video longer than the network takes fails with "switch to a link post"; no silent fallback', async () => {
		const long = { ...content, video: { ...content.video!, durationSeconds: 400 } };
		await assert.rejects(composePost(long, d({ network: 'bluesky' }), 'en', '{title}', async () => 1000), /video_too_long.*Switch this post to a link post/);
		await assert.rejects(composePost(content, d({ network: 'telegram' }), 'en', '{title}', async () => 60 * 1048576), /video_too_large/);
	});

	it('text is cut to the network limit, keeping the link', async () => {
		const longTitle = { ...content, title: { en: 'word '.repeat(200), ar: 'x' } };
		const r = await composePost(longTitle, d({ network: 'bluesky', format: 'link' }), 'en', '{title}\n\n{url}', async () => null);
		assert.ok([...new Intl.Segmenter().segment(r.request.text)].length <= 300);
		assert.ok(r.request.text.endsWith(content.url.en));
	});

	it("Studio's preview (composePostText) is exactly what the sender posts, cut the same way", async () => {
		const long = { ...content, title: { en: 'A long title '.repeat(40), ar: 'عنوان طويل جدًا '.repeat(40) } };
		const templates = ['{title}\n\n{url}', '{channel}: {title}\n{url}', '{title}', '{url}'];
		for (const network of ['x', 'telegram', 'bluesky', 'mastodon'] as const) {
			for (const format of ['video', 'link'] as const) {
				for (const include_link of [0, 1]) {
					for (const language of ['en', 'ar'] as const) {
						for (const template of templates) {
							for (const c of [content, long]) {
								const limit = network === 'mastodon' ? 1000 : null;
								const sent = await composePost(c, d({ network, format, include_link }), language, template, async () => 1000, limit);
								const preview = composePostText({
									template,
									values: { title: c.title[language], channel: c.channel.name[language], url: c.url[language], text: '' },
									network,
									event: 'video',
									format,
									includeLink: !!include_link,
									limit,
								});
								assert.equal(preview.text, sent.request.text, `${network} ${format} ${include_link} ${language} ${template}`);
								assert.ok(preview.length <= preview.limit);
								assert.equal(preview.cut, preview.fullLength > preview.limit);
							}
						}
					}
				}
			}
		}
	});

	it('live and post events are always link posts', async () => {
		const r = await composePost({ ...content, event: 'live' }, d({ event: 'live', network: 'mastodon' }), 'en', '{title} {url}', async () => null);
		assert.equal(r.request.video, undefined);
		assert.equal(r.request.link, content.url.en);
	});

	it('the cost of an X post depends on the link', () => {
		assert.equal(X_POST_COST_MICROS, 15_000);
		assert.equal(X_LINK_POST_COST_MICROS, 200_000);
	});
});

describe('outgoing webhooks', () => {
	let t: ReturnType<typeof makeEnv>;
	beforeEach(() => (t = makeEnv()));

	async function hook(events = 'video.published', url = 'https://hooks.zapier.test/catch/1') {
		const id = 'wh_1';
		await t.env.SEARCH_DB!.prepare(
			`INSERT INTO social_webhooks (id, channel_id, url, events, secret_ciphertext, enabled, failure_count, created_by, created_at, updated_at) VALUES (?, 'ch1', ?, ?, ?, 1, 0, 'owner', 1, 1)`,
		)
			.bind(id, url, events, await sealText(t.env, 'whsec_test', webhookSecretBound(id)))
			.run();
		return id;
	}

	it('a subscribed event is delivered signed, with the public facts only', async () => {
		await hook();
		assert.deepEqual(await planEvent(t.env, 'ch1', 'video', 'v1'), { posts: 0, webhooks: 1 });
		const id = t.queue.messages[0].payload.deliveryId;
		const net = fakeFetch([['https://hooks.zapier.test/', () => new Response('ok')]]);
		assert.deepEqual(await attemptWebhook(t.env, id, net.f), { outcome: 'sent' });
		const call = net.calls[0];
		assert.equal(call.headers['x-aun-event'], 'video.published');
		assert.equal(call.headers['x-aun-delivery'], id);
		assert.ok(await verifyWebhookSignature('whsec_test', call.body, call.headers['x-aun-signature'], Math.floor(Date.now() / 1000)));
		assert.ok(!(await verifyWebhookSignature('other', call.body, call.headers['x-aun-signature'], Math.floor(Date.now() / 1000))));
		const payload = JSON.parse(call.body);
		assert.equal(payload.data.title, 'Friday reminder');
		assert.equal(payload.data.titleLocalized.ar, 'تذكير الجمعة');
		assert.equal(payload.data.thumbnailUrl, `${WEB}/thumb/v1.jpg`);
		assert.equal(payload.channel.url, `${WEB}/en/@noor`);
		assert.equal((await readWebhook(t.env, 'wh_1'))!.last_status, '200');
	});

	it('5 test deliveries a minute per person, sent at once', async (ctx) => {
		ctx.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 5, 12, 0, 30) });
		const id = await hook();
		const env = { ...t.env, channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'owner', name: 'Noor' } }) };
		const app = new Hono();
		app.use('*', async (c, next) => { c.set('userId' as never, 'owner' as never); await next(); });
		app.route('/api/social', socialRouter as never);
		const send = () => Promise.resolve(app.request(`/api/social/channel/ch1/webhooks/${id}/test`, { method: 'POST' }, env as never));
		const answers = await Promise.all(Array.from({ length: 9 }, send));
		assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 429, 429, 429, 429]);
		assert.deepEqual(await answers.find((r) => r.status === 429)!.json(), { error: 'rate_limited' });
		assert.equal(t.queue.messages.length, 5);
	});

	it('refuses an old stored webhook destination before dispatching', async () => {
		await hook('video.published', 'https://videos.alummahnow.net./receiver');
		await planEvent(t.env, 'ch1', 'video', 'v1');
		const id = t.queue.messages[0].payload.deliveryId;
		const fetcher = fakeFetch([]);
		assert.deepEqual(await attemptWebhook(t.env, id, fetcher.f), { outcome: 'failed', error: 'own_host' });
		assert.deepEqual(fetcher.calls, []);
	});

	it('an unsubscribed event plans nothing', async () => {
		await hook('post.published');
		assert.deepEqual(await planEvent(t.env, 'ch1', 'video', 'v1'), { posts: 0, webhooks: 0 });
	});

	it('5xx and 429 retry; other 4xx fail; 410 Gone switches the hook off', async () => {
		await hook();
		await planEvent(t.env, 'ch1', 'video', 'v1');
		const id = t.queue.messages[0].payload.deliveryId;
		const r1 = await attemptWebhook(t.env, id, fakeFetch([['https://hooks', () => new Response('', { status: 503, headers: { 'retry-after': '60' } })]]).f);
		assert.deepEqual(r1, { outcome: 'retry', error: 'HTTP 503', retryAfterSeconds: 60 });
		const r2 = await attemptWebhook(t.env, id, fakeFetch([['https://hooks', () => new Response('', { status: 400 })]]).f);
		assert.deepEqual(r2, { outcome: 'failed', error: 'HTTP 400' });
		assert.ok(await requeueWebhookDelivery(t.env, id));
		const r3 = await attemptWebhook(t.env, id, fakeFetch([['https://hooks', () => new Response('', { status: 410 })]]).f);
		assert.equal(r3.outcome, 'failed');
		const w = (await readWebhook(t.env, 'wh_1'))!;
		assert.equal(w.enabled, 0);
		assert.match(w.last_status!, /410/);
	});

	it('redirects are not followed and a network error retries', async () => {
		await hook();
		await planEvent(t.env, 'ch1', 'video', 'v1');
		const id = t.queue.messages[0].payload.deliveryId;
		let redirect: RequestRedirect | undefined;
		const f = (async (_u: RequestInfo | URL, init?: RequestInit) => {
			redirect = init?.redirect;
			throw new TypeError('connection reset');
		}) as typeof fetch;
		const r = await attemptWebhook(t.env, id, f);
		assert.equal(redirect, 'manual');
		assert.equal(r.outcome, 'retry');
		assert.match(r.error!, /connection reset/);
	});
});

describe('the networks Help may name (public)', () => {
	it('lists only networks that are switched on and set up, and none when posting is off', async () => {
		const { env } = makeEnv();
		const list = async () => ((await (await socialRouter.request('/networks', {}, env as never)).json()) as { networks: string[] }).networks;
		// Defaults: X off; Bluesky and Mastodon need no site credentials; Telegram needs the bot
		assert.deepEqual(await list(), ['bluesky', 'mastodon']);
		await writeSetting(env, 'platform', JSON.stringify(normalizeSocialSettings({ enabled: false })), 'test');
		assert.deepEqual(await list(), []);
	});
});

it('validates legacy Studio social requests before applying their settings', async () => {
	const { Hono } = await import('hono');
	const t = makeEnv();
	await t.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'owner', name: 'Fixture' }));
	const linked = await connect(t.env, 'mastodon');
	await saveRule(t.env, linked.id, { event: 'video', enabled: true, format: 'link', includeLink: true });
	await planEvent(t.env, 'ch1', 'video', 'v1');
	const delivery = t.queue.messages.at(-1)!.payload.deliveryId;
	const app = new Hono();
	app.use('*', async (c, next) => { c.set('userId' as never, 'owner' as never); await next(); });
	app.route('/', socialRouter as never);

	const webhook = await app.request('/channel/ch1/webhooks', {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.org/feed', events: ['video.published'] }),
	}, t.env as never);
	assert.equal(webhook.status, 201);
	const webhookId = (await webhook.json() as { webhook: { id: string } }).webhook.id;
	const cases = [
		['POST', '/channel/ch1/connect', { network: 'mastodon', instance: [] }],
		['POST', '/channel/ch1/connect/confirm', { id: true }],
		['PATCH', '/channel/ch1/accounts/' + linked.id, { rules: [{ event: 'video', enabled: 'false', format: 'link' }] }],
		['PUT', '/channel/ch1/templates', { templates: [null] }],
		['GET', '/channel/ch1/deliveries?limit=1.5', undefined],
		['GET', '/channel/ch1/share-kit/v1?clip=other%2Fvideo', undefined],
		['POST', '/channel/ch1/deliveries/' + delivery + '/retry', { format: {} }],
		['POST', '/channel/ch1/webhooks', { url: ['https://example.org/feed'], events: ['video.published'] }],
		['PATCH', '/channel/ch1/webhooks/' + webhookId, { enabled: 'false' }],
	] as const;
	for (const [method, path, body] of cases) {
		const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, t.env as never);
		assert.equal(response.status, 400, path);
	}
});

it('validates legacy internal social requests', async () => {
	const { env } = makeEnv();
	const cases = [
		['POST', '/events', { channelId: [], event: 'video', entityId: 'v1' }],
		['POST', '/deliveries/fixture/attempt', { kind: 'other' }],
		['POST', '/deliveries/fixture/give-up', { error: [] }],
		['POST', '/deliveries/retry', { deliveryId: 4 }],
		['PUT', '/admin/settings', []],
		['PUT', '/admin/credentials/x', { clientId: ['fixture'], clientSecret: 'synthetic-secret' }],
	] as const;
	for (const [method, path, body] of cases) {
		const response = await socialInternalRouter.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env as never);
		assert.equal(response.status, 400, path);
	}
});

it('ignores malformed Telegram updates without changing the linked account', async () => {
	const { env } = makeEnv();
	const linked = await connect(env, 'telegram');
	const webhookSecret = 'fixture-webhook-secret';
	await writeCredentials(env, 'telegram', { botToken: '123:abc', botUsername: 'aun_bot', webhookSecret }, 'admin');
	const update = (id: number | string) => socialRouter.request('/webhooks/telegram', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': webhookSecret },
		body: JSON.stringify({ update_id: 1, my_chat_member: { chat: { id, type: 'channel' }, new_chat_member: { status: 'left' } } }),
	}, env as never);
	assert.equal((await update('-100123')).status, 200);
	assert.equal((await readAccount(env, linked.id))?.status, 'active');
	assert.equal((await update(-100123)).status, 200);
	assert.equal((await readAccount(env, linked.id))?.status, 'revoked');
});
