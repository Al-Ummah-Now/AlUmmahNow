import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasSharedAudio, ladderFor, masterVariants, STREAM_FILE_MAX_BYTES } from '../container/ladder.mjs';
import { audioMatches, avcCodec, bestCorrelation, byteRangeProblem, contentMatches, fileNamesProblem, correlation, envelope, frameDistance, masterPlaylist, matchTimes, mediaPlaylist, offeredRungs, parseMediaPlaylist, renditionBitrates, prebuiltError, renditionFiles, segmentBytes, sharedAudioMaster, stagedPathAllowed, verifyRenditions } from '../container/prebuilt.mjs';

function playlist(segs: number[], extra = '') {
	return ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MAP:URI="init.mp4"', ...segs.flatMap((s, i) => [`#EXTINF:${s},`, `seg_${String(i + 1).padStart(5, '0')}.m4s`]), extra, '#EXT-X-ENDLIST'].filter(Boolean).join('\n');
}

const SOURCE = { durationSeconds: 30, hasAudio: true };
const LADDER = ladderFor({ width: 1280, height: 720 });

function rung(r: { name: string; width: number; height: number }, over: Record<string, unknown> = {}) {
	const pl = parseMediaPlaylist(playlist([6, 6, 6, 6, 6]));
	const sizes: Record<string, number> = { 'init.mp4': 800 };
	for (let i = 1; i <= 5; i++) sizes[`seg_0000${i}.m4s`] = 200_000;
	return {
		name: r.name,
		playlist: pl,
		sizes,
		probe: { video: { codec: 'h264', width: r.width, height: r.height, pixFmt: 'yuv420p', keyframeSeconds: [0, 2, 4, 6] }, audio: { codec: 'aac', channels: 2 } },
		...over,
	};
}
const good = () => LADDER.map((r: any) => rung(r));

