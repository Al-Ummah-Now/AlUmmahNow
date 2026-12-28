/** Live streams of MPEG-TS pieces (OBS over HTTPS): their type at the edge, their recording, and OBS that still has the old settings. */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetLiveAccess } from '../src/lib/live/access';
import { handleLiveEdge } from '../src/lib/live/edge';
import { finalizeSelfHosted, oneFormat } from '../src/lib/live/finalize';
import { lastInit } from '../src/lib/live/init-files';
import { hasOldObsSettings } from '../src/lib/live/old-obs';
import { selfHostedKey } from '../src/lib/live/providers';
import { insertSession, readSession } from '../src/lib/live/store';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const HOST = 'live.test';
const OBS = 'Lavf/61.7.100';
let session = 0;
let cached: Map<string, Response>;
const realNow = Date.now;
let now = 0;

beforeEach(() => {
	forgetLiveAccess();
	cached = new Map();
	now = Date.parse('2026-12-28T12:00:00Z');
	Date.now = () => now;
	(globalThis as any).caches = { default: { match: async (r: Request) => cached.get(r.url)?.clone(), put: async (r: Request, res: Response) => void cached.set(r.url, res) } };
});
afterEach(() => {
	Date.now = realNow;
	delete (globalThis as any).caches;
});

/** R2 as the edge uses it: bodies are bytes, and an object keeps the type it was stored with. */
class MediaBucket {
	objects = new Map<string, { body: ArrayBuffer; type?: string; customMetadata?: Record<string, string>; uploaded: Date }>();
	async put(key: string, value: ArrayBuffer | string, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }) {
		const body = typeof value === 'string' ? (new TextEncoder().encode(value).buffer as ArrayBuffer) : value;
		this.objects.set(key, { body, type: options?.httpMetadata?.contentType, customMetadata: options?.customMetadata, uploaded: new Date(now) });
	}
	async get(key: string) {
		const o = this.objects.get(key);
		return o ? { body: o.body, size: o.body.byteLength, httpEtag: '"e"', text: async () => new TextDecoder().decode(o.body), writeHttpMetadata: (h: Headers) => void (o.type && h.set('content-type', o.type)) } : null;
	}
	async head(key: string) {
		const o = this.objects.get(key);
		return o ? { key, uploaded: o.uploaded, customMetadata: o.customMetadata } : null;
	}
	async list({ prefix }: { prefix: string }) {
		return { objects: [...this.objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
	}
}

async function setup() {
	// The edge keeps sessions in memory for a few seconds: each test has its own
	const id = `11111111-2222-4333-8444-${String(++session).padStart(12, '0')}`;
	const db = new SqliteD1() as unknown as D1Database;
	const media = new MediaBucket();
	await insertSession(db, {
		id, stream_id: 's1', channel_id: 'ch-1', provider: 'selfhosted', provider_ref: id, reason: 'round_robin', preferred: null, seq: 1,
		failover_from: null, failover_error: null, low_latency: 0, is_test: 0, created_at: now, playback_url: `https://${HOST}/hls/${id}/master.m3u8`, owner_id: 'alice', limit_minutes: null,
	});
	const env = {
		SEARCH_DB: db, LIVE_MEDIA: media, LIVE_PUBLIC_HOST: HOST, LIVE_INGEST_SECRET: 'x'.repeat(40),
		videos: new MemoryBucket({ 'livestream:s1': { id: 's1', title: 'T', userId: 'alice', channelId: 'ch-1', status: 'live', provider: 'selfhosted', sessionId: id } }),
	} as never;
	const pending: Promise<unknown>[] = [];
	const ask = async (path: string, init?: RequestInit) => {
		const res = await handleLiveEdge(new Request(`https://${HOST}${path}`, init), env, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as never, { onLive: async () => undefined });
		while (pending.length) await pending.shift();
		return res;
	};
	const key = await selfHostedKey(env, id, 1);
	const put = async (file: string, body = 'x', agent = OBS) => assert.equal((await ask(`/ingest/${id}/${key}/${file}`, { method: 'PUT', body, headers: { 'user-agent': agent } })).status, 201, file);
	const list = (names: string[], init?: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n${init ? `#EXT-X-MAP:URI="${init}"\n` : ''}${names.map((n) => `#EXTINF:2.0,\n${n}\n`).join('')}`;
	const type = async (file: string) => (await ask(`/hls/${id}/${file}`)).headers.get('content-type');
	/** One piece and its list, as OBS sends them every 2 s; the old settings send the init file each time too. */
	const piece = async (n: number, old: boolean, { rendition = '720', agent = OBS, init = old } = {}) => {
		const file = `seg_${n}.${old ? 'm4s' : 'ts'}`;
		if (init) await put(`${rendition}/init.mp4`, 'init', agent);
		await put(`${rendition}/${file}`, 'piece', agent);
		await put(`${rendition}/index.m3u8`, list([file], old ? 'init.mp4' : undefined), agent);
	};
	const state = async () => {
		const row = (await readSession(db, id))!;
		return { sessionId: id, receiving: true, startedAt: row.first_segment_at ? new Date(row.first_segment_at).toISOString() : null };
	};
	return { id, db, env, media, ask, put, piece, type, state };
}

describe('the type of each piece', () => {
	it('is stored and served by its name', async () => {
		const t = await setup();
		for (const [file, type] of [['720/seg_1.ts', 'video/mp2t'], ['720/seg_2.m4s', 'video/mp4'], ['720/seg_3.mp4', 'video/mp4'], ['720/init.mp4', 'video/mp4']] as const) {
			await t.put(file);
			assert.equal(t.media.objects.get(`live/${t.id}/${file}`)!.type, type, file);
			assert.equal(await t.type(file), type, file);
			assert.equal(await t.type(file), type, `${file}, from the edge cache`);
		}
		await t.put('master.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720/index.m3u8\n');
		assert.equal(await t.type('master.m3u8'), 'application/vnd.apple.mpegurl');
	});

	it('is right for a piece that was stored, or is kept at the edge, as MP4', async () => {
		const t = await setup();
		const file = '720/seg_1.ts';
		await t.media.put(`live/${t.id}/${file}`, 'piece', { httpMetadata: { contentType: 'video/mp4' } });
		assert.equal(await t.type(file), 'video/mp2t');
		assert.equal([...cached.values()][0].headers.get('content-type'), 'video/mp4', 'the copy keeps what was stored');
		assert.equal(await t.type(file), 'video/mp2t');
		assert.equal((await t.ask(`/hls/${t.id}/${file}`, { method: 'HEAD' })).headers.get('content-type'), 'video/mp2t');
	});
});

describe('the recording', () => {
	const vod = async (t: Awaited<ReturnType<typeof setup>>) => {
		await finalizeSelfHosted(t.env, (await readSession(t.db, t.id))!, { recordVod: true });
		return (await (await t.media.get(`live/${t.id}/720/vod.m3u8`))!.text()).split('\n').filter((l) => /MAP|DISCONTINUITY|^seg|ENDLIST/.test(l));
	};

	it('of MPEG-TS pieces names no init file', async () => {
		const t = await setup();
		for (const n of [1, 2, 9]) await t.piece(n, false);
		assert.deepEqual(await vod(t), ['seg_1.ts', 'seg_2.ts', '#EXT-X-DISCONTINUITY', 'seg_9.ts', '#EXT-X-ENDLIST']);
	});

	it('of a stream that began with the old settings is the longer part, which plays', async () => {
		const mp4 = await setup();
		for (const n of [1, 2]) await mp4.piece(n, true);
		await mp4.piece(9, false);
		assert.deepEqual(await vod(mp4), ['#EXT-X-MAP:URI="init.mp4"', 'seg_1.m4s', 'seg_2.m4s', '#EXT-X-ENDLIST']);
		const ts = await setup();
		await ts.piece(1, true);
		for (const n of [9, 10]) await ts.piece(n, false);
		assert.deepEqual(await vod(ts), ['seg_9.ts', 'seg_10.ts', '#EXT-X-ENDLIST']);
		assert.ok(ts.media.objects.has(`live/${ts.id}/720/seg_1.m4s`), 'the other part stays stored');
	});

	it('of one format is left as it is', () => {
		const all = [{ uri: 'seg_1.m4s', duration: 2 }, { uri: 'seg_2.mp4', duration: 2 }];
		assert.equal(oneFormat(all), all);
		assert.equal(lastInit(['init.mp4', 'seg_1.m4s']), 'init.mp4');
		assert.equal(lastInit(['init_1766500100.mp4', 'init.mp4', 'init_1766500000.mp4']), 'init_1766500100.mp4');
		assert.equal(lastInit(['seg_1.ts']), null);
	});
});

describe('OBS with the old settings', () => {
	/** Pieces for 12 s; then what the page is told. */
	const stream = async (one: (t: Awaited<ReturnType<typeof setup>>, n: number) => Promise<void>) => {
		const t = await setup();
		for (let n = 1; n <= 7; n++) {
			await one(t, n);
			now += 2_000;
		}
		return { t, old: await hasOldObsSettings(t.env, await t.state()) };
	};

	it('is known by the init file it sends again and again', async () => {
		const { t, old } = await stream((s, n) => s.piece(n, true));
		assert.equal(old, true);
		// Set up again in the same stream: MPEG-TS, and no init file any more
		for (let n = 20; n < 30; n++) {
			await t.piece(n, false);
			now += 2_000;
		}
		assert.equal(await hasOldObsSettings(t.env, await t.state()), false);
	});

	it('is not said at the start, nor when nothing arrives', async () => {
		const t = await setup();
		await t.piece(1, true);
		assert.equal(await hasOldObsSettings(t.env, await t.state()), false);
		assert.equal(await hasOldObsSettings(t.env, { ...(await t.state()), receiving: false }), false);
	});

	it('is not said of any other encoder', async () => {
		assert.equal((await stream((t, n) => t.piece(n, false))).old, false, 'the new settings');
		assert.equal((await stream((t, n) => t.piece(n, true, { init: n === 1 }))).old, false, 'the init file once');
		assert.equal((await stream((t, n) => t.piece(n, true, { agent: 'AlUmmahNow' }))).old, false, 'an app');
		assert.equal((await stream(async (t, n) => {
			await t.piece(n, true);
			await t.piece(n, true, { rendition: '480' });
		})).old, false, 'the ffmpeg command, which recovers by itself');
	});

	it('stays quiet when it cannot be told', async () => {
		const { t } = await stream((s, n) => s.piece(n, true));
		t.media.head = async () => { throw new Error('unavailable'); };
		assert.equal(await hasOldObsSettings(t.env, await t.state()), false);
	});
});
