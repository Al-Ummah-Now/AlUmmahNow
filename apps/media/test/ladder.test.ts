import { describe, it } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { bandwidthOf, displaySize, ffmpegArgs, hasSharedAudio, ladderFor, MP4_FILE, mp4Args, mp4Rung, isNoFrameFailure, playlistFiles, posterTime, progressSeconds, publishedMaster, RUNGS, segmentCount, SINGLE_FILE_MAX_BYTES, singleFileFits, stillWithFallbacks, stillsArgs } from '../container/ladder.mjs';

describe('ladderFor', () => {
	it('gives a 1080p landscape source all three rungs at 16:9', () => {
		const rungs = ladderFor({ width: 1920, height: 1080 });
		assert.deepEqual(rungs.map((r: { name: string }) => r.name), ['360p', '720p', '1080p']);
		assert.deepEqual(rungs.map((r: { width: number; height: number }) => [r.width, r.height]), [[640, 360], [1280, 720], [1920, 1080]]);
	});
	it('has no 480p rung any more', () => {
		assert.deepEqual(RUNGS.map((r: { name: string }) => r.name), ['360p', '720p', '1080p']);
		assert.deepEqual(ladderFor({ width: 854, height: 480 }).map((r: { name: string }) => r.name), ['360p']);
	});
	it('never goes above the source', () => {
		assert.deepEqual(ladderFor({ width: 1280, height: 720 }).map((r: { name: string }) => r.name), ['360p', '720p']);
	});
	it('names portrait (Shorts) rungs by the short side', () => {
		const rungs = ladderFor({ width: 1080, height: 1920 });
		assert.deepEqual(rungs.map((r: { width: number; height: number }) => [r.width, r.height]), [[360, 640], [720, 1280], [1080, 1920]]);
	});
	it('tolerates a few pixels short of a rung', () => {
		assert.equal(ladderFor({ width: 1916, height: 1076 }).length, 3);
	});
	it('keeps one even-sized rung for a tiny source', () => {
		const [r, ...rest] = ladderFor({ width: 321, height: 241 });
		assert.equal(rest.length, 0);
		assert.equal(r.height % 2, 0);
		assert.equal(r.width % 2, 0);
		assert.ok(r.height <= 241);
	});
	it('rejects a source without a size', () => {
		assert.throws(() => ladderFor({ width: 0, height: 0 }));
	});
});

describe('displaySize', () => {
	it('swaps width and height for a 90° phone recording', () => {
		assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: -90 }), { width: 1080, height: 1920 });
		assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: 180 }), { width: 1920, height: 1080 });
	});
});

