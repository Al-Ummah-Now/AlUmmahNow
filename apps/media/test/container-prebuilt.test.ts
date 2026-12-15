/**
 * D11 end to end with real FFmpeg: the container server verifies renditions encoded "on the creator's
 * computer" (staging.internal, served from a folder by the test fixture) and publishes them instead of
 * encoding. Both layouts are taken:
 * - single-file rungs (one byte-range stream.mp4 each, video only) plus one shared audio rendition,
 *   exactly what the server's own encode writes (ffmpegArgs);
 * - the older init + segment files with the audio muxed into every rung, which clients out there send.
 * Byte ranges that do not tile the file are refused, and the server then encodes the source itself.
 */
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { colourPlan } from '../container/colour.mjs';
import { ffmpegArgs, hasSharedAudio, ladderFor } from '../container/ladder.mjs';

interface Completion {
	event: { type: 'ready' | 'failed'; error?: string; result?: { prebuilt?: { used: boolean; reason?: string; rung?: string; detail?: string; at?: string }; objects: number; mp4?: { file: string } } };
	uploadedKeys: string[];
	stagedReads: string[];
	playlists: Record<string, string>;
}

function ffmpeg(args: string[]) {
	execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
}

async function runJob(dir: string, name: string, source: string, staging: string, rungs: string[], extraEnv: Record<string, string> = {}): Promise<Completion> {
	const server = fork(fileURLToPath(new URL('../container/server.mjs', import.meta.url)), [], {
		execArgv: ['--import', fileURLToPath(new URL('./fixtures/container-worker.mjs', import.meta.url))],
		env: { ...process.env, TEST_SOURCE: source, TEST_STAGING: staging, TEST_MISSING_ORIGINAL: '0', TEST_FAIL_ORIGINAL_AFTER_SHA: '0', TRANSCODER_PORT: '0', TRANSCODER_WORK_DIR: join(dir, `work-${name}`), ...extraEnv },
		silent: true,
	});
	const closed = once(server, 'close');
	try {
		let stdout = '';
		let stderr = '';
		const listening = new Promise<number>((resolve) => {
			server.stdout!.on('data', (data) => {
				stdout += String(data);
				const port = /"msg":"listening".*?"port":(\d+)/.exec(stdout)?.[1];
				if (port) resolve(Number(port));
			});
			server.stderr!.on('data', (data) => { stderr += String(data); });
		});
		const exited = closed.then(([code]) => {
			throw new Error(`container exited ${code}\n${stderr}\n${stdout}`);
		});
		const completed = once(server, 'message').then(([m]) => m as Completion);
		const base = `http://127.0.0.1:${await Promise.race([listening, exited])}`;
		const res = await fetch(`${base}/jobs`, { method: 'POST', body: JSON.stringify({ jobId: `job-${name}`, prefix: 'priv/v1/abcd', prebuilt: { rungs } }) });
		assert.equal(res.status, 202);
		await res.body?.cancel();
		return await Promise.race([completed, exited]);
	} finally {
		server.kill();
		await closed;
	}
}

