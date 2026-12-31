/** A small disk and a source without sound, and more review frames than the disk takes (fixtures/small-disk.ts). */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { counted, dir, exec, ffmpeg, files, missing, noneOpen, onDisk, prepare, ready, sameFiles, SHORT, silent, SILENT_DISK, silentSmall, uploaded, wholeDisk } from './fixtures/small-disk';

prepare(() => Promise.all([false, true].map((onePass) => wholeDisk(`silent-${onePass ? 'one' : 'windows'}-local`, SILENT_DISK, { source: 'silent.mp4', onePass, env: SHORT }))));

describe('an output larger than the disk, without sound', { timeout: 300_000 }, () => {
	for (const onePass of [false, true]) {
		it(`a source without sound (${onePass ? 'one pass' : 'windows'}): the same files, the MP4 and the thumbnail choices among them`, async (t) => {
			if (missing) return t.skip(missing);
			const id = `silent-${onePass ? 'one' : 'windows'}`;
			const run = await onDisk(id, { ...silent, onePass, env: silentSmall });
			ready(run);
			assert.match(run.log, /"rolling":true/);
			assert.equal(/"msg":"windows joined"/.test(run.log), !onePass);
			noneOpen(run);
			sameFiles(id, `${id}-local`);
			const all = files(uploaded(id));
			for (const f of ['video.mp4', 'choice_1.jpg', 'choice_5.jpg']) assert.ok(all.includes(f), f);
			assert.ok(!all.some((f) => f.startsWith('audio')));
			counted(run, id);
		});
	}

	it('the MP4 is read back through storage that fails at times; when it cannot be, the video is ready without it', async (t) => {
		if (missing) return t.skip(missing);
		const [often, never] = await Promise.all([
			onDisk('often', { ...silent, env: { ...silentSmall, TEST_RENDITION_FAILS: '3' } }),
			onDisk('never', { ...silent, env: { ...silentSmall, TEST_RENDITION_FAILS: '9999' } }),
		]);
		ready(often);
		sameFiles('often', 'silent-windows-local');
		ready(never, ['mp4 skipped', 'thumbnail choices skipped']);
		assert.match(never.log, /"msg":"mp4 skipped","jobId":"resume-job","error":"rendition_read_failed/);
		assert.ok(!existsSync(join(uploaded('never'), 'video.mp4')));
	});

	it('review frames keep their times when there are too many of them for the disk', async (t) => {
		if (missing) return t.skip(missing);
		// Every frame is a cut
		const review = { frameIntervalSeconds: 0.5, maxFrames: 1200, sceneThreshold: 0.05 };
		const job = { review, reviewPrefix: 'review/test/abcd/', videoId: 'test', rev: 'abcd' };
		await exec(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=s=320x180:r=10,geq=lum='mod(N*97,220)+16':cb=128:cr=128", '-t', '20', '-c:v', 'libx264', join(dir, 'cuts.mp4')]);
		const manifest = (id: string) => JSON.parse(readFileSync(join(dir, `${id}-out`, 'review/test/abcd/manifest.json'), 'utf8')) as { frames: { key: string; atMs: number }[]; capped: boolean };
		const [all, few] = await Promise.all([onDisk('frames', { source: 'cuts.mp4', job }), onDisk('few-frames', { source: 'cuts.mp4', job, env: { TRANSCODER_FRAME_FILES: '50' } })]);
		ready(all);
		ready(few);
		const every = manifest('frames').frames;
		assert.ok(every.length > 100, `${every.length} frames`);
		assert.equal(manifest('frames').capped, false);
		const kept = manifest('few-frames');
		assert.ok(kept.frames.length > 20 && kept.frames.length <= 50, `${kept.frames.length} frames`);
		assert.equal(kept.capped, true);
		for (const f of kept.frames) {
			assert.deepEqual(every.find((e) => e.key === f.key), f);
			assert.ok(existsSync(join(dir, 'few-frames-out', f.key)));
		}
	});
});
