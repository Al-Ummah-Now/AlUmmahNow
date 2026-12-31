/**
 * Real FFmpeg through the container server on a small disk: an output larger than it is uploaded as it is written.
 * Shared by the container-disk*.test.ts files. Each compares with other whole encodes, so each makes only its own, and
 * the runner does the files side by side. All their time is encoding: on a busy CI runner twice as long as alone.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { promisify } from 'node:util';
import { folderBytes } from '../../container/disk.mjs';
import { type ContainerOptions, type Run, runContainer } from './run-container';

export const exec = promisify(execFile);
export const PREFIX = 'priv/test/abcd';
/** Below the output (about 11 MB), above two windows in hand and the sound (at most 7.8 MB at the caps) */
export const DISK = 9_000_000;
export let dir = '';
export let missing = '';
export let ffmpeg = '';

/** The first ffmpeg in PATH: `lines` see "$@" and may end the script. */
export function shim(name: string, lines: string): string {
	const bin = join(dir, name);
	mkdirSync(bin);
	writeFileSync(join(bin, 'ffmpeg'), `#!/bin/bash\n${lines}\nexec ${ffmpeg} "$@"\n`);
	chmodSync(join(bin, 'ffmpeg'), 0o755);
	return `${bin}:${process.env.PATH}`;
}
/** x264 with more threads does not write the same bytes twice under a bitrate cap: one thread, so that bytes compare */
export const ONE_THREAD = 'args=(); for a in "$@"; do [ "$a" = -preset ] && args+=(-threads 1); args+=("$a"); done; set -- "${args[@]}"';

export const small = { TRANSCODER_DISK_BYTES: String(DISK), TRANSCODER_ROLLING_PART_BYTES: '400000', TRANSCODER_MULTIPART_BACKOFF_MS: '1' };
const BY = { TRANSCODER_WINDOW_SECONDS: '4', TRANSCODER_WINDOWED_FROM: '8' };
/** The same for the short clip without sound */
export const SILENT_DISK = 3_800_000;
export const SHORT = { TRANSCODER_WINDOW_SECONDS: '2', TRANSCODER_WINDOWED_FROM: '4' };
export const silentSmall = { ...small, ...SHORT, TRANSCODER_DISK_BYTES: String(SILENT_DISK) };
export const silent = { source: 'silent.mp4', quota: SILENT_DISK };
let steady = '';

/** The job on a disk of `quota` bytes: the container is gone the moment it holds more. */
export async function onDisk(name: string, o: ContainerOptions & { source?: string; quota?: number } = {}): Promise<Run & { peak: number }> {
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

export const uploaded = (name: string) => join(dir, `${name}-out`, PREFIX);
export const files = (at: string, under = ''): string[] => readdirSync(join(at, under), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(at, join(under, e.name)) : [join(under, e.name)])).sort();
export function sameFiles(name: string, reference: string) {
	assert.deepEqual(files(uploaded(name)), files(uploaded(reference)));
	for (const f of files(uploaded(name))) assert.ok(readFileSync(join(uploaded(name), f)).equals(readFileSync(join(uploaded(reference), f))), `${f} is the same, byte for byte`);
}
/** Ready with all a video has: the MP4 and the thumbnail choices are optional to the job, so a loss of them is only in the log (the preview needs an FFmpeg with WebP: sameFiles compares it) */
export const ready = (run: Run, without: string[] = []) => {
	assert.equal(run.last?.event.type, 'ready', run.log);
	assert.deepEqual([...run.log.matchAll(/"msg":"(mp4 skipped|thumbnail choices skipped|review media failed)"/g)].map((m) => m[1]).sort(), without, run.log);
};
/** The result counts what is there */
export function counted(run: Run, name: string) {
	const { bytes, objects } = run.last!.event.result!;
	const all = files(uploaded(name));
	assert.equal(objects, all.length);
	assert.equal(bytes, all.reduce((n, f) => n + statSync(join(uploaded(name), f)).size, 0));
}
export const noneOpen = (run: Run) => assert.equal(run.last!.multipart.open, 0, 'no upload is left open');

/** The same job with room for everything: the files the others are compared with. It takes more than the small disk has. */
export async function wholeDisk(name: string, disk: number, o: Parameters<typeof onDisk>[1] = {}): Promise<void> {
	const run = await onDisk(name, o);
	ready(run);
	assert.ok(run.peak > disk, `kept on the disk it takes ${run.peak} bytes`);
}

/** Makes the clips before the first test of a file, then its `references`. */
export function prepare(references: () => Promise<unknown>): void {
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
		copyFileSync(join(dir, 'big.mp4'), join(dir, 'clip.mp4'));
		await exec(ffmpeg, ['-v', 'error', '-y', '-i', join(dir, 'clip.mp4'), '-t', '6', '-an', '-c', 'copy', join(dir, 'silent.mp4')]);
		for (const name of ['big.mp4', 'silent.mp4']) inPlace(join(dir, name));
		await references();
	});
	after(() => rmSync(dir, { recursive: true, force: true }));
}

/** A sparse MP4 free box takes a file over the size from which originals are read in place. */
function inPlace(file: string) {
	const clip = statSync(file).size;
	const header = Buffer.alloc(16);
	header.writeUInt32BE(1);
	header.write('free', 4);
	header.writeBigUInt64BE(5n * 1024n ** 3n, 8);
	appendFileSync(file, header);
	truncateSync(file, clip + 5 * 1024 ** 3);
}

/** On the small disk, in windows or in one pass: everything is there, the same bytes, in the right order. */
export const fits = (name: string, reference: string, onePass: boolean) =>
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
		counted(run, name.replace(' ', '-'));
	});
