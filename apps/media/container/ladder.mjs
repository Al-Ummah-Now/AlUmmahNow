// HLS ladder and FFmpeg arguments (pure; unit-tested in apps/media/test/ladder.test.ts).
//
// Rungs are named by the short side, so a Short (portrait) gets 360x640 …
// 1080x1920 and a landscape video 640x360 … 1920x1080. Never above the source.

import { windowFilters, windowInputArgs } from './windows.mjs';
import { SDR_END, toJpegFilters, toSdrFilters, toWebpFilters } from './colour.mjs';

/** @typedef {import('./colour.mjs').SdrPlan} SdrPlan */

/**
 * Short side → peak bitrate cap (bits/s). CRF 23 keeps lectures well under it. Three rungs: 480p sat
 * between 360p and 720p on every screen it would serve; older renditions that have it keep it.
 * `audio` is the per-rung AAC budget a pre-encoded (muxed) rung is checked against (prebuilt.mjs);
 * the server's own encode writes one shared audio rendition instead (SHARED_AUDIO_BITRATE).
 */
export const RUNGS = [
	{ name: '360p', short: 360, maxrate: 800_000, audio: 96_000 },
	{ name: '720p', short: 720, maxrate: 2_800_000, audio: 128_000 },
	{ name: '1080p', short: 1080, maxrate: 5_000_000, audio: 128_000 },
];

/** Rungs older renditions (and pre-encoders on an older ladder) may still carry. */
export const LEGACY_RUNGS = ['480p'];

export const SEGMENT_SECONDS = 6;
export const GOP_SECONDS = 2;

/**
 * Each rendition is one fMP4 file: the init at byte 0, then every segment, addressed by
 * EXT-X-BYTERANGE (`-hls_flags single_file`). Two objects per rendition instead of one per segment.
 */
export const STREAM_FILE = 'stream.mp4';
/**
 * The largest single-file rendition a creator may hand in pre-encoded (prebuilt.mjs byteRangeProblem;
 * PREBUILT_LIMITS.maxSingleFileBytes). The server's own encode has no such bound: a file above one R2
 * PUT goes up in parts (multipart.mjs), so every video is one file per rendition whatever its length.
 */
export const STREAM_FILE_MAX_BYTES = 40 * 1024 ** 3;

/** The audio rendition every rung shares (EXT-X-MEDIA TYPE=AUDIO): `<out>/audio/index.m3u8`. */
export const AUDIO_RENDITION = 'audio';
export const AUDIO_GROUP = 'aud';
/** The shared audio: AAC stereo, encoded once for every rung. */
export const SHARED_AUDIO_BITRATE = 128_000;

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const evenDown = (n) => Math.max(2, Math.floor(n / 2) * 2);

/**
 * Display size from ffprobe's stream (coded size + rotation side data).
 * @param {{ width: number, height: number, rotation?: number }} s
 */
export function displaySize(s) {
	const r = Math.abs(Number(s.rotation) || 0) % 180;
	return r === 90 ? { width: s.height, height: s.width } : { width: s.width, height: s.height };
}

/**
 * The ladder for a source of this display size.
 * @param {{ width: number, height: number }} src
 */
export function ladderFor(src) {
	if (!(src.width > 0 && src.height > 0)) throw new Error('Source has no video size');
	const portrait = src.height > src.width;
	const short = Math.min(src.width, src.height);
	const aspect = src.width / src.height;
	// Tolerate a few pixels (e.g. 1916x1076 is still "1080p")
	let rungs = RUNGS.filter((r) => r.short <= short + 8);
	if (rungs.length === 0) rungs = [{ ...RUNGS[0], short: evenDown(short) }];
	return rungs.map((r) => {
		const s = Math.min(r.short, evenDown(short));
		const width = portrait ? s : even(s * aspect);
		const height = portrait ? even(s / aspect) : s;
		return { name: r.name, width, height, maxrate: r.maxrate, audio: r.audio };
	});
}

const sharedAudioArgs = ['-map', 'a:0', '-c:a:0', 'aac', '-b:a:0', String(SHARED_AUDIO_BITRATE), '-ac:a:0', '2'];
export const hlsArgs = (out, segments = false) => [
	'-f', 'hls',
	'-hls_time', String(SEGMENT_SECONDS),
	'-hls_playlist_type', 'vod',
	'-hls_segment_type', 'fmp4',
	'-hls_flags', `${segments ? 'temp_file' : 'single_file'}+independent_segments`,
	'-hls_segment_filename', `${out}/%v/${segments ? 'seg_%05d.m4s' : STREAM_FILE}`,
	'-master_pl_name', 'master.m3u8',
];

