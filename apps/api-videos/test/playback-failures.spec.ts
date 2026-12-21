/**
 * Playback failures with who saw them (lib/media/playback-failures.ts): every report is queued and
 * stored with its request and response, 20 a video for 30 days; only real viewers flag the admin.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from './search-sqlite-d1';
import { handlePlaybackFailureMessage, listPlaybackFailures, listPlaybackFailureVideos, playbackReporter, recordPlaybackFailure, splitMessage, PLAYBACK_FAILURES_PER_VIDEO, PLAYBACK_FAILURES_RETENTION_MS, type PlaybackFailureMessage } from '../src/lib/media/playback-failures';

const VIDEO = '00000000-0000-4000-8000-000000000001';
const NOW = Date.parse('2026-12-20T12:00:00Z');
const EXP = Math.floor(NOW / 1000) + 3600;
const SIGNED = `https://vz-1.b-cdn.net/bcdn_token=SECRETSIG&expires=${EXP}&token_path=%2F${VIDEO}%2F/${VIDEO}/playlist.m3u8`;
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const GOOGLEBOT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/131.0.0.0 Safari/537.36';

function makeEnv() {
	const sent: PlaybackFailureMessage[] = [];
	const ingested: any[] = [];
	const env = {
		SEARCH_DB: new SqliteD1() as unknown as D1Database,
		PROCESSING_CHECK_QUEUE: { send: async (m: PlaybackFailureMessage) => void sent.push(m) } as unknown as Queue<unknown>,
		ERRORS_INGEST_URL: 'https://admin.test/internal/errors/ingest',
		INTERNAL_API_KEY: 'k',
	};
	const fetchImpl = (async (_url: string, init: RequestInit) => {
		ingested.push(JSON.parse(String(init.body)));
		return new Response('{}');
	}) as unknown as typeof fetch;
	return { env, sent, ingested, fetchImpl };
}

function message(body: unknown) {
	const m = { body, attempts: 1, acked: false, retried: false, ack() { m.acked = true; }, retry() { m.retried = true; } };
	return m;
}

const headers = (h: Record<string, string>) => new Headers(h);
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('who reported', () => {
	it('the web forwards the browser user agent: crawlers are bots, browsers and signed-in callers viewers', () => {
		assert.equal(playbackReporter(headers({ 'user-agent': 'node', 'X-AUN-Viewer-UA': GOOGLEBOT }), false).client, 'bot');
		assert.equal(playbackReporter(headers({ 'user-agent': 'node', 'X-AUN-Viewer-UA': CHROME }), false).client, 'viewer');
		assert.equal(playbackReporter(headers({ 'X-AUN-Viewer-UA': GOOGLEBOT }), true).client, 'viewer');
		assert.equal(playbackReporter(headers({ 'user-agent': CHROME }), false, { botManagement: { verifiedBot: true } }).client, 'bot');
		assert.equal(playbackReporter(headers({ 'user-agent': 'okhttp/4.12', 'X-AUN-Client': 'android/2026.12.1 (Android 15)' }), false).client, 'viewer');
		// A verified bot behind the web (e.g. Cloudflare's "Page Preview" category) is a bot whatever its user agent
		assert.equal(playbackReporter(headers({ 'X-AUN-Viewer-UA': CHROME, 'X-AUN-Viewer-Bot': 'Page Preview' }), false).client, 'bot');
		assert.equal(playbackReporter(headers({ 'X-AUN-Viewer-UA': CHROME }), false, { verifiedBotCategory: 'Page Preview' }).client, 'viewer');
	});
});

describe('recordPlaybackFailure', () => {
	it('queues a scrubbed capture: the signature never leaves the request', async () => {
		const { env, sent } = makeEnv();
		const ok = await recordPlaybackFailure(env, {
			videoId: VIDEO, provider: 'bunny', reason: 'manifest_4xx', now: NOW,
			reporter: playbackReporter(headers({ 'X-AUN-Viewer-UA': CHROME }), false),
			capture: { at: new Date(NOW).toISOString(), request: { method: 'GET', url: SIGNED, userAgent: CHROME, refererOrigin: 'https://videos.alummahnow.net/en/video/x' }, response: { status: 403, statusText: 'Forbidden', headers: 'Server: BunnyCDN-IL1-1070\r\nSet-Cookie: x=1\r\n', body: '<html>403 Forbidden</html>', timingMs: 88 } },
		});
		assert.equal(ok, true);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.status, 403);
		assert.equal(sent[0]!.client, 'viewer');
		const text = JSON.stringify(sent[0]);
		assert.ok(!text.includes('SECRETSIG'));
		assert.ok(!text.includes('Set-Cookie') && !text.includes('x=1'));
		assert.match(text, /valid at request: yes/);
	});
	it('a status-only report (native apps) is kept too', async () => {
		const { env, sent } = makeEnv();
		await recordPlaybackFailure(env, { videoId: VIDEO, provider: 'bunny', reason: 'manifest_4xx', status: 404, now: NOW, reporter: { client: 'viewer', surface: 'ios', app: 'ios' } });
		assert.equal(sent[0]!.status, 404);
		assert.equal(sent[0]!.capture, undefined);
	});
});

describe('handlePlaybackFailureMessage', () => {
	let ctx: ReturnType<typeof makeEnv>;
	beforeEach(() => {
		ctx = makeEnv();
	});
	const report = async (client: 'viewer' | 'bot', status: number | null, at = NOW, capture?: unknown, videoId = VIDEO) => {
		await recordPlaybackFailure(ctx.env, { videoId, provider: 'bunny', reason: 'manifest_4xx', status, now: at, capture, reporter: { client, surface: client === 'bot' ? 'bot' : 'web' } });
		const m = message(ctx.sent.at(-1));
		await handlePlaybackFailureMessage(ctx.env, undefined, m, at, ctx.fetchImpl);
		await flush();
		return m;
	};

	it('a bot failure is stored and shown, never raised on the Errors page', async () => {
		const m = await report('bot', 403);
		assert.equal(m.acked, true);
		assert.equal(ctx.ingested.length, 0);
		const { split, items } = await listPlaybackFailures(ctx.env, VIDEO);
		assert.equal(items.length, 1);
		assert.equal(items[0]!.client, 'bot');
		assert.deepEqual(split.bot, { total: 1, byStatus: { '403': 1 } });
	});

	it('a real viewer raises one item per video with the split and the latest request and response', async () => {
		await report('bot', 403);
		await report('bot', 403);
		await report('viewer', 403, NOW + 1000, { request: { method: 'GET', url: SIGNED }, response: { status: 403, statusText: 'Forbidden', headers: { server: 'BunnyCDN' } } });
		assert.equal(ctx.ingested.length, 1);
		const action = ctx.ingested[0].actions?.[0] ?? ctx.ingested[0].events?.[0];
		const text = JSON.stringify(ctx.ingested[0]);
		assert.match(text, /media-playback-failed:00000000/);
		assert.match(text, /Bunny answered 403 Forbidden/);
		assert.match(text, /Real viewers: 1 failure \(403 ×1\) · Bots: 2/);
		assert.ok(!text.includes('SECRETSIG'));
		assert.ok(action);
	});

	it('keeps 20 a video and 30 days', async () => {
		for (let i = 0; i < PLAYBACK_FAILURES_PER_VIDEO + 5; i++) await report('bot', 403, NOW + i);
		assert.equal((await listPlaybackFailures(ctx.env, VIDEO)).items.length, PLAYBACK_FAILURES_PER_VIDEO);
		await report('bot', 404, NOW + PLAYBACK_FAILURES_RETENTION_MS + 60_000);
		const { items } = await listPlaybackFailures(ctx.env, VIDEO);
		assert.equal(items.length, 1);
		assert.equal(items[0]!.response.status, 404);
	});

	it('the 30-day counts stay exact past the 20 kept rows, and a redelivered message adds nothing', async () => {
		for (let i = 0; i < PLAYBACK_FAILURES_PER_VIDEO + 5; i++) await report('bot', 403, NOW + i);
		const again = message(ctx.sent.at(-1));
		await handlePlaybackFailureMessage(ctx.env, undefined, again, NOW + 30, ctx.fetchImpl);
		assert.equal(again.acked, true);
		const { split } = await listPlaybackFailures(ctx.env, VIDEO, PLAYBACK_FAILURES_PER_VIDEO, NOW + 60);
		assert.deepEqual(split.bot, { total: PLAYBACK_FAILURES_PER_VIDEO + 5, byStatus: { '403': PLAYBACK_FAILURES_PER_VIDEO + 5 } });
	});

	it('lists videos real viewers hit first; bot-only videos are listed too (quiet), with titles and exact totals', async () => {
		const BOT_ONLY = '00000000-0000-4000-8000-000000000002';
		const db = ctx.env.SEARCH_DB as unknown as { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } };
		await db.prepare(`INSERT INTO content_ownership (kind, id, title) VALUES ('video', ?1, ?2)`).bind(VIDEO, 'Tafsir of Surah Al-Kahf, part 1').run();
		await report('bot', 403, NOW, undefined, BOT_ONLY);
		await report('bot', null, NOW + 2000, undefined, BOT_ONLY);
		await report('bot', 403, NOW + 500);
		await report('viewer', 404, NOW + 1000);
		const all = await listPlaybackFailureVideos(ctx.env, 'all', NOW + 5000);
		assert.deepEqual(all.items.map((i) => i.videoId), [VIDEO, BOT_ONLY]);
		assert.equal(all.items[0]!.title, 'Tafsir of Surah Al-Kahf, part 1');
		assert.deepEqual(all.items[0]!.split.viewer, { total: 1, byStatus: { '404': 1 } });
		assert.deepEqual(all.items[1]!.split.bot, { total: 2, byStatus: { '403': 1, none: 1 } });
		assert.equal(all.items[1]!.title, null);
		assert.deepEqual(all.counts, { videos: 2, viewerAny: 1, botOnly: 1 });
		assert.deepEqual((await listPlaybackFailureVideos(ctx.env, 'bot-only', NOW + 5000)).items.map((i) => i.videoId), [BOT_ONLY]);
		assert.deepEqual((await listPlaybackFailureVideos(ctx.env, 'viewer', NOW + 5000)).items.map((i) => i.videoId), [VIDEO]);
		// A page at a time, in the same order; the counts stay those of every video
		const second = await listPlaybackFailureVideos(ctx.env, 'all', NOW + 5000, 1, 1);
		assert.deepEqual(second.items.map((i) => i.videoId), [BOT_ONLY]);
		assert.deepEqual(second.counts, { videos: 2, viewerAny: 1, botOnly: 1 });
		assert.deepEqual((await listPlaybackFailureVideos(ctx.env, 'all', NOW + 5000, 1, 2)).items, []);
		// 30 days on, nothing is listed
		assert.equal((await listPlaybackFailureVideos(ctx.env, 'all', NOW + PLAYBACK_FAILURES_RETENTION_MS + 86_400_000)).items.length, 0);
	});

	it('a storage failure is retried by the queue (then the DLQ flags the admin)', async () => {
		const m = message({ kind: 'playback-failure', id: 'abcdefgh-1', videoId: VIDEO, provider: 'bunny', reason: 'manifest_4xx', status: 403, client: 'bot', surface: 'bot', receivedAt: NOW });
		const broken = { ...ctx.env, SEARCH_DB: { prepare: () => ({ bind: () => ({}) }), batch: async () => { throw new Error('D1 down'); } } as unknown as D1Database };
		await handlePlaybackFailureMessage(broken, undefined, m, NOW, ctx.fetchImpl);
		assert.equal(m.retried, true);
		assert.equal(m.acked, false);
	});

	it('the item message says who and which status', () => {
		assert.equal(splitMessage({ viewer: { total: 2, byStatus: { '403': 2 } }, bot: { total: 14, byStatus: {} }, unknown: { total: 0, byStatus: {} } }), 'Real viewers: 2 failures (403 ×2) · Bots: 14 (last 30 days)');
	});
});
