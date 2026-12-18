// Renditions encoded on the creator's computer (D11: desktop Studio's optional pre-encode).
//
// Two layouts are taken (ENCODE_LADDER.hls): the server's own (video-only rungs, each one byte-range
// stream.mp4, plus one shared `audio` rendition) and the older one (init + segment files per rung,
// audio muxed into every rung), which clients already out there send.
//
// The server never trusts them: the container checks every rung against the ladder it would have
// encoded itself for this source (ladder.mjs), checks each playlist and file, decodes every segment,
// checks the frames and audio match the source, and only then uploads them. Anything off → the normal server encode runs instead, in the same attempt.
// Master and media playlists are always written here, never taken from the upload.
//
// Pure (unit-tested in apps/media/test/prebuilt.test.ts); server.mjs does the I/O and ffprobe.

import { isHdrColour, WIDE } from './colour.mjs';
import { AUDIO_RENDITION, GOP_SECONDS, LEGACY_RUNGS, SEGMENT_SECONDS, SHARED_AUDIO_BITRATE, STREAM_FILE, STREAM_FILE_MAX_BYTES, playlistFiles, publishedMaster } from './ladder.mjs';

/** A segment may run this much past SEGMENT_SECONDS (keyframes land on GOP boundaries). */
export const SEGMENT_SLACK_SECONDS = 1;
/** A rung's peak segment bitrate may reach this multiple of its maxrate (VBV allows short bursts). */
export const PEAK_FACTOR = 1.5;
/** Rendition and source durations may differ by this much (or 1%, whichever is larger). */
export const DURATION_SLACK_SECONDS = 1;

