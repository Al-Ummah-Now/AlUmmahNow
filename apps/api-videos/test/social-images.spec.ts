/**
 * Cards and image posts to social (wiki AUN-SOCIAL; owner 2026-12-15 "telegram doesn't allow cards?"): a community
 * post's cards or photos go out as images, in card order, on every network: Telegram albums of up to 10 (caption
 * on the first, a longer text as a reply after them), X / Bluesky / Mastodon 4 to a post with alt text and the rest
 * as replies in a thread. A delivery that makes several posts records each one, so a retry carries on after the last
 * that went out. Every network call is mocked; nothing is posted anywhere.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PostStatus, PostType, PostVisibility, X_LINK_POST_COST_MICROS, X_POST_COST_MICROS, normalizeSocialSettings, planSocialImages, socialPartialProgress, socialPlanPosts } from '@al-ummah/shared-types';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue } from './helpers';
import { sealJson } from '../src/lib/social/crypto';
import { readDelivery, readSpend, requeueDelivery, saveRule, saveTemplate, upsertAccount, writeSetting } from '../src/lib/social/store';
import { attemptPost, composePost, planEvent } from '../src/lib/social/deliver';
import { loadSocialContent, postImages, type SocialContent } from '../src/lib/social/content';
import { previewItems } from '../src/lib/social/feed';
import { tokenBound } from '../src/lib/social/connect';
import { writeCredentials, type SocialEnv } from '../src/lib/social/platform';

const KEK = `1:${Buffer.alloc(32, 7).toString('base64')}`;
const WEB = 'https://videos.example.test';
const CARDS = 'https://cards.example.test';
/** A card image request: compared by origin, not by prefix */
const isCard = (url: string) => new URL(url).origin === CARDS;
const TG = 'https://api.telegram.org/bot123:abc';

interface Call {
	url: string;
	method: string;
	headers: Record<string, string>;
	json?: Record<string, unknown>;
	form?: FormData;
}

/** A fetch that answers by URL and records every call, with JSON bodies parsed and form bodies kept. */
function fakeFetch(route: (call: Call, n: number) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((v, k) => (headers[k] = v));
		const call: Call = { url: String(input), method: init.method ?? 'GET', headers };
		if (typeof init.body === 'string') {
			try {
				call.json = JSON.parse(init.body);
			} catch {
				/* not JSON */
			}
		} else if (init.body instanceof FormData) call.form = init.body;
		calls.push(call);
		return route(call, calls.length);
	}) as typeof fetch;
	return { f, calls };
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const png = (bytes = 64) => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(bytes) } });
const cardUrl = (n: number) => `${CARDS}/api/community/channels/ch1/cards/p1/image?page=${n}`;

function cardsPost(count: number, content = 'Actions are by intentions.\n\nSahih al-Bukhari 1') {
	return {
		id: 'p1',
		channelId: 'ch1',
		userId: 'owner',
		type: PostType.CARDS,
		content,
		slides: Array.from({ length: count }, (_, i) => ({
			id: `p1-${i + 1}`,
			image: { url: cardUrl(i + 1), width: 1080, height: 1350, alt: `Card ${i + 1} text\n\nSahih al-Bukhari 1` },
			heading: null,
			body: null,
			position: 'bottom',
		})),
		designedCard: {},
		likes: 0,
		comments: 0,
		shares: 0,
		views: 0,
		createdAt: '2026-12-15T10:00:00.000Z',
		pinned: false,
		status: PostStatus.PUBLISHED,
		visibility: PostVisibility.PUBLIC,
		commentsEnabled: true,
		channelName: 'Noor Channel',
		channelVerified: false,
	};
}

function makeEnv(post: Record<string, unknown>) {
	const db = new SqliteD1();
	const queue = new MemoryQueue();
	const env = {
		SEARCH_DB: db,
		SOCIAL_TOKEN_KEK: KEK,
		queue,
		channels: new MemoryBucket({ ch1: { id: 'ch1', name: 'Noor Channel', handle: 'noor' } }),
		videos: new MemoryBucket({}),
		community_posts: new MemoryBucket({ 'posts/ch1/p1.json': post }),
		VIDEOS_WEB_URL: WEB,
		ENVIRONMENT: 'test',
	} as unknown as SocialEnv;
	return { env, db, queue };
}