describe('parseMediaPlaylist', () => {
	it('reads an fMP4 VOD playlist', () => {
		const p = parseMediaPlaylist(playlist([6, 6, 3.2])) as any;
		assert.equal(p.ok, true);
		assert.equal(p.init, 'init.mp4');
		assert.deepEqual(p.segments.map((s: any) => s.seconds), [6, 6, 3.2]);
	});
	it('refuses live, encrypted, paths and missing init', () => {
		assert.equal((parseMediaPlaylist(playlist([6]).replace('#EXT-X-ENDLIST', '')) as any).reason, 'playlist_not_vod');
		assert.equal((parseMediaPlaylist(playlist([6], '#EXT-X-KEY:METHOD=AES-128,URI="k"')) as any).reason, 'playlist_features');
		assert.equal((parseMediaPlaylist(playlist([6]).replace('seg_00001.m4s', '../x.m4s')) as any).reason, 'playlist_names');
		assert.equal((parseMediaPlaylist(playlist([6]).replace('#EXT-X-MAP:URI="init.mp4"\n', '')) as any).reason, 'playlist_names');
	});
	it('refuses any tag outside the allowlist (nothing unknown is ever passed on)', () => {
		for (const tag of ['#EXT-X-DISCONTINUITY', '#EXT-X-BYTERANGE:100@0', '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z', '#EXT-X-DATERANGE:ID="a"', '#EXT-X-SESSION-DATA:DATA-ID="x"', '#EXT-X-START:TIME-OFFSET=5', '#EXT-X-CUSTOM']) {
			assert.equal((parseMediaPlaylist(playlist([6], tag)) as any).reason, 'playlist_features', tag);
		}
	});
	it('refuses a playlist that is not VOD, has trailing content or a dangling EXTINF', () => {
		assert.equal((parseMediaPlaylist(playlist([6]).replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:EVENT')) as any).reason, 'playlist_not_vod');
		assert.equal((parseMediaPlaylist(`${playlist([6])}\nseg_00009.m4s`) as any).reason, 'playlist_not_vod');
		assert.equal((parseMediaPlaylist(playlist([6]).replace('#EXTINF:6,', '#EXTINF:6,\n#EXTINF:6,')) as any).reason, 'playlist_extinf');
		assert.equal((parseMediaPlaylist(playlist([6]).replace('#EXTINF:6,', '#EXTINF:6,title')) as any).reason, 'playlist_extinf');
	});
});

describe('parseMediaPlaylist (single-file byte ranges)', () => {
	const single = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP:URI="stream.mp4",BYTERANGE="826@0"', '#EXTINF:6.000000,', '#EXT-X-BYTERANGE:280403@826', 'stream.mp4', '#EXTINF:2.000000,', '#EXT-X-BYTERANGE:101645', 'stream.mp4', '#EXT-X-ENDLIST', ''].join('\n');
	it('reads our own single-file rendition when asked to', () => {
		const pl = parseMediaPlaylist(single, { byteRange: true });
		assert.ok(pl.ok, JSON.stringify(pl));
		assert.equal(pl.init, 'stream.mp4');
		assert.deepEqual(pl.initRange, { offset: 0, length: 826 });
		// A range without @offset starts where the previous one of the file ended
		assert.deepEqual(pl.segments, [{ file: 'stream.mp4', seconds: 6, range: { offset: 826, length: 280403 } }, { file: 'stream.mp4', seconds: 2, range: { offset: 281229, length: 101645 } }]);
	});
	it('takes byte ranges only when asked to (a creator\'s upload is then checked by byteRangeProblem)', () => {
		assert.deepEqual(parseMediaPlaylist(single), { ok: false, reason: 'playlist_features' });
	});
	it('refuses a range twice over the same bytes or without its segment', () => {
		assert.equal((parseMediaPlaylist(single.replace('#EXT-X-BYTERANGE:101645\n', '#EXT-X-BYTERANGE:280403@826\n'), { byteRange: true }) as { reason: string }).reason, 'playlist_duplicates');
		assert.equal((parseMediaPlaylist(single.replace('#EXT-X-BYTERANGE:101645\nstream.mp4\n', '#EXT-X-BYTERANGE:101645\n'), { byteRange: true }) as { reason: string }).reason, 'playlist_extinf');
	});
});

describe('offeredRungs (an encoder on an older ladder)', () => {
	const names = ['360p', '720p', '1080p'];
	it('leaves out 480p and keeps the rungs this ladder has', () => {
		assert.deepEqual(offeredRungs(['360p', '480p', '720p', '1080p'], names), ['360p', '720p', '1080p']);
		assert.deepEqual(offeredRungs(['360p', '720p'], names), ['360p', '720p']);
	});
	it('refuses any other rung, and 480p when it is all there is beside an unknown one', () => {
		assert.equal(offeredRungs(['360p', '2160p'], names), null);
		assert.equal(offeredRungs('360p', names), null);
		assert.deepEqual(offeredRungs(['480p'], ['360p', '480p']), ['480p']);
	});
});

describe('mediaPlaylist', () => {
	it('publishes our own playlist built from the parsed upload, which parses back the same', () => {
		const parsed = parseMediaPlaylist(playlist([6, 6, 3.25])) as any;
		const text = mediaPlaylist(parsed);
		assert.equal(text, ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP:URI="init.mp4"', '#EXTINF:6.000000,', 'seg_00001.m4s', '#EXTINF:6.000000,', 'seg_00002.m4s', '#EXTINF:3.250000,', 'seg_00003.m4s', '#EXT-X-ENDLIST', ''].join('\n'));
		const again = parseMediaPlaylist(text) as any;
		assert.deepEqual(again.segments, parsed.segments);
		assert.equal(again.init, 'init.mp4');
	});
});

describe('content match (renditions must be the source, not just well formed)', () => {
	const frame = (fill: (i: number) => number) => Uint8Array.from({ length: 576 }, (_, i) => fill(i));
	const pcm = (f: (i: number) => number, n: number) => {
		const b = Buffer.alloc(n * 2);
		for (let i = 0; i < n; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f(i) * 32767))), i * 2);
		return b;
	};
	it('compares one random instant in every stretch of the video', () => {
		const low = matchTimes(120, 12, () => 0);
		const high = matchTimes(120, 12, () => 0.999999);
		assert.equal(low.length, 12);
		for (let i = 0; i < 12; i++) {
			// Inside stretch i (10 s each), never on its edges
			assert.ok(low[i] > i * 10 && high[i] < (i + 1) * 10, `stretch ${i}: ${low[i]}..${high[i]}`);
			assert.ok(high[i] - low[i] > 8, 'the instant can fall anywhere in the stretch');
		}
		assert.ok(high[11] <= 120 - 0.5, 'never in the last half second');
		assert.equal(matchTimes(120).length, 24);
		assert.notDeepEqual(matchTimes(120), matchTimes(120), 'a new set every time');
		assert.deepEqual(matchTimes(0), []);
	});
	it('a re-encode is close, a different picture is far', () => {
		const a = frame((i) => (i * 7) % 256);
		assert.ok(frameDistance(a, frame((i) => Math.min(255, ((i * 7) % 256) + 3))) <= 3);
		assert.ok(frameDistance(a, frame((i) => 255 - ((i * 7) % 256))) > 60);
		assert.equal(frameDistance(a, new Uint8Array(10)), 255);
	});
	it('loudness envelopes follow the speech, and correlation tells a re-encode from other audio', () => {
		const speech = (i: number) => Math.sin(i / 3) * (Math.floor(i / 400) % 3 === 0 ? 0.6 : 0.05);
		const other = (i: number) => Math.sin(i / 3) * (Math.floor(i / 400) % 3 === 1 ? 0.6 : 0.05);
		const src = envelope(pcm(speech, 40_000));
		assert.equal(src.length, 200);
		assert.ok((correlation(src, envelope(pcm((i) => speech(i) * 0.9, 40_000))) ?? 0) > 0.99);
		assert.ok((correlation(src, envelope(pcm(other, 40_000))) ?? 1) < 0.8);
		assert.equal(correlation([1, 1, 1], [2, 2, 2]), null);
	});
	it('passes matching content and refuses swapped pictures or audio', () => {
		const env = Array.from({ length: 100 }, (_, i) => (i % 10) / 10);
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(4), sourceEnvelope: env, renditionEnvelope: env.map((v) => v * 0.95) }), { ok: true });
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(40) }), { ok: false, reason: 'content_mismatch' });
		// One scene swapped between two samples still shows as one far frame
		assert.deepEqual(contentMatches({ frameDistances: [...Array(11).fill(3), 90] }), { ok: false, reason: 'content_mismatch' });
		assert.deepEqual(contentMatches({ frameDistances: [] }), { ok: false, reason: 'content_mismatch' });
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(3), sourceEnvelope: env, renditionEnvelope: [...env].reverse() }), { ok: false, reason: 'audio_mismatch' });
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(3), sourceEnvelope: env, renditionEnvelope: env.slice(0, 40) }), { ok: false, reason: 'audio_mismatch' });
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(3), sourceEnvelope: Array(50).fill(0), renditionEnvelope: Array(50).fill(0.3) }), { ok: false, reason: 'audio_mismatch' });
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(3), sourceEnvelope: Array(50).fill(0), renditionEnvelope: Array(50).fill(0) }), { ok: true });
	});
	it('steady sound is judged by level, not by the noise in its shape', () => {
		// A tone re-encoded: flat envelopes whose tiny wobble does not correlate
		const tone = Array.from({ length: 200 }, (_, i) => 0.35 + ((i * 7919) % 13) / 2000);
		const reencoded = Array.from({ length: 200 }, (_, i) => 0.35 + ((i * 104729) % 11) / 2000);
		assert.ok((correlation(tone, reencoded) ?? 1) < 0.8, 'shape alone would refuse it');
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(2), sourceEnvelope: tone, renditionEnvelope: reencoded }), { ok: true });
		// Same steady source, but the rendition carries speech or a much louder track
		const speechy = Array.from({ length: 200 }, (_, i) => (Math.floor(i / 5) % 2 ? 0.6 : 0.05));
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(2), sourceEnvelope: tone, renditionEnvelope: speechy }), { ok: false, reason: 'audio_mismatch' });
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(2), sourceEnvelope: tone, renditionEnvelope: tone.map((v) => v * 2) }), { ok: false, reason: 'audio_mismatch' });
	});
	it('tolerates a few windows of encoder delay', () => {
		const speech = Array.from({ length: 200 }, (_, i) => (Math.floor(i / 7) % 3 === 0 ? 0.5 : 0.05) + (i % 5) / 100);
		const delayed = [0.05, 0.05, ...speech.slice(0, -2)];
		assert.ok((bestCorrelation(speech, delayed) ?? 0) > 0.99);
		assert.deepEqual(contentMatches({ frameDistances: Array(12).fill(2), sourceEnvelope: speech, renditionEnvelope: delayed }), { ok: true });
	});
});

