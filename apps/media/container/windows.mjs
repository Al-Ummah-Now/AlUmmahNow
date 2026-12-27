// A long encode in windows, so that a stop loses one window and not the whole encode
// (pure except appendFragments; unit-tested in apps/media/test/windows.test.ts, with FFmpeg in
// container-resume.test.ts).
//
// The source is encoded WINDOW_SECONDS at a time, each window with the arguments of the one pass
// (ladder.mjs). A finished window is saved to R2 at once. The windows are then one rendition again:
// fMP4 fragments carry their own times, so joining is moving those times to where the window starts.
// Every window starts at a segment boundary with a keyframe, as the one pass has there too.
import { open } from 'node:fs/promises';

/** A whole number of segments (6 s) and of keyframe intervals (2 s). */
export const WINDOW_SECONDS = 300;
/** Shorter sources are encoded in one pass: a drain (15 min) finishes most of them. */
export const WINDOWED_FROM_SECONDS = 600;
/** Decoding starts this much before a window, so frames that lean on an earlier group are whole. */
const PREROLL_SECONDS = 2;
/** Containers with an index FFmpeg seeks by exactly. Others are encoded in one pass. */
const SEEKABLE = new Set(['mov', 'mp4', 'matroska', 'webm']);

/** @typedef {{ num: number, den: number }} Rate */
/** @typedef {{ index: number, startFrame: number, frames: number | null, rate: Rate }} EncodeWindow `frames` null: to the end */

/** "30000/1001" → { num, den }, or null. */
export function parseRate(text) {
	const [num, den] = String(text || '').split('/').map(Number);
	return num > 0 && den > 0 && Number.isInteger(num) && Number.isInteger(den) ? { num, den } : null;
}

/**
 * The constant frame rate the one pass writes: 30 above 31 (ladder.mjs), else the stream's own. Null when
 * the stream has no usable one (a rate above 60 for a slower picture is a time base, not a rate).
 */
export function outputRate({ fps, rate }) {
	if (fps > 31) return { num: 30, den: 1 };
	const own = parseRate(rate);
	return own && own.num / own.den <= 60 ? own : null;
}

/** The first output frame at or after `seconds`. */
const frameAt = (seconds, rate) => Math.ceil((seconds * rate.num) / rate.den - 1e-6);

/**
 * The windows of a source, or null when it is encoded in one pass. The last one runs to the end of the
 * source and is never shorter than WINDOW_SECONDS, whatever the container says of its length.
 * @param {{ durationSeconds: number, fps: number, rate?: string, format?: string }} info
 * @returns {EncodeWindow[] | null}
 */
export function encodeWindows(info, { windowSeconds = WINDOW_SECONDS, from = WINDOWED_FROM_SECONDS } = {}) {
	const rate = outputRate(info);
	if (!rate || !(info.durationSeconds >= from) || !String(info.format || '').split(',').some((f) => SEEKABLE.has(f))) return null;
	const count = Math.max(1, Math.floor(info.durationSeconds / windowSeconds));
	if (count < 2) return null;
	return Array.from({ length: count }, (_, index) => {
		const startFrame = frameAt(index * windowSeconds, rate);
		return { index, startFrame, frames: index === count - 1 ? null : frameAt((index + 1) * windowSeconds, rate) - startFrame, rate };
	});
}

const seconds = (frames, rate) => (frames * rate.den) / rate.num;
/** Where a window starts in the source, in seconds. */
export const windowStart = (w) => seconds(w.startFrame, w.rate);
const seekTo = (w) => Math.max(0, windowStart(w) - PREROLL_SECONDS);

/**
 * Before `-i`: read only the window. The first window is read as the one pass reads the source, sound
 * included (it shows how FFmpeg lines the two up: alignment below). The others keep the source's own
 * times and take everything from the keyframe before, so the frame on show when the window starts is there.
 */
export function windowInputArgs(w) {
	if (w.index === 0) return w.frames === null ? [] : ['-t', (seconds(w.frames, w.rate) + PREROLL_SECONDS).toFixed(3)];
	return ['-copyts', '-start_at_zero', '-noaccurate_seek', '-ss', seekTo(w).toFixed(3)];
}

/** Frames numbered over the whole source, then only this window's, from time 0. */
export function windowFilters(w) {
	const { num, den } = w.rate;
	return [`fps=fps=${num}/${den}:start_time=${windowStart(w).toFixed(6)}`, w.frames === null ? '' : `trim=end_frame=${w.frames}`, 'setpts=PTS-STARTPTS'].filter(Boolean).join(',');
}