/**
 * FFmpeg arguments for one pass: decode once, split, scale per rung, fMP4 HLS. Output:
 *   <out>/<rung>/index.m3u8 + stream.mp4     video only, byte ranges into one file
 *   <out>/audio/index.m3u8 + stream.mp4      the audio, encoded once (when the source has sound)
 *   <out>/master.m3u8                        FFmpeg's; replaced by publishedMaster() before upload
 * Every video is written this way whatever its length (files above one R2 PUT go up in parts). Older
 * renditions with a file per segment (init_<n>.mp4 + seg_00000.m4s …) are still read and served.
 * Every rung is SDR BT.709 and tagged so (colour.mjs); `plan` says what the source needs for that, `cube`
 * is the tone-mapping table of an HDR one.
 * With `window` (windows.mjs) only that stretch of the source, its times from 0; the picture is the one
 * pass's, frame for frame, because the frames are numbered from the start of the whole source.
 * With `segments` a file per segment (init_<n>.mp4, seg_00000.m4s …), each under its name once it is whole:
 * the same bytes, for an encode whose output does not stay on the disk (rolling-pass.mjs).
 * @param {{ input: string, out: string, rungs: ReturnType<typeof ladderFor>, hasAudio: boolean, segments?: boolean, fps?: number, preset?: string, plan?: SdrPlan, cube?: string, window?: import('./windows.mjs').EncodeWindow }} o
 */
export function ffmpegArgs(o) {
	const n = o.rungs.length;
	const top = o.rungs[n - 1];
	const sdr = o.plan ? toSdrFilters(o.plan, { cube: o.cube, size: { width: top.width, height: top.height } }) : '';
	const cut = o.window ? `${windowFilters(o.window)},` : '';
	const split = `[0:v]${cut}${sdr ? `${sdr},` : ''}split=${n}${o.rungs.map((_, i) => `[v${i}]`).join('')}`;
	const scales = o.rungs.map((r, i) => `[v${i}]scale=w=${r.width}:h=${r.height}:flags=bicubic,format=yuv420p,${SDR_END}[v${i}o]`);
	const args = ['-hide_banner', '-nostdin', '-y', ...(o.window ? windowInputArgs(o.window) : []), '-i', o.input, '-filter_complex', [split, ...scales].join(';')];
	// Cap at 30 fps above 30 (lectures; halves the work for 60 fps phone video)
	const fps = o.fps && o.fps > 31 ? 30 : undefined;
	o.rungs.forEach((r, i) => {
		args.push('-map', `[v${i}o]`);
		args.push(`-c:v:${i}`, 'libx264', `-profile:v:${i}`, r.height >= 720 || r.width >= 1280 ? 'high' : 'main');
		args.push(`-crf:v:${i}`, '23', `-maxrate:v:${i}`, String(r.maxrate), `-bufsize:v:${i}`, String(r.maxrate * 2));
		if (fps) args.push(`-r:v:${i}`, String(fps));
	});
	// One audio encode for every rung (it used to be encoded once per rung, muxed into each)
	if (o.hasAudio) args.push(...sharedAudioArgs);
	const streams = o.rungs.map((r, i) => (o.hasAudio ? `v:${i},agroup:${AUDIO_GROUP},name:${r.name}` : `v:${i},name:${r.name}`));
	if (o.hasAudio) streams.unshift(`a:0,agroup:${AUDIO_GROUP},name:${AUDIO_RENDITION}`);
	args.push(
		'-preset', o.preset || 'veryfast',
		'-sc_threshold', '0',
		'-force_key_frames', `expr:gte(t,n_forced*${GOP_SECONDS})`,
		...hlsArgs(o.out, o.segments),
		'-var_stream_map', streams.join(' '),
		'-progress', 'pipe:1',
		'-stats_period', '5',
		`${o.out}/%v/index.m3u8`,
	);
	return args;
}