describe('verifyRenditions', () => {
	it('accepts renditions that match the ladder for this source', () => {
		assert.deepEqual(verifyRenditions({ ladder: LADDER, source: SOURCE, rungs: good() }), { ok: true });
	});
	it('refuses a missing or extra rung', () => {
		assert.equal((verifyRenditions({ ladder: LADDER, source: SOURCE, rungs: good().slice(1) }) as any).reason, 'rungs_mismatch');
		const extra = [...good(), rung({ name: '1080p', width: 1920, height: 1080 })];
		assert.equal((verifyRenditions({ ladder: LADDER, source: SOURCE, rungs: extra }) as any).reason, 'rungs_mismatch');
	});
	const cases: Array<[string, (r: any) => void]> = [
		['size', (r) => (r.probe.video.width = 1278)],
		['video_codec', (r) => (r.probe.video.codec = 'hevc')],
		['pixel_format', (r) => (r.probe.video.pixFmt = 'yuv444p')],
		['audio', (r) => (r.probe.audio = undefined)],
		['file_missing', (r) => delete r.sizes['seg_00003.m4s']],
		['segment_length', (r) => (r.playlist = parseMediaPlaylist(playlist([12, 12, 6])))],
		['duration', (r) => (r.playlist = parseMediaPlaylist(playlist([6, 6])))],
		['keyframes', (r) => (r.probe.video.keyframeSeconds = [0, 10])],
		['bitrate', (r) => (r.sizes['seg_00002.m4s'] = 20_000_000)],
		['no_video', (r) => (r.probe = null)],
	];
	for (const [reason, mutate] of cases) {
		it(`refuses ${reason}, naming the rung`, () => {
			const rungs = good();
			mutate(rungs[1]);
			assert.deepEqual(verifyRenditions({ ladder: LADDER, source: SOURCE, rungs }), { ok: false, reason, rung: rungs[1].name });
		});
	}
	it('audio is not required for a silent source, and an added sound track is refused', () => {
		const rungs = good().map((r: any) => ({ ...r, probe: { video: r.probe.video } }));
		assert.deepEqual(verifyRenditions({ ladder: LADDER, source: { durationSeconds: 30, hasAudio: false }, rungs }), { ok: true });
		assert.deepEqual(verifyRenditions({ ladder: LADDER, source: { durationSeconds: 30, hasAudio: false }, rungs: good() }), { ok: false, reason: 'audio', rung: good()[0].name });
	});
});