/** ffprobe arguments: the first video packet FFmpeg reads for each window after the first. */
export function seekCheckArgs(input, windows, startTime = 0) {
	const intervals = windows.slice(1).map((w) => `${(startTime + seekTo(w)).toFixed(3)}%+#1`).join(',');
	return ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', intervals, '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', input];
}

/** Every seek lands on a keyframe at or before its window: only then do the windows join without a seam. */
export function seeksExactly(output, windows, startTime = 0) {
	const packets = String(output).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split(','));
	return packets.length === windows.length - 1 && packets.every(([pts, flags], i) => String(flags).startsWith('K') && Number(pts) - startTime <= windowStart(windows[i + 1]) + 1e-3);
}

/** The top-level and nested boxes of a fragment that carry times or a number. */
function* timeBoxes(buf, from = 0, to = buf.length) {
	for (let at = from; at + 8 <= to; ) {
		const size = buf.readUInt32BE(at);
		const type = buf.toString('latin1', at + 4, at + 8);
		if (size < 8 || at + size > to) throw new Error(`fMP4: bad ${type} box`);
		if (type === 'moof' || type === 'traf') yield* timeBoxes(buf, at + 8, at + size);
		else if (type === 'tfdt' || type === 'sidx' || type === 'mfhd') yield { type, at };
		at += size;
	}
}

/** The time field of a tfdt (its first sample's decode time) or sidx (its earliest presentation time) box. */
const timeField = (buf, { type, at }) => ({ at: at + (type === 'tfdt' ? 12 : 20), wide: buf[at + 8] === 1 });
const readTime = (buf, box) => {
	const f = timeField(buf, box);
	return f.wide ? Number(buf.readBigUInt64BE(f.at)) : buf.readUInt32BE(f.at);
};

/** A fragment's times: `{ tfdt, sidx }`. */
export function fragmentTimes(buf) {
	const out = {};
	for (const box of timeBoxes(buf)) if (box.type !== 'mfhd') out[box.type] ??= readTime(buf, box);
	return out;
}

/** Moves a fragment in time by `shift` ticks (`{ tfdt, sidx }`) and gives it its number, in place. */
export function moveFragment(buf, shift, sequence) {
	for (const box of timeBoxes(buf)) {
		if (box.type === 'mfhd') {
			buf.writeUInt32BE(sequence, box.at + 12);
			continue;
		}
		const f = timeField(buf, box);
		const time = readTime(buf, box) + shift[box.type];
		if (!f.wide && time > 0xffffffff) throw new Error('fMP4: time does not fit');
		if (f.wide) buf.writeBigUInt64BE(BigInt(time), f.at);
		else buf.writeUInt32BE(time, f.at);
	}
	return buf;
}

/** Ticks per second of an init's track (its mdhd). */
export function timescale(init) {
	const at = init.indexOf('mdhd', 0, 'latin1');
	if (at < 0) throw new Error('fMP4: init without mdhd');
	return init.readUInt32BE(at + (init[at + 4] === 1 ? 24 : 16));
}

/** The codec settings an init declares (its stsd box): the same in every window, or they cannot share one. */
export function sampleDescription(init) {
	const at = init.indexOf('stsd', 0, 'latin1');
	if (at < 4) throw new Error('fMP4: init without stsd');
	return init.subarray(at - 4, at - 4 + init.readUInt32BE(at - 4));
}

/**
 * Appends a playlist's fragments, moved by `shift`, to an open rendition.
 * @param {{ handle: import('node:fs/promises').FileHandle, bytes: number, segments: { file: string, seconds: number, range: { offset: number, length: number } }[] }} target
 * @param {string} source the file the playlist's ranges are in
 * @param {string} file the rendition's own file name, for its playlist
 */
export async function appendFragments(target, source, playlist, shift, file) {
	const from = await open(source, 'r');
	try {
		for (const segment of playlist.segments) {
			const buf = Buffer.alloc(segment.range.length);
			const { bytesRead } = await from.read(buf, 0, buf.length, segment.range.offset);
			if (bytesRead !== buf.length) throw new Error('fMP4: fragment ended early');
			moveFragment(buf, shift, target.segments.length + 1);
			await target.handle.write(buf, 0, buf.length, target.bytes);
			target.segments.push({ file, seconds: segment.seconds, range: { offset: target.bytes, length: buf.length } });
			target.bytes += buf.length;
		}
	} finally {
		await from.close();
	}
}
