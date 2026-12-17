import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { packageKeyAllowed } from '../src/audio';
import { ffmpegArgs, ladderFor, publishedMaster } from '../container/ladder.mjs';

// The real container server builds a multi-audio package (POST /audio-package) with real FFmpeg,
// against a stand-in Worker whose rendition/trackin/pkg handlers follow src/transcoder.ts: the
// rendition is read by path under the job's prefix, pkg.internal takes the full object key and
// refuses anything packageKeyAllowed refuses (403).

const PREFIX = 'priv/vid1/r1';
const TRACK = 'tabc123def456';

const body = async (req: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	return Buffer.concat(chunks);
};

function ffmpeg(args: string[]) {
	execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

function track(dir: string, store: Map<string, Buffer>) {
	const file = join(dir, 'track.m4a');
	ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '8', '-ac', '2', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', file]);
	store.set(`audio/vid1/${TRACK}/track.m4a`, readFileSync(file));
}

/**
 * A rendition as the transcoder writes it now: video-only rungs and one shared audio rendition, each
 * one byte-range file, or (`singleFile: false`: how long videos were written before multipart uploads,
 * still served) init_<n>.mp4 + segment files.
 */
function sharedFixtures(dir: string, singleFile = true): Map<string, Buffer> {
	const store = new Map<string, Buffer>();
	const src = join(dir, 'src.mp4');
	ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
	const out = join(dir, 'rendition');
	const rungs = ladderFor({ width: 1280, height: 720 });
	for (const n of [...rungs.map((r) => r.name), 'audio']) mkdirSync(join(out, n), { recursive: true });
	const args: string[] = ffmpegArgs({ input: src, out, rungs, hasAudio: true, preset: 'ultrafast' });
	const at = args.indexOf('-hls_flags');
	// The encode's arguments with its former segment-file packaging flags
	const packaged = singleFile ? args : [...args.slice(0, at), '-hls_fmp4_init_filename', 'init.mp4', '-hls_flags', 'independent_segments', '-hls_segment_filename', `${out}/%v/seg_%05d.m4s`, ...args.slice(at + 4)];
	execFileSync('ffmpeg', packaged.filter((a, i, all) => a !== '-progress' && all[i - 1] !== '-progress' && a !== '-stats_period' && all[i - 1] !== '-stats_period'));
	store.set(`${PREFIX}/master.m3u8`, Buffer.from(publishedMaster(readFileSync(join(out, 'master.m3u8'), 'utf8'), { hasAudio: true })));
	for (const n of [...rungs.map((r) => r.name), 'audio']) for (const f of readdirSync(join(out, n))) store.set(`${PREFIX}/${n}/${f}`, readFileSync(join(out, n, f)));
	track(dir, store);
	return store;
}

/** A two-rung fMP4 HLS rendition with sound muxed into every rung (the older layout) and one normalised track. */
function fixtures(dir: string): Map<string, Buffer> {
	const store = new Map<string, Buffer>();
	const rungs = [{ name: '240p', size: '320x240', bw: 400_000 }, { name: '360p', size: '480x360', bw: 800_000 }];
	for (const r of rungs) {
		const out = join(dir, 'rendition', r.name);
		mkdirSync(out, { recursive: true });
		ffmpeg([
			'-f', 'lavfi', '-i', `testsrc2=s=${r.size}:r=24`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
			'-t', '8', '-c:v', 'libx264', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0', '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
			'-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
			'-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', `${out}/seg_%05d.m4s`, `${out}/index.m3u8`,
		]);
		for (const f of readdirSync(out)) store.set(`${PREFIX}/${r.name}/${f}`, readFileSync(join(out, f)));
	}
	const master = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
	for (const r of rungs) master.push(`#EXT-X-STREAM-INF:BANDWIDTH=${r.bw},RESOLUTION=${r.size},CODECS="avc1.640015,mp4a.40.2"`, `${r.name}/index.m3u8`);
	store.set(`${PREFIX}/master.m3u8`, Buffer.from(master.join('\n') + '\n'));
	track(dir, store);
	return store;
}

const tracks = [
	{ id: 'orig', language: 'en', label: 'English', kind: 'original', isDefault: false },
	{ id: TRACK, language: 'ar', label: 'Arabic', kind: 'dub', isDefault: true },
];

/** The real container server against a stand-in Worker over `store`; returns build(version) and what pkg.internal refused. */
async function packager(t: import('node:test').TestContext, dir: string, store: Map<string, Buffer>, holdCleanup = false) {
	const refused: string[] = [];

	const worker = createServer(async (req, res) => {
		const host = String(req.headers['x-internal-host']);
		const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname.slice(1));
		const reply = (status: number, data?: Buffer | string) => { res.writeHead(status); res.end(data); };
		if (host === 'rendition.internal' && req.method === 'GET') {
			const obj = store.get(`${PREFIX}/${path}`);
			return obj ? reply(200, obj) : reply(404, 'missing');
		}
		if (host === 'trackin.internal' && req.method === 'GET') {
			if (path !== TRACK) return reply(403, 'not a track of the job');
			const obj = store.get(`audio/vid1/${path}/track.m4a`);
			return obj ? reply(200, obj) : reply(404, 'missing');
		}
		if (host === 'pkg.internal') {
			if (!packageKeyAllowed(PREFIX, path)) {
				refused.push(`${req.method} ${path}`);
				await body(req);
				return reply(403, 'key outside the job');
			}
			if (req.method === 'GET') return store.has(path) ? reply(200, '1') : reply(404, 'missing');
			if (req.method === 'PUT') {
				store.set(path, await body(req));
				return reply(201);
			}
			return reply(405, 'method');
		}
		reply(500, `unexpected ${req.method} ${host}/${path}`);
	});
	worker.listen(0, '127.0.0.1');
	await once(worker, 'listening');
	t.after(() => worker.close());

	const server = fork(fileURLToPath(new URL('../container/server.mjs', import.meta.url)), [], {
		execArgv: ['--import', fileURLToPath(new URL('./fixtures/package-worker.mjs', import.meta.url))],
		env: {
			...process.env,
			TEST_WORKER_URL: `http://127.0.0.1:${(worker.address() as AddressInfo).port}/`,
			TRANSCODER_PORT: '0',
			...(holdCleanup ? { TEST_HOLD_PACKAGE_CLEANUP: '1' } : {}),
			TRANSCODER_WORK_DIR: join(dir, 'work'),
		},
		silent: true,
	});
	const closed = once(server, 'close');
	t.after(async () => {
		server.kill();
		await closed;
	});
	let stdout = '';
	let stderr = '';
	const port = await new Promise<number>((resolve, reject) => {
		server.stdout!.on('data', (data) => {
			stdout += String(data);
			const p = /"msg":"listening".*?"port":(\d+)/.exec(stdout)?.[1];
			if (p) resolve(Number(p));
		});
		server.stderr!.on('data', (data) => { stderr += String(data); });
		void closed.then(([code]) => reject(new Error(`container exited ${code}\n${stderr}\n${stdout}`)));
	});

	const build = async (version: number) => {
		const res = await fetch(`http://127.0.0.1:${port}/audio-package`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ jobId: `package-job-${version}`, prefix: PREFIX, version, tracks }),
		});
		return { status: res.status, body: await res.json() as { master?: string; trackIds?: string[]; error?: string } };
	};
	return { build, refused, server };
}