describe('helpers', () => {
	it('writes codec strings and our own master playlist, lowest rung first', () => {
		assert.equal(avcCodec('High', 40), 'avc1.640028');
		assert.equal(avcCodec('Main', 31), 'avc1.4d001f');
		assert.equal(avcCodec('Constrained Baseline', 30), 'avc1.42e01e');
		const m = masterPlaylist([
			{ name: '720p', width: 1280, height: 720, bandwidth: 2_000_000, codecs: 'avc1.64001f,mp4a.40.2' },
			{ name: '360p', width: 640, height: 360, bandwidth: 600_000, codecs: 'avc1.4d001e,mp4a.40.2' },
		]);
		assert.ok(m.startsWith('#EXTM3U\n'));
		assert.ok(m.indexOf('360p/index.m3u8') < m.indexOf('720p/index.m3u8'));
		assert.match(m, /BANDWIDTH=600000,RESOLUTION=640x360,CODECS="avc1.4d001e,mp4a.40.2"/);
	});
	it('only <rung>/<file> paths of known rungs may be fetched', () => {
		assert.equal(stagedPathAllowed('720p/seg_00001.m4s', ['720p']), true);
		assert.equal(stagedPathAllowed('720p/../x', ['720p']), false);
		assert.equal(stagedPathAllowed('1080p/init.mp4', ['720p']), false);
		assert.equal(stagedPathAllowed('master.m3u8', ['720p']), false);
	});
});

/** A single-file rendition's playlist: init at 0, then segments of `bytes` each, back to back. */
function singlePlaylist(secs: number[], bytes: number[], init = 800) {
	const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS', `#EXT-X-MAP:URI="stream.mp4",BYTERANGE="${init}@0"`];
	let at = init;
	secs.forEach((s, i) => {
		lines.push(`#EXTINF:${s.toFixed(6)},`, `#EXT-X-BYTERANGE:${bytes[i]}@${at}`, 'stream.mp4');
		at += bytes[i]!;
	});
	lines.push('#EXT-X-ENDLIST');
	return { text: lines.join('\n'), size: at };
}

