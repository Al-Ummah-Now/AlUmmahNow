/** RTMP for self-hosted live streams through our relay (#875): encoder settings, recordings after a reconnect, the check. */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { handleLiveEdge, isLocalLivePlaylist } from '../src/lib/live/edge';
import { vodMediaPlaylist } from '../src/lib/live/finalize';
import { initFirstSegment, initsFor } from '../src/lib/live/init-files';
import { selfHostedAdapter, selfHostedKey } from '../src/lib/live/providers';
import { RELAY_FAILURES, checkRelay, rtmpServer } from '../src/lib/live/relay';
import { recordingParts } from '../src/lib/csam/recordings';
import { insertSession, updateSession } from '../src/lib/live/store';
import { streamIngest, streamStart } from '../src/lib/live/streams';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '11111111-2222-4333-8444-555555555555';
const SERVER = 'rtmps://rtmp.example/live';
const NOW = Date.now();

async function setup(rtmp?: string) {
	const d1 = new SqliteD1() as unknown as D1Database;
	await insertSession(d1, {
		id: ID, stream_id: 's1', channel_id: 'ch-1', provider: 'selfhosted', provider_ref: ID, reason: 'round_robin', preferred: null, seq: 1,
		failover_from: null, failover_error: null, low_latency: 0, is_test: 0, created_at: NOW, playback_url: null, owner_id: 'alice', limit_minutes: null,
	});
	const stream = { id: 's1', title: 'T', userId: 'alice', channelId: 'ch-1', status: 'scheduled', provider: 'selfhosted', sessionId: ID };
	const env = { SEARCH_DB: d1, videos: new MemoryBucket({ 'livestream:s1': stream }), LIVE_MEDIA: new MemoryBucket(), LIVE_PUBLIC_HOST: 'live.test', LIVE_INGEST_SECRET: 'x'.repeat(40), ...(rtmp === undefined ? {} : { LIVE_RTMP_URL: rtmp }) };
	return { d1, env: env as never, stream: stream as never };
}

describe('encoder settings with a relay', () => {
	it('OBS gets one server and one key', async () => {
		const { env, stream } = await setup(SERVER);
		const key = await selfHostedKey(env, ID, 1);
		const { ingest } = await streamIngest(env, stream);
		assert.deepEqual({ ...ingest, ffmpegExample: '' }, { protocol: 'rtmp', url: SERVER, streamKey: `${ID}.${key}`, ffmpegExample: '' });
		assert.match(ingest!.ffmpegExample, new RegExp(`-f flv "${SERVER}/${ID}\\.${key.replace('.', '\\.')}"$`));
		// The shape the relay takes (services/rtmp-relay/key.go)
		assert.match(ingest!.streamKey, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[1-9]\d{0,8}\.[A-Za-z0-9_-]{32}$/);
		assert.deepEqual((await streamStart(env, stream)).ingest, ingest, 'the same settings after Go live');
	});

	it('a Studio app still gets HTTPS, word for word as without a relay', async () => {
		const [with_, without] = await Promise.all([setup(SERVER), setup()]);
		const a = await streamIngest(with_.env, with_.stream, {}, { httpsHls: true });
		const b = await streamIngest(without.env, without.stream, {}, { httpsHls: true });
		assert.equal(a.ingest?.protocol, 'https-hls');
		assert.deepEqual(a.ingest, b.ingest);
	});

	it('without a relay nothing about RTMP shows, and a malformed address counts as none', async () => {
		const plain = (await setup()).env;
		const want = await selfHostedAdapter.ingest(plain, { id: ID, provider_ref: ID, key_version: 1, low_latency: 0 });
		assert.equal(want.protocol, 'https-hls');
		assert.doesNotMatch(JSON.stringify(want), /rtmp/i);
		for (const bad of ['', '  ', 'https://rtmp.example/live', 'rtmps://rtmp.example', 'rtmps://u:p@rtmp.example/live', 'rtmps://rtmp.example/live/x', 'rtmps://rtmp.example/live?x=1', 'rtmps://rtmp.example/"; id']) {
			assert.equal(rtmpServer({ LIVE_RTMP_URL: bad }), null, bad);
			assert.deepEqual((await streamIngest((await setup(bad)).env, (await setup(bad)).stream)).ingest, want, bad);
		}
		assert.equal(rtmpServer({ LIVE_RTMP_URL: 'rtmp://127.0.0.1:1935/live' }), 'rtmp://127.0.0.1:1935/live');
	});
});

