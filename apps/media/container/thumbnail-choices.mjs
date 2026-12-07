import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isNoFrameFailure } from './ladder.mjs';
import { toJpegFilters } from './colour.mjs';
import { parseMediaPlaylist } from './prebuilt.mjs';

const COUNT = 5;
const TIMEOUT_MS = 35_000;
const SCALE = "scale=w='min(iw,320)':h='min(ih,320)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
const LIT = 'signalstats,metadata=mode=select:key=lavfi.signalstats.YAVG:value=32:function=greater';

/**
 * Sample short windows at the center of five equal slices of an SDR rendition.
 * Read just the HLS fragments that overlap each window (a file each, or a byte range of a
 * single-file rendition). A dark-only window tries its midpoint again without the luma filter.
 */
export async function writeThumbnailChoices({ input, out, durationSeconds, run }) {
	const deadline = Date.now() + TIMEOUT_MS;
	const files = Array.from({ length: COUNT }, (_, i) => `choice_${i + 1}.jpg`);
	const sampleInput = join(out, '.choice-sample.mp4');
	const remaining = () => {
		const left = deadline - Date.now();
		if (left <= 0) throw new Error('Thumbnail choices timed out');
		return left;
	};

	/** A file of the rendition, or only `range` of it. */
	async function read(name, range) {
		if (!input.startsWith('http://rendition.internal/')) {
			const path = join(dirname(input), name);
			if (!range) return readFile(path);
			const file = await open(path, 'r');
			try {
				const buf = Buffer.alloc(range.length);
				const { bytesRead } = await file.read(buf, 0, range.length, range.offset);
				if (bytesRead !== range.length) throw new Error('Thumbnail choice input ended early');
				return buf;
			} finally {
				await file.close();
			}
		}
		const headers = range ? { range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
		const result = await fetch(new URL(name, input), { headers, signal: globalThis.AbortSignal.timeout(remaining()), redirect: 'error' });
		if (!result.ok) throw new Error(`Thumbnail choice input HTTP ${result.status}`);
		const body = Buffer.from(await result.arrayBuffer());
		if (!range) return body;
		// A server that ignored Range sent the whole file: cut the range out of it
		const part = result.status === 206 ? body : body.subarray(range.offset, range.offset + range.length);
		if (part.length !== range.length) throw new Error('Thumbnail choice input ended early');
		return part;
	}

	const playlist = parseMediaPlaylist((await read('index.m3u8')).toString(), { byteRange: true });
	if (!playlist.ok) throw new Error(`Invalid thumbnail choice playlist: ${playlist.reason}`);
	let elapsed = 0;
	const fragments = playlist.segments.map(({ file, seconds, range }) => {
		const start = elapsed;
		elapsed += seconds;
		return { file, range, key: range ? `${file}@${range.offset}` : file, start, end: elapsed };
	});
	const init = await read(playlist.init, playlist.initRange);
	let recent = new Map();
	const sample = async (file, at, window, filter) => {
		const covering = fragments.filter(({ start, end }) => end > at && start < at + window);
		if (!covering.length) throw new Error('No fragment for thumbnail choice');
		const next = new Map();
		for (const fragment of covering) next.set(fragment.key, recent.get(fragment.key) ?? await read(fragment.file, fragment.range));
		recent = next;
		await writeFile(sampleInput, Buffer.concat([init, ...next.values()]));
		const seek = at - covering[0].start;
		await run('ffmpeg', [
			'-hide_banner', '-nostdin', '-y', '-i', sampleInput, '-ss', seek.toFixed(4), '-t', window.toFixed(4),
			'-map', '0:v:0', '-an', '-abort_on', 'empty_output', '-frames:v', '1',
			'-vf', [SCALE, filter, toJpegFilters].filter(Boolean).join(','), '-q:v', '5', join(out, file),
		], undefined, remaining());
	};

	try {
		for (const [i, file] of files.entries()) {
			const slice = Math.min(durationSeconds, elapsed) / COUNT;
			const window = Math.max(0.1, Math.min(1.5, slice));
			const midpoint = slice * (i + 0.5);
			try {
				await sample(file, Math.max(0, midpoint - window / 2), window, LIT);
			} catch (error) {
				if (!isNoFrameFailure(error)) throw error;
				try {
					await sample(file, midpoint, 1, '');
				} catch (fallback) {
					// Very short or low-frame-rate clips may have no frame in one of the slices.
					if (!isNoFrameFailure(fallback)) throw fallback;
					await sample(file, 0, 1, '');
				}
			}
		}
		return files;
	} catch (error) {
		await Promise.all(files.map((file) => rm(join(out, file), { force: true })));
		throw error;
	} finally {
		await rm(sampleInput, { force: true });
	}
}