function singleRendition(name: string, probe: any, perSegment = 200_000) {
	const { text, size } = singlePlaylist([6, 6, 6, 6, 6], Array(5).fill(perSegment));
	return { name, playlist: parseMediaPlaylist(text, { byteRange: true }), sizes: { 'stream.mp4': size } as Record<string, number>, probe };
}
const withPlaylist = ({ text, size }: { text: string; size: number }) => ({ playlist: parseMediaPlaylist(text, { byteRange: true }), sizes: { 'stream.mp4': size } });
const videoOnly = (r: { name: string; width: number; height: number }) => singleRendition(r.name, { video: { codec: 'h264', width: r.width, height: r.height, pixFmt: 'yuv420p', keyframeSeconds: [0, 2, 4, 6] } });
const sharedAudio = () => singleRendition('audio', { audio: { codec: 'aac', channels: 2 } }, 96_000);

describe('byteRangeProblem (single-file renditions tile their file exactly)', () => {
	const parse = (text: string) => parseMediaPlaylist(text, { byteRange: true }) as any;
	it('accepts what -hls_flags single_file writes: init at 0, segments back to back to the last byte', () => {
		const { text, size } = singlePlaylist([6, 6, 2], [1000, 1200, 300]);
		assert.equal(byteRangeProblem(parse(text), { 'stream.mp4': size }), null);
		assert.deepEqual(renditionFiles(parse(text)), ['stream.mp4']);
		assert.deepEqual(segmentBytes(parse(text), { 'stream.mp4': size }), [1000, 1200, 300]);
	});
	it('refuses a gap, an overlap, trailing bytes, a short file and an init not at 0', () => {
		const { text, size } = singlePlaylist([6, 6, 2], [1000, 1200, 300]);
		assert.equal(byteRangeProblem(parse(text), { 'stream.mp4': size + 1 }), 'byte_ranges', 'bytes after the last segment');
		assert.equal(byteRangeProblem(parse(text), { 'stream.mp4': size - 1 }), 'byte_ranges', 'a range past the end');
		assert.equal(byteRangeProblem(parse(text.replace('@1800', '@1801')), { 'stream.mp4': size }), 'byte_ranges', 'a gap');
		assert.equal(byteRangeProblem(parse(text.replace('@1800', '@1700')), { 'stream.mp4': size }), 'byte_ranges', 'an overlap');
		assert.equal(byteRangeProblem(parse(text.replace('BYTERANGE="800@0"', 'BYTERANGE="800@10"')), { 'stream.mp4': size }), 'byte_ranges');
	});
	it('refuses mixed layouts: ranges into another file, or ranges without an init range', () => {
		const { text, size } = singlePlaylist([6, 2], [1000, 300]);
		const other = parse(text.replace(/stream\.mp4$/m, 'other.mp4'));
		assert.equal(other.ok ? byteRangeProblem(other, { 'stream.mp4': size, 'other.mp4': 300 }) : 'byte_ranges', 'byte_ranges');
		const noInitRange = parse(text.replace(',BYTERANGE="800@0"', '').replace('#EXT-X-MAP:URI="stream.mp4"', '#EXT-X-MAP:URI="init.mp4"'));
		assert.equal(byteRangeProblem(noInitRange, { 'init.mp4': 800, 'stream.mp4': size }), 'byte_ranges');
		// A playlist of segment files has no ranges at all, and that is fine
		assert.equal(byteRangeProblem(parseMediaPlaylist(playlist([6, 6])) as any, {}), null);
	});
	it('takes a file past 4 GiB and 5 GiB (it goes to R2 in parts), with offsets past 32 bits', () => {
		const GiB = 1024 ** 3;
		const { text, size } = singlePlaylist([6, 6, 6], [2 * GiB, 2 * GiB, GiB + 12_345]);
		const pl = parse(text);
		assert.ok(size > 5 * GiB);
		assert.equal(pl.segments[2]!.range!.offset, 800 + 4 * GiB, 'an offset past 2^32, read exactly');
		assert.equal(byteRangeProblem(pl, { 'stream.mp4': size }), null);
		assert.equal(byteRangeProblem(pl, { 'stream.mp4': size + 1 }), 'byte_ranges');
	});
	it('refuses a file above the pre-encoded bound (PREBUILT_LIMITS.maxSingleFileBytes)', () => {
		const { text } = singlePlaylist([6], [1000]);
		assert.equal(byteRangeProblem(parse(text), { 'stream.mp4': STREAM_FILE_MAX_BYTES + 1 }), 'file_too_large');
	});
});