async function connect(env: SocialEnv, network: 'x' | 'telegram' | 'bluesky' | 'mastodon', extra: Record<string, unknown> = {}) {
	const a = await upsertAccount(env, {
		channelId: 'ch1',
		network,
		remoteId: network === 'telegram' ? '-100123' : network === 'bluesky' ? 'did:plc:noor' : `${network}-remote`,
		handle: network === 'telegram' ? '@noorchan' : 'noor',
		displayName: 'Noor',
		instance: network === 'mastodon' ? 'masto.example' : null,
		language: 'en',
		tokenCiphertext: null,
		tokenExpiresAt: null,
		connectedBy: 'owner',
	});
	if (network !== 'telegram') {
		const tokens = { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: null, ...(network === 'mastodon' ? { instance: 'masto.example' } : {}), ...extra };
		await env.SEARCH_DB!.prepare('UPDATE social_accounts SET token_ciphertext = ? WHERE id = ?').bind(await sealJson(env, tokens, tokenBound(a.id)), a.id).run();
	}
	return a;
}

async function plannedPost(env: SocialEnv, queue: MemoryQueue, network: 'x' | 'telegram' | 'bluesky' | 'mastodon', extra: Record<string, unknown> = {}) {
	const a = await connect(env, network, extra);
	await saveRule(env, a.id, { event: 'post', enabled: true, format: 'link', includeLink: false });
	assert.deepEqual(await planEvent(env, 'ch1', 'post', 'p1'), { posts: 1, webhooks: 0 });
	return { account: a, deliveryId: (queue.messages.at(-1) as { payload: { deliveryId: string } }).payload.deliveryId };
}

/** The file names of a form's uploads, in order (image-1.png …). */
const uploads = (form?: FormData) => (form ? [...form.entries()].filter(([, v]) => v instanceof Blob).map(([, v]) => (v as File).name) : []);

describe('planning images (shared-types planSocialImages)', () => {
	const sizes = (network: Parameters<typeof planSocialImages>[0], n: number, textLength = 10, maxImages?: number) => planSocialImages(network, n, { textLength, maxImages }).parts.map((p) => p.count);

	it('fills as few posts as the network allows, evenly, in order', () => {
		assert.deepEqual(sizes('telegram', 1), [1]);
		assert.deepEqual(sizes('telegram', 10), [10]);
		// Never an album of 10 and a lone photo
		assert.deepEqual(sizes('telegram', 11), [6, 5]);
		assert.deepEqual(sizes('telegram', 25), [9, 8, 8]);
		assert.deepEqual(sizes('telegram', 40), [10, 10, 10, 10]);
		assert.deepEqual(sizes('x', 4), [4]);
		assert.deepEqual(sizes('x', 5), [3, 2]);
		assert.deepEqual(sizes('bluesky', 9), [3, 3, 3]);
		// A Mastodon instance's own attachment limit
		assert.deepEqual(sizes('mastodon', 9, 10, 6), [5, 4]);
		const plan = planSocialImages('x', 7, { textLength: 10 });
		assert.deepEqual(plan.parts.map((p) => p.first), [0, 4]);
		assert.deepEqual(plan.parts.map((p) => p.withText), [true, false]);
	});

	it('Telegram: a text longer than a caption (1,024) follows the albums; elsewhere the text rides on the first post', () => {
		const long = planSocialImages('telegram', 12, { textLength: 1025 });
		assert.equal(long.textAfter, true);
		assert.ok(long.parts.every((p) => !p.withText));
		assert.equal(socialPlanPosts(long), 3);
		const fits = planSocialImages('telegram', 12, { textLength: 1024 });
		assert.equal(fits.textAfter, false);
		assert.equal(fits.parts[0]!.withText, true);
		assert.equal(planSocialImages('bluesky', 2, { textLength: 5000 }).textAfter, false);
		// No text: nothing to attach or follow
		const none = planSocialImages('telegram', 3, { textLength: 0 });
		assert.equal(none.textAfter, false);
		assert.equal(none.parts[0]!.withText, false);
		assert.deepEqual(planSocialImages('x', 0, { textLength: 3 }).parts, []);
	});
});

