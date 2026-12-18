/**
 * Shorts suggestions (AUN-SHORTS-SUGGEST §6): the audio profile. The parser reads real FFmpeg stderr
 * (test/fixtures/audio-profile-stderr.txt: 2 s tone, 1.5 s silence, 1 s loud tone, 1.5 s silence,
 * 2 s tone, run through audioProfileArgs), then the queue side and the container's validation.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isAudioProfileJobMessage, isCaptionAudioJobMessage, isLiveReviewJobMessage, isMp4JobMessage, shortsAudioProfileKey, shortsAudioPrefix, studioRenderJobSchema, type AudioProfileJobMessage, type AudioProfileReport } from '@al-ummah/shared-types';
import {
	audioProfileArgs, buildAudioProfile, concatList, createProfileCollector, findPeaks, LUFS_FLOOR, normalizePauses, perSecond, profileDuration, RMS_FLOOR, rmsPauses, speechFloor,
} from '../container/audio-profile.mjs';
import { audioProfileJobOk } from '../container/server.mjs';
import { audioProfileRequest, handleAudioProfileJob, reviewAudioKeys, serveProfileChunk } from '../src/audio-profile';
import type { Env } from '../src/env';
import type { Mp4Outcome } from '../src/transcoder';

const fixture = readFileSync(new URL('./fixtures/audio-profile-stderr.txt', import.meta.url), 'utf8');
const collect = (text: string) => {
	const c = createProfileCollector();
	for (const line of text.split('\n')) c.line(line);
	return c.result();
};
const toolsPresent = ['ffmpeg', 'ffprobe'].every((command) => spawnSync(command, ['-version']).status === 0);
const VIDEO = 'vid_abc-123';
const REV = 'r1a2b3c4d5';
const JOB = 'job-0001-abcd';
const message = (extra: Partial<AudioProfileJobMessage> = {}): AudioProfileJobMessage => ({
	kind: 'audio_profile', jobId: JOB, videoId: VIDEO, rev: REV, out: shortsAudioPrefix(VIDEO, REV), queuedAt: '2026-12-08T00:00:00Z', ...extra,
});

describe('parsing FFmpeg stderr', () => {
	it('reads astats, ebur128 and silencedetect lines from a real run', () => {
		const c = collect(fixture);
		assert.equal(c.rms.length, 80, 'one RMS line per 100 ms');
		assert.equal(c.lufs.length, 80);
		assert.equal(c.rms[1]!.t, 0.1);
		assert.ok(Math.abs(c.rms[0]!.db - -23.46) < 0.05);
		assert.equal(c.rms.find((f) => f.t === 2.5)!.db, -Infinity, '-inf is silence');
		assert.deepEqual(c.silences, [{ start: 1.999938, end: 3.500062 }, { start: 4.5, end: 6.000125 }]);
		assert.equal(c.openSilence, null);
	});

	it('ignores lines that are not filter output and keeps times per filter', () => {
		const c = collect([
			'Input #0, wav, from \'x\':',
			'[Parsed_ametadata_4 @ 0x1] frame:0    pts:0       pts_time:0',
			'[Parsed_ametadata_6 @ 0x2] frame:0    pts:0       pts_time:0',
			'[Parsed_ametadata_4 @ 0x1] frame:1    pts:1600    pts_time:0.1',
			'[Parsed_ametadata_6 @ 0x2] lavfi.r128.M=-30.5',
			'[Parsed_ametadata_4 @ 0x1] lavfi.astats.Overall.RMS_level=-20',
			'[Parsed_silencedetect_7 @ 0x3] silence_start: -0.01',
			'size=N/A time=00:00:08.00 bitrate=N/A speed= 513x',
		].join('\n'));
		assert.deepEqual(c.lufs, [{ t: 0, db: -30.5 }]);
		assert.deepEqual(c.rms, [{ t: 0.1, db: -20 }]);
		assert.equal(c.openSilence, 0, 'a start before 0 is clamped');
	});
});

describe('the profile', () => {
	const profile = buildAudioProfile({ collected: collect(fixture), videoId: VIDEO, rev: REV, source: 'review', now: '2026-12-08T00:00:00Z' });

	it('has one loudness value per second and the duration of the audio', () => {
		assert.equal(profile.durationSec, 8);
		assert.equal(profile.loudnessPerSec.length, 8);
		assert.equal(profile.rmsDbPerSec.length, 8);
		assert.deepEqual(profile.rmsDbPerSec, [-23.5, -23.5, -90, -8.4, -8.4, -90, -23.5, -23.5]);
		assert.ok(profile.loudnessPerSec[4]! > -10 && profile.loudnessPerSec[0]! < -20);
		assert.equal(profile.loudnessPerSec[5], LUFS_FLOOR, 'a silent second is at the floor');
	});

	it('finds the two pauses, snapped to the millisecond', () => {
		assert.deepEqual(profile.pauses, [
			{ startSec: 2, endSec: 3.5, durationSec: 1.5 },
			{ startSec: 4.5, endSec: 6, durationSec: 1.5 },
		]);
	});

	it('marks the loud second as a peak', () => {
		assert.equal(profile.peaks.length, 1);
		assert.equal(profile.peaks[0]!.startSec, 3);
		assert.ok(profile.peaks[0]!.zScore >= 2);
		assert.equal(profile.peaks[0]!.peakDb, Math.max(...profile.loudnessPerSec));
	});

	it('is shared-types AudioProfile and small', () => {
		assert.deepEqual(Object.keys(profile).sort(), ['createdAt', 'durationSec', 'loudnessPerSec', 'pauses', 'peaks', 'rev', 'rmsDbPerSec', 'source', 'speechFloorDb', 'stats', 'v', 'videoId']);
		assert.equal(profile.v, 1);
		assert.equal(profile.stats.speechRatio, 0.75);
		assert.ok(JSON.stringify(profile).length < 1000);
	});
});

describe('pause snapping', () => {
	it('closes a pause still open at the end, clamps, merges near ones and drops short ones', () => {
		assert.deepEqual(normalizePauses([
			{ start: 9.1234567, end: 9.4 }, // 0.28 s: dropped
			{ start: -0.2, end: 1.0004 }, // clamped to 0
			{ start: 1.1, end: 1.3 }, // 0.0996 s after the last: merged
			{ start: 5, end: 5.5 },
		], 12, { openStart: 11.5 }), [
			{ startSec: 0, endSec: 1.3, durationSec: 1.3 },
			{ startSec: 5, endSec: 5.5, durationSec: 0.5 },
			{ startSec: 11.5, endSec: 12, durationSec: 0.5 },
		]);
	});

	it('keeps a pause of exactly the minimum and refuses empty or inverted spans', () => {
		assert.deepEqual(normalizePauses([{ start: 1, end: 1.35 }, { start: 3, end: 2 }, { start: Number.NaN, end: 4 }], 10), [{ startSec: 1, endSec: 1.35, durationSec: 0.35 }]);
		assert.deepEqual(normalizePauses([], 0, { openStart: 0 }), []);
	});

	it('derives pauses from the 100 ms levels of a quiet recording', () => {
		const frames = Array.from({ length: 50 }, (_, i) => ({ t: i / 10, db: i >= 10 && i < 20 ? -70 : -45 }));
		assert.deepEqual(rmsPauses(frames, -55, 5), [{ startSec: 1, endSec: 2, durationSec: 1 }]);
		// Still quiet at the end: closed at the duration
		assert.deepEqual(rmsPauses([{ t: 0, db: -45 }, { t: 0.1, db: -80 }], -55, 1), [{ startSec: 0.1, endSec: 1, durationSec: 0.9 }]);
	});

	it('re-derives the pauses when -35 dB calls nearly all of a quiet recording silence', () => {
		// 20 s of speech at -45 dB with a pause (-75 dB) from 8 s to 10 s; silencedetect saw one long silence
		const rms = Array.from({ length: 200 }, (_, i) => ({ t: i / 10, db: i >= 80 && i < 100 ? -75 : -45 }));
		const lufs = rms.map(({ t, db }) => ({ t, db: db + 3 }));
		const p = buildAudioProfile({ collected: { rms, lufs, silences: [], openSilence: 0 }, videoId: VIDEO, rev: REV, source: 'original', now: 'x' });
		assert.ok(p.speechFloorDb < -35);
		assert.deepEqual(p.pauses, [{ startSec: 8, endSec: 10, durationSec: 2 }]);
		assert.equal(p.stats.speechRatio, 0.9);
	});
});

describe('peak z-scores', () => {
	it('finds a run of loud seconds against the minute around it', () => {
		const loudness = Array.from({ length: 120 }, (_, i) => (i >= 60 && i < 63 ? -8 : -24 + (i % 3) * 0.5));
		const peaks = findPeaks(loudness, loudness.map(() => true));
		assert.equal(peaks.length, 1);
		assert.deepEqual({ ...peaks[0], zScore: undefined }, { startSec: 60, endSec: 63, zScore: undefined, peakDb: -8 });
		assert.ok(peaks[0]!.zScore > 5);
	});

	it('joins loud seconds one apart and ignores pauses and silence', () => {
		const loudness = Array.from({ length: 60 }, (_, i) => ([20, 22].includes(i) ? -10 : i === 40 ? -5 : -25));
		const speech = loudness.map((_, i) => i !== 40);
		assert.deepEqual(findPeaks(loudness, speech).map((p) => [p.startSec, p.endSec]), [[20, 23]]);
	});

	it('a steady recording has no peaks, and the strongest are kept when there are too many', () => {
		assert.deepEqual(findPeaks(Array(300).fill(-20), Array(300).fill(true)), []);
		const loudness = Array.from({ length: 600 }, (_, i) => (i % 10 === 0 ? -5 + (i % 7) : -25));
		const peaks = findPeaks(loudness, loudness.map(() => true), { max: 5 });
		assert.equal(peaks.length, 5);
		assert.ok(peaks.every((p, i) => i === 0 || p.startSec > peaks[i - 1]!.startSec), 'in time order');
	});
});

describe('empty and silent audio', () => {
	it('no frames at all gives an empty profile of the probed duration', () => {
		const p = buildAudioProfile({ collected: { rms: [], lufs: [], silences: [], openSilence: null }, videoId: VIDEO, rev: REV, source: 'original', durationSec: 0, now: 'x' });
		assert.deepEqual([p.durationSec, p.loudnessPerSec, p.pauses, p.peaks, p.stats], [0, [], [], [], { medianLufs: LUFS_FLOOR, speechRatio: 0 }]);
		assert.equal(p.speechFloorDb, RMS_FLOOR);
	});

	it('a silent track is one pause and no speech', () => {
		const rms = Array.from({ length: 30 }, (_, i) => ({ t: i / 10, db: -Infinity }));
		const p = buildAudioProfile({ collected: { rms, lufs: rms.map(({ t }) => ({ t, db: -120.7 })), silences: [], openSilence: 0 }, videoId: VIDEO, rev: REV, source: 'review', now: 'x' });
		assert.equal(p.durationSec, 3);
		assert.deepEqual(p.loudnessPerSec, [LUFS_FLOOR, LUFS_FLOOR, LUFS_FLOOR]);
		assert.deepEqual(p.pauses, [{ startSec: 0, endSec: 3, durationSec: 3 }]);
		assert.deepEqual(p.peaks, []);
		assert.equal(p.stats.speechRatio, 0);
	});

	it('helpers stay finite on empty input', () => {
		assert.deepEqual(perSecond([], 0, LUFS_FLOOR), []);
		assert.deepEqual(perSecond([{ t: 0.5, db: -20 }], 2, LUFS_FLOOR), [-20, LUFS_FLOOR]);
		assert.equal(speechFloor([]), RMS_FLOOR);
		assert.equal(speechFloor([-10, -10, -10]), -20, 'never above -20 dB');
		assert.equal(profileDuration({ rms: [], lufs: [], silences: [], openSilence: null }, 12.3456), 12.346);
	});
});

describe('the FFmpeg pass', () => {
	it('is one audio-only decode with the three filters, chunks through a concat list', () => {
		const one = audioProfileArgs({ inputs: ['http://source.internal/src'] });
		assert.deepEqual(one.slice(one.indexOf('-i'), one.indexOf('-i') + 2), ['-i', 'http://source.internal/src']);
		assert.ok(one.includes('-vn') && one.includes('-nostats') && one.includes('-xerror'));
		const af = one[one.indexOf('-af') + 1]!;
		assert.match(af, /^aresample=16000,aformat=sample_fmts=fltp:channel_layouts=mono,asetnsamples=n=1600:p=0,astats=/);
		assert.match(af, /ebur128=metadata=1:framelog=quiet,ametadata=mode=print:key=lavfi\.r128\.M,silencedetect=noise=-35dB:d=0\.35$/);
		const many = audioProfileArgs({ inputs: ['http://profilein.internal/0', 'http://profilein.internal/1'], list: '/tmp/x/inputs.ffconcat' });
		assert.deepEqual(many.slice(many.indexOf('-f'), many.indexOf('-f') + 8), ['-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file,http,tcp', '-i', '/tmp/x/inputs.ffconcat']);
		assert.equal(concatList(['http://profilein.internal/0', 'http://profilein.internal/1']), "ffconcat version 1.0\nfile 'http://profilein.internal/0'\nfile 'http://profilein.internal/1'\n");
		assert.throws(() => concatList(["http://x/'evil"]));
	});

	it('profiles real audio, also as concatenated chunks', { skip: !toolsPresent }, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), 'audio-profile-'));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const make = (file: string, expr: string, d: number) => new Promise<void>((resolve, reject) => {
			const p = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='${expr}':s=16000:d=${d}`, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '32k', file]);
			p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}`))));
		});
		const a = join(dir, '000.mp3');
		const b = join(dir, '001.mp3');
		await make(a, 'if(lt(t,3),0.1*sin(2*PI*300*t),0)', 4);
		await make(b, 'if(lt(t,1),0,if(lt(t,2),0.8*sin(2*PI*300*t),0.1*sin(2*PI*300*t)))', 5);
		const list = join(dir, 'inputs.ffconcat');
		await writeFile(list, concatList([a, b]));
		const collector = createProfileCollector();
		await new Promise<void>((resolve, reject) => {
			const p = spawn('ffmpeg', audioProfileArgs({ inputs: [a, b], list }), { stdio: ['ignore', 'ignore', 'pipe'] });
			let partial = '';
			p.stderr.on('data', (d) => {
				const lines = (partial + d.toString()).split('\n');
				partial = lines.pop() ?? '';
				lines.forEach(collector.line);
			});
			p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}`))));
		});
		const p = buildAudioProfile({ collected: collector.result(), videoId: VIDEO, rev: REV, source: 'review', now: 'x' });
		assert.ok(Math.abs(p.durationSec - 9) < 0.15, `duration ${p.durationSec}`);
		// The silence spans the chunk boundary (3 s → 5 s): one pause, not two
		assert.equal(p.pauses.length, 1);
		assert.ok(Math.abs(p.pauses[0]!.startSec - 3) < 0.1 && Math.abs(p.pauses[0]!.endSec - 5) < 0.1, JSON.stringify(p.pauses));
		assert.ok(p.loudnessPerSec[5]! > p.loudnessPerSec[1]! + 10, 'the loud second is louder');
	});

	it('fails non-zero when a concatenated chunk is missing (-xerror)', { skip: !toolsPresent }, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), 'audio-profile-missing-'));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const a = join(dir, '000.mp3');
		const missing = join(dir, '001.mp3');
		await new Promise<void>((resolve, reject) => {
			const p = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.2*sin(2*PI*300*t)':s=16000:d=2", '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '32k', a]);
			p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}`))));
		});
		const list = join(dir, 'inputs.ffconcat');
		await writeFile(list, concatList([a, missing]));
		const code = await new Promise<number | null>((resolve) => {
			const p = spawn('ffmpeg', audioProfileArgs({ inputs: [a, missing], list }), { stdio: 'ignore' });
			p.on('close', resolve);
		});
		assert.notEqual(code, 0, 'missing chunk must fail ffmpeg rather than truncating silently');
	});

	it('keeps real pauses on a normal-level recording with >50% quiet room silence and parses FFmpeg 6.x log tags', () => {
		const c = createProfileCollector();
		c.line('[silencedetect @ 0x55a1] silence_start: 10.000');
		c.line('[silencedetect @ 0x55a1] silence_end: 40.000 | silence_duration: 30.000');
		c.line('[silencedetect @ 0x55a1] silence_start: 60.000');
		c.line('[silencedetect @ 0x55a1] silence_end: 100.000 | silence_duration: 40.000');
		c.line('[silencedetect @ 0x55a1] silence_start: 140.000');
		c.line('[silencedetect @ 0x55a1] silence_end: 190.000 | silence_duration: 50.000');
		const inPause = (sec: number) => (sec >= 10 && sec < 40) || (sec >= 60 && sec < 100) || (sec >= 140 && sec < 190);
		const rms = Array.from({ length: 2000 }, (_, i) => ({ t: i / 10, db: inPause(i / 10) ? -58 : -22 }));
		const lufs = rms.map(({ t, db }) => ({ t, db }));
		const p = buildAudioProfile({ collected: { ...c.result(), rms, lufs }, videoId: VIDEO, rev: REV, source: 'review', now: 'x' });
		assert.equal(p.pauses.length, 3, JSON.stringify(p.pauses));
		assert.ok(p.stats.speechRatio < 0.5, `expected speechRatio < 0.5, got ${p.stats.speechRatio}`);
	});
});

describe('the job message and keys', () => {
	it('accepts exactly the audio_profile message and nothing the other kinds accept', () => {
		const m = message();
		assert.equal(isAudioProfileJobMessage(m), true);
		assert.equal(shortsAudioProfileKey(VIDEO, REV), `shorts-audio/${VIDEO}/${REV}/profile.v1.json`);
		for (const bad of [
			{ ...m, kind: 'caption_audio' }, { ...m, out: `shorts-audio/${VIDEO}/other123/` }, { ...m, out: `captions-work/${JOB}/` }, { ...m, rev: 'UPPER123' },
			{ ...m, videoId: '../x' }, { ...m, jobId: 'short' }, { ...m, queuedAt: undefined }, null, 'audio_profile',
		]) assert.equal(isAudioProfileJobMessage(bad), false, JSON.stringify(bad));
		// Routing in index.ts tests the guards one by one: no other kind may claim this message, nor this guard theirs
		assert.equal(isCaptionAudioJobMessage(m), false);
		assert.equal(isLiveReviewJobMessage(m), false);
		assert.equal(isMp4JobMessage(m), false);
		assert.equal(studioRenderJobSchema.safeParse(m).success, false);
		assert.equal(isAudioProfileJobMessage({ kind: 'caption_audio', jobId: JOB, videoId: VIDEO, out: `captions-work/${JOB}/`, queuedAt: 'x' }), false);
	});
});

const fakeBucket = (objects: Record<string, unknown>) => ({
	get: async (key: string) => (key in objects
		? { json: async () => objects[key], body: new Blob([JSON.stringify(objects[key])]).stream(), size: JSON.stringify(objects[key]).length }
		: null),
}) as unknown as Pick<R2Bucket, 'get'>;

describe('the cheapest audio', () => {
	const prefix = `review/${VIDEO}/${REV}/`;
	const manifest = { videoId: VIDEO, rev: REV, audio: [{ key: `${prefix}audio/000.mp3` }, { key: `${prefix}audio/001.mp3` }] };

	it('uses the revision\'s review chunks when its manifest lists them', async () => {
		const keys = await reviewAudioKeys(fakeBucket({ [`${prefix}manifest.json`]: manifest }), VIDEO, REV);
		assert.deepEqual(keys, [`${prefix}audio/000.mp3`, `${prefix}audio/001.mp3`]);
		assert.deepEqual(audioProfileRequest(message(), keys), {
			jobId: JOB, videoId: VIDEO, rev: REV, source: 'review',
			inputs: ['http://profilein.internal/0', 'http://profilein.internal/1'], key: `shorts-audio/${VIDEO}/${REV}/profile.v1.json`,
		});
	});

	it('falls back to the source without a usable manifest', async () => {
		for (const objects of [{}, { [`${prefix}manifest.json`]: { ...manifest, rev: 'other' } }, { [`${prefix}manifest.json`]: { ...manifest, audio: [] } },
			{ [`${prefix}manifest.json`]: { ...manifest, audio: [{ key: 'review/other/x/audio/000.mp3' }] } },
			{ [`${prefix}manifest.json`]: { ...manifest, audio: [{ key: `${prefix}audio/001.mp3` }] } }]) {
			assert.deepEqual(await reviewAudioKeys(fakeBucket(objects), VIDEO, REV), [], JSON.stringify(objects));
		}
		assert.deepEqual(await reviewAudioKeys({ get: async () => { throw new Error('r2 down'); } } as never, VIDEO, REV), []);
		assert.deepEqual(audioProfileRequest(message(), []).inputs, ['http://source.internal/src']);
		assert.equal(audioProfileRequest(message(), []).source, 'original');
	});

	it('profilein.internal serves only the job\'s chunks', async () => {
		const keys = [`${prefix}audio/000.mp3`];
		const bucket = fakeBucket({ [keys[0]!]: 'mp3 bytes' });
		assert.equal((await serveProfileChunk(new Request('http://profilein.internal/0'), bucket, keys)).status, 200);
		for (const path of ['/1', '/00', '/-1', '/../manifest.json', '/review/x']) {
			assert.equal((await serveProfileChunk(new Request(`http://profilein.internal${path}`), bucket, keys)).status, 403, path);
		}
		assert.equal((await serveProfileChunk(new Request('http://profilein.internal/0', { method: 'PUT', body: 'x' }), bucket, keys)).status, 405);
	});

	it('the container accepts only exact inputs and the exact key', () => {
		const ok = audioProfileRequest(message(), []);
		assert.equal(audioProfileJobOk(ok), true);
		assert.equal(audioProfileJobOk(audioProfileRequest(message(), ['a', 'b'])), true);
		for (const bad of [
			{ ...ok, key: `shorts-audio/${VIDEO}/${REV}/other.json` }, { ...ok, key: `review/${VIDEO}/${REV}/profile.v1.json` },
			{ ...ok, inputs: ['http://evil.example/x'] }, { ...ok, inputs: ['http://source.internal/src', 'http://source.internal/src'] },
			{ ...ok, source: 'review' }, { ...ok, source: 'review', inputs: ['http://profilein.internal/1'] }, { ...ok, rev: '../x' }, { ...ok, videoId: 'a/b' }, null,
		]) assert.equal(audioProfileJobOk(bad), false, JSON.stringify(bad));
	});
});

describe('the queue side', () => {
	type Outcome = Mp4Outcome | Error;
	function run(outcome: Outcome, attempts = 1, reportFails = false) {
		const calls: { stub: string[]; reports: AudioProfileReport[]; acked: boolean; retried?: { delaySeconds?: number } } = { stub: [], reports: [], acked: false };
		const msg = {
			body: message(), attempts,
			ack: () => { calls.acked = true; },
			retry: (o?: { delaySeconds?: number }) => { calls.retried = o ?? {}; },
		} as unknown as Message<AudioProfileJobMessage>;
		const deps = {
			stub: (_env: Env, videoId: string) => {
				calls.stub.push(videoId);
				return { extractAudioProfile: async () => { if (outcome instanceof Error) throw outcome; return outcome; } };
			},
			report: async (_env: Env, _jobId: string, body: AudioProfileReport) => {
				if (reportFails) throw new Error('api down');
				calls.reports.push(body);
			},
		};
		return handleAudioProfileJob(msg, {} as Env, deps).then(() => calls);
	}

	it('ready is acked with no report (the DO reported it)', async () => {
		const c = await run({ outcome: 'ready' });
		assert.deepEqual([c.stub, c.acked, c.reports, c.retried], [[VIDEO], true, [], undefined]);
	});

	it('a busy container (409) waits its turn', async () => {
		const c = await run({ outcome: 'busy' }, 3);
		assert.deepEqual([c.acked, c.retried], [false, { delaySeconds: 600 }]);
	});

	it('a failure retries with backoff, and so does a DO that threw', async () => {
		assert.deepEqual((await run({ outcome: 'failed', error: 'boom', fatal: false }, 1)).retried, { delaySeconds: 120 });
		assert.deepEqual((await run(new Error('DO reset'), 2)).retried, { delaySeconds: 240 });
	});

	it('a fatal failure (no audio) gives up at once and tells api-videos', async () => {
		const c = await run({ outcome: 'failed', error: 'no_audio', fatal: true }, 1);
		assert.deepEqual([c.acked, c.reports], [true, [{ ok: false, error: 'no_audio', retryable: false }]]);
	});

	it('the last try reports a retryable failure; an unreachable api-videos keeps the message', async () => {
		const last = await run({ outcome: 'failed', error: 'ffmpeg exited 1', fatal: false }, 99);
		assert.deepEqual(last.reports, [{ ok: false, error: 'ffmpeg exited 1', retryable: true }]);
		const kept = await run({ outcome: 'failed', error: 'x', fatal: true }, 1, true);
		assert.deepEqual([kept.acked, kept.retried], [false, { delaySeconds: 300 }]);
	});
});