describe('fileNamesProblem (only the names our encoders write)', () => {
	const files = (init: string, segs: string[]) => ({ init, segments: segs.map((file) => ({ file, seconds: 6 })) });
	it('takes init(_n).mp4 + seg_nnnnn.m4s, or stream.mp4 throughout when ranged', () => {
		assert.equal(fileNamesProblem(files('init.mp4', ['seg_00001.m4s', 'seg_00002.m4s']) as any), null);
		assert.equal(fileNamesProblem(files('init_0.mp4', ['seg_00000.m4s']) as any), null);
		assert.equal(fileNamesProblem({ ...files('stream.mp4', ['stream.mp4', 'stream.mp4']), initRange: { offset: 0, length: 800 } } as any), null);
	});
	it('refuses any other name', () => {
		for (const [init, seg] of [['init.mp4', 'a.m4s'], ['init.mp4', '.seg_00001.m4s'], ['init.mp4', 'seg_1.m4s'], ['init.mp4', 'seg_00001.mp4'], ['header.mp4', 'seg_00001.m4s'], ['init_1234.mp4', 'seg_00001.m4s'], ['stream.mp4', 'seg_00001.m4s']]) {
			assert.equal(fileNamesProblem(files(init!, [seg!]) as any), 'playlist', `${init} ${seg}`);
		}
		assert.equal(fileNamesProblem({ ...files('other.mp4', ['other.mp4']), initRange: { offset: 0, length: 800 } } as any), 'playlist');
	});
	it('verifyRenditions refuses a rung with another segment name', () => {
		const rungs = good();
		rungs[0] = rung(LADDER[0], { playlist: parseMediaPlaylist(playlist([6, 6, 6, 6, 6]).replace('seg_00003.m4s', 'part3.m4s')), sizes: { ...rungs[0]!.sizes, 'part3.m4s': 200_000 } });
		assert.deepEqual(verifyRenditions({ ladder: LADDER, source: SOURCE, rungs }), { ok: false, reason: 'playlist', rung: LADDER[0].name });
	});
});