describe('ffmpegArgs', () => {
	const rungs = ladderFor({ width: 1280, height: 720 });
	it('maps one video stream per rung and one shared audio stream into single-file fMP4 HLS with a master playlist', () => {
		const args: string[] = ffmpegArgs({ input: '/w/src', out: '/w/out', rungs, hasAudio: true, fps: 25 });
		assert.equal(args.filter((a) => a === '-map').length, 3);
		assert.equal(args.filter((a) => a === 'aac').length, 1, 'the audio is encoded once');
		assert.equal(args[args.indexOf('-b:a:0') + 1], '128000');
		assert.ok(args.includes('fmp4'));
		assert.equal(args[args.indexOf('-hls_flags') + 1], 'single_file+independent_segments');
		assert.equal(args[args.indexOf('-hls_segment_filename') + 1], '/w/out/%v/stream.mp4');
		assert.ok(!args.includes('-hls_fmp4_init_filename'), 'the init sits at the start of stream.mp4');
		assert.equal(args[args.indexOf('-var_stream_map') + 1], 'a:0,agroup:aud,name:audio v:0,agroup:aud,name:360p v:1,agroup:aud,name:720p');
		assert.equal(args[args.indexOf('-master_pl_name') + 1], 'master.m3u8');
		assert.equal(args.at(-1), '/w/out/%v/index.m3u8');
		assert.ok(!args.includes('-r:v:0'), '25 fps is kept');
	});
	it('drops audio maps for a silent source and caps 60 fps at 30', () => {
		const args: string[] = ffmpegArgs({ input: 'i', out: 'o', rungs, hasAudio: false, fps: 59.94 });
		assert.equal(args.filter((a) => a === '-map').length, 2);
		assert.ok(!args.includes('aac'));
		assert.equal(args[args.indexOf('-var_stream_map') + 1], 'v:0,name:360p v:1,name:720p');
		assert.equal(args[args.indexOf('-r:v:0') + 1], '30');
	});
	it('falls back to init + segment files when asked (a video too long for one file per rendition)', () => {
		const args: string[] = ffmpegArgs({ input: '/w/src', out: '/w/out', rungs, hasAudio: true, singleFile: false });
		assert.equal(args[args.indexOf('-hls_flags') + 1], 'independent_segments');
		assert.equal(args[args.indexOf('-hls_fmp4_init_filename') + 1], 'init.mp4');
		assert.equal(args[args.indexOf('-hls_segment_filename') + 1], '/w/out/%v/seg_%05d.m4s');
		assert.equal(args[args.indexOf('-var_stream_map') + 1], 'a:0,agroup:aud,name:audio v:0,agroup:aud,name:360p v:1,agroup:aud,name:720p', 'the audio is still shared');
	});
	it('forces a keyframe every 2 s so 6 s segments cut cleanly', () => {
		const args: string[] = ffmpegArgs({ input: 'i', out: 'o', rungs, hasAudio: true });
		assert.equal(args[args.indexOf('-force_key_frames') + 1], 'expr:gte(t,n_forced*2)');
		assert.equal(args[args.indexOf('-hls_time') + 1], '6');
	});
});

describe('stills and progress', () => {
	it('takes the poster 10% in, at most 30 s', () => {
		assert.equal(posterTime(60), 6);
		assert.equal(posterTime(3600), 30);
		assert.equal(posterTime(0), 0);
	});
	it('starts the preview so 4 s fit in a short clip', () => {
		const s = stillsArgs({ input: 'i', out: 'o', durationSeconds: 5 });
		assert.equal(s.preview[s.preview.indexOf('-ss') + 1], '0.50');
		assert.equal(s.thumb.at(-1), 'o/thumb.jpg');
	});
	it('reads ffmpeg progress lines', () => {
		assert.equal(progressSeconds('out_time_us=12500000'), 12.5);
		assert.equal(progressSeconds('out_time_ms=2000000'), 2);
		assert.equal(progressSeconds('frame=10'), null);
	});
	it('computes bandwidth', () => {
		assert.equal(bandwidthOf(1_000_000, 8), 1_000_000);
		assert.equal(bandwidthOf(5, 0), 0);
	});
});

describe('singleFileFits (one R2 PUT holds at most 5 GiB)', () => {
	const full = ladderFor({ width: 1920, height: 1080 });
	it('keeps every rendition of a lecture in one file well below the limit', () => {
		assert.equal(singleFileFits(3600, full), true);
		assert.equal(singleFileFits(6000, full), true);
		assert.ok(SINGLE_FILE_MAX_BYTES < 5 * 1024 ** 3);
	});
	it('falls back for a video whose top rung could reach the limit, and for an unknown length', () => {
		// 1080p at 5 Mbit/s: (5e6 × (d + 2) / 8) × 1.05 > 4 GiB past about 1 h 49 min
		assert.equal(singleFileFits(6600, full), false);
		assert.equal(singleFileFits(6 * 3600, full), false);
		assert.equal(singleFileFits(0, full), false);
		assert.equal(singleFileFits(Number.NaN, full), false);
		assert.equal(singleFileFits(3600, []), false);
	});
	it('lets a smaller ladder stay single-file for longer', () => {
		const small = ladderFor({ width: 640, height: 360 });
		assert.equal(singleFileFits(6 * 3600, small), true);
		assert.equal(singleFileFits(3 * 3600, ladderFor({ width: 1280, height: 720 })), true);
		assert.equal(singleFileFits(4 * 3600, ladderFor({ width: 1280, height: 720 })), false);
	});
	it('bounds the bytes by the VBV limit with room to spare', () => {
		for (const d of [60, 3600, 6500]) {
			const bound = ((5_000_000 * (d + 2)) / 8) * 1.05;
			assert.equal(singleFileFits(d, full), bound <= SINGLE_FILE_MAX_BYTES, `${d} s`);
		}
	});
});