describe('what the relay asks the edge', () => {
	const ask = async (env: never, session: string, key: string) =>
		(await handleLiveEdge(new Request(`https://live.test/ingest/${session}/${key}/check`, { method: 'DELETE' }), env, { waitUntil: () => undefined } as never, { onLive: async () => undefined })).status;

	it('DELETE says whether the session may stream, and changes nothing', async () => {
		const { d1, env } = await setup(SERVER);
		const key = await selfHostedKey(env, ID, 1);
		assert.equal(await ask(env, ID, key), 204);
		assert.equal((env as { LIVE_MEDIA: MemoryBucket }).LIVE_MEDIA.calls, 0);
		const row = await d1.prepare('SELECT status, ingest_connected_at AS at FROM live_sessions WHERE id = ?').bind(ID).first<{ status: string; at: number | null }>();
		assert.deepEqual({ ...row }, { status: 'provisioned', at: null });
		assert.equal(await ask(env, ID, '1.' + 'x'.repeat(32)), 403);
		assert.equal(await ask(env, '99999999-2222-4333-8444-555555555555', key), 404);
	});

	it('410 for an ended session', async () => {
		const ended = '33333333-2222-4333-8444-555555555555';
		const { d1, env } = await setup(SERVER);
		await insertSession(d1, {
			id: ended, stream_id: 's1', channel_id: 'ch-1', provider: 'selfhosted', provider_ref: ended, reason: 'round_robin', preferred: null, seq: 2,
			failover_from: null, failover_error: null, low_latency: 0, is_test: 0, created_at: NOW, playback_url: null, owner_id: 'alice', limit_minutes: null,
		});
		await updateSession(d1, ended, { status: 'ended' });
		assert.equal(await ask(env, ended, await selfHostedKey(env, ended, 1)), 410);
	});
});

describe('a recording whose encoder came back with other settings', () => {
	const seg = (seq: number) => ({ seq, uri: `seg_${seq}.m4s`, duration: 2 });
	const A = 1766500000;
	const B = 1766500100;

	it('names the init file of each part', () => {
		const vod = vodMediaPlaylist([seg(A), seg(A + 1), seg(B), seg(B + 1)], initsFor([`init_${B}.mp4`, `init_${A}.mp4`], `init_${B}.mp4`));
		assert.deepEqual(vod.split('\n').filter((l) => /MAP|DISCONTINUITY|^seg/.test(l)), [
			`#EXT-X-MAP:URI="init_${A}.mp4"`, `seg_${A}.m4s`, `seg_${A + 1}.m4s`,
			'#EXT-X-DISCONTINUITY', `#EXT-X-MAP:URI="init_${B}.mp4"`, `seg_${B}.m4s`, `seg_${B + 1}.m4s`,
		]);
	});

	it('a hole inside one connection keeps its init file', () => {
		const vod = vodMediaPlaylist([seg(A), seg(A + 5)], initsFor([`init_${A}.mp4`], `init_${A}.mp4`));
		assert.equal(vod.split('#EXT-X-MAP').length - 1, 1);
		assert.equal(vod.split('#EXT-X-DISCONTINUITY').length - 1, 1);
	});

	it('other encoders: the file the live playlist names, for every segment', () => {
		assert.equal(initFirstSegment('init_3.mp4'), null);
		assert.equal(initsFor(['init.mp4', 'init_1.mp4', 'init_2.mp4'], 'init_2.mp4')(5), 'init_2.mp4');
		assert.equal(initsFor([], null)(5), null);
		// ffmpeg over HTTPS first, then OBS through the relay
		const both = initsFor(['init.mp4', `init_${B}.mp4`], `init_${B}.mp4`);
		assert.deepEqual([both(A), both(B), both(B + 9)], ['init.mp4', `init_${B}.mp4`, `init_${B}.mp4`]);
	});

	it('the edge takes the longer names in files and playlists, and still nothing else', () => {
		const list = (uri: string) => `#EXTM3U\n#EXT-X-MAP:URI="${uri}"\n#EXTINF:2,\nseg_${A}.m4s\n`;
		assert.equal(isLocalLivePlaylist(list(`init_${A}.mp4`), 'media'), true);
		for (const bad of ['init_x.mp4', 'init_.mp4', `../init_${A}.mp4`, `https://evil.example/init_${A}.mp4`, `init_${'9'.repeat(21)}.mp4`]) assert.equal(isLocalLivePlaylist(list(bad), 'media'), false, bad);
	});

	it('the evidence copy holds each init segment before its own video', async () => {
		const sizes = [`init_${A}.mp4`, `init_${B}.mp4`, `seg_${A}.m4s`, `seg_${A + 1}.m4s`, `seg_${B}.m4s`];
		const parts = async (files: string[], listed: string) => {
			const LIVE_MEDIA = {
				list: async ({ prefix }: { prefix: string }) => ({ objects: files.map((f) => ({ key: `live/${ID}/720/${f}`, size: 10, etag: f })).filter((o) => o.key.startsWith(prefix)), truncated: false }),
				get: async () => ({ text: async () => `#EXTM3U\n#EXT-X-MAP:URI="${listed}"\n` }),
				head: async (key: string) => (files.some((f) => key.endsWith(`/${f}`)) ? { key, size: 10, etag: 'e' } : null),
			};
			return (await recordingParts({ LIVE_MEDIA } as never, ID, '720')).map((p) => `${p.key.split('/').pop()}@${p.offset}`);
		};
		assert.deepEqual(await parts(sizes, `init_${B}.mp4`), [`init_${A}.mp4@0`, `seg_${A}.m4s@10`, `seg_${A + 1}.m4s@20`, `init_${B}.mp4@30`, `seg_${B}.m4s@40`]);
		assert.deepEqual(await parts(['init.mp4', 'init_1.mp4', 'seg_5.m4s'], 'init_1.mp4'), ['init_1.mp4@0', 'seg_5.m4s@10']);
		assert.deepEqual(await parts(['init.mp4', 'seg_5.m4s', `init_${B}.mp4`, `seg_${B}.m4s`], `init_${B}.mp4`), ['init.mp4@0', 'seg_5.m4s@10', `init_${B}.mp4@20`, `seg_${B}.m4s@30`]);
	});
});

