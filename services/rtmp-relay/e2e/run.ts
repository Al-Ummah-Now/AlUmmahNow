/**
 * End to end on one machine: real ffmpeg → the relay → the real live edge and recording code → a real player.
 *
 *   cd services/rtmp-relay && go build -o /tmp/rtmp-relay . && cd ../../apps/api-videos &&
 *     RELAY_BIN=/tmp/rtmp-relay npx tsx --conditions=import ../../services/rtmp-relay/e2e/run.ts
 *
 * Needs ffmpeg and ffprobe with libx264, openssl, and Google Chrome (headless) for the player. The OBS test also needs
 * Linux with obs-studio, xvfb and x11-xserver-utils, and is skipped without them.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startEdge, type Edge } from './edge';
import { startDisplay, startObs } from './obs';

const BIN = process.env.RELAY_BIN!;
const TLS_PORT = 18443;
const PLAIN_PORT = 11935;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let edge: Edge;
let relay: ChildProcess;
let relayLog = '';
let dir: string;
const keys: string[] = [];

async function startRelay() {
	relay = spawn(BIN, {
		env: {
			RELAY_EDGES: `live=${edge.origin}`, RELAY_ALLOW_HTTP_EDGE: 'local-tests-only', RELAY_TLS_ADDR: `127.0.0.1:${TLS_PORT}`, RELAY_PLAIN_ADDR: `127.0.0.1:${PLAIN_PORT}`,
			RELAY_CERT_FILE: join(dir, 'cert.pem'), RELAY_KEY_FILE: join(dir, 'key.pem'), RELAY_MAX_PER_IP: '50', RELAY_MAX_FAILURES: '1000',
		},
	});
	const from = relayLog.length;
	for (const s of [relay.stdout!, relay.stderr!]) s.on('data', (d) => (relayLog += d));
	await until(() => relayLog.slice(from).includes('relay ready'), 'the relay starts');
}

async function until(ok: () => boolean | Promise<boolean>, what: string, ms = 30_000) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await ok()) return;
	assert.fail(`never: ${what}\n${relayLog.slice(-1500)}`);
}

const VIDEO = (size: string, gop = 60) => ['-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-b:v', '1500k', '-s', size];
const AAC = ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2'];
const PICTURE = ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30'];
const SOUND = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'];

type Made = Awaited<ReturnType<Edge['create']>>;
/** ffmpeg as an encoder, with the server and key a creator pastes. */
function push(to: Made, seconds: number, args: string[] = [...PICTURE, ...SOUND, ...VIDEO('1280x720'), ...AAC], server = to.server) {
	const began = Date.now();
	const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', ...args.flatMap((a, i) => (a === '-f' && args[i + 1] === 'lavfi' && i > 0 ? ['-re', a] : [a])), '-t', String(seconds), '-f', 'flv', `${server}/${to.key}`]);
	let err = '';
	p.stderr.on('data', (d) => (err += d));
	return { p, done: new Promise<{ code: number | null; ms: number; err: string }>((resolve) => p.on('exit', (code) => resolve({ code, ms: Date.now() - began, err }))) };
}
const PLAIN = `rtmp://127.0.0.1:${PLAIN_PORT}/live`;

const segments = (s: Made) => [...edge.media.files.keys()].filter((k) => k.startsWith(`live/${s.sessionId}/720/seg_`)).map((k) => Number(/seg_(\d+)/.exec(k)![1])).sort((a, b) => a - b);

/** This many segments are stored and the last one is in the playlist, as when an encoder has stopped by itself. */
async function whole(s: Made, count: number) {
	await until(async () => segments(s).length === count && (await edge.text(`live/${s.sessionId}/720/index.m3u8`)).includes(`seg_${segments(s).at(-1)}.`), `${count} segments, now ${segments(s).length}`);
}