describe('the images a post takes', () => {
	it('a cards post: its cards in order with their text as alt; an image post: its photos; a poll: none', () => {
		const cards = postImages(cardsPost(3) as never);
		assert.deepEqual(cards.map((c) => c.url), [cardUrl(1), cardUrl(2), cardUrl(3)]);
		assert.equal(cards[0]!.alt, 'Card 1 text\n\nSahih al-Bukhari 1');
		assert.equal(cards[0]!.width, 1080);
		// A card without stored alt text uses its overlay text
		const overlay = postImages({ type: PostType.CARDS, slides: [{ id: 's', image: { url: 'https://i.example/1.png', alt: null, width: null, height: null }, heading: 'Heading', body: 'Body', position: 'bottom' }] } as never);
		assert.equal(overlay[0]!.alt, 'Heading\n\nBody');
		const photos = postImages({ type: PostType.IMAGE, images: [{ url: 'https://i.example/a.jpg', width: 800, height: 600, mimeType: 'image/jpeg', size: 1 }] } as never);
		assert.deepEqual(photos, [{ url: 'https://i.example/a.jpg', width: 800, height: 600, alt: null }]);
		assert.deepEqual(postImages({ type: PostType.POLL, images: [{ url: 'https://i.example/a.jpg', width: 1, height: 1, mimeType: 'image/jpeg', size: 1 }] } as never), []);
	});

	it('composing: a post event carries its images; a Quran card still being drawn is retried, not posted bare', async () => {
		const content = {
			event: 'post',
			entityId: 'p1',
			channelId: 'ch1',
			channel: { id: 'ch1', name: { en: 'Noor', ar: 'نور' }, url: `${WEB}/en/@noor` },
			title: { en: 'Card', ar: 'Card' },
			text: 'Card text',
			url: { en: `${WEB}/en/post/p1`, ar: `${WEB}/ar/post/p1` },
			canonicalUrl: { en: `${WEB}/en/post/p1`, ar: `${WEB}/ar/post/p1` },
			images: postImages(cardsPost(11) as never),
		} as SocialContent;
		const d = { id: 'd1', network: 'telegram' as const, format: 'link' as const, include_link: 0, event: 'post' as const };
		const composed = await composePost(content, d, 'en', '{text}', async () => null);
		assert.equal(composed.request.images?.length, 11);
		assert.equal(composed.posts, 2);
		assert.equal((await composePost(content, { ...d, network: 'x' }, 'en', '{text}', async () => null)).posts, 3);
		await assert.rejects(composePost({ ...content, images: undefined, imagesPending: true }, d, 'en', '{text}', async () => null), /card_images_pending/);
	});
});