describe('progressive MP4 (D-SEO-11)', () => {
	it('copies the 360p rung of a new rendition, and an older rendition\'s 480p as before', () => {
		assert.equal(mp4Rung(ladderFor({ width: 1920, height: 1080 })).name, '360p');
		assert.equal(mp4Rung(ladderFor({ width: 1080, height: 1920 })).name, '360p');
		assert.equal(mp4Rung(ladderFor({ width: 640, height: 360 })).name, '360p');
		assert.equal(mp4Rung(ladderFor({ width: 321, height: 241 })).name, '360p');
		const legacy = ['360p', '480p', '720p', '1080p'].map((name) => ({ name, width: 0, height: 0 }));
		assert.equal(mp4Rung(legacy).name, '480p');
		assert.equal(mp4Rung([]), null);
	});
	it('remuxes with stream copy and faststart, never re-encoding', () => {
		const args = mp4Args({ out: '/tmp/out', rung: '480p' });
		assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2), ['-i', '/tmp/out/480p/index.m3u8']);
		assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-map') + 2), ['-map', '0']);
		assert.ok(args.includes('copy'));
		assert.ok(!args.includes('libx264'));
		assert.deepEqual(args.slice(-3), ['-movflags', '+faststart', `/tmp/out/${MP4_FILE}`]);
	});
	it('muxes the shared audio rendition in beside a video-only rung', () => {
		const args = mp4Args({ out: '/tmp/out', rung: '360p', audio: 'audio' });
		assert.deepEqual(args.filter((_a, i) => args[i - 1] === '-i'), ['/tmp/out/360p/index.m3u8', '/tmp/out/audio/index.m3u8']);
		assert.deepEqual(args.filter((_a, i) => args[i - 1] === '-map'), ['0:v:0', '1:a:0']);
		assert.ok(args.includes('copy'));
	});
});