/** Runs a program to its end. Never spawnSync: the edge it reads from lives in this process. */
function run(cmd: string, args: string[], said: (err: string) => void = () => undefined) {
	return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
		const p = spawn(cmd, args);
		let out = '', err = '';
		p.stdout.on('data', (d) => (out += d));
		p.stderr.on('data', (d) => said((err += d)));
		p.on('close', (code) => resolve({ code, out, err }));
	});
}
/** Decodes a playlist from the edge from start to end; any broken packet or time fails it. */
const decode = (url: string) => run('ffmpeg', ['-hide_banner', '-nostdin', '-xerror', '-err_detect', 'explode', '-i', url, '-map', '0:v', '-vf', 'showinfo', '-f', 'null', '-', '-map', '0:a?', '-f', 'null', '-']);
/** Pictures and seconds of sound in a playlist. */
async function contents(url: string) {
	const probe = async (stream: string) => Number((await run('ffprobe', ['-v', 'error', '-count_packets', '-select_streams', stream, '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', url])).out.split('\n')[0].replace(',', '').trim());
	return { pictures: await probe('v:0'), sound: ((await probe('a:0')) * 1024) / 48000 };
}

/** Plays a playlist with the site's player library in headless Chrome and reports what the video element did. */
async function play(url: string, seconds: number, from = 0, ready?: () => void) {
	const r = await run('node', [join(import.meta.dirname, 'play.mjs'), url, String(seconds), String(from), ...(ready ? ['live'] : [])], (err) => err.includes('ready') && ready?.());
	assert.equal(r.code, 0, r.err);
	if (r.err) console.log(r.err.slice(0, 2000));
	return JSON.parse(r.out) as { moved: number; at: number; duration: number; ended: boolean; sizes: string[]; frames: number; errors: string[] };
}