describe('Telegram: albums', () => {
	let t: ReturnType<typeof makeEnv>;
	const telegram = async () => writeCredentials(t.env, 'telegram', { botToken: '123:abc', botUsername: 'aun_bot', webhookSecret: 's' } as never, 'admin');
	const msg = (id: number) => ({ message_id: id, chat: { id: -100123, username: 'noorchan' } });

	it('three cards: one album, the text as the caption of the first photo, in card order', async () => {
		t = makeEnv(cardsPost(3));
		await telegram();
		const { deliveryId } = await plannedPost(t.env, t.queue, 'telegram');
		const net = fakeFetch((c) => (isCard(c.url) ? png() : c.url === `${TG}/sendMediaGroup` ? json({ ok: true, result: [msg(70), msg(71), msg(72)] }) : json({ ok: false }, 599)));
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const sends = net.calls.filter((c) => c.url.startsWith(TG));
		assert.equal(sends.length, 1);
		const form = sends[0]!.form!;
		assert.equal(form.get('chat_id'), '-100123');
		const media = JSON.parse(String(form.get('media'))) as Array<{ type: string; media: string; caption?: string }>;
		assert.deepEqual(media.map((m) => m.media), ['attach://photo0', 'attach://photo1', 'attach://photo2']);
		assert.ok(media.every((m) => m.type === 'photo'));
		assert.match(media[0]!.caption!, /^Actions are by intentions\./);
		assert.equal(media[1]!.caption, undefined);
		assert.deepEqual(uploads(form), ['image-1.png', 'image-2.png', 'image-3.png']);
		// The cards were fetched in order
		assert.deepEqual(net.calls.filter((c) => isCard(c.url)).map((c) => c.url), [cardUrl(1), cardUrl(2), cardUrl(3)]);
		const d = (await readDelivery(t.env, deliveryId))!;
		assert.equal(d.status, 'sent');
		assert.equal(d.remote_url, 'https://t.me/noorchan/70');
	});

	it('one image: a single photo (sendPhoto) with its caption', async () => {
		t = makeEnv(cardsPost(1));
		await telegram();
		const { deliveryId } = await plannedPost(t.env, t.queue, 'telegram');
		const net = fakeFetch((c) => (isCard(c.url) ? png() : c.url === `${TG}/sendPhoto` ? json({ ok: true, result: msg(9) }) : json({ ok: false }, 599)));
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const form = net.calls.find((c) => c.url === `${TG}/sendPhoto`)!.form!;
		assert.deepEqual(uploads(form), ['image-1.png']);
		assert.match(String(form.get('caption')), /Sahih al-Bukhari 1/);
	});

	it('twelve cards and a text over 1,024 characters: two albums of 6 in order, then the text as a reply to the first', async () => {
		t = makeEnv(cardsPost(12, 'a'.repeat(1500)));
		await telegram();
		const { deliveryId } = await plannedPost(t.env, t.queue, 'telegram');
		let next = 100;
		const net = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url === `${TG}/sendMediaGroup`) {
				const n = JSON.parse(String(c.form!.get('media'))).length as number;
				const first = next;
				next += n;
				return json({ ok: true, result: Array.from({ length: n }, (_, i) => msg(first + i)) });
			}
			if (c.url === `${TG}/sendMessage`) return json({ ok: true, result: msg(500) });
			return json({ ok: false }, 599);
		});
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const albums = net.calls.filter((c) => c.url === `${TG}/sendMediaGroup`);
		assert.equal(albums.length, 2);
		assert.deepEqual(uploads(albums[0]!.form), ['image-1.png', 'image-2.png', 'image-3.png', 'image-4.png', 'image-5.png', 'image-6.png']);
		assert.deepEqual(uploads(albums[1]!.form), ['image-7.png', 'image-8.png', 'image-9.png', 'image-10.png', 'image-11.png', 'image-12.png']);
		for (const a of albums) assert.ok(JSON.parse(String(a.form!.get('media'))).every((m: { caption?: string }) => m.caption === undefined), 'no caption on a long text');
		const reply = net.calls.find((c) => c.url === `${TG}/sendMessage`)!;
		assert.equal(reply.json!.text, `${'a'.repeat(1500)}\n\n${WEB}/en/post/p1`);
		assert.deepEqual(reply.json!.reply_parameters, { message_id: 100, allow_sending_without_reply: true });
		assert.deepEqual(reply.json!.link_preview_options, { is_disabled: true });
		// The post's link is the first album
		assert.equal((await readDelivery(t.env, deliveryId))!.remote_url, 'https://t.me/noorchan/100');
	});

	it('a rate limit on the second album is retried after the time Telegram asks, and the retry never posts the first again', async () => {
		t = makeEnv(cardsPost(12));
		await telegram();
		const { deliveryId } = await plannedPost(t.env, t.queue, 'telegram');
		let albums = 0;
		const limited = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url === `${TG}/sendMediaGroup`) {
				albums++;
				return albums === 1 ? json({ ok: true, result: [msg(1), msg(2)] }) : json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 31', parameters: { retry_after: 31 } }, 429);
			}
			return json({ ok: false }, 599);
		});
		const r = await attemptPost(t.env, deliveryId, limited.f);
		assert.equal(r.outcome, 'retry');
		assert.equal(r.retryAfterSeconds, 31);
		assert.match(r.error!, /1 of 2 posts went out; Retry carries on from there/);
		const failed = (await readDelivery(t.env, deliveryId))!;
		assert.equal(failed.status, 'failed');
		assert.deepEqual(JSON.parse(failed.progress!), { parts: [{ id: '1', url: 'https://t.me/noorchan/1' }] });

		const ok = fakeFetch((c) => (isCard(c.url) ? png() : c.url === `${TG}/sendMediaGroup` ? json({ ok: true, result: [msg(7), msg(8)] }) : json({ ok: false }, 599)));
		assert.deepEqual(await attemptPost(t.env, deliveryId, ok.f), { outcome: 'sent' });
		const sent = ok.calls.filter((c) => c.url === `${TG}/sendMediaGroup`);
		assert.equal(sent.length, 1, 'only the second album');
		assert.deepEqual(uploads(sent[0]!.form), ['image-7.png', 'image-8.png', 'image-9.png', 'image-10.png', 'image-11.png', 'image-12.png']);
		// Only the second album's cards were downloaded again
		assert.deepEqual(ok.calls.filter((c) => isCard(c.url)).map((c) => c.url), [7, 8, 9, 10, 11, 12].map(cardUrl));
		assert.equal((await readDelivery(t.env, deliveryId))!.remote_url, 'https://t.me/noorchan/1');
	});

	it('a bot that lost the right to post: the account needs reconnecting (403), nothing is retried', async () => {
		t = makeEnv(cardsPost(3));
		await telegram();
		const { deliveryId } = await plannedPost(t.env, t.queue, 'telegram');
		const net = fakeFetch((c) => (isCard(c.url) ? png() : json({ ok: false, error_code: 403, description: 'Forbidden: bot is not a member of the channel chat' }, 403)));
		const r = await attemptPost(t.env, deliveryId, net.f);
		assert.equal(r.outcome, 'failed');
		assert.match(r.error!, /^reconnect_needed: Telegram sendMediaGroup: 403/);
	});

	it('a photo over 10 MB is refused before anything is posted, with the reason', async () => {
		t = makeEnv(cardsPost(2));
		await telegram();
		const { deliveryId } = await plannedPost(t.env, t.queue, 'telegram');
		const net = fakeFetch((c) => (c.url === cardUrl(2) ? png(11 * 1024 * 1024) : isCard(c.url) ? png() : json({ ok: false }, 599)));
		const r = await attemptPost(t.env, deliveryId, net.f);
		assert.equal(r.outcome, 'failed');
		assert.match(r.error!, /^image_too_large: image 2 is 11\.5 MB; Telegram takes images up to 10\.5 MB/);
		assert.equal(net.calls.filter((c) => c.url.startsWith(TG)).length, 0);
	});
});

