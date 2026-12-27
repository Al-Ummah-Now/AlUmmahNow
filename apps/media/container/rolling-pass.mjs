// The one pass of a source whose output does not fit the disk: FFmpeg writes a file per segment, and each is
// appended to its rendition's upload and deleted (unit-tested in apps/media/test/rolling-pass.test.ts, with
// FFmpeg in container-disk.test.ts). The result is byte for byte the single file FFmpeg writes itself.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { STREAM_FILE } from './ladder.mjs';

/** FFmpeg pauses when this much waits for its upload (slow storage), and goes on at half of it. */
export const BACKLOG_BYTES = 1024 ** 3;
const LOOK_MS = 500;
const SEGMENT = /^seg_\d{5,}\.m4s$/;
/** seg_99999 is followed by seg_100000. */
const inOrder = (a, b) => a.length - b.length || (a < b ? -1 : 1);

/** A segment file without the styp box that a single file does not have. */
export function bareSegment(buf) {
	return buf.length >= 8 && buf.toString('latin1', 4, 8) === 'styp' ? buf.subarray(buf.readUInt32BE(0)) : buf;
}

/** FFmpeg's playlist of separate files, for the one file they became: `init` and `segments` are their lengths. */
export function singleFilePlaylist(text, { init, segments }) {
	let offset = init;
	let n = 0;
	const lines = text.split('\n').flatMap((line) => {
		if (line.startsWith('#EXT-X-MAP:')) return [`#EXT-X-MAP:URI="${STREAM_FILE}",BYTERANGE="${init}@0"`];
		if (!line || line.startsWith('#')) return [line];
		const length = segments[n++];
		const range = `#EXT-X-BYTERANGE:${length}@${offset}`;
		offset += length;
		return [range, STREAM_FILE];
	});
	if (n !== segments.length) throw new Error(`rolling pass: ${segments.length} segments, the playlist has ${n}`);
	return lines.join('\n');
}

/**
 * Runs `encode(onSpawn)`, which writes segments into `<out>/<rendition>/`, and moves them into the uploads.
 * Leaves each rendition's playlist (and FFmpeg's master) in `out`.
 * @param {{ out: string, renditions: string[], uploadOf: (rendition: string) => import('./multipart.mjs').RollingUpload,
 *   encode: (o: { signal: AbortSignal, onSpawn: (child: { kill(signal: string): boolean }) => void }) => Promise<unknown>, log: (msg: string, extra?: object) => void, backlogBytes?: number, lookMs?: number }} o
 */
export async function rollingPass({ out, renditions, uploadOf, encode, log, backlogBytes = BACKLOG_BYTES, lookMs = LOOK_MS }) {
	const parts = renditions.map((name) => ({ dir: join(out, name), upload: uploadOf(name), init: 0, segments: [] }));
	for (const p of parts) await mkdir(p.dir, { recursive: true });
	const ended = new globalThis.AbortController();
	let child = null;
	let paused = false;
	let over = false;

	const waiting = async (dir) => (await readdir(dir)).filter((f) => SEGMENT.test(f)).sort(inOrder);
	/** Every whole segment there is, in order. */
	const move = async (p) => {
		for (const name of await waiting(p.dir)) {
			if (!p.init) {
				// Written before the first segment
				const own = (await readdir(p.dir)).find((f) => /^init.*\.mp4$/.test(f));
				if (!own) throw new Error('rolling pass: a segment without its init');
				const init = await readFile(join(p.dir, own));
				await p.upload.write(init);
				p.init = init.length;
				await rm(join(p.dir, own));
			}
			const file = join(p.dir, name);
			const segment = bareSegment(await readFile(file));
			await p.upload.write(segment);
			p.segments.push(segment.length);
			await rm(file);
		}
	};
	const moving = async (p) => {
		while (!over) {
			await move(p);
			await setTimeout(lookMs);
		}
		await move(p);
	};
	/** Beside the movers, which wait for the storage: what they have not taken must not fill the disk. */
	const watching = async () => {
		while (!over) {
			let bytes = 0;
			for (const p of parts) for (const f of await waiting(p.dir)) bytes += await stat(join(p.dir, f)).then((s) => s.size, () => 0);
			if (child && (paused ? bytes <= backlogBytes / 2 : bytes > backlogBytes)) {
				paused = !paused;
				child.kill(paused ? 'SIGSTOP' : 'SIGCONT');
				log(paused ? 'encode paused: the uploads are behind' : 'encode goes on', { bytes });
			}
			await setTimeout(lookMs);
		}
	};
	const work = [...parts.map(moving), watching()];
	try {
		const encoding = encode({ signal: ended.signal, onSpawn: (p) => { child = p; } }).finally(() => { over = true; });
		// The first failure ends the rest: an upload that fails stops FFmpeg, and FFmpeg the uploads
		await Promise.all([encoding, ...work]);
		for (const p of parts) {
			if (!p.segments.length) throw new Error('rolling pass: FFmpeg wrote no segments');
			await p.upload.finish();
			const playlist = join(p.dir, 'index.m3u8');
			await writeFile(playlist, singleFilePlaylist(await readFile(playlist, 'utf8'), p));
		}
	} finally {
		over = true;
		// SIGKILL ends a paused process too
		ended.abort();
		await Promise.all(parts.map((p) => p.upload.abort()));
		await Promise.allSettled(work);
	}
}