/**
 * The whole source's sound as the shared audio rendition, on its own: one AAC encode without a seam, run
 * beside the windows. The same arguments as the one pass gives it (ffmpegArgs). The picture is read too
 * and thrown away: without it FFmpeg would seek from one audio chunk to the next, a request each.
 */
export function wholeAudioArgs({ input, out }) {
	return [
		'-hide_banner', '-nostdin', '-y', '-i', input, ...sharedAudioArgs, ...hlsArgs(out),
		'-var_stream_map', `a:0,name:${AUDIO_RENDITION}`, '-progress', 'pipe:1', '-stats_period', '5', `${out}/%v/index.m3u8`,
		'-map', '0:v:0', '-c:v', 'copy', '-f', 'null', '-',
	];
}

/**
 * Attribute list of an #EXT-X-STREAM-INF / #EXT-X-MEDIA line (quoted values may hold commas).
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseAttributes(text) {
	/** @type {Record<string, string>} */
	const out = {};
	const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
	let m;
	while ((m = re.exec(text))) out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
	return out;
}

/**
 * A master playlist's rung variants: rung name (the URI's folder), attributes. Only our own layout
 * (`<rung>/index.m3u8`) is accepted; anything else (FFmpeg's audio-only variant) is left out.
 * @returns {{ rung: string, attrs: Record<string, string> }[]}
 */
export function masterVariants(text) {
	const lines = String(text).split(/\r?\n/).map((l) => l.trim());
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
		const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
		const m = /^([0-9]{2,4}p)\/index\.m3u8$/.exec(uri || '');
		if (!m) continue;
		out.push({ rung: m[1], attrs: parseAttributes(lines[i].slice('#EXT-X-STREAM-INF:'.length)) });
	}
	return out;
}

/**
 * Whether a master's rungs are video only and share the audio rendition (`audio/index.m3u8`).
 * Older renditions carry their audio inside every rung, and this is false for them.
 */
export function hasSharedAudio(text) {
	return String(text)
		.split(/\r?\n/)
		.some((l) => {
			const line = l.trim();
			if (!line.startsWith('#EXT-X-MEDIA:')) return false;
			const a = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
			return a.TYPE === 'AUDIO' && a.URI === `${AUDIO_RENDITION}/index.m3u8`;
		});
}

/**
 * The master we publish over FFmpeg's: the rungs lowest first, each pointing at the shared audio
 * group when there is sound. FFmpeg's own also lists the audio rendition as a variant of its own,
 * which a player could switch down to and lose the picture; that variant is left out here.
 * FFmpeg's BANDWIDTH of a video-only rung leaves the group's audio out (measured, FFmpeg 8.1), and
 * HLS wants the peak of everything a variant plays: the audio rendition's own measured BANDWIDTH
 * (SHARED_AUDIO_BITRATE when FFmpeg wrote none) is added to every rung.
 * @param {string} text FFmpeg's master.m3u8
 * @param {{ hasAudio: boolean }} o
 */
export function publishedMaster(text, o) {
	const variants = masterVariants(text);
	if (!variants.length) throw new Error('ffmpeg wrote no rung variants');
	const audio = o.hasAudio ? audioVariant(text) : { peak: 0, average: 0 };
	const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
	if (o.hasAudio) {
		lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${AUDIO_GROUP}",NAME="Original",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="${AUDIO_RENDITION}/index.m3u8"`);
	}
	const short = (v) => {
		const [w, h] = String(v.attrs.RESOLUTION || '').split('x').map(Number);
		return Math.min(w || 0, h || 0);
	};
	for (const v of [...variants].sort((a, b) => short(a) - short(b))) {
		const a = v.attrs;
		const parts = [`BANDWIDTH=${(Number(a.BANDWIDTH) || 0) + audio.peak}`];
		if (a['AVERAGE-BANDWIDTH']) parts.push(`AVERAGE-BANDWIDTH=${(Number(a['AVERAGE-BANDWIDTH']) || 0) + audio.average}`);
		if (a.RESOLUTION) parts.push(`RESOLUTION=${a.RESOLUTION}`);
		if (a['FRAME-RATE']) parts.push(`FRAME-RATE=${a['FRAME-RATE']}`);
		const video = String(a.CODECS || '').split(',').map((c) => c.trim()).filter((c) => c && !/^mp4a\./.test(c));
		const codecs = [...(video.length ? video : ['avc1.640028']), ...(o.hasAudio ? ['mp4a.40.2'] : [])];
		parts.push(`CODECS="${codecs.join(',')}"`);
		if (o.hasAudio) parts.push(`AUDIO="${AUDIO_GROUP}"`);
		lines.push(`#EXT-X-STREAM-INF:${parts.join(',')}`, `${v.rung}/index.m3u8`);
	}
	return `${lines.join('\n')}\n`;
}