describe('X: 4 images a post, the rest as replies', () => {
	let t: ReturnType<typeof makeEnv>;

	async function xReady(cards: number, capUsd = 10) {
		t = makeEnv(cardsPost(cards));
		await writeSetting(t.env, 'platform', JSON.stringify(normalizeSocialSettings({ networks: { x: { enabled: true } }, xMonthlyCapUsd: capUsd })), 'admin');
		await writeCredentials(t.env, 'x', { clientId: 'cid', clientSecret: 'cs' } as never, 'admin');
		await saveTemplate(t.env, 'ch1', { event: 'post', lang: 'en', body: '{text}\n\n{url}' }, 'owner');
		return plannedPost(t.env, t.queue, 'x');
	}

	it('six cards: two posts of 3 with alt text, the second replying to the first; both billed', async () => {
		const { deliveryId } = await xReady(6);
		let media = 0;
		let posts = 0;
		const net = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url === 'https://api.x.com/2/media/upload') return json({ data: { id: String(++media) } });
			if (c.url === 'https://api.x.com/2/media/metadata') return json({ data: { associated_metadata: true } });
			if (c.url === 'https://api.x.com/2/tweets') return json({ data: { id: `t${++posts}` } }, 201);
			return json({}, 599);
		});
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const uploadsMade = net.calls.filter((c) => c.url === 'https://api.x.com/2/media/upload');
		assert.equal(uploadsMade.length, 6);
		assert.equal(uploadsMade[0]!.form!.get('media_category'), 'tweet_image');
		const alts = net.calls.filter((c) => c.url.endsWith('/media/metadata')).map((c) => c.json);
		assert.deepEqual(alts[0], { id: '1', metadata: { alt_text: { text: 'Card 1 text\n\nSahih al-Bukhari 1' } } });
		const tweets = net.calls.filter((c) => c.url === 'https://api.x.com/2/tweets').map((c) => c.json!);
		assert.equal(tweets.length, 2);
		assert.match(String(tweets[0]!.text), /^Actions are by intentions\./);
		assert.deepEqual(tweets[0]!.media, { media_ids: ['1', '2', '3'] });
		assert.equal(tweets[0]!.reply, undefined);
		assert.equal(tweets[1]!.text, undefined);
		assert.deepEqual(tweets[1]!.media, { media_ids: ['4', '5', '6'] });
		assert.deepEqual(tweets[1]!.reply, { in_reply_to_tweet_id: 't1' });
		// The first post carries the link (link price), the reply is a plain post
		assert.deepEqual(await readSpend(t.env, 'x'), { costMicros: X_LINK_POST_COST_MICROS + X_POST_COST_MICROS, posts: 2 });
		const d = (await readDelivery(t.env, deliveryId))!;
		assert.equal(d.cost_micros, X_LINK_POST_COST_MICROS + X_POST_COST_MICROS);
		assert.equal(d.remote_url, 'https://x.com/noor/status/t1');
	});

	it('a thread that stops part way keeps the cost of what went out and gives the rest back; the retry carries on', async () => {
		const { deliveryId } = await xReady(9);
		let posts = 0;
		const failing = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url.endsWith('/media/upload')) return json({ data: { id: 'm' } });
			if (c.url.endsWith('/media/metadata')) return json({ data: {} });
			if (c.url.endsWith('/2/tweets')) return ++posts === 1 ? json({ data: { id: 't1' } }) : json({ title: 'Service Unavailable' }, 503);
			return json({}, 599);
		});
		const r = await attemptPost(t.env, deliveryId, failing.f);
		assert.equal(r.outcome, 'retry');
		assert.match(r.error!, /1 of 3 posts went out/);
		// Studio reads the same count back to say how far the thread got
		assert.deepEqual(socialPartialProgress(r.error), { done: 1, total: 3 });
		assert.equal(socialPartialProgress('rate_limited: X refused the post'), null);
		assert.deepEqual(await readSpend(t.env, 'x'), { costMicros: X_LINK_POST_COST_MICROS, posts: 1 });
		assert.equal((await readDelivery(t.env, deliveryId))!.cost_micros, X_LINK_POST_COST_MICROS);

		let n = 1;
		const ok = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url.endsWith('/media/upload')) return json({ data: { id: 'm' } });
			if (c.url.endsWith('/media/metadata')) return json({ data: {} });
			if (c.url.endsWith('/2/tweets')) return json({ data: { id: `t${++n}` } });
			return json({}, 599);
		});
		assert.deepEqual(await attemptPost(t.env, deliveryId, ok.f), { outcome: 'sent' });
		const tweets = ok.calls.filter((c) => c.url.endsWith('/2/tweets')).map((c) => c.json!);
		assert.deepEqual(tweets.map((x) => x.reply), [{ in_reply_to_tweet_id: 't1' }, { in_reply_to_tweet_id: 't2' }]);
		assert.deepEqual(await readSpend(t.env, 'x'), { costMicros: X_LINK_POST_COST_MICROS + 2 * X_POST_COST_MICROS, posts: 3 });
		assert.equal((await readDelivery(t.env, deliveryId))!.cost_micros, X_LINK_POST_COST_MICROS + 2 * X_POST_COST_MICROS);
	});

	it('the cap covers the whole thread before anything is posted', async () => {
		const { deliveryId } = await xReady(9, 0.22);
		const net = fakeFetch(() => json({}, 599));
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'blocked', error: 'x_budget_reached', flagAdmin: true });
		assert.equal(net.calls.length, 0);
	});
});