function haveFfmpeg(t: import('node:test').TestContext) {
	try {
		execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.env.CI) {
			t.skip('ffmpeg is unavailable');
			return false;
		}
		throw error;
	}
}

it('builds the audio package of an older muxed rendition through the container server and the Worker key rules', { timeout: 120_000 }, async (t) => {
	if (!haveFfmpeg(t)) return;
	const dir = mkdtempSync(join(tmpdir(), 'media-audio-pkg-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = fixtures(dir);
	const { build, refused } = await packager(t, dir, store);

	const first = await build(1);
	assert.equal(first.status, 200, `${JSON.stringify(first.body)}, refused by pkg.internal: ${refused.join('; ') || 'none'}`);
	assert.deepEqual(refused, [], 'the container asked pkg.internal for keys outside the job');
	assert.deepEqual(first.body, { master: 'master_a1.m3u8', trackIds: ['orig', TRACK] });
	// What the package writes now is one byte-range file per rendition
	for (const k of ['a/orig/index.m3u8', 'a/orig/stream.mp4', 'a/v/240p/index.m3u8', 'a/v/240p/stream.mp4', 'a/v/360p/index.m3u8', `a/${TRACK}/index.m3u8`, `a/${TRACK}/stream.mp4`, 'master_a1.m3u8']) {
		assert.ok(store.has(`${PREFIX}/${k}`), `${k} was not written`);
	}
	assert.ok(![...store.keys()].some((k) => k.startsWith(`${PREFIX}/a/`) && k.endsWith('.m4s')), 'the package wrote segment files');
	assert.match(store.get(`${PREFIX}/a/v/360p/index.m3u8`)!.toString(), /#EXT-X-BYTERANGE:/);
	const master = store.get(`${PREFIX}/master_a1.m3u8`)!.toString();
	assert.match(master, /#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Arabic",LANGUAGE="ar",DEFAULT=YES/);
	assert.match(master, /URI="a\/orig\/index\.m3u8"/);
	assert.match(master, /\na\/v\/360p\/index\.m3u8\n/);

	// A rebuild (a track changed) finds the finished folders through pkg.internal and reuses them
	const written = store.get(`${PREFIX}/a/v/360p/index.m3u8`);
	const second = await build(2);
	assert.deepEqual(refused, []);
	assert.equal(second.status, 200, JSON.stringify(second.body));
	assert.deepEqual(second.body, { master: 'master_a2.m3u8', trackIds: ['orig', TRACK] });
	assert.equal(store.get(`${PREFIX}/a/v/360p/index.m3u8`), written, 'the finished video folder was rebuilt instead of reused');
});

for (const singleFile of [true, false]) {
	const layout = singleFile ? 'single files' : 'segment files (a long video)';
	it(`packages a shared-audio rendition in ${layout} without splitting: the rungs are the video, the shared audio is the original`, { timeout: 120_000 }, async (t) => {
		if (!haveFfmpeg(t)) return;
		const dir = mkdtempSync(join(tmpdir(), 'media-audio-pkg-shared-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const store = sharedFixtures(dir, singleFile);
		const audioFiles = [...store.keys()].filter((k) => k.startsWith(`${PREFIX}/audio/`)).map((k) => k.slice(`${PREFIX}/audio/`.length)).sort();
		if (singleFile) assert.deepEqual(audioFiles, ['index.m3u8', 'stream.mp4']);
		else assert.ok(audioFiles.includes('init_0.mp4') && audioFiles.includes('seg_00000.m4s') && !audioFiles.includes('stream.mp4'), audioFiles.join(','));
		const { build, refused } = await packager(t, dir, store);
		const first = await build(1);
		assert.equal(first.status, 200, `${JSON.stringify(first.body)}, refused by pkg.internal: ${refused.join('; ') || 'none'}`);
		assert.deepEqual(refused, []);
		assert.deepEqual(first.body, { master: 'master_a1.m3u8', trackIds: ['orig', TRACK] });
		assert.ok(![...store.keys()].some((k) => k.startsWith(`${PREFIX}/a/v/`)), 'video-only rungs were copied again');
		// The original audio is the shared rendition, every file byte for byte
		for (const f of audioFiles) assert.deepEqual(store.get(`${PREFIX}/a/orig/${f}`), store.get(`${PREFIX}/audio/${f}`), f);
		const master = store.get(`${PREFIX}/master_a1.m3u8`)!.toString();
		assert.match(master, /URI="a\/orig\/index\.m3u8"/);
		assert.match(master, /\n360p\/index\.m3u8\n/);
		assert.match(master, /\n720p\/index\.m3u8\n/);
		assert.doesNotMatch(master, /a\/v\//);
		// The rendition's own BANDWIDTH already counts its audio: nothing is added on top
		const rungBw = (text: string, rung: string) => Number(new RegExp(`BANDWIDTH=(\\d+)[^\\n]*\\n${rung}/index`).exec(text)?.[1]);
		assert.equal(rungBw(master, '720p'), rungBw(store.get(`${PREFIX}/master.m3u8`)!.toString(), '720p'));
		// A rebuild reuses a/orig
		const second = await build(2);
		assert.equal(second.status, 200, JSON.stringify(second.body));
		assert.deepEqual(refused, []);
	});
}

// Keep cleanup in flight to exercise the boundary between two consecutive builds without timing guesses.
it('keeps the package busy until its working directory is removed', { timeout: 120_000 }, async (t) => {
	if (!haveFfmpeg(t)) return;
	const dir = mkdtempSync(join(tmpdir(), 'media-audio-pkg-cleanup-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { build, server } = await packager(t, dir, fixtures(dir), true);
	const held = once(server, 'message');
	const first = build(1);
	await held;
	try {
		const concurrent = await build(2);
		assert.equal(concurrent.status, 409);
	} finally {
		server.send('release');
	}
	assert.equal((await first).status, 200);
	assert.equal((await build(2)).status, 200);
});
