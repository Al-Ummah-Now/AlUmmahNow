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

/** A two-rung fMP4 HLS rendition with sound (the transcoder's layout) and one normalised track. */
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
	const track = join(dir, 'track.m4a');
	ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000', '-t', '8', '-ac', '2', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', track]);
	store.set(`audio/vid1/${TRACK}/track.m4a`, readFileSync(track));
	return store;
}

it('builds the audio package through the container server and the Worker key rules', { timeout: 120_000 }, async (t) => {
	try {
		execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.env.CI) return t.skip('ffmpeg is unavailable');
		throw error;
	}
	const dir = mkdtempSync(join(tmpdir(), 'media-audio-pkg-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = fixtures(dir);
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

	const tracks = [
		{ id: 'orig', language: 'en', label: 'English', kind: 'original', isDefault: false },
		{ id: TRACK, language: 'ar', label: 'Arabic', kind: 'dub', isDefault: true },
	];
	const build = async (version: number) => {
		const res = await fetch(`http://127.0.0.1:${port}/audio-package`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ jobId: `package-job-${version}`, prefix: PREFIX, version, tracks }),
		});
		return { status: res.status, body: await res.json() as { master?: string; trackIds?: string[]; error?: string } };
	};

	const first = await build(1);
	assert.equal(first.status, 200, `${JSON.stringify(first.body)}, refused by pkg.internal: ${refused.join('; ') || 'none'}`);
	assert.deepEqual(refused, [], 'the container asked pkg.internal for keys outside the job');
	assert.deepEqual(first.body, { master: 'master_a1.m3u8', trackIds: ['orig', TRACK] });
	for (const k of ['a/orig/index.m3u8', 'a/orig/init.mp4', 'a/v/240p/index.m3u8', 'a/v/360p/index.m3u8', `a/${TRACK}/index.m3u8`, 'master_a1.m3u8']) {
		assert.ok(store.has(`${PREFIX}/${k}`), `${k} was not written`);
	}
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