describe('Bluesky: 4 images a post with alt text, the rest as replies', () => {
	let t: ReturnType<typeof makeEnv>;

	async function bskyReady(cards: number) {
		t = makeEnv(cardsPost(cards));
		const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
		const jwk = await crypto.subtle.exportKey('jwk', privateKey);
		return plannedPost(t.env, t.queue, 'bluesky', { pds: 'https://pds.example', dpopJwk: jwk });
	}

	it('five cards: 3 + 2, each image with alt text and aspect ratio; the reply names its root and parent', async () => {
		const { deliveryId } = await bskyReady(5);
		let blob = 0;
		let rec = 0;
		const net = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url.endsWith('com.atproto.repo.uploadBlob')) return json({ blob: { $type: 'blob', ref: { $link: `b${++blob}` }, mimeType: 'image/png', size: 64 } });
			if (c.url.endsWith('com.atproto.repo.createRecord')) {
				rec++;
				return json({ uri: `at://did:plc:noor/app.bsky.feed.post/r${rec}`, cid: `c${rec}` });
			}
			return json({}, 599);
		});
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const records = net.calls.filter((c) => c.url.endsWith('createRecord')).map((c) => (c.json as { record: Record<string, any> }).record);
		assert.equal(records.length, 2);
		assert.equal(records[0]!.embed.$type, 'app.bsky.embed.images');
		assert.equal(records[0]!.embed.images.length, 3);
		assert.equal(records[0]!.embed.images[0].alt, 'Card 1 text\n\nSahih al-Bukhari 1');
		assert.deepEqual(records[0]!.embed.images[0].aspectRatio, { width: 1080, height: 1350 });
		assert.deepEqual(records[0]!.embed.images.map((i: { image: { ref: { $link: string } } }) => i.image.ref.$link), ['b1', 'b2', 'b3']);
		assert.match(records[0]!.text, /^Actions are by intentions\./);
		assert.equal(records[1]!.text, '');
		assert.deepEqual(records[1]!.embed.images.map((i: { alt: string }) => i.alt), ['Card 4 text\n\nSahih al-Bukhari 1', 'Card 5 text\n\nSahih al-Bukhari 1']);
		const root = { uri: 'at://did:plc:noor/app.bsky.feed.post/r1', cid: 'c1' };
		assert.deepEqual(records[1]!.reply, { root, parent: root });
		assert.equal((await readDelivery(t.env, deliveryId))!.remote_url, 'https://bsky.app/profile/noor/post/r1');
	});

	it('an image over 1,000,000 bytes is refused with the reason, before any post', async () => {
		const { deliveryId } = await bskyReady(2);
		const net = fakeFetch((c) => (c.url === cardUrl(1) ? png(1_200_000) : isCard(c.url) ? png() : json({}, 599)));
		const r = await attemptPost(t.env, deliveryId, net.f);
		assert.equal(r.outcome, 'failed');
		assert.match(r.error!, /^image_too_large: image 1 is 1\.2 MB; Bluesky takes images up to 1\.0 MB/);
		assert.equal(net.calls.filter((c) => c.url.includes('createRecord')).length, 0);
	});
});

