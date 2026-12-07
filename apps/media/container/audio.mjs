// Multiple audio tracks (AlUmmahNow wiki AUN-MULTI-AUDIO). Pure helpers, unit-tested in
// test/audio-tracks.test.ts; server.mjs runs them.
//
// A video with extra tracks plays a demuxed package of its ready rendition (MA1/MA2):
//   <prefix>/a/v/<rung>/…   video only, stream copy of the rung (older, muxed renditions only)
//   <prefix>/a/orig/…       the original audio: stream copy of the top rung's audio (muxed), or a
//                           copy of the shared audio rendition's two files (audio/…, newer renditions)
//   <prefix>/a/<trackId>/…  each extra track, stream copy of its normalised track.m4a
//   <prefix>/master_a<n>.m3u8
// A rendition with a shared audio rendition (ladder.mjs hasSharedAudio) has video-only rungs
// already: its package master points at <rung>/index.m3u8 itself and nothing is split. Every
// rendition the package writes is a single byte-range file (stream.mp4); folders written earlier
// as init.mp4 + seg_*.m4s stay as they are and keep playing.
// Measured 2026-11-14 (VHS 3.17): alternate audio beside muxed rungs never switched; a fully
// demuxed package switches in under a second both ways, so the original is its own rendition too.

import { SEGMENT_SECONDS, STREAM_FILE, masterVariants, parseAttributes } from './ladder.mjs';

export { masterVariants, parseAttributes };

/** Normalised track bitrate (the same as the rendition's shared audio). */
export const TRACK_BITRATE = 128_000;
export const TRACK_FILE = 'track.m4a';

/**
 * Normalise one audio stream to the video's length (MA5): pad with silence or cut, stereo 48 kHz
 * AAC 128k, moov first. `stream` is the audio stream index in the input (0 for an uploaded file).
 * @param {{ input: string, out: string, stream?: number, durationSeconds: number }} o
 */
export function normaliseArgs(o) {
	const d = Math.max(0.1, Number(o.durationSeconds) || 0);
	return [
		'-hide_banner', '-nostdin', '-y', '-i', o.input,
		'-map', `0:a:${Math.max(0, Number(o.stream) || 0)}`,
		'-vn', '-sn', '-dn',
		'-af', 'apad', '-t', d.toFixed(3),
		'-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', String(TRACK_BITRATE),
		'-movflags', '+faststart',
		o.out,
	];
}

/**
 * fMP4 HLS of one stream copy, 6 s segments (the ladder's), as one byte-range file
 * (`<dir>/stream.mp4`) and its playlist `<dir>/index.m3u8`.
 */
function hlsOut(dir) {
	return [
		'-f', 'hls',
		'-hls_time', String(SEGMENT_SECONDS),
		'-hls_playlist_type', 'vod',
		'-hls_segment_type', 'fmp4',
		'-hls_flags', 'single_file+independent_segments',
		'-hls_segment_filename', `${dir}/${STREAM_FILE}`,
		`${dir}/index.m3u8`,
	];
}

/**
 * Split one rung of the rendition (its local HLS copy) into a video-only rendition and, when
 * `audioDir` is given, an audio-only one. Stream copy: no encode, the segment boundaries stay on
 * the rung's forced key frames.
 * @param {{ input: string, videoDir: string, audioDir?: string }} o
 */
export function splitRungArgs(o) {
	const args = ['-hide_banner', '-nostdin', '-y', '-allowed_extensions', 'ALL', '-i', o.input];
	args.push('-map', '0:v:0', '-c', 'copy', ...hlsOut(o.videoDir));
	if (o.audioDir) args.push('-map', '0:a:0', '-c', 'copy', ...hlsOut(o.audioDir));
	return args;
}

/** A normalised track as an audio-only rendition (stream copy). */
export function trackHlsArgs(o) {
	return ['-hide_banner', '-nostdin', '-y', '-i', o.input, '-map', '0:a:0', '-c', 'copy', ...hlsOut(o.dir)];
}

/** The video codec of a variant's CODECS (its audio codec goes: audio is a rendition now). */
export function videoCodecs(codecs) {
	const list = String(codecs || '').split(',').map((c) => c.trim()).filter(Boolean);
	const video = list.filter((c) => !/^mp4a\./.test(c));
	return video.length ? video.join(',') : 'avc1.640028';
}

