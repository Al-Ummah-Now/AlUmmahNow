// Review media for pre-publication review (AlUmmahNow docs/specs/VIDEO-REVIEW.md §5): frames and
// audio extracted in the transcode pass, uploaded under MEDIA_PRIVATE review/<videoId>/<rev>/.
// Pure helpers (tested in test/review-extract.test.ts); server.mjs runs them.

import { toJpegFilters, toSdrFilters } from './colour.mjs';

/** Audio chunks of at most 10 minutes (the AUN-CAPTIONS format, Whisper's sweet spot). */
export const AUDIO_CHUNK_SECONDS = 600;

/**
 * The frame interval actually used: the asked one, widened when the video is long enough that
 * the interval alone would pass the cap (VR4: 2 s + scene cuts, capped at 1,200, then wider).
 */
export function frameInterval(durationSeconds, opts) {
	const wanted = Math.max(0.5, Number(opts.frameIntervalSeconds) || 2);
	const max = Math.max(10, Number(opts.maxFrames) || 1200);
	if (!(durationSeconds > 0)) return { interval: wanted, capped: false };
	const needed = durationSeconds / wanted;
	// Leave a fifth of the cap for scene cuts
	if (needed <= max * 0.8) return { interval: wanted, capped: false };
	return { interval: Math.ceil((durationSeconds / (max * 0.8)) * 10) / 10, capped: true };
}

/**
 * One ffmpeg pass: drop near-duplicate frames (mpdecimate), then keep a frame every `interval`
 * seconds and every scene cut, scaled to ≤ 512 px on the long side; showinfo prints each kept
 * frame's time (parsed by frameTimes()).
 */
export function framesArgs(o) {
	const scene = Math.min(0.9, Math.max(0.05, Number(o.sceneThreshold) || 0.3));
	const select = `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${o.interval})+gt(scene\\,${scene})'`;
	const scale = "scale='if(gt(iw\\,ih)\\,trunc(min(512\\,iw)/2)*2\\,-2)':'if(gt(iw\\,ih)\\,-2\\,trunc(min(512\\,ih)/2)*2)'";
	// The reviewer sees the colours viewers get (colour.mjs), whatever the source is. SDR is converted before
	// anything reads the frames (the format conversions in front of mpdecimate cannot read YCgCo); HDR, the
	// costly one, only on the frames kept
	const sdr = o.plan ? toSdrFilters(o.plan, { cube: o.cube }) : '';
	const hdr = o.plan?.kind === 'hlg' || o.plan?.kind === 'pq';
	const chain = [hdr ? '' : sdr, 'mpdecimate=hi=768:lo=320:frac=0.33', select, hdr ? sdr : '', scale, toJpegFilters, 'showinfo'].filter(Boolean).join(',');
	return ['-hide_banner', '-nostdin', '-y', '-i', o.input, '-an', '-vf', chain, '-fps_mode', 'vfr', '-q:v', '5', `${o.out}/%06d.jpg`];
}

/**
 * The rendition the frames of our own encode are taken from: the smallest at least 1280 on the long side, so a
 * frame (512 at most) is always scaled down from more than twice that, else the largest there is.
 * @template {{ width: number, height: number }} R
 * @param {R[]} rungs
 */
export function reviewRung(rungs) {
	const sorted = [...rungs].sort((a, b) => a.width * a.height - b.width * b.height);
	return sorted.find((r) => Math.max(r.width, r.height) >= 1280) ?? sorted.at(-1);
}

/** Frame times (ms) from showinfo's stderr lines, in output order. */
export function frameTimes(lines) {
	const out = [];
	for (const line of lines) {
		const m = /Parsed_showinfo.*?\bpts_time:\s*([0-9.]+)/.exec(line);
		if (m) out.push(Math.round(Number(m[1]) * 1000));
	}
	return out;
}

/**
 * 16 kHz mono MP3 chunks of ≤ 10 minutes. With `fromChunk`/`chunks` only that window of the source:
 * an input seek to chunk `fromChunk` (decoded from there, so the chunk starts exactly on time), at
 * most `chunks` chunks, numbered from `fromChunk` so the files of every window line up.
 * MP3 keeps no timestamps, so sound that starts after the picture, or has a hole in it, would make every
 * later word early: aresample fills both with silence, and a time in a chunk is the time in the video.
 */
export function audioArgs(o) {
	const from = Number.isSafeInteger(o.fromChunk) && o.fromChunk > 0 ? o.fromChunk : 0;
	const chunks = Number.isSafeInteger(o.chunks) && o.chunks > 0 ? o.chunks : 0;
	return [
		'-hide_banner', '-nostdin', '-y',
		...(from ? ['-ss', String(from * AUDIO_CHUNK_SECONDS)] : []),
		'-i', o.input,
		...(chunks ? ['-t', String(chunks * AUDIO_CHUNK_SECONDS)] : []),
		'-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k',
		'-f', 'segment', '-segment_time', String(AUDIO_CHUNK_SECONDS), '-reset_timestamps', '1',
		...(from ? ['-segment_start_number', String(from)] : []),
		`${o.out}/%03d.mp3`,
	];
}