describe('Mastodon: as many images as the instance allows, with descriptions', () => {
	it("nine cards on an instance that takes 4: 3 + 3 + 3 replying in order, each status with its own idempotency key", async () => {
		const t = makeEnv(cardsPost(9));
		const { deliveryId } = await plannedPost(t.env, t.queue, 'mastodon');
		let media = 0;
		let status = 0;
		const net = fakeFetch((c) => {
			if (isCard(c.url)) return png();
			if (c.url === 'https://masto.example/api/v2/instance') return json({ configuration: { statuses: { max_characters: 500, max_media_attachments: 4 }, media_attachments: { image_size_limit: 16777216, description_limit: 1500 } } });
			if (c.url === 'https://masto.example/api/v2/media') return json({ id: `m${++media}`, url: 'https://files.example/x.png' });
			if (c.url === 'https://masto.example/api/v1/statuses') return json({ id: `s${++status}`, url: `https://masto.example/@noor/s${status}` });
			return json({}, 599);
		});
		assert.deepEqual(await attemptPost(t.env, deliveryId, net.f), { outcome: 'sent' });
		const ups = net.calls.filter((c) => c.url.endsWith('/api/v2/media'));
		assert.equal(ups.length, 9);
		assert.equal(ups[0]!.form!.get('description'), 'Card 1 text\n\nSahih al-Bukhari 1');
		assert.deepEqual(uploads(ups[8]!.form), ['image-9.png']);
		const statuses = net.calls.filter((c) => c.url.endsWith('/api/v1/statuses'));
		assert.deepEqual(statuses.map((c) => (c.json as { media_ids: string[] }).media_ids), [['m1', 'm2', 'm3'], ['m4', 'm5', 'm6'], ['m7', 'm8', 'm9']]);
		assert.deepEqual(statuses.map((c) => c.json!.in_reply_to_id), [undefined, 's1', 's2']);
		assert.deepEqual(statuses.map((c) => c.headers['idempotency-key']), [deliveryId, `${deliveryId}:2`, `${deliveryId}:3`]);
		assert.match(String(statuses[0]!.json!.status), /^Actions are by intentions\./);
		assert.equal(statuses[1]!.json!.status, undefined);
		assert.ok(statuses.every((c) => c.json!.visibility === 'public' && c.json!.language === 'en'));
		assert.equal((await readDelivery(t.env, deliveryId))!.remote_url, 'https://masto.example/@noor/s1');
	});

	it("Retry after switching a delivery's format starts over; a plain Retry keeps what went out", async () => {
		const t = makeEnv(cardsPost(2));
		const { deliveryId } = await plannedPost(t.env, t.queue, 'mastodon');
		await t.env.SEARCH_DB!.prepare("UPDATE social_deliveries SET status = 'failed', progress = ? WHERE id = ?").bind(JSON.stringify({ parts: [{ id: 's1' }] }), deliveryId).run();
		assert.equal(await requeueDelivery(t.env, deliveryId), true);
		assert.equal((await readDelivery(t.env, deliveryId))!.progress, JSON.stringify({ parts: [{ id: 's1' }] }));
		await t.env.SEARCH_DB!.prepare("UPDATE social_deliveries SET status = 'failed' WHERE id = ?").bind(deliveryId).run();
		assert.equal(await requeueDelivery(t.env, deliveryId, { format: 'video' }), true);
		assert.equal((await readDelivery(t.env, deliveryId))!.progress, null);
	});
});