const quoted = (s) => String(s).replace(/["\r\n]/g, '').trim();

/** Names must be unique in a group (RFC 8216 §4.3.4.1): a repeated label gets its kind, then a number. */
export function uniqueNames(tracks) {
	const seen = new Set();
	return tracks.map((t) => {
		let name = quoted(t.label) || t.language;
		if (seen.has(name)) name = `${name} (${t.kind})`;
		let n = 2;
		const base = name;
		while (seen.has(name)) name = `${base} ${n++}`;
		seen.add(name);
		return name;
	});
}

/**
 * The package master (MA3): every track an EXT-X-MEDIA rendition in group "aud", one DEFAULT=YES
 * (the creator's default, else the first), audio description marked for assistive selection, and
 * every rung pointing at its video-only copy with AUDIO="aud". With `shared` (the rendition's rungs
 * are video only already) the rungs themselves are the video, and their BANDWIDTH already counts
 * the audio.
 * @param {{ variants: { rung: string, attrs: Record<string, string> }[], tracks: { id: string, language: string, label: string, kind: string, isDefault: boolean }[], audioBandwidth?: number, shared?: boolean }} o
 */
export function packageMaster(o) {
	if (!o.tracks.length) throw new Error('no tracks');
	if (!o.variants.length) throw new Error('no variants');
	const names = uniqueNames(o.tracks);
	const defaultIndex = Math.max(0, o.tracks.findIndex((t) => t.isDefault));
	const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
	o.tracks.forEach((t, i) => {
		const attrs = [
			'TYPE=AUDIO',
			'GROUP-ID="aud"',
			`NAME="${names[i]}"`,
			`LANGUAGE="${quoted(t.language)}"`,
			`DEFAULT=${i === defaultIndex ? 'YES' : 'NO'}`,
			// Audio description is chosen on purpose, never picked automatically by language
			`AUTOSELECT=${t.kind === 'description' ? 'NO' : 'YES'}`,
			...(t.kind === 'description' ? ['CHARACTERISTICS="public.accessibility.describes-video"'] : []),
			'CHANNELS="2"',
			`URI="a/${t.id}/index.m3u8"`,
		];
		lines.push(`#EXT-X-MEDIA:${attrs.join(',')}`);
	});
	const audio = o.audioBandwidth ?? (o.shared ? 0 : TRACK_BITRATE);
	for (const v of o.variants) {
		const a = v.attrs;
		const bw = (Number(a.BANDWIDTH) || 0) + audio;
		const parts = [`BANDWIDTH=${bw}`];
		if (a['AVERAGE-BANDWIDTH']) parts.push(`AVERAGE-BANDWIDTH=${(Number(a['AVERAGE-BANDWIDTH']) || 0) + audio}`);
		if (a.RESOLUTION) parts.push(`RESOLUTION=${a.RESOLUTION}`);
		if (a['FRAME-RATE']) parts.push(`FRAME-RATE=${a['FRAME-RATE']}`);
		parts.push(`CODECS="${videoCodecs(a.CODECS)},mp4a.40.2"`);
		parts.push('AUDIO="aud"');
		lines.push(`#EXT-X-STREAM-INF:${parts.join(',')}`);
		lines.push(o.shared ? `${v.rung}/index.m3u8` : `a/v/${v.rung}/index.m3u8`);
	}
	return lines.join('\n') + '\n';
}

/** Audio streams of an ffprobe result, indexed among audio streams (ffmpeg `0:a:<index>`). */
export function audioStreams(probe) {
	const streams = Array.isArray(probe?.streams) ? probe.streams : [];
	return streams
		.filter((s) => s && s.codec_type === 'audio')
		.map((s, index) => ({
			index,
			...(s.tags?.language && s.tags.language !== 'und' ? { language: String(s.tags.language).slice(0, 8) } : {}),
			...(s.tags?.title || s.tags?.handler_name ? { title: String(s.tags.title || s.tags.handler_name).slice(0, 80) } : {}),
			...(Number.isInteger(s.channels) ? { channels: s.channels } : {}),
			...(s.codec_name ? { codec: String(s.codec_name).slice(0, 20) } : {}),
		}));
}

/**
 * Upload order of one rendition folder: the media (stream.mp4, or init and segments) first, the playlist last, so a playlist
 * that exists always has its files (the next package build skips a folder whose playlist exists).
 * @param {string[]} files names in the folder
 */
export function folderUploadOrder(files) {
	const media = files.filter((f) => f !== 'index.m3u8').sort();
	return files.includes('index.m3u8') ? [...media, 'index.m3u8'] : media;
}

/**
 * Failure codes the audio endpoints may send back to the Worker. Anything else (a tool's exit,
 * an upload's HTTP status, an exception's text) becomes a generic code: the full error and its
 * stack stay in the container's own log, never in the response.
 */
export const AUDIO_FAILURE_CODES = new Set(['track_missing', 'no_tracks', 'no_audio', 'stream_missing', 'bad_master', 'bad_playlist', 'rendition_missing', 'source_missing', 'source_empty', 'source_unavailable']);

/** The response body of a failed audio job: a fixed code and whether a retry can help. */
export function audioFailure(error) {
	const word = typeof error?.message === 'string' ? error.message.split(' ')[0] : '';
	const code = AUDIO_FAILURE_CODES.has(word) ? word : error?.exitCode !== undefined ? 'tool_failed' : 'audio_failed';
	return { error: code, fatal: !!error?.fatal };
}