/**
 * One caption audio window's outcome (POST /audio): the chunk files to keep, in order, whether it
 * was the last window, and the chunk count so far. A window ends the audio when it reaches the
 * probed length or comes back short (the audio stops there, as a single pass would have stopped;
 * a failed read makes ffmpeg fail instead). The first window with no audio at all is an error.
 */
export function captionAudioWindow({ fromChunk, chunks, durationSeconds, files }) {
	const own = files
		.filter((f) => /^\d+\.mp3$/.test(f))
		.map((f) => ({ f, n: Number(f.slice(0, -4)) }))
		.filter((x) => x.n >= fromChunk && x.n < fromChunk + chunks)
		.sort((a, b) => a.n - b.n)
		.map((x) => x.f);
	if (!own.length && fromChunk === 0) return { error: 'no audio extracted' };
	const reachedEnd = Number.isFinite(durationSeconds) && durationSeconds > 0 && (fromChunk + chunks) * AUDIO_CHUNK_SECONDS >= durationSeconds - 0.5;
	const last = reachedEnd || own.length < chunks;
	return { files: own, last, total: fromChunk + own.length };
}

/**
 * More frames than this are never on the disk at once (about 30 KB each). Only a source that cuts all the time
 * has them: the reviewer gets review.maxFrames (1,200) of them.
 */
export const FRAME_FILES_MAX = 20_000;

/**
 * Which of the frames written so far stay when there are too many: every `step`-th by its number, with the
 * step doubled until they fit. Asked again as more are written, with the step it gave before.
 * @param {number[]} numbers the frames' numbers (%06d, from 1)
 * @returns {{ step: number, drop: number[] }}
 */
export function frameFilesOver(numbers, step = 1, max = FRAME_FILES_MAX) {
	const stays = (n) => (n - 1) % step === 0;
	while (numbers.filter(stays).length > max) step *= 2;
	return { step, drop: numbers.filter((n) => !stays(n)) };
}

/** Keep at most `max` frames, evenly (scene cuts past the cap are thinned like the rest). */
export function thinFrames(frames, max) {
	if (frames.length <= max) return frames;
	const step = frames.length / max;
	return Array.from({ length: max }, (_, i) => frames[Math.floor(i * step)]);
}

/** The manifest (shared-types ReviewMediaManifest). */
export function manifestFor({ videoId, rev, prefix, durationSeconds, frames, audioCount, capped, now }) {
	const durationMs = Math.round(durationSeconds * 1000);
	return {
		videoId,
		rev,
		durationMs,
		frames: frames.map((f) => ({ key: `${prefix}frames/${f.file}`, atMs: f.atMs, sceneCut: false })),
		audio: Array.from({ length: audioCount }, (_, i) => ({
			key: `${prefix}audio/${String(i).padStart(3, '0')}.mp3`,
			startMs: i * AUDIO_CHUNK_SECONDS * 1000,
			endMs: Math.min(durationMs, (i + 1) * AUDIO_CHUNK_SECONDS * 1000),
		})),
		capped,
		createdAt: now,
	};
}

/**
 * Captions (AUN-CAPTIONS §5.2): a job's audio only, in the same chunks, under captions-work/<jobId>/
 * (shared-types CaptionAudioManifest). The video review's own audio is reused when it still exists;
 * this is for videos whose review media were purged or never made.
 */
export function captionAudioManifestFor({ jobId, videoId, prefix, durationSeconds, audioCount, now }) {
	// No probed length: the chunks' own span (the last one ends at most a chunk early)
	const durationMs = Math.round((Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : audioCount * AUDIO_CHUNK_SECONDS) * 1000);
	return {
		jobId,
		videoId,
		durationMs,
		audio: Array.from({ length: audioCount }, (_, i) => ({
			key: `${prefix}audio/${String(i).padStart(3, '0')}.mp3`,
			startMs: i * AUDIO_CHUNK_SECONDS * 1000,
			endMs: Math.min(durationMs, (i + 1) * AUDIO_CHUNK_SECONDS * 1000),
		})),
		createdAt: now,
	};
}

/**
 * Live recordings (VR9): the variant of an HLS master to extract review media from, relative to
 * the master. The smallest variant at least 360 px tall (frames are scaled to ≤ 512 px anyway),
 * else the tallest one; null when `text` is already a media playlist. Reading one variant keeps
 * ffmpeg from downloading every rendition of a long stream.
 */
export function reviewVariant(text) {
	const lines = String(text).split(/\r?\n/);
	const variants = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
		let uri = '';
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j].trim();
			if (!next) continue;
			if (!next.startsWith('#')) uri = next;
			break;
		}
		if (!uri) continue;
		const height = Number(/RESOLUTION=\d+x(\d+)/.exec(line)?.[1]) || 0;
		const bandwidth = Number(/[:,]BANDWIDTH=(\d+)/.exec(line)?.[1]) || 0;
		variants.push({ uri, height, bandwidth });
	}
	if (!variants.length) return null;
	const enough = variants.filter((v) => v.height >= 360).sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth);
	if (enough.length) return enough[0].uri;
	return variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0].uri;
}
