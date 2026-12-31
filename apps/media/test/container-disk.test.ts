/** A small disk, encoded in one pass, and what does not work out (fixtures/small-disk.ts). */
import assert from 'node:assert/strict';
import { cpSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DISK, fits, missing, noneOpen, onDisk, ONE_THREAD, PREFIX, prepare, ready, sameFiles, shim, small, uploaded, wholeDisk } from './fixtures/small-disk';

prepare(() => wholeDisk('one-local', DISK, { onePass: true }));

describe('an output larger than the disk, in one pass', { timeout: 300_000 }, () => {
	fits('one pass', 'one-local', true);

	for (const onePass of [false, true]) {
		it(`storage that refuses a part ends the attempt, not the job, and leaves no upload open (${onePass ? 'one pass' : 'windows'})`, async (t) => {
			if (missing) return t.skip(missing);
			const id = `refused-${onePass}`;
			const run = await onDisk(id, { onePass, quota: DISK, env: { ...small, TEST_MULTIPART_FAIL_PART: '3' } });
			assert.equal(run.last?.event.type, 'failed', run.log);
			assert.match(run.last.event.error!, /multipart part 3 HTTP 503/);
			assert.equal(run.last.event.fatal, false);
			assert.ok(!run.last.event.onePass && !/"msg":"one pass","reason":"multipart/.test(run.log), 'not a fault of the windows');
			noneOpen(run);
			assert.deepEqual(run.last.uploadedKeys, []);
		});
	}

	it('a source longer than it says fills the disk once, and is then uploaded as it is encoded', async (t) => {
		if (missing) return t.skip(missing);
		const PATH = shim('full', `${ONE_THREAD}\ncase "$*" in *single_file*libx264*|*libx264*single_file*) echo "av_interleaved_write_frame(): No space left on device" >&2; exit 228;; esac`);
		const run = await onDisk('lies', { onePass: true, env: { PATH, TRANSCODER_ROLLING_PART_BYTES: '700000' } });
		ready(run);
		assert.match(run.log, /the output does not fit the disk/);
		sameFiles('lies', 'one-local');
	});

	it('the MP4 of a ready rendition is made from where it is, on a disk that holds only the MP4', async (t) => {
		if (missing) return t.skip(missing);
		const id = 'remux';
		cpSync(uploaded('one-local'), uploaded(id), { recursive: true });
		const mp4 = readFileSync(join(uploaded(id), 'video.mp4'));
		rmSync(join(uploaded(id), 'video.mp4'));
		const request = { path: '/remux', body: { jobId: 'remux-job', prefix: PREFIX, rungs: [{ name: '360p', width: 640, height: 360 }, { name: '720p', width: 1280, height: 720 }] } };
		const quota = Math.round(mp4.length * 1.1);
		const none = await onDisk(id, { request, env: { TRANSCODER_DISK_BYTES: String(Math.round(mp4.length / 2)) } });
		assert.equal(none.answer!.status, 500);
		assert.match(none.answer!.body.error, /^mp4_too_large: /);
		const run = await onDisk(id, { request, quota, env: { TRANSCODER_DISK_BYTES: String(quota) } });
		assert.equal(run.answer?.status, 200, run.log);
		assert.equal(run.answer.body.mp4.bytes, mp4.length);
		assert.ok(readFileSync(join(uploaded(id), 'video.mp4')).equals(mp4));
	});

	it('a disk that no way fits is said before anything is encoded', async (t) => {
		if (missing) return t.skip(missing);
		const run = await onDisk('none', { env: { ...small, TRANSCODER_DISK_BYTES: '3000000' } });
		assert.equal(run.last?.event.type, 'failed', run.log);
		assert.match(run.last.event.error!, /^disk_too_small: encoding this video needs [\d.]+ GB of disk and [\d.]+ GB is free$/);
		assert.equal(run.last.event.fatal, true);
		assert.deepEqual(run.last.work.put, []);
		const source = await onDisk('no-source', { source: 'clip.mp4', env: { TRANSCODER_DISK_BYTES: '1000000' } });
		assert.match(source.last?.event.error ?? source.log, /^source_too_large: /);
		assert.equal(source.last!.event.fatal, true);
	});
});