/** The shared audio's bitrate as FFmpeg measured it (its audio-only variant), else the encode's target. */
function audioVariant(text) {
	const lines = String(text).split(/\r?\n/).map((l) => l.trim());
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
		const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
		if (uri !== `${AUDIO_RENDITION}/index.m3u8`) continue;
		const a = parseAttributes(lines[i].slice('#EXT-X-STREAM-INF:'.length));
		const peak = Number(a.BANDWIDTH) || SHARED_AUDIO_BITRATE;
		return { peak, average: Number(a['AVERAGE-BANDWIDTH']) || peak };
	}
	return { peak: SHARED_AUDIO_BITRATE, average: SHARED_AUDIO_BITRATE };
}

/** The number of segments a media playlist lists (byte-range or file per segment). */
export function segmentCount(playlist) {
	return String(playlist).split(/\r?\n/).filter((l) => l.trim().startsWith('#EXTINF:')).length;
}

/** The progressive MP4's file name (D-SEO-11: search engines' contentUrl for public videos). */
export const MP4_FILE = 'video.mp4';

/**
 * The rung the progressive MP4 copies: 360p, the smallest full rung (search engines' contentUrl,
 * previews and offline saves). A rendition from before the three-rung ladder still has 480p and
 * keeps using it, so a remux of an older video gives the same file as its transcode did.
 * @param {{ name: string, width: number, height: number }[]} rungs
 */
export function mp4Rung(rungs) {
	const order = ['480p', '360p'];
	for (const name of order) {
		const r = rungs.find((x) => x.name === name);
		if (r) return r;
	}
	return rungs[0] ?? null;
}

/**
 * FFmpeg arguments that remux a rung's fMP4 HLS into one progressive MP4, moov first (+faststart).
 * Stream copy: no second encode. With `audio` (a rendition whose rungs are video only), the shared
 * audio rendition is muxed in beside the rung's video.
 * The rendition is read from `from`: the output folder, or a URL when it is in R2 already (rendition-input.mjs).
 * @param {{ out: string, rung: string, audio?: string, from?: string }} o
 */
export function mp4Args(o) {
	const input = (dir) => ['-allowed_extensions', 'ALL', '-i', `${o.from ?? o.out}/${dir}/index.m3u8`];
	const maps = o.audio ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0'];
	return ['-hide_banner', '-nostdin', '-y', ...input(o.rung), ...(o.audio ? input(o.audio) : []), ...maps, '-c', 'copy', '-movflags', '+faststart', `${o.out}/${MP4_FILE}`];
}

/**
 * Files a rung's media playlist needs beside it (the EXT-X-MAP init, then every segment), or null
 * when the playlist is not one of ours: any name outside [A-Za-z0-9._-] (a path, a URL) is refused.
 * A single-file rendition (byte ranges) needs just the one file.
 * @param {string} playlist
 * @returns {string[] | null}
 */
export function playlistFiles(playlist) {
	const files = [];
	let media = 0;
	for (const raw of playlist.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		const map = /^#EXT-X-MAP:.*URI="([^"]+)"/.exec(line);
		const name = map ? map[1] : line.startsWith('#') ? null : line;
		if (name === null) continue;
		if (!map) media++;
		if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name === '.' || name === '..') return null;
		if (!files.includes(name)) files.push(name);
	}
	return media > 0 && (files.length > 1 || /#EXT-X-BYTERANGE:/.test(playlist)) ? files : null;
}

/** Where the poster frame is taken: 10% in, at most 30 s, at least 0. */
export function posterTime(durationSeconds) {
	if (!(durationSeconds > 0)) return 0;
	return Math.min(30, Math.max(0, durationSeconds * 0.1));
}