before(async () => {
	dir = mkdtempSync(join(tmpdir(), 'rtmp-relay-'));
	assert.equal(spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')]).status, 0);
	edge = await startEdge(`rtmps://localhost:${TLS_PORT}/live`);
	const create = edge.create;
	edge.create = async () => { const s = await create(); keys.push(s.key.split('.').pop()!); return s; };
	await startRelay();
});
after(async () => {
	relay?.kill('SIGTERM');
	await edge?.close();
	rmSync(dir, { recursive: true, force: true });
	for (const k of keys) assert.ok(!relayLog.includes(k), 'the relay logged a stream key');
});

test('RTMPS: live, plays in a browser through a reconnect with other settings, and the recording holds both parts', async () => {
	const s = await edge.create();
	assert.equal(s.protocol, 'rtmp');
	// Chrome is open before anything is sent: on a busy machine it took longer to start than the first part lasts
	let open!: () => void;
	const opened = new Promise<void>((resolve) => (open = resolve));
	const watching = play(`${edge.origin}/hls/${s.sessionId}/master.m3u8`, 24, 0, open);
	await Promise.race([opened, watching]);
	const first = push(s, 14);
	await until(() => segments(s).length >= 3, 'three segments');
	assert.equal((await edge.session(s.sessionId))?.status, 'live');
	const a = await first.done;
	assert.deepEqual([a.code, a.err], [0, '']);
	await sleep(2000);
	// OBS after the creator changed the picture size, over plain RTMP this time
	const b = await push(s, 14, [...PICTURE, ...SOUND, ...VIDEO('640x360'), ...AAC], PLAIN).done;
	assert.equal(b.code, 0, b.err);
	const seen = await watching;
	console.log('live player', JSON.stringify(seen));
	assert.ok(seen.errors.length === 0, seen.errors.join());
	assert.deepEqual(seen.sizes, ['1280x720', '640x360'], 'the viewer saw both parts');
	assert.ok(seen.moved > 14, `played ${seen.moved} s of 24`);

	await whole(s, 14);
	await edge.end(s.id);
	const n = segments(s);
	assert.ok(n[7] - n[6] >= 2, `a number is skipped: ${n}`);
	const vod = await edge.text(`live/${s.sessionId}/720/vod.m3u8`);
	assert.equal(vod.match(/#EXT-X-DISCONTINUITY/g)?.length, 1);
	assert.equal(vod.match(/#EXT-X-MAP/g)?.length, 2);
	const url = `${edge.origin}/hls/${s.sessionId}/vod.m3u8`;
	const c = await contents(url);
	assert.equal(c.pictures, 28 * 30, 'every picture sent is in the recording');
	assert.ok(Math.abs(c.sound - 28) < 0.3, `sound: ${c.sound} s`);
	const d = await decode(url);
	assert.equal(d.code, 0, d.err.split('\n').filter((l) => !l.includes('showinfo')).join('\n').slice(0, 2000));
	assert.match(d.err, /s:1280x720/);
	assert.match(d.err, /s:640x360/);
	// All of it in a browser, over the seam, with nothing skipped
	const replay = await play(url, 40);
	console.log('recording player', JSON.stringify(replay));
	assert.deepEqual(replay.errors, []);
	assert.ok(replay.ended && Math.abs(replay.duration - 28) < 0.3 && Math.abs(replay.moved - 28) < 0.5 && replay.frames > 800, JSON.stringify(replay));
	assert.deepEqual(replay.sizes, ['1280x720', '640x360']);
	// Opened 5 s before the seam, as by a link with a time: it stays there (patches/video.js@8.24.2.patch)
	const jump = await play(url, 30, 9);
	console.log('recording player from 9 s', JSON.stringify(jump));
	assert.deepEqual(jump.errors, []);
	assert.ok(jump.ended && Math.abs(jump.duration - 28) < 0.3 && jump.moved > 18.3 && jump.moved < 20.5 && jump.frames > 500, JSON.stringify(jump));
});

test('a wrong key, an unknown stream and an ended one fail in the encoder at once', async () => {
	const s = await edge.create();
	const ended = await edge.create();
	await edge.end(ended.id);
	for (const to of [{ ...s, key: `${s.sessionId}.1.${'x'.repeat(32)}` }, { ...s, key: s.key.replace(/^.{8}/, '00000000') }, ended, { ...s, key: 'nonsense' }]) {
		const r = await push(to, 20).done;
		assert.notEqual(r.code, 0);
		assert.ok(r.ms < 4000, `${r.ms} ms`);
	}
	assert.equal(segments(s).length, 0);
});

test('End stream in Studio stops the encoder; another stream goes on', async () => {
	const s = await edge.create();
	const other = await edge.create();
	const a = push(s, 60);
	const b = push(other, 24);
	await until(() => segments(s).length >= 2, 'on air');
	const at = Date.now();
	await edge.end(s.id);
	const r = await a.done;
	console.log(`encoder stopped ${Date.now() - at} ms after End stream`);
	assert.notEqual(r.code, 0);
	assert.ok(Date.now() - at < 12_000);
	assert.equal((await b.done).code, 0);
	await whole(other, 12);
});

test('settings nobody could play are refused; long key frame intervals and no sound are fine', async () => {
	for (const [name, args, reason] of [
		['sound only', [...SOUND, ...AAC], 'no video'],
		['H.265', [...PICTURE, '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none'], 'unsupported video'],
		['4:4:4', [...PICTURE, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv444p'], 'unsupported video'],
		['MP3', [...PICTURE, ...SOUND, ...VIDEO('640x360'), '-c:a', 'libmp3lame', '-ar', '44100'], 'unsupported audio'],
	] as const) {
		const s = await edge.create();
		const from = relayLog.length;
		const r = await push(s, 30, [...args]).done;
		assert.notEqual(r.code, 0, name);
		assert.ok(r.ms < 12_000, `${name}: ${r.ms} ms`);
		assert.ok(relayLog.slice(from).includes(reason), `${name}: ${relayLog.slice(from)}`);
		assert.equal(segments(s).length, 0, name);
	}
	const slow = await edge.create();
	const mute = await edge.create();
	const [a, b] = await Promise.all([push(slow, 25, [...PICTURE, ...SOUND, ...VIDEO('640x360', 250), ...AAC]).done, push(mute, 9, [...PICTURE, ...VIDEO('640x360')]).done]);
	assert.deepEqual([a.code, b.code], [0, 0], `${a.err} ${b.err} ${relayLog.slice(-1500)}`);
	await whole(slow, 3);
	await whole(mute, 5);
	assert.match(await edge.text(`live/${slow.sessionId}/720/index.m3u8`), /TARGETDURATION:9\n/);
	for (const [s, pictures] of [[slow, 750], [mute, 270]] as const) {
		await edge.end(s.id);
		assert.equal((await contents(`${edge.origin}/hls/${s.sessionId}/vod.m3u8`)).pictures, pictures);
		const d = await decode(`${edge.origin}/hls/${s.sessionId}/vod.m3u8`);
		assert.equal(d.code, 0, d.err.slice(0, 500));
	}
});

test('the edge fails for 10 s: nothing is lost; the relay is killed: the encoder reconnects and the recording goes on', async () => {
	const s = await edge.create();
	const a = push(s, 40);
	await until(() => segments(s).length >= 2, 'on air');
	edge.fault.status = 503;
	await sleep(10_000);
	edge.fault.status = 0;
	const before = segments(s).length;
	await until(() => segments(s).length >= before + 5, 'the waiting video', 6000);
	relay.kill('SIGKILL');
	assert.notEqual((await a.done).code, 0);
	const stored = segments(s);
	assert.equal(stored.at(-1)! - stored[0] + 1, stored.length, `no hole while the edge failed: ${stored}`);
	await startRelay();
	assert.equal((await push(s, 8).done).code, 0);
	await whole(s, stored.length + 4);
	assert.ok(segments(s)[stored.length] >= stored.at(-1)! + 2);
	await edge.end(s.id);
	const url = `${edge.origin}/hls/${s.sessionId}/vod.m3u8`;
	assert.equal((await contents(url)).pictures, (stored.length + 4) * 60);
	const d = await decode(url);
	assert.equal(d.code, 0, d.err.slice(0, 500));
});

test('real OBS with its own defaults: live, connects again by itself after the relay restarts, stops at End stream', { skip: process.platform !== 'linux' || spawnSync('which', ['obs']).status !== 0 ? 'needs Linux with OBS' : false }, async () => {
	const s = await edge.create();
	const display = await startDisplay();
	const obs = startObs(display.name, PLAIN, s.key);
	try {
		await until(() => segments(s).length >= 3, 'OBS is on air', 60_000);
		relay.kill('SIGKILL');
		await sleep(1000);
		await startRelay();
		const before = segments(s).length;
		await until(() => segments(s).length >= before + 3, 'OBS is back by itself', 60_000);
		await edge.end(s.id);
		await until(() => /disconnect/i.test(obs.log().slice(-1500)), 'OBS is told', 20_000);
	} catch (error) {
		console.log(obs.log().slice(-6000));
		throw error;
	} finally {
		await obs.stop();
		display.stop();
	}
	const url = `${edge.origin}/hls/${s.sessionId}/vod.m3u8`;
	const d = await decode(url);
	assert.equal(d.code, 0, d.err.split('\n').filter((l) => !l.includes('showinfo')).join('\n').slice(0, 2000));
	assert.match(d.err, /s:1280x720/);
	const { pictures, sound } = await contents(url);
	assert.ok(pictures > 200 && sound > 6, `${pictures} pictures, ${sound} s of sound`);
	console.log(obs.log().split('\n').filter((l) => /rtmp|keyint|bitrate:|reconnect|disconnect/i.test(l)).join('\n'));
});
