/**
 * Telegram cover (wiki AUN-SOCIAL; owner 2026-12-16 "telegram … and if it doesn't show the cover?"): a video, Short,
 * live or post share goes out as its cover photo with the text and link as the caption, not as a link preview that
 * depends on Telegram's crawler reading our page. Longer than a caption (1,024), the photo goes first and the text
 * follows as a reply. A cover that cannot be downloaded falls back to the link preview, and the delivery keeps why.
 * Every network call is mocked; nothing is posted anywhere.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { telegramAdapter, photoType } from '../src/lib/social/adapters/telegram';
import { blueskyAdapter } from '../src/lib/social/adapters/bluesky';
import type { AdapterContext, PostRequest, PublishProgress } from '../src/lib/social/adapters/types';

const TG = 'https://api.telegram.org/bot123:abc';
const WEB = 'https://videos.example.test';
const THUMB = `${WEB}/thumb/v1.jpg`;
const CARD = `${WEB}/og/v/v1.jpg`;

interface Call {
	url: string;
	json?: Record<string, unknown>;
	form?: FormData;
}

function fakeFetch(route: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const call: Call = { url: String(input) };
		if (typeof init.body === 'string') call.json = JSON.parse(init.body);
		else if (init.body instanceof FormData) call.form = init.body;
		calls.push(call);
		return route(call);
	}) as typeof fetch;
	return { f, calls };
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const image = (bytes: Uint8Array, type = 'image/jpeg') => new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.length) } });
const sent = (id: number) => json({ ok: true, result: { message_id: id, chat: { id: -100123, username: 'noorchan' } } });

function ctx(f: typeof fetch, progress: PublishProgress = { parts: [] }) {
	const saved: PublishProgress[] = [];
	const c: AdapterContext = {
		fetch: f,
		account: { id: 'a1', network: 'telegram', remoteId: '-100123', handle: '@noorchan' },
		tokens: { chatId: '-100123' },
		saveTokens: async () => undefined,
		progress,
		saveProgress: async (p) => {
			saved.push(p);
			c.progress = p;
		},
	};
	return { c, saved };
}

const link = 'https://qa.alummahnow.link/v/v1';
const post = (over: Partial<PostRequest> = {}): PostRequest => ({
	text: `Tafsir of al-Fatiha\n\n${link}`,
	lang: 'en',
	link,
	card: { title: 'Tafsir of al-Fatiha', description: 'Noor', imageUrl: THUMB },
	cover: { urls: [THUMB, CARD], alt: 'Tafsir of al-Fatiha' },
	idempotencyKey: 'd1',
	...over,
});
const adapter = telegramAdapter({ botToken: '123:abc' });

describe('Telegram: the cover as the photo', () => {
	it('photo type is read from the bytes: JPEG and PNG yes, WebP no', () => {
		assert.equal(photoType(JPEG), 'image/jpeg');
		assert.equal(photoType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
		assert.equal(photoType(WEBP), null);
	});

	it('a video share: one sendPhoto with the cover, the text and link as the caption, no link-preview message', async () => {
		const { f, calls } = fakeFetch((c) => (c.url === THUMB ? image(JPEG) : c.url === `${TG}/sendPhoto` ? sent(41) : json({ ok: false, error_code: 400, description: 'unexpected' }, 400)));
		const { c } = ctx(f);
		const result = await adapter.publish(c, post());
		assert.deepEqual(result, { remoteId: '41', url: 'https://t.me/noorchan/41' });
		assert.deepEqual(calls.map((x) => x.url), [THUMB, `${TG}/sendPhoto`]);
		const form = calls[1]!.form!;
		assert.equal(form.get('chat_id'), '-100123');
		assert.equal(form.get('caption'), `Tafsir of al-Fatiha\n\n${link}`);
		const photo = form.get('photo') as File;
		assert.equal(photo.type, 'image/jpeg');
		assert.equal(photo.name, 'image-1.jpg');
		assert.deepEqual(new Uint8Array(await photo.arrayBuffer()), JPEG);
	});

	it('the Arabic post: its Arabic text and Arabic link ride on the photo as the caption', async () => {
		const arLink = 'https://qa.alummahnow.link/v/v1?lang=ar';
		const { f, calls } = fakeFetch((c) => (c.url === THUMB ? image(JPEG) : sent(42)));
		const { c } = ctx(f);
		await adapter.publish(c, post({ text: `تفسير سورة الفاتحة\n\n${arLink}`, lang: 'ar', link: arLink }));
		assert.equal(calls[1]!.url, `${TG}/sendPhoto`);
		assert.equal(calls[1]!.form!.get('caption'), `تفسير سورة الفاتحة\n\n${arLink}`);
	});

	it('a text longer than a caption: the photo first, then the text as a reply to it (link preview off), each recorded', async () => {
		const text = `${'ب'.repeat(1100)}\n\n${link}`;
		const { f, calls } = fakeFetch((c) => (c.url === THUMB ? image(JPEG) : c.url === `${TG}/sendPhoto` ? sent(50) : sent(51)));
		const { c, saved } = ctx(f);
		const result = await adapter.publish(c, post({ text }));
		assert.deepEqual(calls.map((x) => x.url), [THUMB, `${TG}/sendPhoto`, `${TG}/sendMessage`]);
		assert.equal(calls[1]!.form!.get('caption'), null);
		assert.deepEqual(calls[2]!.json, { chat_id: '-100123', text, reply_parameters: { message_id: 50, allow_sending_without_reply: true }, link_preview_options: { is_disabled: true } });
		assert.equal(result.remoteId, '50');
		assert.equal(result.note, undefined);
		assert.deepEqual(saved.map((p) => p.parts.length), [1, 2]);
	});

	it('a retry after the photo went out sends only the reply, without downloading the cover again', async () => {
		const text = `${'a'.repeat(1100)}\n\n${link}`;
		const { f, calls } = fakeFetch(() => sent(51));
		const { c } = ctx(f, { parts: [{ id: '50', url: 'https://t.me/noorchan/50' }] });
		const result = await adapter.publish(c, post({ text }));
		assert.deepEqual(calls.map((x) => x.url), [`${TG}/sendMessage`]);
		assert.equal((calls[0]!.json!.reply_parameters as { message_id: number }).message_id, 50);
		assert.equal(result.remoteId, '50');
	});

	it('a thumbnail Telegram would not show (WebP) gives way to the next cover, the 1200x630 JPEG share card', async () => {
		const { f, calls } = fakeFetch((c) => (c.url === THUMB ? image(WEBP, 'image/webp') : c.url === CARD ? image(JPEG) : sent(43)));
		const { c } = ctx(f);
		const result = await adapter.publish(c, post());
		assert.deepEqual(calls.map((x) => x.url), [THUMB, CARD, `${TG}/sendPhoto`]);
		assert.equal(result.note, undefined);
	});

	it('every cover download fails: the link-preview message goes out, and the result says why', async () => {
		const { f, calls } = fakeFetch((c) => (c.url === THUMB ? new Response('gone', { status: 404 }) : c.url === CARD ? new Response('boom', { status: 502 }) : sent(44)));
		const { c } = ctx(f);
		const result = await adapter.publish(c, post());
		assert.deepEqual(calls.map((x) => x.url), [THUMB, CARD, `${TG}/sendMessage`]);
		assert.deepEqual(calls[2]!.json, { chat_id: '-100123', text: `Tafsir of al-Fatiha\n\n${link}`, link_preview_options: { url: link, prefer_large_media: true, show_above_text: false } });
		assert.equal(result.remoteId, '44');
		assert.match(result.note ?? '', /^cover_not_sent: cover 1: Telegram image 1 download: HTTP 404; cover 2: Telegram image 2 download: HTTP 502; sent with Telegram's link preview$/);
	});

	it('Telegram refuses the photo itself: the link-preview message goes out instead, with the reason', async () => {
		const { f, calls } = fakeFetch((c) =>
			c.url === THUMB ? image(JPEG) : c.url === `${TG}/sendPhoto` ? json({ ok: false, error_code: 400, description: 'Bad Request: IMAGE_PROCESS_FAILED' }, 400) : sent(45),
		);
		const { c } = ctx(f);
		const result = await adapter.publish(c, post());
		assert.deepEqual(calls.map((x) => x.url), [THUMB, `${TG}/sendPhoto`, `${TG}/sendMessage`]);
		assert.equal(result.remoteId, '45');
		assert.match(result.note ?? '', /^cover_not_sent: Telegram refused the photo \(.*IMAGE_PROCESS_FAILED\)/);
	});

	it('a rate limit or a removed bot is not hidden by the fallback: the queue retries, the connection is flagged', async () => {
		const limited = fakeFetch((c) => (c.url === THUMB ? image(JPEG) : json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }, 429)));
		await assert.rejects(adapter.publish(ctx(limited.f).c, post()), (e: { kind: string; retryAfterSeconds?: number }) => e.kind === 'retry' && e.retryAfterSeconds === 7);
		const kicked = fakeFetch((c) => (c.url === THUMB ? image(JPEG) : json({ ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the channel chat' }, 403)));
		await assert.rejects(adapter.publish(ctx(kicked.f).c, post()), (e: { kind: string }) => e.kind === 'auth');
	});

	it('no cover (a text post): the link preview as before; a native video keeps its video shape', async () => {
		const text = fakeFetch(() => sent(46));
		await adapter.publish(ctx(text.f).c, post({ cover: undefined, card: { title: 't' } }));
		assert.deepEqual(text.calls.map((x) => x.url), [`${TG}/sendMessage`]);
		const MP4 = `${WEB}/media/v1.mp4`;
		const video = fakeFetch((c) => (c.url === MP4 ? new Response(new Uint8Array(8), { status: 200, headers: { 'content-length': '8' } }) : sent(47)));
		await adapter.publish(ctx(video.f).c, post({ video: { url: MP4, bytes: 8 } }));
		assert.deepEqual(video.calls.map((x) => x.url), [MP4, `${TG}/sendVideo`]);
	});
});

describe('Bluesky: the link card thumb tries every cover', () => {
	it('a thumbnail that cannot be fetched gives way to the next cover instead of a card without a picture', async () => {
		const PDS = 'https://pds.example.test';
		const { f, calls } = fakeFetch((c) => {
			if (c.url.startsWith(THUMB)) return new Response('gone', { status: 404 });
			if (c.url === CARD) return image(JPEG);
			if (c.url.endsWith('/xrpc/com.atproto.repo.uploadBlob')) return json({ blob: { $type: 'blob', ref: { $link: 'bafy' }, mimeType: 'image/jpeg', size: JPEG.length } });
			if (c.url.endsWith('/xrpc/com.atproto.repo.createRecord')) return json({ uri: 'at://did:plc:noor/app.bsky.feed.post/3k', cid: 'bafyrec' });
			return json({}, 404);
		});
		const { generateKeyPair, exportJWK } = await import('jose');
		const { privateKey } = await generateKeyPair('ES256', { extractable: true });
		const c: AdapterContext = {
			fetch: f,
			account: { id: 'a2', network: 'bluesky', remoteId: 'did:plc:noor', handle: 'noor.bsky.social' },
			tokens: { accessToken: 'at', dpopJwk: { ...(await exportJWK(privateKey)), alg: 'ES256' } as JsonWebKey, pds: PDS },
			saveTokens: async () => undefined,
		};
		await blueskyAdapter.publish(c, post({ text: `Tafsir\n\n${link}` }));
		assert.ok(calls.some((x) => x.url.startsWith(THUMB)));
		assert.ok(calls.some((x) => x.url === CARD));
		const record = calls.find((x) => x.url.endsWith('createRecord'))!;
		const body = record.json ?? {};
		const embed = (body.record as { embed: { external: { thumb?: unknown } } }).embed;
		assert.ok(embed.external.thumb, 'the card has its picture');
	});
});
