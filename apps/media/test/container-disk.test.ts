/** Real FFmpeg through the container server on a small disk: an output larger than it is uploaded as it is written. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { folderBytes } from '../container/disk.mjs';
import { type ContainerOptions, type Run, runContainer } from './fixtures/run-container';

const exec = promisify(execFile);
const PREFIX = 'priv/test/abcd';
/** Below the output (about 11 MB), above two windows in hand and the sound (at most 7.8 MB at the caps) */
const DISK = 9_000_000;
let dir = '';
let missing = '';
let ffmpeg = '';

/** The first ffmpeg in PATH: `lines` see "$@" and may end the script. */
function shim(name: string, lines: string): string {
	const bin = join(dir, name);
	mkdirSync(bin);
	writeFileSync(join(bin, 'ffmpeg'), `#!/bin/bash\n${lines}\nexec ${ffmpeg} "$@"\n`);
	chmodSync(join(bin, 'ffmpeg'), 0o755);
	return `${bin}:${process.env.PATH}`;
}
/** x264 with more threads does not write the same bytes twice under a bitrate cap: one thread, so that bytes compare */
const ONE_THREAD = 'args=(); for a in "$@"; do [ "$a" = -preset ] && args+=(-threads 1); args+=("$a"); done; set -- "${args[@]}"';

const small = { TRANSCODER_DISK_BYTES: String(DISK), TRANSCODER_ROLLING_PART_BYTES: '400000', TRANSCODER_MULTIPART_BACKOFF_MS: '1' };
const BY = { TRANSCODER_WINDOW_SECONDS: '4', TRANSCODER_WINDOWED_FROM: '8' };
let steady = '';

/** The job on a disk of `quota` bytes: the container is gone the moment it holds more. */
async function onDisk(name: string, o: ContainerOptions & { source?: string; quota?: number } = {}): Promise<Run & { peak: number }> {
	// The original is read in place; an earlier attempt had its hash
	const source = o.source ?? 'big.mp4';
	mkdirSync(join(dir, `${name}-saved`), { recursive: true });
	writeFileSync(join(dir, `${name}-saved`, 'source.json'), JSON.stringify({ size: statSync(join(dir, source)).size, uploadId: 'kept-source', facts: { sha256: 'the-source' } }));
	let peak = 0;
	let over = false;
	const run = await runContainer(dir, name, source, {
		...o,
		env: { PATH: steady, ...BY, ...o.env },
		onStart: (server) => {
			const look = async () => {
				if (over) return;
				peak = Math.max(peak, await folderBytes(join(dir, `${name}-disk`)));
				if (peak > (o.quota ?? Infinity)) server.kill('SIGKILL');
				else setTimeout(() => void look(), 20);
			};
			server.once('close', () => { over = true; });
			void look();
		},
	});
	return { ...run, peak };
}

const uploaded = (name: string) => join(dir, `${name}-out`, PREFIX);
const files = (at: string, under = ''): string[] => readdirSync(join(at, under), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(at, join(under, e.name)) : [join(under, e.name)])).sort();
function sameFiles(name: string, reference: string) {
	assert.deepEqual(files(uploaded(name)), files(uploaded(reference)));
	for (const f of files(uploaded(name))) assert.ok(readFileSync(join(uploaded(name), f)).equals(readFileSync(join(uploaded(reference), f))), `${f} is the same, byte for byte`);
}
const ready = (run: Run) => assert.equal(run.last?.event.type, 'ready', run.log);
const noneOpen = (run: Run) => assert.equal(run.last!.multipart.open, 0, 'no upload is left open');