/**
 * Poster (1280 and 640 wide) and a 4 s animated preview (320 wide).
 *
 * `thumb` and `thumbSmall` seek on the input (`-ss` before `-i`: fast, and what every normal file gets). A
 * short MPEG-TS clip (camera and AVCHD files, start time 1.4 s or more, one keyframe) has no index to seek
 * by, the guessed position lands past the only keyframe and the single-frame output is empty (#1946).
 * `thumbFallbacks` and `thumbSmallFallbacks` are what to run, in order, when that happens: the same seek
 * on the output side (decodes from the start, so it always finds the frame), then the first frame.
 */
export function stillsArgs(o) {
	const t = posterTime(o.durationSeconds).toFixed(2);
	const pt = Math.min(posterTime(o.durationSeconds), Math.max(0, o.durationSeconds - 4)).toFixed(2);
	const sized = (width) => `scale='trunc(min(${width},iw)/2)*2':-2`;
	// Converted at the source's size, then made small: averaging HDR signals first changes the light
	const vf = (width, tail) => {
		const sdr = o.plan ? toSdrFilters(o.plan, { cube: o.cube }) : '';
		return [sdr, sized(width), tail].filter(Boolean).join(',');
	};
	const frame = (width, quality, file, seek) => {
		// A seek past the last frame writes no file and would end well: abort_on makes it the failure it is
		const tail = ['-abort_on', 'empty_output', '-frames:v', '1', '-vf', vf(width, toJpegFilters), '-q:v', quality, `${o.out}/${file}`];
		return {
			before: ['-hide_banner', '-nostdin', '-y', '-ss', t, '-i', o.input, ...tail],
			after: ['-hide_banner', '-nostdin', '-y', '-i', o.input, '-ss', t, ...tail],
			first: ['-hide_banner', '-nostdin', '-y', '-i', o.input, ...tail],
		}[seek];
	};
	return {
		thumb: frame(1280, '3', 'thumb.jpg', 'before'),
		thumbSmall: frame(640, '4', 'thumb_640.jpg', 'before'),
		thumbFallbacks: [frame(1280, '3', 'thumb.jpg', 'after'), frame(1280, '3', 'thumb.jpg', 'first')],
		thumbSmallFallbacks: [frame(640, '4', 'thumb_640.jpg', 'after'), frame(640, '4', 'thumb_640.jpg', 'first')],
		preview: ['-hide_banner', '-nostdin', '-y', '-ss', pt, '-t', '4', '-i', o.input, '-an', '-vf', `fps=8,${vf(320, toWebpFilters)}`, '-loop', '0', '-c:v', 'libwebp', '-quality', '60', `${o.out}/preview.webp`],
	};
}

/**
 * True when ffmpeg failed because the seek left it with no frame to write ("nothing was encoded" under abort_on, or exit 234: "No filtered frames
 * for output stream" / "Nothing was written into output file ... received no packets"). Only this is worth
 * another way of seeking; a missing binary, a timeout, a full disk or an undecodable stream fails at once
 * with its own error.
 */
export function isNoFrameFailure(error) {
	const text = Array.isArray(error?.stderrTail) ? error.stderrTail.join('\n') : '';
	return typeof error?.exitCode === 'number' && /No filtered frames|nothing was encoded|Nothing was written into output file|received no packets/i.test(text);
}

/**
 * Runs a still's ffmpeg arguments, then each fallback in turn while the failure is "no frame". Any other
 * error is thrown at once, and when every way found no frame the last error is thrown. `run(cmd, args,
 * onLine, timeoutMs)` is the container's process runner (its timeout bounds each attempt).
 */
export async function stillWithFallbacks({ run, log, timeoutMs }, args, fallbacks) {
	const ways = [args, ...fallbacks];
	for (let i = 0; i < ways.length; i++) {
		try {
			await run('ffmpeg', ways[i], undefined, timeoutMs);
			return;
		} catch (error) {
			if (!isNoFrameFailure(error) || i === ways.length - 1) throw error;
			log('still found no frame, trying the next way', { way: i + 1, of: ways.length, error: String(error.message).slice(0, 200) });
		}
	}
}

/** Parse ffmpeg `-progress` lines; returns seconds encoded so far or null. */
export function progressSeconds(line) {
	const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
	return m ? Number(m[1]) / 1e6 : null;
}

/** Bandwidth (bits/s) of a rendition from its bytes and duration. */
export function bandwidthOf(bytes, durationSeconds) {
	return durationSeconds > 0 ? Math.round((bytes * 8) / durationSeconds) : 0;
}
