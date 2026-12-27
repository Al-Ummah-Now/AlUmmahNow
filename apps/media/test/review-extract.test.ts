/** Review media extraction helpers (docs/specs/VIDEO-REVIEW.md §5). One test runs ffmpeg, where it is installed. */
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { AUDIO_CHUNK_SECONDS, audioArgs, frameFilesOver, frameInterval, frameTimes, framesArgs, manifestFor, thinFrames } from '../container/review.mjs';

describe('frame interval (VR4)', () => {
	it('2 s for a normal video', () => assert.deepEqual(frameInterval(30 * 60, { frameIntervalSeconds: 2, maxFrames: 1200 }), { interval: 2, capped: false }));
	it('widened for a long one so the cap holds, leaving room for scene cuts', () => {
		const r = frameInterval(3 * 3600, { frameIntervalSeconds: 2, maxFrames: 1200 });
		assert.equal(r.capped, true);
		assert.ok((3 * 3600) / r.interval <= 960 + 1);
	});
});

describe('ffmpeg arguments', () => {
	it('frames: dedupe, interval + scene cuts, ≤ 512 px, times printed', () => {
		const args = framesArgs({ input: 'src', out: 'out', interval: 2, sceneThreshold: 0.3 });
		const vf = args[args.indexOf('-vf') + 1];
		assert.match(vf, /^mpdecimate/);
		assert.match(vf, /gte\(t-prev_selected_t\\,2\)/);
		assert.match(vf, /gt\(scene\\,0\.3\)/);
		assert.match(vf, /showinfo$/);
		assert.equal(args.at(-1), 'out/%06d.jpg');
	});
	it('audio: 16 kHz mono chunks of 10 minutes', () => {
		const args = audioArgs({ input: 'src', out: 'out' });
		assert.deepEqual(args.slice(args.indexOf('-ac'), args.indexOf('-ac') + 4), ['-ac', '1', '-ar', '16000']);
		assert.equal(args[args.indexOf('-segment_time') + 1], String(AUDIO_CHUNK_SECONDS));
	});
	it('audio: late sound and holes in it become silence, so a time in a chunk is the time in the video', { skip: spawnSync('ffmpeg', ['-version']).status !== 0 }, () => {
		const dir = mkdtempSync(join(tmpdir(), 'review-audio-'));
		const ffmpeg = (args: string[]) => {
			const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
			assert.equal(r.status, 0, r.stderr);
			return r.stderr;
		};
		try {
			// Sound from 3 s on, none from 18 to 23 s, and beeps at 10 and 30 s of the video
			const sound = "aevalsrc='if(between(t,7,7.5)+between(t,27,27.5),0.8*sin(6283*t),0)':s=48000:d=37,aselect='not(between(t,15,20))'";
			ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=10:d=40', '-itsoffset', '3', '-f', 'lavfi', '-i', sound, '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', 'aac', join(dir, 'src.mkv')]);
			ffmpeg(audioArgs({ input: join(dir, 'src.mkv'), out: dir }));
			const heard = ffmpeg(['-hide_banner', '-i', join(dir, '000.mp3'), '-af', 'silencedetect=n=-30dB:d=0.3', '-f', 'null', '-']);
			const beeps = [...heard.matchAll(/silence_end: ([0-9.]+)/g)].map((m) => Number(m[1])).slice(0, 2);
			assert.ok(Math.abs(beeps[0] - 10) < 0.1 && Math.abs(beeps[1] - 30) < 0.1, `beeps at ${beeps.join(', ')} s`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('frame times and the manifest', () => {
	it('parses showinfo pts_time', () => {
		const lines = ['[Parsed_showinfo_3 @ 0x1] n:   0 pts:      0 pts_time:0       duration', 'noise', '[Parsed_showinfo_3 @ 0x1] n:   1 pts: 512 pts_time:2.04 duration'];
		assert.deepEqual(frameTimes(lines), [0, 2040]);
	});
	it('drops every other frame file, again and again, while there are too many', () => {
		const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
		assert.deepEqual(frameFilesOver(upTo(5), 1, 5), { step: 1, drop: [] });
		assert.deepEqual(frameFilesOver(upTo(6), 1, 5), { step: 2, drop: [2, 4, 6] });
		assert.deepEqual(frameFilesOver([1, 3, 5, 6, 7, 8, 9, 10, 11], 2, 5), { step: 4, drop: [3, 6, 7, 8, 10, 11] });
	});
	it('thins evenly to the cap', () => {
		assert.equal(thinFrames(Array.from({ length: 1500 }, (_, i) => i), 1200).length, 1200);
		assert.deepEqual(thinFrames([1, 2, 3], 10), [1, 2, 3]);
	});
	it('builds keys under the review prefix with audio chunk times', () => {
		const m = manifestFor({ videoId: 'v', rev: 'r', prefix: 'review/v/r/', durationSeconds: 900, frames: [{ file: '000001.jpg', atMs: 0 }], audioCount: 2, capped: false, now: 'x' });
		assert.equal(m.frames[0].key, 'review/v/r/frames/000001.jpg');
		assert.deepEqual(m.audio.map((a: { startMs: number; endMs: number }) => [a.startMs, a.endMs]), [[0, 600_000], [600_000, 900_000]]);
	});
});

describe('caption audio manifest (AUN-CAPTIONS §5.2)', () => {
	it('lists the chunks under the job prefix with their times', async () => {
		const { captionAudioManifestFor } = await import('../container/review.mjs');
		const m = captionAudioManifestFor({ jobId: 'job-12345678', videoId: 'v1', prefix: 'captions-work/job-12345678/', durationSeconds: 1500, audioCount: 3, now: 'x' });
		assert.equal(m.durationMs, 1_500_000);
		assert.deepEqual(m.audio.map((a: { key: string }) => a.key), ['captions-work/job-12345678/audio/000.mp3', 'captions-work/job-12345678/audio/001.mp3', 'captions-work/job-12345678/audio/002.mp3']);
		assert.deepEqual(m.audio[2], { key: 'captions-work/job-12345678/audio/002.mp3', startMs: 1_200_000, endMs: 1_500_000 });
	});
});