describe('a cards post published in English and Arabic (scholar publishing: one copy per language)', () => {
	const copies = () => {
		const en = { ...cardsPost(3, 'Ten sayings on patience, one on each card.'), title: 'Ten sayings on patience', locale: 'en', translationKey: 'patience-10' };
		const ar = {
			...cardsPost(4, 'عشرة أقوال في الصبر، في كل بطاقة قول ومصدره.'),
			id: 'p2',
			title: 'عشرة أقوال في الصبر',
			locale: 'ar',
			translationKey: 'patience-10',
			createdAt: '2026-12-15T10:00:01.000Z',
		};
		const t = makeEnv(en);
		(t.env as unknown as { community_posts: MemoryBucket }).community_posts = new MemoryBucket({ 'posts/ch1/p1.json': en, 'posts/ch1/p2.json': ar });
		const row = (id: string, at: string) =>
			(t.db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db
				.prepare(`INSERT INTO search_posts (id, channel_id, visible, created_at, payload, is_short) VALUES (?, 'ch1', 1, ?, '{}', 0)`)
				.run(id, Date.parse(at));
		row('p1', '2026-12-15T10:00:00Z');
		row('p2', '2026-12-15T10:00:01Z');
		return t;
	};
	const account = async (env: SocialEnv, network: 'telegram' | 'bluesky', language: 'en' | 'ar') => {
		const a = await upsertAccount(env, {
			channelId: 'ch1', network, remoteId: `${network}-${language}`, handle: `noor-${language}`, displayName: 'Noor',
			instance: null, language, tokenCiphertext: null, tokenExpiresAt: null, connectedBy: 'owner',
		});
		await saveRule(env, a.id, { event: 'post', enabled: true, format: 'link', includeLink: false });
		return a;
	};

	it('each copy goes only to the accounts that post in its language', async () => {
		const t = copies();
		const arTelegram = await account(t.env, 'telegram', 'ar');
		const enBluesky = await account(t.env, 'bluesky', 'en');
		assert.deepEqual(await planEvent(t.env, 'ch1', 'post', 'p1'), { posts: 1, webhooks: 0 });
		assert.deepEqual(await planEvent(t.env, 'ch1', 'post', 'p2'), { posts: 1, webhooks: 0 });
		const rows = (await t.db.prepare('SELECT account_id, entity_id FROM social_deliveries ORDER BY entity_id').all<{ account_id: string; entity_id: string }>()).results;
		assert.deepEqual(rows.map((r) => `${r.entity_id}:${r.account_id}`), [`p1:${enBluesky.id}`, `p2:${arTelegram.id}`]);
	});

	it("Studio's Arabic preview uses the Arabic copy: its title, text and cards", async () => {
		const t = copies();
		const p = (await previewItems(t.env as never, 'ch1'))!;
		const post = p.items.post!;
		assert.deepEqual(post.title, { en: 'Ten sayings on patience', ar: 'عشرة أقوال في الصبر' });
		assert.equal(post.text, 'Ten sayings on patience, one on each card.');
		assert.equal(post.images, 3);
		const ar = post.byLanguage?.ar;
		assert.equal(ar?.text, 'عشرة أقوال في الصبر، في كل بطاقة قول ومصدره.');
		assert.equal(ar?.images, 4);
		// The picture each network shows (#2590): the Arabic copy's first card, and its page's card (the channel's)
		assert.ok(ar?.cover && isCard(ar.cover), 'the Arabic copy carries its own first card');
		assert.deepEqual(ar?.card, { en: `${WEB}/og/c/ch1.jpg`, ar: `${WEB}/og/c/ch1.jpg?lang=ar` });
		assert.deepEqual(p.channelCard, { en: `${WEB}/og/c/ch1.jpg`, ar: `${WEB}/og/c/ch1.jpg?lang=ar` });
		assert.equal(post.url.ar, `${WEB}/ar/post/p2`);
	});

	it('a post written in one language only goes to every account and fills both previews', async () => {
		const solo = { ...cardsPost(2, 'عشرة أقوال في الصبر'), title: 'عشرة أقوال في الصبر', locale: 'ar' };
		const t = makeEnv(solo);
		await account(t.env, 'telegram', 'ar');
		await account(t.env, 'bluesky', 'en');
		assert.deepEqual(await planEvent(t.env, 'ch1', 'post', 'p1'), { posts: 2, webhooks: 0 });
		const c = (await loadSocialContent(t.env as never, 'ch1', 'post', 'p1'))!;
		assert.deepEqual(c.title, { en: 'عشرة أقوال في الصبر', ar: 'عشرة أقوال في الصبر' });
		assert.equal(c.onlyFor, undefined);
	});
});