/** The only tags an uploaded media playlist may carry; anything else is rejected, never passed on. */
const ALLOWED_TAGS = new Set(['#EXTM3U', '#EXT-X-VERSION', '#EXT-X-TARGETDURATION', '#EXT-X-MEDIA-SEQUENCE', '#EXT-X-PLAYLIST-TYPE', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP', '#EXTINF', '#EXT-X-ENDLIST']);

/**
 * Parse a media playlist we can accept: VOD, fMP4 with one EXT-X-MAP, EXTINF per segment, and no
 * tag outside ALLOWED_TAGS. The upload is only read: what gets published is mediaPlaylist(), written here.
 * `byteRange` also reads single-file renditions (EXT-X-BYTERANGE into one stream.mp4): ours, and a
 * creator's upload in that layout, whose ranges byteRangeProblem() then checks against the file.
 * @param {string} text
 * @param {{ byteRange?: boolean }} [opts]
 * @returns {{ ok: true, init: string, initRange?: ByteRange, segments: { file: string, seconds: number, range?: ByteRange }[], targetDuration: number } | { ok: false, reason: string }}
 */
export function parseMediaPlaylist(text, { byteRange = false } = {}) {
	const files = playlistFiles(text);
	if (!files) return { ok: false, reason: 'playlist_names' };
	const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	if (lines[0] !== '#EXTM3U') return { ok: false, reason: 'playlist_header' };
	const allowed = (tag) => ALLOWED_TAGS.has(tag) || (byteRange && tag === '#EXT-X-BYTERANGE');
	if (lines.some((l) => l.startsWith('#') && !allowed(l.split(':')[0]))) return { ok: false, reason: 'playlist_features' };
	if (lines.filter((l) => l === '#EXT-X-ENDLIST').length !== 1 || lines.at(-1) !== '#EXT-X-ENDLIST') return { ok: false, reason: 'playlist_not_vod' };
	const type = lines.find((l) => l.startsWith('#EXT-X-PLAYLIST-TYPE:'));
	if (type && type !== '#EXT-X-PLAYLIST-TYPE:VOD') return { ok: false, reason: 'playlist_not_vod' };
	const maps = lines.filter((l) => l.startsWith('#EXT-X-MAP:'));
	if (maps.length !== 1) return { ok: false, reason: 'playlist_init' };
	const map = (byteRange ? /^#EXT-X-MAP:URI="([^"]+)"(?:,BYTERANGE="(\d+)@(\d+)")?$/ : /^#EXT-X-MAP:URI="([^"]+)"$/).exec(maps[0]);
	const init = map?.[1];
	const initRange = map?.[2] ? { offset: Number(map[3]), length: Number(map[2]) } : undefined;
	const target = Number(/^#EXT-X-TARGETDURATION:(\d+)$/.exec(lines.find((l) => l.startsWith('#EXT-X-TARGETDURATION:')) || '')?.[1]);
	const segments = [];
	let pending = null;
	let range = null;
	/** Where an EXT-X-BYTERANGE without @offset starts: right after the previous range of that file */
	const ends = new Map();
	for (const l of lines) {
		if (l.startsWith('#EXTINF:')) {
			const inf = /^#EXTINF:([0-9]+(?:\.[0-9]+)?),?$/.exec(l);
			if (!inf || pending !== null) return { ok: false, reason: 'playlist_extinf' };
			pending = Number(inf[1]);
			continue;
		}
		if (l.startsWith('#EXT-X-BYTERANGE:')) {
			const m = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?$/.exec(l);
			if (!m || range !== null) return { ok: false, reason: 'playlist_byterange' };
			range = { length: Number(m[1]), offset: m[2] === undefined ? null : Number(m[2]) };
			continue;
		}
		if (l.startsWith('#')) continue;
		if (pending === null || !Number.isFinite(pending) || pending <= 0) return { ok: false, reason: 'playlist_extinf' };
		if (range) {
			const offset = range.offset ?? ends.get(l);
			if (offset === undefined || !(range.length > 0)) return { ok: false, reason: 'playlist_byterange' };
			segments.push({ file: l, seconds: pending, range: { offset, length: range.length } });
			ends.set(l, offset + range.length);
		} else {
			segments.push({ file: l, seconds: pending });
		}
		pending = null;
		range = null;
	}
	if (pending !== null || range !== null) return { ok: false, reason: 'playlist_extinf' };
	if (!init || segments.length === 0) return { ok: false, reason: 'playlist_empty' };
	const key = (file, r) => (r ? `${file}@${r.offset}` : file);
	const keys = segments.map((x) => key(x.file, x.range));
	if (new Set(keys).size !== segments.length || keys.includes(key(init, initRange))) return { ok: false, reason: 'playlist_duplicates' };
	if (segments.some((x) => !x.range && x.file === init)) return { ok: false, reason: 'playlist_duplicates' };
	return { ok: true, init, ...(initRange ? { initRange } : {}), segments, targetDuration: Number.isFinite(target) ? target : 0 };
}

/** @typedef {{ offset: number, length: number }} ByteRange */

/**
 * The media playlist we publish for a verified rendition, written from the parsed upload (the uploaded
 * text itself is never published). Byte ranges are written with their offsets.
 * @param {{ init: string, initRange?: ByteRange, segments: { file: string, seconds: number, range?: ByteRange }[] }} pl
 */
export function mediaPlaylist(pl) {
	const target = Math.ceil(Math.max(...pl.segments.map((s) => s.seconds)));
	const map = pl.initRange ? `#EXT-X-MAP:URI="${pl.init}",BYTERANGE="${pl.initRange.length}@${pl.initRange.offset}"` : `#EXT-X-MAP:URI="${pl.init}"`;
	const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS', map];
	for (const s of pl.segments) {
		lines.push(`#EXTINF:${s.seconds.toFixed(6)},`);
		if (s.range) lines.push(`#EXT-X-BYTERANGE:${s.range.length}@${s.range.offset}`);
		lines.push(s.file);
	}
	lines.push('#EXT-X-ENDLIST');
	return `${lines.join('\n')}\n`;
}

/**
 * The files a parsed playlist needs, each once (a single-file rendition is one file).
 * @param {{ init: string, segments: { file: string }[] }} pl
 */
export function renditionFiles(pl) {
	return [...new Set([pl.init, ...pl.segments.map((s) => s.file)])];
}

/**
 * What is wrong with a playlist's byte ranges against the files' sizes, or null. A single-file
 * rendition is exactly what `-hls_flags single_file` writes: the init at byte 0 of one file, then every
 * segment in that same file, each starting where the one before ended, the last ending at the file's
 * last byte (nothing hidden between or after), and the file at most STREAM_FILE_MAX_BYTES (it goes to R2 in parts).
 * A playlist without ranges must have none at all.
 * @param {ReturnType<typeof parseMediaPlaylist> & { ok: true }} pl
 * @param {Record<string, number>} sizes
 * @returns {'byte_ranges' | 'file_too_large' | null}
 */
export function byteRangeProblem(pl, sizes) {
	const ranged = pl.segments.filter((s) => s.range).length;
	if (!pl.initRange) return ranged === 0 ? null : 'byte_ranges';
	if (ranged !== pl.segments.length || pl.segments.some((s) => s.file !== pl.init)) return 'byte_ranges';
	const size = sizes[pl.init];
	if (size > STREAM_FILE_MAX_BYTES) return 'file_too_large';
	if (pl.initRange.offset !== 0 || !(pl.initRange.length > 0)) return 'byte_ranges';
	let at = pl.initRange.length;
	for (const s of pl.segments) {
		if (s.range.offset !== at) return 'byte_ranges';
		at += s.range.length;
	}
	return at === size ? null : 'byte_ranges';
}

const INIT_FILE = /^init(_[0-9]{1,3})?\.mp4$/;
const SEGMENT_FILE = /^seg_[0-9]{5}\.m4s$/;

/**
 * Whether a rendition's files are named as the server's own encode names them, so every later step
 * (adding an audio track copies `audio/*` as it is, apps/media/src/audio.ts packageKeyAllowed) takes
 * them: a byte-range rendition is all `stream.mp4`; otherwise `init(_n).mp4` and `seg_nnnnn.m4s`.
 * @returns {'playlist' | null}
 */
export function fileNamesProblem(pl) {
	if (pl.initRange) return pl.init === STREAM_FILE && pl.segments.every((s) => s.file === STREAM_FILE) ? null : 'playlist';
	if (!INIT_FILE.test(pl.init ?? '')) return 'playlist';
	return pl.segments.every((s) => SEGMENT_FILE.test(s.file)) ? null : 'playlist';
}

/** Bytes of each segment: its byte range, or its whole file. */
export function segmentBytes(pl, sizes) {
	return pl.segments.map((s) => (s.range ? s.range.length : sizes[s.file]));
}

// ---- Same content as the source -------------------------------------------------------------
//
// Well-formed renditions are not enough: they must show and sound like the source the server
// probed (review and stills also run on the published rung, server.mjs). Frames are compared as
// tiny grey thumbnails at evenly spaced times, audio as a loudness envelope.

/** Frames compared per rung: one at a random instant inside each of this many equal stretches. */
export const MATCH_FRAMES = 24;
/** Thumbnail size the frames are scaled to before comparing (grey, 1 byte per pixel). */
export const MATCH_FRAME_SIZE = { width: 32, height: 18 };
/**
 * Filters of one compared frame. `sdr` (the source's toSdrFilters) runs at full size: averaging HLG or PQ
 * signals into thumbnails first gives another picture than the rung's. `from` skips to an instant before
 * any of it, for a decode from the start.
 * @param {{ sdr?: string, from?: number }} [o]
 */
export function matchFilters({ sdr = '', from } = {}) {
	const { width, height } = MATCH_FRAME_SIZE;
	return [from === undefined ? '' : `trim=start=${from}`, sdr, `scale=${width}:${height}:flags=area`, 'format=gray'].filter(Boolean).join(',');
}

/** Mean absolute pixel difference (0–255) a re-encode stays under; a different picture does not. */
export const FRAME_DIFF_MEDIAN_MAX = 12;
export const FRAME_DIFF_MAX = 48;
/** Audio envelope: windows of this many ms, and the correlation a re-encode keeps. */
export const ENVELOPE_WINDOW_MS = 100;
export const ENVELOPE_RATE = 2000;
export const ENVELOPE_CORRELATION_MIN = 0.8;

/**
 * Times (s) frames are compared at: stratified random, one unpredictable instant in each of `n`
 * equal stretches, so no part of the video goes unchecked and no gap can be planned around.
 * @param {number} durationSeconds
 * @param {number} [n]
 * @param {() => number} [random] uniform in [0, 1), injectable for tests
 */
export function matchTimes(durationSeconds, n = MATCH_FRAMES, random = Math.random) {
	if (!(durationSeconds > 0)) return [];
	const stretch = durationSeconds / n;
	// Stay clear of the last half second: a rendition may end a few frames before the source
	const last = durationSeconds > 1 ? durationSeconds - 0.5 : durationSeconds / 2;
	return Array.from({ length: n }, (_, i) => Number(Math.min(last, (i + 0.05 + random() * 0.9) * stretch).toFixed(3))).filter((t) => t >= 0);
}

/** Mean absolute difference of two equal-size grey frames (Uint8Array / Buffer). */
export function frameDistance(a, b) {
	if (!a || !b || a.length !== b.length || a.length === 0) return 255;
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
	return sum / a.length;
}

/** RMS per window from signed 16-bit little-endian mono PCM. */
export function envelope(pcm, rate = ENVELOPE_RATE, windowMs = ENVELOPE_WINDOW_MS) {
	const per = Math.max(1, Math.round((rate * windowMs) / 1000));
	const samples = Math.floor(pcm.length / 2);
	const out = [];
	for (let start = 0; start + per <= samples; start += per) {
		let sq = 0;
		for (let i = start; i < start + per; i++) {
			const v = pcm.readInt16LE(i * 2) / 32768;
			sq += v * v;
		}
		out.push(Math.sqrt(sq / per));
	}
	return out;
}

/** Pearson correlation over the common length; null when either side is (near) constant. */
export function correlation(a, b) {
	const n = Math.min(a.length, b.length);
	if (n < 2) return null;
	let ma = 0;
	let mb = 0;
	for (let i = 0; i < n; i++) {
		ma += a[i];
		mb += b[i];
	}
	ma /= n;
	mb /= n;
	let cov = 0;
	let va = 0;
	let vb = 0;
	for (let i = 0; i < n; i++) {
		cov += (a[i] - ma) * (b[i] - mb);
		va += (a[i] - ma) ** 2;
		vb += (b[i] - mb) ** 2;
	}
	if (va < 1e-9 || vb < 1e-9) return null;
	return cov / Math.sqrt(va * vb);
}

/** Envelope with less relative variation than this is steady sound: levels are compared, not shape. */
export const FLAT_CV = 0.05;
/** Encoder delay tolerated when lining up envelopes, in windows each way. */
export const ENVELOPE_MAX_LAG = 3;

function stats(x) {
	const mean = x.reduce((n, v) => n + v, 0) / Math.max(1, x.length);
	const std = Math.sqrt(x.reduce((n, v) => n + (v - mean) ** 2, 0) / Math.max(1, x.length));
	return { mean, std };
}

/** The best correlation with the rendition shifted up to `maxLag` windows either way. */
export function bestCorrelation(a, b, maxLag = ENVELOPE_MAX_LAG) {
	let best = null;
	for (let lag = -maxLag; lag <= maxLag; lag++) {
		const r = lag >= 0 ? correlation(a.slice(lag), b) : correlation(a, b.slice(-lag));
		if (r !== null && (best === null || r > best)) best = r;
	}
	return best;
}

/**
 * Do the renditions carry the source's content? Without `sourceEnvelope` only the pictures are
 * compared (a video-only rung; the shared audio rendition is checked once with audioMatches).
 * @param {{ frameDistances: number[], sourceEnvelope?: number[] | null, renditionEnvelope?: number[] | null }} o
 * @returns {{ ok: true } | { ok: false, reason: 'content_mismatch' | 'audio_mismatch' }}
 */
export function contentMatches(o) {
	const d = [...o.frameDistances].sort((x, y) => x - y);
	if (d.length === 0) return { ok: false, reason: 'content_mismatch' };
	const median = d[Math.floor((d.length - 1) / 2)];
	if (median > FRAME_DIFF_MEDIAN_MAX || d[d.length - 1] > FRAME_DIFF_MAX) return { ok: false, reason: 'content_mismatch' };
	if (o.sourceEnvelope && !audioMatches(o.sourceEnvelope, o.renditionEnvelope)) return { ok: false, reason: 'audio_mismatch' };
	return { ok: true };
}

/**
 * Does a rendition's loudness envelope follow the source's?
 * @param {number[]} src
 * @param {number[] | null | undefined} renditionEnvelope
 */
export function audioMatches(src, renditionEnvelope) {
	const ren = renditionEnvelope ?? [];
	if (Math.abs(src.length - ren.length) > Math.max(10, src.length * 0.02)) return false;
	const a = stats(src);
	const b = stats(ren);
	if (a.std <= FLAT_CV * a.mean + 1e-4) {
		// Steady sound (a tone, hum, music bed) or silence: the shape says nothing, the level must match
		return !(b.std > Math.max(FLAT_CV * 4 * b.mean, 0.01) || Math.abs(a.mean - b.mean) > Math.max(0.02, a.mean * 0.15));
	}
	const r = bestCorrelation(src, ren);
	return r !== null && r >= ENVELOPE_CORRELATION_MIN;
}

/**
 * What is wrong with an uploaded rung's colour, or null. Published rungs are SDR BT.709 and never carry
 * HDR tags (importers have encoded an HDR source to 8 bits with its tags kept, which browsers on HDR
 * screens blow out). A rung without tags is taken only for a source that is BT.709 itself.
 * @param {(import('./colour.mjs').Colour & { hdrData?: boolean }) | undefined} c
 * @param {import('./colour.mjs').SdrPlan | undefined} plan of the source
 * @returns {'hdr' | 'colour' | null}
 */
export function renditionColour(c, plan) {
	if (c && (c.hdrData || isHdrColour(c))) return 'hdr';
	const untouched = !plan || plan.kind === 'as_is';
	if (!c || !c.matrix) return c?.full || (c?.primaries && WIDE.includes(c.primaries)) || !untouched ? 'colour' : null;
	if (c.matrix !== 'bt709' || c.full || (c.primaries && WIDE.includes(c.primaries))) return 'colour';
	return null;
}

/**
 * The uploaded rungs to check, or null when one is not on this ladder. An encoder on an older ladder
 * also sends 480p (LEGACY_RUNGS): that rung is left out and the others are still checked and used.
 * The shared audio rendition (AUDIO_RENDITION) is not a rung and is left out here too.
 * @param {unknown} uploaded the rendition names the upload declared
 * @param {string[]} names this source's ladder
 * @returns {string[] | null}
 */
export function offeredRungs(uploaded, names) {
	if (!Array.isArray(uploaded)) return null;
	const offered = uploaded.filter((n) => n !== AUDIO_RENDITION && (names.includes(n) || !LEGACY_RUNGS.includes(n)));
	return offered.some((n) => !names.includes(n)) ? null : offered;
}

/**
 * Check what the creator uploaded against the ladder for this source. With `audio` (the shared audio
 * rendition) every rung must be video only, like the server's own encode; without it, a source with
 * sound needs its audio muxed into every rung (the older layout). Each rendition may be one byte-range
 * file or init + segment files (byteRangeProblem).
 * @typedef {{ video?: { codec: string, width: number, height: number, pixFmt: string, profile?: string, level?: number, keyframeSeconds?: number[], colour?: import('./colour.mjs').Colour & { hdrData?: boolean } }, audio?: { codec: string, channels: number } } | null} Probe
 * @typedef {{ name: string, playlist: ReturnType<typeof parseMediaPlaylist>, sizes: Record<string, number>, probe: Probe }} Rendition
 * @param {{
 *   ladder: { name: string, width: number, height: number, maxrate: number, audio: number }[],
 *   source: { durationSeconds: number, hasAudio: boolean, plan?: import('./colour.mjs').SdrPlan },
 *   rungs: Rendition[],
 *   audio?: Rendition | null,
 * }} o
 * @returns {{ ok: true } | { ok: false, reason: string, rung?: string }}
 */
export function verifyRenditions(o) {
	const expected = o.ladder.map((r) => r.name).sort();
	const got = o.rungs.map((r) => r.name).sort();
	if (expected.join(',') !== got.join(',')) return { ok: false, reason: 'rungs_mismatch' };
	const slack = Math.max(DURATION_SLACK_SECONDS, o.source.durationSeconds * 0.01);
	const shared = !!o.audio;
	// A silent source has silent renditions: an added sound track is never accepted
	if (shared && !o.source.hasAudio) return { ok: false, reason: 'audio', rung: AUDIO_RENDITION };
	/** Playlist, files, byte ranges, segment lengths, duration and peak bitrate of one rendition. */
	const packaging = (r, peakBudget) => {
		if (!r.playlist.ok) return r.playlist.reason;
		const pl = r.playlist;
		for (const f of renditionFiles(pl)) if (!(r.sizes[f] > 0)) return 'file_missing';
		const ranges = byteRangeProblem(pl, r.sizes) ?? fileNamesProblem(pl);
		if (ranges) return ranges;
		const longest = Math.max(...pl.segments.map((s) => s.seconds));
		if (longest > SEGMENT_SECONDS + SEGMENT_SLACK_SECONDS) return 'segment_length';
		const total = pl.segments.reduce((n, s) => n + s.seconds, 0);
		if (Math.abs(total - o.source.durationSeconds) > slack) return 'duration';
		// Peak bitrate: the largest segment over its duration (a last segment of a few audio frames is
		// mostly box headers, so under a second counts as one), and the whole rendition's average
		const { peak, average } = renditionBitrates(pl, r.sizes);
		if (peak > peakBudget * PEAK_FACTOR || average > peakBudget * PEAK_FACTOR) return 'bitrate';
		return null;
	};
	for (const rung of o.rungs) {
		const want = o.ladder.find((r) => r.name === rung.name);
		const fail = (reason) => ({ ok: false, reason, rung: rung.name });
		// A muxed rung's audio counts in its budget; a video-only rung has the video's alone
		const problem = packaging(rung, want.maxrate + (shared ? 0 : want.audio));
		if (problem) return fail(problem);
		const v = rung.probe?.video;
		if (!v) return fail('no_video');
		if (v.codec !== 'h264') return fail('video_codec');
		if (v.pixFmt !== 'yuv420p') return fail('pixel_format');
		const colour = renditionColour(v.colour, o.source.plan);
		if (colour) return fail(colour);
		if (v.width !== want.width || v.height !== want.height) return fail('size');
		if (o.source.hasAudio && !shared) {
			const a = rung.probe?.audio;
			if (!a || a.codec !== 'aac' || a.channels !== 2) return fail('audio');
		} else if (rung.probe?.audio) {
			// Video only beside the shared audio; and never a sound track a silent source does not have
			return fail('audio');
		}
		// Each segment starts on a keyframe (fMP4 segments are independent) and the GOP is short enough to seek
		if (v.keyframeSeconds && v.keyframeSeconds.length > 1) {
			const gaps = v.keyframeSeconds.slice(1).map((t, i) => t - v.keyframeSeconds[i]);
			if (Math.max(...gaps) > GOP_SECONDS * 2 + 0.05) return fail('keyframes');
		}
	}
	if (shared) {
		const fail = (reason) => ({ ok: false, reason, rung: AUDIO_RENDITION });
		const problem = packaging(o.audio, SHARED_AUDIO_BITRATE);
		if (problem) return fail(problem);
		const a = o.audio.probe?.audio;
		if (o.audio.probe?.video || !a || a.codec !== 'aac' || a.channels !== 2) return fail('audio');
	}
	return { ok: true };
}

/** RFC 6381 codec string of an H.264 stream from ffprobe's profile name and level. */
export function avcCodec(profile, level) {
	const p = { Baseline: '42', 'Constrained Baseline': '42', Main: '4d', High: '64' }[profile] ?? '64';
	const c = profile === 'Constrained Baseline' ? 'e0' : '00';
	const l = Math.max(10, Math.min(62, Number(level) || 40)).toString(16).padStart(2, '0');
	return `avc1.${p}${c}${l}`;
}

/**
 * Our own master playlist over verified rungs, lowest first, like FFmpeg's.
 * @param {{ name: string, width: number, height: number, bandwidth: number, codecs: string }[]} rungs
 */
export function masterPlaylist(rungs) {
	const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
	for (const r of [...rungs].sort((a, b) => Math.min(a.width, a.height) - Math.min(b.width, b.height))) {
		lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.round(r.bandwidth)},RESOLUTION=${r.width}x${r.height},CODECS="${r.codecs}"`, `${r.name}/index.m3u8`);
	}
	return `${lines.join('\n')}\n`;
}

/**
 * Our master over verified video-only rungs and the shared audio rendition. It is written as FFmpeg
 * writes its own (the audio rendition as a variant of its own) and published through publishedMaster,
 * the same path as the server's encode: the rungs lowest first, each in the audio group, with the
 * audio's measured bitrate added to BANDWIDTH and AVERAGE-BANDWIDTH.
 * @param {{ name: string, width: number, height: number, bandwidth: number, average: number, codecs: string }[]} rungs
 * @param {{ bandwidth: number, average: number }} audio
 */
export function sharedAudioMaster(rungs, audio) {
	const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-STREAM-INF:BANDWIDTH=${Math.round(audio.bandwidth)},AVERAGE-BANDWIDTH=${Math.round(audio.average)},CODECS="mp4a.40.2"`, `${AUDIO_RENDITION}/index.m3u8`];
	for (const r of rungs) lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.round(r.bandwidth)},AVERAGE-BANDWIDTH=${Math.round(r.average)},RESOLUTION=${r.width}x${r.height},CODECS="${r.codecs}"`, `${r.name}/index.m3u8`);
	return publishedMaster(`${lines.join('\n')}\n`, { hasAudio: true });
}

/**
 * Peak (largest segment over its duration) and average bitrate of a verified rendition.
 * @param {ReturnType<typeof parseMediaPlaylist> & { ok: true }} pl
 * @param {Record<string, number>} sizes
 */
export function renditionBitrates(pl, sizes) {
	const bytes = segmentBytes(pl, sizes);
	const seconds = pl.segments.reduce((n, s) => n + s.seconds, 0);
	const peak = Math.max(...pl.segments.map((s, i) => (bytes[i] * 8) / Math.max(s.seconds, 1)));
	const average = seconds > 0 ? (bytes.reduce((n, b) => n + b, 0) * 8) / seconds : peak;
	return { peak, average };
}

/** Staged files the container may fetch: <rendition>/<file> with a safe name, no nesting. */
export function stagedPathAllowed(rel, rungNames) {
	const m = /^([A-Za-z0-9_-]{1,16})\/([A-Za-z0-9._-]{1,64})$/.exec(rel);
	return !!m && rungNames.includes(m[1]) && m[2] !== '.' && m[2] !== '..';
}

/**
 * An unexpected failure while checking pre-encoded renditions: its message, the staged file being read
 * (`at`: a staged file such as 720p/stream.mp4, or a rung and step such as "720p: decode") and the
 * rendition it belongs to, so the video record says what went wrong (#2557).
 */
export function prebuiltError(error, step, renditions) {
	const at = String(error?.prebuiltFile || step || '').slice(0, 120);
	const head = at.split(/[/:]/)[0];
	return {
		used: false,
		reason: 'error',
		detail: String(error?.message || error).slice(0, 200),
		...(at ? { at } : {}),
		...(renditions.includes(head) ? { rung: head } : {}),
	};
}