/** FFmpeg 8's master for a shared audio group: the audio rendition is also listed as a variant. */
const FFMPEG_MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_aud",NAME="audio_0",DEFAULT=YES,CHANNELS="2",URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=113297,AVERAGE-BANDWIDTH=97322,CODECS="mp4a.40.2",AUDIO="group_aud"
audio/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=2810091,AVERAGE-BANDWIDTH=2684809,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="group_aud"
720p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=406579,AVERAGE-BANDWIDTH=378617,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="group_aud"
360p/index.m3u8
`;

describe('published master (shared audio)', () => {
	it('lists the rungs lowest first with the shared audio group and its bitrate, and never the audio-only variant', () => {
		const text = publishedMaster(FFMPEG_MASTER, { hasAudio: true });
		assert.equal(
			text,
			[
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-INDEPENDENT-SEGMENTS',
				'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="audio/index.m3u8"',
				// FFmpeg's video-only BANDWIDTH plus the audio rendition's (113297 peak, 97322 average)
				'#EXT-X-STREAM-INF:BANDWIDTH=519876,AVERAGE-BANDWIDTH=475939,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"',
				'360p/index.m3u8',
				'#EXT-X-STREAM-INF:BANDWIDTH=2923388,AVERAGE-BANDWIDTH=2782131,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"',
				'720p/index.m3u8',
				'',
			].join('\n'),
		);
		assert.equal(hasSharedAudio(text), true);
	});
	it('adds the target audio bitrate when FFmpeg listed no audio variant', () => {
		const noAudioVariant = FFMPEG_MASTER.replace(/#EXT-X-STREAM-INF:[^\n]*\naudio\/index\.m3u8\n/, '');
		assert.match(publishedMaster(noAudioVariant, { hasAudio: true }), /BANDWIDTH=534579,AVERAGE-BANDWIDTH=506617,RESOLUTION=640x360/);
	});
	it('writes a silent source\'s master without audio', () => {
		const silent = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=640x360,CODECS="avc1.64001e"\n360p/index.m3u8\n';
		const text = publishedMaster(silent, { hasAudio: false });
		assert.ok(!text.includes('EXT-X-MEDIA') && !text.includes('mp4a') && !text.includes('AUDIO='));
		assert.match(text, /BANDWIDTH=300000,/, 'nothing added without sound');
		assert.equal(hasSharedAudio(text), false);
	});
	it('tells an older muxed master from a shared-audio one', () => {
		const muxed = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"\n360p/index.m3u8\n';
		assert.equal(hasSharedAudio(muxed), false);
		assert.throws(() => publishedMaster('#EXTM3U\n', { hasAudio: true }));
	});
});

describe('playlistFiles', () => {
	it('lists an older rendition\'s init and segments', () => {
		assert.deepEqual(playlistFiles('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg_00001.m4s\n#EXTINF:2,\nseg_00002.m4s\n#EXT-X-ENDLIST\n'), ['init.mp4', 'seg_00001.m4s', 'seg_00002.m4s']);
	});
	it('lists the one file of a single-file (byte-range) rendition', () => {
		const pl = '#EXTM3U\n#EXT-X-MAP:URI="stream.mp4",BYTERANGE="826@0"\n#EXTINF:6.0,\n#EXT-X-BYTERANGE:280403@826\nstream.mp4\n#EXTINF:2.0,\n#EXT-X-BYTERANGE:101645@281229\nstream.mp4\n#EXT-X-ENDLIST\n';
		assert.deepEqual(playlistFiles(pl), ['stream.mp4']);
		assert.equal(segmentCount(pl), 2);
	});
	it('refuses a playlist with no media, or names outside the folder', () => {
		assert.equal(playlistFiles('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-ENDLIST\n'), null);
		assert.equal(playlistFiles('#EXTM3U\n#EXT-X-MAP:URI="stream.mp4",BYTERANGE="1@0"\n#EXTINF:6,\n#EXT-X-BYTERANGE:5@1\n../x.mp4\n'), null);
	});
});

describe('stills of a short MPEG-TS clip (#1946)', () => {
	const seekOf = (args: string[]) => args[args.indexOf('-ss') + 1];
	it('keeps the input seek first and falls back to an output seek, then the first frame', () => {
		const s = stillsArgs({ input: 'i', out: 'o', durationSeconds: 5 });
		assert.ok(s.thumb.indexOf('-ss') < s.thumb.indexOf('-i'));
		const [after, first] = s.thumbFallbacks;
		assert.ok(after.indexOf('-i') < after.indexOf('-ss'), 'the output seek comes after -i');
		assert.equal(seekOf(after), '0.50');
		assert.ok(!first.includes('-ss'));
		assert.deepEqual([after.at(-1), first.at(-1)], ['o/thumb.jpg', 'o/thumb.jpg']);
		assert.deepEqual([s.thumbSmallFallbacks[0].at(-1), s.thumbSmallFallbacks[1].at(-1)], ['o/thumb_640.jpg', 'o/thumb_640.jpg']);
	});

	const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
	it('makes both posters from a real 5 s MPEG-TS clip that starts at 1.4 s or later', { skip: !haveFfmpeg && 'ffmpeg is not installed' }, () => {
		const dir = mkdtempSync(join(tmpdir(), 'stills-'));
		try {
			const input = join(dir, 'clip.ts');
			const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-output_ts_offset', '1.4', '-f', 'mpegts', input]);
			assert.equal(made.status, 0, String(made.stderr));
			const probe = JSON.parse(String(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', input]).stdout));
			assert.ok(Number(probe.format.start_time) > 1, `the clip starts at ${probe.format.start_time}`);
			const s = stillsArgs({ input, out: dir, durationSeconds: Number(probe.format.duration) });
			// Every way that is left after the input seek produces a poster
			for (const [name, args, file] of [['after', s.thumbFallbacks[0], 'thumb.jpg'], ['first', s.thumbFallbacks[1], 'thumb.jpg'], ['small after', s.thumbSmallFallbacks[0], 'thumb_640.jpg']] as const) {
				rmSync(join(dir, file), { force: true });
				const r = spawnSync('ffmpeg', args);
				assert.equal(r.status, 0, `${name}: ${String(r.stderr).slice(-300)}`);
				assert.ok(statSync(join(dir, file)).size > 0, name);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('stillWithFallbacks (#1946)', () => {
	const noFrame = () => Object.assign(new Error('ffmpeg exited 234'), { exitCode: 234, stderrTail: ['[vf#0:0] No filtered frames for output stream, trying to initialize anyway.', 'Conversion failed!'] });
	const other = (message: string, extra: object = {}) => Object.assign(new Error(message), extra);
	const ways = [['seek-before'], ['seek-after'], ['first-frame']];
	/** A runner that answers each call from the list: an Error is thrown, anything else is a success */
	const runner = (answers: Array<Error | 'ok'>) => {
		const calls: Array<{ args: string[]; timeoutMs: number | undefined }> = [];
		const run = async (_cmd: string, args: string[], _onLine: unknown, timeoutMs?: number) => {
			calls.push({ args, timeoutMs });
			const answer = answers[calls.length - 1];
			if (answer instanceof Error) throw answer;
			return '';
		};
		const logs: string[] = [];
		return { calls, logs, ctx: { run, log: (m: string) => logs.push(m), timeoutMs: 60_000 } };
	};

	it('recognises only a seek that left no frame', () => {
		assert.equal(isNoFrameFailure(noFrame()), true);
		assert.equal(isNoFrameFailure(other('x', { exitCode: 234, stderrTail: ['Nothing was written into output file, because at least one of its streams received no packets.'] })), true);
		assert.equal(isNoFrameFailure(other('x', { exitCode: 1, stderrTail: ['No space left on device'] })), false);
		assert.equal(isNoFrameFailure(other('spawn ffmpeg ENOENT')), false);
		assert.equal(isNoFrameFailure(other('ffmpeg timed out after 60000 ms', { timedOut: true })), false);
	});
	it('recovers: a seek with no frame is followed by the next way, and stops at the first that works', async () => {
		const { calls, logs, ctx } = runner([noFrame(), 'ok']);
		await stillWithFallbacks(ctx, ways[0], [ways[1], ways[2]]);
		assert.deepEqual(calls.map((c) => c.args), [ways[0], ways[1]]);
		assert.equal(logs.length, 1);
	});
	it('runs once and passes the per-attempt timeout when the first seek works', async () => {
		const { calls, ctx } = runner(['ok']);
		await stillWithFallbacks(ctx, ways[0], [ways[1], ways[2]]);
		assert.deepEqual(calls.map((c) => c.timeoutMs), [60_000]);
	});
	it('throws any other error at once with its own message, and never retries it', async () => {
		for (const error of [other('ffmpeg exited 1', { exitCode: 1, stderrTail: ['No space left on device'] }), other('ffmpeg timed out after 60000 ms', { timedOut: true }), other('spawn ffmpeg ENOENT')]) {
			const { calls, ctx } = runner([error, 'ok']);
			await assert.rejects(() => stillWithFallbacks(ctx, ways[0], [ways[1], ways[2]]), (e: Error) => e === error);
			assert.equal(calls.length, 1);
		}
	});
	it('after a no-frame failure an unrelated error from the next way is thrown as it is', async () => {
		const disk = other('ffmpeg exited 1', { exitCode: 1, stderrTail: ['No space left on device'] });
		const { calls, ctx } = runner([noFrame(), disk, 'ok']);
		await assert.rejects(() => stillWithFallbacks(ctx, ways[0], [ways[1], ways[2]]), (e: Error) => e === disk);
		assert.equal(calls.length, 2);
	});
	it('when all three ways find no frame it throws the last error after exactly three attempts', async () => {
		const last = noFrame();
		const { calls, ctx } = runner([noFrame(), noFrame(), last]);
		await assert.rejects(() => stillWithFallbacks(ctx, ways[0], [ways[1], ways[2]]), (e: Error) => e === last);
		assert.equal(calls.length, 3);
	});

	const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
	it('recovers on a real 5 s MPEG-TS clip with a runner that reports ffmpeg failures the way the container does', { skip: !haveFfmpeg && 'ffmpeg is not installed' }, async () => {
		const dir = mkdtempSync(join(tmpdir(), 'stills-run-'));
		try {
			const input = join(dir, 'clip.ts');
			const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-output_ts_offset', '1.4', '-f', 'mpegts', input]);
			assert.equal(made.status, 0, String(made.stderr));
			// The container's run(): a non-zero exit rejects with exitCode and the last stderr lines
			const run = (cmd: string, args: string[]) =>
				new Promise<string>((resolve, reject) => {
					const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
					let tail = '';
					p.stderr.on('data', (d) => (tail = (tail + d.toString()).slice(-4000)));
					p.on('close', (code) => (code === 0 ? resolve('') : reject(Object.assign(new Error(`${cmd} exited ${code}`), { exitCode: code, stderrTail: tail.split('\n').filter((l) => l.trim()).slice(-20) }))));
				});
			const s = stillsArgs({ input, out: dir, durationSeconds: 5 });
			await stillWithFallbacks({ run, log: () => undefined, timeoutMs: 60_000 }, s.thumb, s.thumbFallbacks);
			await stillWithFallbacks({ run, log: () => undefined, timeoutMs: 60_000 }, s.thumbSmall, s.thumbSmallFallbacks);
			assert.ok(statSync(join(dir, 'thumb.jpg')).size > 0 && statSync(join(dir, 'thumb_640.jpg')).size > 0);
			// A file that is not media is not a "no frame" case: it fails at once, with ffmpeg's own error
			const bad = stillsArgs({ input: join(dir, 'missing.ts'), out: dir, durationSeconds: 5 });
			await assert.rejects(() => stillWithFallbacks({ run, log: () => undefined, timeoutMs: 60_000 }, bad.thumb, bad.thumbFallbacks), (e: { exitCode?: number }) => typeof e.exitCode === 'number');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the encode with real ffmpeg: single-file rungs and one shared audio rendition', () => {
	const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
	it('writes two objects per rendition, video-only rungs, one audio encode, and an MP4 with sound', { skip: !haveFfmpeg && 'ffmpeg is not installed' }, () => {
		const dir = mkdtempSync(join(tmpdir(), 'ladder-e2e-'));
		try {
			const src = join(dir, 'src.mp4');
			const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '14', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
			assert.equal(made.status, 0, String(made.stderr));
			const out = join(dir, 'out');
			const rungs = ladderFor({ width: 1280, height: 720 });
			for (const n of [...rungs.map((r: { name: string }) => r.name), 'audio']) mkdirSync(join(out, n), { recursive: true });
			const args: string[] = ffmpegArgs({ input: src, out, rungs, hasAudio: true, fps: 25, preset: 'ultrafast' });
			const enc = spawnSync('ffmpeg', args.filter((a, i) => !['-progress', '-stats_period'].includes(a) && !['-progress', '-stats_period'].includes(args[i - 1]!)));
			assert.equal(enc.status, 0, String(enc.stderr).slice(-800));
			writeFileSync(join(out, 'master.m3u8'), publishedMaster(readFileSync(join(out, 'master.m3u8'), 'utf8'), { hasAudio: true }));
			// Two objects per rendition, whatever the length: no segment files
			for (const n of ['360p', '720p', 'audio']) assert.deepEqual(readdirSync(join(out, n)).sort(), ['index.m3u8', 'stream.mp4'], n);
			const streams = (file: string) =>
				JSON.parse(String(spawnSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-print_format', 'json', '-show_streams', file]).stdout)).streams.map((s: { codec_type: string }) => s.codec_type);
			assert.deepEqual(streams(join(out, '360p', 'index.m3u8')), ['video'], 'a rung is video only');
			assert.deepEqual(streams(join(out, '720p', 'index.m3u8')), ['video']);
			assert.deepEqual(streams(join(out, 'audio', 'index.m3u8')), ['audio']);
			assert.equal(segmentCount(readFileSync(join(out, '720p', 'index.m3u8'), 'utf8')), 3);
			// The master a player reads: every rung with the audio group, and the audio rendition itself
			const master = readFileSync(join(out, 'master.m3u8'), 'utf8');
			assert.ok(hasSharedAudio(master));
			assert.equal(master.match(/#EXT-X-STREAM-INF:/g)?.length, 2);
			assert.ok(streams(join(out, 'master.m3u8')).includes('audio'));
			// The progressive MP4: the rung's video and the shared audio, stream copied
			const rung = mp4Rung(rungs)!.name;
			const mp4 = spawnSync('ffmpeg', mp4Args({ out, rung, audio: 'audio' }));
			assert.equal(mp4.status, 0, String(mp4.stderr).slice(-800));
			assert.deepEqual(streams(join(out, MP4_FILE)).sort(), ['audio', 'video']);
			const duration = Number(String(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(out, MP4_FILE)]).stdout));
			assert.ok(Math.abs(duration - 14) < 0.5, `MP4 lasts ${duration} s`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the encode with real ffmpeg: the segment-file fallback of a long video', () => {
	const haveFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
	it('writes init + segments per rendition, still shares the audio, and remuxes an MP4 with sound', { skip: !haveFfmpeg && 'ffmpeg is not installed' }, () => {
		const dir = mkdtempSync(join(tmpdir(), 'ladder-segments-'));
		try {
			const src = join(dir, 'src.mp4');
			const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '14', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
			assert.equal(made.status, 0, String(made.stderr));
			const out = join(dir, 'out');
			const rungs = ladderFor({ width: 640, height: 360 });
			for (const n of ['360p', 'audio']) mkdirSync(join(out, n), { recursive: true });
			const args: string[] = ffmpegArgs({ input: src, out, rungs, hasAudio: true, singleFile: false, preset: 'ultrafast' });
			const enc = spawnSync('ffmpeg', args.filter((a, i) => !['-progress', '-stats_period'].includes(a) && !['-progress', '-stats_period'].includes(args[i - 1]!)));
			assert.equal(enc.status, 0, String(enc.stderr).slice(-800));
			writeFileSync(join(out, 'master.m3u8'), publishedMaster(readFileSync(join(out, 'master.m3u8'), 'utf8'), { hasAudio: true }));
			// FFmpeg names each variant's init init_<n>.mp4 beside the playlist that points at it
			for (const n of ['360p', 'audio']) {
				const files = readdirSync(join(out, n)).sort();
				assert.equal(files.filter((f) => /^init(_\d+)?\.mp4$/.test(f)).length, 1, `${n}: ${files}`);
				assert.equal(files.filter((f) => /^seg_\d{5}\.m4s$/.test(f)).length, 3, `${n}: ${files}`);
				assert.ok(!files.includes('stream.mp4'), n);
				assert.deepEqual(playlistFiles(readFileSync(join(out, n, 'index.m3u8'), 'utf8'))!.sort(), files.filter((f) => f !== 'index.m3u8'));
			}
			assert.ok(hasSharedAudio(readFileSync(join(out, 'master.m3u8'), 'utf8')));
			const mp4 = spawnSync('ffmpeg', mp4Args({ out, rung: '360p', audio: 'audio' }));
			assert.equal(mp4.status, 0, String(mp4.stderr).slice(-800));
			const streams = JSON.parse(String(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', join(out, MP4_FILE)]).stdout)).streams.map((x: { codec_type: string }) => x.codec_type);
			assert.deepEqual(streams.sort(), ['audio', 'video']);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