describe('verifyRenditions (single-file, shared audio)', () => {
	const shared = () => ({ ladder: LADDER, source: SOURCE, rungs: LADDER.map((r: any) => videoOnly(r)), audio: sharedAudio() });
	it('accepts video-only single-file rungs with one shared audio rendition', () => {
		assert.deepEqual(verifyRenditions(shared()), { ok: true });
	});
	it('takes segment-file rungs beside the shared audio too (a video too long for single files)', () => {
		const o = shared();
		o.rungs = good().map((r: any) => ({ ...r, probe: { video: r.probe.video } })) as never;
		assert.deepEqual(verifyRenditions(o), { ok: true });
	});
	it('refuses a rung that still carries audio, or a muxed rung missing beside no audio rendition', () => {
		const o = shared();
		o.rungs[0]!.probe = { ...o.rungs[0]!.probe, audio: { codec: 'aac', channels: 2 } };
		assert.deepEqual(verifyRenditions(o), { ok: false, reason: 'audio', rung: LADDER[0].name });
		// Video-only rungs without the audio rendition: the source's sound would be lost
		assert.deepEqual(verifyRenditions({ ...shared(), audio: null }), { ok: false, reason: 'audio', rung: LADDER[0].name });
	});
	it('a video-only rung gets the video budget alone (no audio share in it)', () => {
		const o = shared();
		const top = LADDER[LADDER.length - 1];
		// Between maxrate × 1.5 and (maxrate + audio) × 1.5
		const bytes = Math.round(((top.maxrate * 1.5 + top.audio * 0.75) * 6) / 8);
		o.rungs[o.rungs.length - 1] = singleRendition(top.name, o.rungs[o.rungs.length - 1]!.probe, bytes);
		assert.deepEqual(verifyRenditions(o), { ok: false, reason: 'bitrate', rung: top.name });
	});
	const audioCases: Array<[string, (a: any) => void]> = [
		['audio', (a) => (a.probe = { audio: { codec: 'mp3', channels: 2 } })],
		['audio', (a) => (a.probe = { audio: { codec: 'aac', channels: 6 } })],
		['audio', (a) => (a.probe = { video: { codec: 'h264', width: 2, height: 2, pixFmt: 'yuv420p' }, audio: { codec: 'aac', channels: 2 } })],
		['audio', (a) => (a.probe = null)],
		['duration', (a) => Object.assign(a, withPlaylist(singlePlaylist([6, 6], [1000, 1000])))],
		['bitrate', (a) => Object.assign(a, singleRendition('audio', a.probe, 200_000))],
		['byte_ranges', (a) => (a.sizes['stream.mp4'] += 7)],
		['file_missing', (a) => delete a.sizes['stream.mp4']],
		['segment_length', (a) => Object.assign(a, withPlaylist(singlePlaylist([10, 10, 10], [1000, 1000, 1000])))],
	];
	for (const [reason, mutate] of audioCases) {
		it(`refuses the audio rendition: ${reason}`, () => {
			const o = shared();
			mutate(o.audio);
			assert.deepEqual(verifyRenditions(o), { ok: false, reason, rung: 'audio' });
		});
	}
	it('a tiny last audio segment is judged over at least a second, and the average is held to the budget too', () => {
		// FFmpeg's last audio segment can be a few frames: a few KB over 0.1 s looks like a huge peak
		const tail = shared();
		Object.assign(tail.audio, withPlaylist(singlePlaylist([6, 6, 6, 6, 5.9, 0.1], [96_000, 96_000, 96_000, 96_000, 94_000, 3_000])));
		assert.deepEqual(verifyRenditions(tail), { ok: true });
		// Short segments that are each under the peak once floored to a second, but far over it on average
		const dense = shared();
		Object.assign(dense.audio, withPlaylist(singlePlaylist(Array(60).fill(0.5), Array(60).fill(15_000))));
		assert.deepEqual(verifyRenditions(dense), { ok: false, reason: 'bitrate', rung: 'audio' });
	});
	it('a silent source takes no audio rendition', () => {
		const o = { ...shared(), source: { durationSeconds: 30, hasAudio: false } };
		assert.deepEqual(verifyRenditions(o), { ok: false, reason: 'audio', rung: 'audio' });
		assert.deepEqual(verifyRenditions({ ...o, audio: null }), { ok: true });
	});
	it('refuses a rung whose byte ranges do not tile its file, or one above one PUT', () => {
		const o = shared();
		o.rungs[1]!.sizes['stream.mp4'] += 1;
		assert.deepEqual(verifyRenditions(o), { ok: false, reason: 'byte_ranges', rung: LADDER[1].name });
		const big = shared();
		big.rungs[0]!.sizes['stream.mp4'] = STREAM_FILE_MAX_BYTES + 1;
		assert.deepEqual(verifyRenditions(big), { ok: false, reason: 'file_too_large', rung: LADDER[0].name });
	});
});

