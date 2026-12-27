// What an encode puts on the container's disk, and the choice it leads to (unit-tested in
// apps/media/test/disk.test.ts).
//
// The disk is 20 GB, the most a container can have, and the source, the output and FFmpeg share it. The output
// of a long video at the ladder's bitrate caps is larger. So a job keeps its output on the disk only when the
// caps say it takes at most LOCAL_SHARE of what is free; otherwise the output rolls: every rendition is uploaded
// while it is written (multipart.mjs RollingUpload) and is never on the disk.
//
// On the disk of a job that rolls, at its largest moment:
//   while it encodes   the source (when under 5 GiB; larger ones are read in place), two windows, the sound once
//   the review media   the source, at most FRAME_FILES_MAX frames, the speech
//   the MP4            the MP4 alone: the smallest rung and the sound, 0.42 GB an hour
import { readdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { mp4Rung, SHARED_AUDIO_BITRATE } from './ladder.mjs';
import { WINDOW_SECONDS } from './windows.mjs';

const GB = 1e9;
/** Never planned with: stills, logs, what the container itself writes. */
export const RESERVE_BYTES = 1 * GB;
/** An output kept on the disk may take this share of what is free: the caps are averages, and a duration is a claim. */
export const LOCAL_SHARE = 0.5;
/** fMP4 around the streams. */
const OVERHEAD = 1.02;
/** Review frames (at most review.mjs FRAME_FILES_MAX of about 30 KB) and the speech. */
const REVIEW_BYTES = 0.6 * GB;
const REVIEW_AUDIO_BITRATE = 32_000;

export const gigabytes = (bytes) => `${(bytes / GB).toFixed(1)} GB`;

/** Bytes of everything below `dir`; a file that goes meanwhile counts as none. */
export async function folderBytes(dir) {
	let bytes = 0;
	for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const path = join(dir, e.name);
		bytes += e.isDirectory() ? await folderBytes(path) : await stat(path).then((s) => s.size, () => 0);
	}
	return bytes;
}

/** Bytes the job may still write below `dir`. `limit` (tests) stands in for the size of the disk. */
export async function roomOn(dir, limit = 0) {
	if (limit > 0) return Math.max(0, limit - await folderBytes(dir));
	const fs = await statfs(dir);
	return Math.max(0, fs.bavail * fs.bsize - RESERVE_BYTES);
}

/**
 * The most an encode of `durationSeconds` writes to the disk at the ladder's bitrate caps, in bytes: with the
 * output kept there (`local`), and uploaded as it is written (`rolling`: until the MP4, and the MP4).
 * @param {{ durationSeconds: number, hasAudio: boolean }} info
 * @param {{ name: string, width: number, height: number, maxrate: number }[]} rungs
 */
export function diskNeeds(info, rungs, { windowSeconds = WINDOW_SECONDS, review = false } = {}) {
	const frames = review ? REVIEW_BYTES : 0;
	const bytes = (bitrate, seconds = info.durationSeconds) => Math.ceil((bitrate / 8) * seconds * OVERHEAD);
	const video = rungs.reduce((n, r) => n + r.maxrate, 0);
	const audio = info.hasAudio ? SHARED_AUDIO_BITRATE : 0;
	const mp4 = bytes((mp4Rung(rungs)?.maxrate ?? 0) + audio);
	const windows = 2 * bytes(video, Math.min(2 * windowSeconds, info.durationSeconds));
	return {
		// The sound twice: whole, and moved into its place
		local: bytes(video + 2 * audio) + Math.max(windows, mp4 + frames),
		rolling: Math.max(windows + bytes(audio), frames + (review ? bytes(REVIEW_AUDIO_BITRATE) : 0)),
		mp4,
	};
}

/**
 * Whether the output rolls, for a job with `room` bytes left once its source is there. Throws, before anything
 * is encoded, when not even that would fit.
 */
export function outputRolls(info, rungs, room, limits) {
	if (!(info.durationSeconds > 0)) return true;
	const needs = diskNeeds(info, rungs, limits);
	if (needs.local <= room * LOCAL_SHARE) return false;
	if (needs.rolling > room) throw Object.assign(new Error(`disk_too_small: encoding this video needs ${gigabytes(needs.rolling)} of disk and ${gigabytes(room)} is free`), { fatal: true });
	return true;
}