describe('the check of the relay', () => {
	let reports: { events?: { action: { key: string }; message: string }[]; resolved?: { key: string }[] }[];
	beforeEach(() => {
		reports = [];
		mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
			reports.push(JSON.parse(String(init?.body)));
			return Response.json({ success: true });
		});
	});
	afterEach(() => mock.restoreAll());

	const env = (over: Record<string, unknown> = {}) => ({ LIVE_RTMP_URL: SERVER, global_settings: new MemoryBucket(), ERRORS_INGEST_URL: 'https://admin.example/api/errors', INTERNAL_API_KEY: 'k', ENVIRONMENT: 'qa', ...over });
	const up = async (url: string) => {
		assert.equal(url, 'https://rtmp.example/healthz');
		return Response.json({ ok: true, problems: [] });
	};
	const down = async () => Response.json({ ok: false, problems: ['certificate_not_renewed'] }, { status: 503 });

	it('asks nothing where there is no relay', async () => {
		const never = async () => assert.fail('asked');
		assert.equal(await checkRelay(env({ LIVE_RTMP_URL: undefined }) as never, undefined, never as never), 'off');
	});

	it('tells an admin once after three failures, and clears it when the relay is back', async () => {
		const e = env() as never;
		const seen: string[] = [];
		for (const f of [up, down, down, down, down, up, up]) seen.push(await checkRelay(e, undefined, f as never));
		assert.deepEqual(seen, ['ok', 'failing', 'failing', 'down', 'down', 'ok', 'ok']);
		assert.equal(RELAY_FAILURES, 3);
		const events = reports.flatMap((r) => r.events ?? []);
		assert.equal(events.length, 1);
		assert.equal(events[0].action.key, 'live-rtmp-relay');
		assert.match(events[0].message, /certificate_not_renewed/);
		assert.deepEqual(reports.flatMap((r) => r.resolved ?? []).map((r) => r.key), ['live-rtmp-relay']);
	});

	it('one lost request is no outage', async () => {
		const e = env() as never;
		const lost = async () => { throw new Error('connection reset'); };
		for (const f of [lost, up, lost, lost, up]) await checkRelay(e, undefined, f as never);
		assert.equal(reports.length, 0);
	});
});