describe('publishing a shared-audio upload', () => {
	it('writes byte ranges into our own media playlist, which parses back the same', () => {
		const { text, size } = singlePlaylist([6, 6, 2.5], [1000, 1200, 300]);
		const parsed = parseMediaPlaylist(text, { byteRange: true }) as any;
		const ours = mediaPlaylist(parsed);
		assert.match(ours, /#EXT-X-MAP:URI="stream.mp4",BYTERANGE="800@0"\n#EXTINF:6.000000,\n#EXT-X-BYTERANGE:1000@800\nstream.mp4\n/);
		const again = parseMediaPlaylist(ours, { byteRange: true }) as any;
		assert.deepEqual(again.segments, parsed.segments);
		assert.deepEqual(again.initRange, parsed.initRange);
		assert.equal(byteRangeProblem(again, { 'stream.mp4': size }), null);
	});
	it('writes the master through publishedMaster: rungs lowest first, in the audio group, audio added to BANDWIDTH', () => {
		const m = sharedAudioMaster(
			[
				{ name: '720p', width: 1280, height: 720, bandwidth: 2_000_000, average: 1_500_000, codecs: 'avc1.64001f' },
				{ name: '360p', width: 640, height: 360, bandwidth: 600_000, average: 400_000, codecs: 'avc1.4d001e' },
			],
			{ bandwidth: 130_000, average: 128_000 },
		);
		assert.ok(hasSharedAudio(m), m);
		assert.deepEqual(masterVariants(m).map((v: any) => v.rung), ['360p', '720p']);
		assert.match(m, /#EXT-X-STREAM-INF:BANDWIDTH=730000,AVERAGE-BANDWIDTH=528000,RESOLUTION=640x360,CODECS="avc1.4d001e,mp4a.40.2",AUDIO="aud"\n360p\/index.m3u8/);
		assert.doesNotMatch(m, /^audio\/index\.m3u8$/m);
	});
	it('measures peak and average from the byte ranges', () => {
		const { text, size } = singlePlaylist([6, 2], [600_000, 100_000]);
		const r = renditionBitrates(parseMediaPlaylist(text, { byteRange: true }) as any, { 'stream.mp4': size });
		assert.equal(r.peak, 800_000);
		assert.equal(r.average, 700_000);
	});
	it('offeredRungs leaves the audio rendition out of the rungs', () => {
		assert.deepEqual(offeredRungs(['360p', '720p', 'audio'], ['360p', '720p']), ['360p', '720p']);
		assert.deepEqual(offeredRungs(['360p', '480p', 'audio'], ['360p']), ['360p']);
	});
	it('audioMatches is the loudness check contentMatches uses', () => {
		const env = Array.from({ length: 100 }, (_, i) => (i % 10) / 10);
		assert.equal(audioMatches(env, env.map((v) => v * 0.95)), true);
		assert.equal(audioMatches(env, [...env].reverse()), false);
		assert.equal(audioMatches(env, null), false);
	});
	it('the audio rendition may be fetched from staging beside the rungs', () => {
		assert.equal(stagedPathAllowed('audio/stream.mp4', ['720p', 'audio']), true);
		assert.equal(stagedPathAllowed('audio/stream.mp4', ['720p']), false);
	});
});

describe('prebuiltError (#2557)', () => {
	const names = ['360p', '720p', 'audio'];
	it('names the staged file being read and its rendition', () => {
		const error = Object.assign(new Error('staged 720p/stream.mp4 HTTP 503'), { prebuiltFile: '720p/stream.mp4' });
		assert.deepEqual(prebuiltError(error, 'verify', names), { used: false, reason: 'error', detail: 'staged 720p/stream.mp4 HTTP 503', at: '720p/stream.mp4', rung: '720p' });
	});
	it('falls back to the step, with the rung when the step names one', () => {
		assert.deepEqual(prebuiltError(new Error('ffprobe died'), 'audio: probe', names), { used: false, reason: 'error', detail: 'ffprobe died', at: 'audio: probe', rung: 'audio' });
		assert.deepEqual(prebuiltError('ENOSPC', 'compare', names), { used: false, reason: 'error', detail: 'ENOSPC', at: 'compare' });
		assert.deepEqual(prebuiltError(new Error('x'), '', names), { used: false, reason: 'error', detail: 'x' });
	});
	it('keeps the message and the place short', () => {
		const r = prebuiltError(new Error('m'.repeat(500)), 's'.repeat(500), names);
		assert.equal(r.detail.length, 200);
		assert.equal(r.at?.length, 120);
	});
});

describe('pre-encode check steps (#2559)', () => {
	it('every step the container writes in `at` is a PREBUILT_STEPS name the admin can translate', async () => {
		const { readFileSync } = await import('node:fs');
		const { PREBUILT_STEPS } = await import('@al-ummah/shared-types');
		const source = readFileSync(new URL('../container/server.mjs', import.meta.url), 'utf8');
		const written = [...source.matchAll(/\bstep = [`']([^`']+)[`']/g)].map((m) => m[1]!);
		assert.ok(written.length >= 5, written.join(', '));
		for (const value of written) {
			// A staged file is named by its path; a step stands alone or after a rung ("${name}: decode")
			if (/\/[\w.]+$/.test(value)) continue;
			const step = value.replace(/^\$\{[^}]+\}: /, '');
			assert.ok((PREBUILT_STEPS as readonly string[]).includes(step), `'${value}' is not in PREBUILT_STEPS`);
		}
	});
});