it('publishes pre-encoded renditions in either layout, and refuses bad byte ranges', { timeout: 300_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'media-prebuilt-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = join(dir, 'source.mp4');
	try {
		// Moving picture and speech-like sound (a tone switched on and off) so frames and loudness can be compared
		ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24', '-f', 'lavfi', '-i', "sine=f=440:r=48000,volume='if(lt(mod(t,1),0.5),1,0.1)':eval=frame", '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-shortest', '-movflags', '+faststart', source]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.env.CI) return t.skip('ffmpeg is unavailable');
		throw error;
	}
	const rungs = ladderFor({ width: 320, height: 240 });
	assert.deepEqual(rungs.map((r) => r.name), ['360p']);

	/** Renditions of `input` in the new layout, written as the server writes them (what Core and Tools now send). */
	const renditionsOf = (input: string, name: string, plan?: Parameters<typeof ffmpegArgs>[0]['plan']) => {
		const out = join(dir, name);
		mkdirSync(join(out, '360p'), { recursive: true });
		mkdirSync(join(out, 'audio'), { recursive: true });
		ffmpeg(ffmpegArgs({ input, out, rungs, hasAudio: true, plan }).filter((a, i, all) => a !== '-progress' && all[i - 1] !== '-progress' && a !== '-stats_period' && all[i - 1] !== '-stats_period').slice(3));
		rmSync(join(out, 'master.m3u8'));
		return out;
	};
	const single = renditionsOf(source, 'single');

	await t.test('single-file rungs with one shared audio rendition', async () => {
		const done = await runJob(dir, 'single', source, single, ['360p', 'audio']);
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: true });
		// Two objects per rendition, each file read once from staging
		for (const key of ['360p/index.m3u8', '360p/stream.mp4', 'audio/index.m3u8', 'audio/stream.mp4', 'master.m3u8']) assert.ok(done.uploadedKeys.includes(`priv/v1/abcd/${key}`), key);
		assert.equal(done.uploadedKeys.filter((k) => /\.m4s$|init(_\d+)?\.mp4$/.test(k)).length, 0);
		assert.equal(done.stagedReads.filter((r) => r === '360p/stream.mp4').length, 1);
		const master = done.playlists['priv/v1/abcd/master.m3u8']!;
		assert.ok(hasSharedAudio(master), master);
		assert.match(master, /#EXT-X-STREAM-INF:BANDWIDTH=\d+,AVERAGE-BANDWIDTH=\d+,RESOLUTION=320x240,CODECS="avc1\.[0-9a-f]{6},mp4a\.40\.2",AUDIO="aud"\n360p\/index\.m3u8/);
		assert.doesNotMatch(master, /^audio\/index\.m3u8$/m, 'the audio is never offered as a variant of its own');
		// Our own media playlist, with the byte ranges written out
		assert.match(done.playlists['priv/v1/abcd/360p/index.m3u8']!, /#EXT-X-MAP:URI="stream.mp4",BYTERANGE="\d+@0"\n#EXTINF:[0-9.]+,\n#EXT-X-BYTERANGE:\d+@\d+\nstream.mp4/);
		// The progressive MP4 still gets its sound from the shared audio
		assert.equal(done.event.result?.mp4?.file, 'video.mp4');
		const mp4 = done.uploadedKeys.find((k) => k.endsWith('video.mp4'));
		assert.ok(mp4);
	});

	await t.test('byte ranges that do not tile the file are refused, and the server encodes', async () => {
		const bad = join(dir, 'bad');
		mkdirSync(join(bad, '360p'), { recursive: true });
		mkdirSync(join(bad, 'audio'), { recursive: true });
		for (const f of ['360p/stream.mp4', 'audio/index.m3u8', 'audio/stream.mp4']) writeFileSync(join(bad, f), readFileSync(join(single, f)));
		// Skip the first segment's bytes: the playlist now leaves a stretch of the file unplayed
		const pl = readFileSync(join(single, '360p/index.m3u8'), 'utf8').replace(/#EXTINF:[0-9.]+,\n#EXT-X-BYTERANGE:\d+@\d+\nstream\.mp4\n/, '');
		writeFileSync(join(bad, '360p/index.m3u8'), pl);
		const done = await runJob(dir, 'bad', source, bad, ['360p', 'audio']);
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: false, reason: 'byte_ranges', rung: '360p' });
		assert.ok(done.uploadedKeys.includes('priv/v1/abcd/360p/stream.mp4'), 'the server encoded it instead');
	});

	await t.test('a staged file that cannot be read: reason error with its message and the file, and the server encodes (#2557)', async () => {
		const done = await runJob(dir, 'unreadable', source, single, ['360p', 'audio'], { TEST_STAGING_FAIL: '360p/stream.mp4' });
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: false, reason: 'error', rung: '360p', at: '360p/stream.mp4', detail: 'staged 360p/stream.mp4 HTTP 503' });
		assert.ok(done.uploadedKeys.includes('priv/v1/abcd/360p/stream.mp4'), 'the server encoded it instead');
	});

	await t.test('renditions of another picture are refused (content_mismatch)', async () => {
		const other = join(dir, 'negated.mp4');
		ffmpeg(['-i', source, '-vf', 'negate', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'copy', other]);
		const done = await runJob(dir, 'picture', source, renditionsOf(other, 'picture'), ['360p', 'audio']);
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: false, reason: 'content_mismatch', rung: '360p' });
	});

	await t.test('a shared audio rendition of other sound is refused (audio_mismatch)', async () => {
		const other = join(dir, 'dubbed.mp4');
		ffmpeg(['-i', source, '-f', 'lavfi', '-i', "sine=f=440:r=48000,volume='if(lt(mod(t,3),0.3),1,0.02)':eval=frame", '-map', '0:v', '-map', '1:a', '-t', '8', '-c:v', 'copy', '-c:a', 'aac', '-ac', '2', other]);
		const done = await runJob(dir, 'sound', source, renditionsOf(other, 'sound'), ['360p', 'audio']);
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: false, reason: 'audio_mismatch', rung: 'audio' });
	});

	await t.test('a BT.601 source: renditions converted to BT.709 (as the server converts) are used', async () => {
		const sd = join(dir, 'bt601.mp4');
		ffmpeg(['-i', source, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-colorspace', 'smpte170m', '-color_primaries', 'smpte170m', '-color_trc', 'smpte170m', '-c:a', 'copy', sd]);
		const plan = colourPlan({ matrix: 'smpte170m', primaries: 'smpte170m', transfer: 'smpte170m', full: false, rgb: false, codec: 'h264', width: 320, height: 240 });
		assert.equal(plan.kind, 'convert');
		const done = await runJob(dir, 'bt601', sd, renditionsOf(sd, 'bt601-renditions', plan as Parameters<typeof ffmpegArgs>[0]['plan']), ['360p', 'audio']);
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: true });
	});

	await t.test('the older layout (init + segments, audio in every rung) still works', async () => {
		const legacy = join(dir, 'legacy');
		mkdirSync(join(legacy, '360p'), { recursive: true });
		ffmpeg(['-i', source, '-map', '0:v', '-map', '0:a', '-c:v', 'libx264', '-profile:v', 'main', '-crf', '23', '-maxrate', '800000', '-bufsize', '1600000', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96000', '-ac', '2', '-force_key_frames', 'expr:gte(t,n_forced*2)', '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_flags', 'independent_segments', '-hls_segment_filename', join(legacy, '360p/seg_%05d.m4s'), join(legacy, '360p/index.m3u8')]);
		const done = await runJob(dir, 'legacy', source, legacy, ['360p']);
		assert.equal(done.event.type, 'ready', done.event.error);
		assert.deepEqual(done.event.result?.prebuilt, { used: true });
		const master = done.playlists['priv/v1/abcd/master.m3u8']!;
		assert.equal(hasSharedAudio(master), false);
		assert.ok(done.uploadedKeys.some((k) => k.endsWith('360p/seg_00001.m4s')));
		assert.ok(!done.uploadedKeys.some((k) => k.includes('/audio/')));
	});
});