before(async () => {
	dir = mkdtempSync(join(tmpdir(), 'media-container-disk-'));
	try {
		ffmpeg = (await exec('which', ['ffmpeg'])).stdout.trim();
		steady = shim('steady', ONE_THREAD);
		// Noise takes every rung to its cap, at few frames a second: CI has slow machines and other tests beside this
		const input = ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=8,noise=alls=40:allf=t', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:a=0.3'];
		await exec(ffmpeg, ['-v', 'error', '-y', ...input, '-t', '24', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '40', '-c:a', 'aac', join(dir, 'big.mp4')]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || process.env.CI) throw error;
		missing = 'ffmpeg is unavailable';
		return;
	}
	// A sparse MP4 free box takes it over the size from which originals are read in place
	const big = join(dir, 'big.mp4');
	copyFileSync(big, join(dir, 'clip.mp4'));
	const clip = statSync(big).size;
	const header = Buffer.alloc(16);
	header.writeUInt32BE(1);
	header.write('free', 4);
	header.writeBigUInt64BE(5n * 1024n ** 3n, 8);
	appendFileSync(big, header);
	truncateSync(big, clip + 5 * 1024 ** 3);
	const [windows, one] = await Promise.all([onDisk('windows-local'), onDisk('one-local', { onePass: true })]);
	ready(windows);
	ready(one);
	assert.ok(windows.peak > DISK && one.peak > DISK, `kept on the disk they take ${windows.peak} and ${one.peak} bytes`);
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('an output larger than the disk', { timeout: 240_000 }, () => {
	for (const [name, reference, onePass] of [['windows', 'windows-local', false], ['one pass', 'one-local', true]] as const) {
		it(`${name}: fits, and every file is what the whole disk gives`, async (t) => {
			if (missing) return t.skip(missing);
			const run = await onDisk(name.replace(' ', '-'), { onePass, quota: DISK, env: small });
			ready(run);
			assert.ok(run.last!.multipart.completed.some((k) => k.endsWith('720p/stream.mp4')));
			noneOpen(run);
			sameFiles(name.replace(' ', '-'), reference);
			const keys = run.last!.uploadedKeys;
			assert.ok(keys.at(-1)!.endsWith('/master.m3u8'), 'the master comes last');
			for (const rung of ['360p', '720p', 'audio']) assert.ok(keys.indexOf(`${PREFIX}/${rung}/stream.mp4`) < keys.indexOf(`${PREFIX}/${rung}/index.m3u8`), 'a playlist after its file');
			const { bytes, objects } = run.last!.event.result!;
			const all = files(uploaded(name.replace(' ', '-')));
			assert.equal(objects, all.length);
			assert.equal(bytes, all.reduce((n, f) => n + statSync(join(uploaded(name.replace(' ', '-')), f)).size, 0));
		});
	}

	for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
		it(`${signal} in the middle of an upload: the next container finishes with the same files`, async (t) => {
			if (missing) return t.skip(missing);
			const id = `stop-${signal}`;
			const stopped = await onDisk(id, { quota: DISK, env: small, signal, stopAtPart: 5 });
			if (signal === 'SIGTERM') {
				assert.equal(stopped.last?.event.error, 'container_restarted', stopped.log);
				noneOpen(stopped);
				assert.ok(stopped.last!.multipart.aborted >= 1);
			}
			assert.ok(!existsSync(uploaded(id)), 'nothing unfinished is where viewers read');
			const resumed = await onDisk(id, { quota: DISK, env: small });
			ready(resumed);
			if (signal === 'SIGTERM') assert.match(resumed.log, /"msg":"window resumed"/);
			noneOpen(resumed);
			sameFiles(id, 'windows-local');
		});
	}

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

	it('the MP4 is read back through storage that fails at times; when it cannot be, the video is ready without it', async (t) => {
		if (missing) return t.skip(missing);
		const [often, never] = await Promise.all([
			onDisk('often', { quota: DISK, env: { ...small, TEST_RENDITION_FAILS: '3' } }),
			onDisk('never', { quota: DISK, env: { ...small, TEST_RENDITION_FAILS: '9999' } }),
		]);
		ready(often);
		sameFiles('often', 'windows-local');
		ready(never);
		assert.match(never.log, /"msg":"mp4 skipped","jobId":"resume-job","error":"rendition_read_failed/);
		assert.ok(!existsSync(join(uploaded('never'), 'video.mp4')));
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
