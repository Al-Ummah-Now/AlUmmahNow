/** The fully blurred version, made by the real container server with real FFmpeg from a finished rendition. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ffmpegArgs, ladderFor, masterVariants, publishedMaster } from '../container/ladder.mjs';
import { veilSize, veilSource } from '../container/veil.mjs';
import { runContainer } from './fixtures/run-container';

const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
const streams = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json', file], { encoding: 'utf8' })) as { streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]; format: { duration: string } };
/** One frame as grey numbers, after `filters` */
const grey = (file: string, filters = '') => execFileSync('ffmpeg', ['-v', 'error', ...(file.endsWith('.m3u8') ? ['-allowed_extensions', 'ALL'] : []), '-i', file, '-frames:v', '1', '-vf', `scale=426:240:flags=area,format=gray${filters}`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 });
/** How much of the picture is finer than 32 x 18 dots, where a face can be made out */
const detail = (file: string) => {
	const [all, coarse] = [grey(file), grey(file, ',scale=32:18:flags=area,scale=426:240:flags=bicubic')];
	return all.reduce((sum, v, i) => sum + Math.abs(v - coarse[i]!), 0) / all.length;
};

describe('the fully blurred version', () => {
	let dir = '';
	before(() => {
		dir = mkdtempSync(join(tmpdir(), 'veil-'));
		ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '9', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'wide.mp4')]);
		ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=24', '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', join(dir, 'tall-silent.mp4')]);
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	/** A finished rendition where rendition.internal finds it */
	function rendition(name: string, source: string, size: { width: number; height: number }, hasAudio: boolean) {
		const out = join(dir, `${name}-out`, 'priv/test/abcd');
		const rungs = ladderFor(size);
		for (const r of [...rungs.map((r) => r.name), ...(hasAudio ? ['audio'] : [])]) mkdirSync(join(out, r), { recursive: true });
		ffmpeg(ffmpegArgs({ input: join(dir, source), out, rungs, hasAudio, preset: 'ultrafast' }).slice(2).filter((a: string) => a !== '-y'));
		const master = join(out, 'master.m3u8');
		writeFileSync(master, publishedMaster(readFileSync(master, 'utf8'), { hasAudio }));
		ffmpeg(['-i', join(dir, source), '-frames:v', '1', join(out, 'thumb.jpg')]);
		return out;
	}
	const make = (name: string, source: string) => runContainer(dir, name, source, { request: { path: '/veil', body: { jobId: 'veil-job-1', prefix: 'priv/test/ef01' } }, asked: true });

	it('shows nothing that can be made out, keeps the sound and the length, and is small', async () => {
		const clear = rendition('wide', 'wide.mp4', { width: 1280, height: 720 }, true);
		const { answer, log } = await make('wide', 'wide.mp4');
		assert.equal(answer?.body.status, 'ready', log);
		const out = join(dir, 'wide-out', 'priv/test/ef01');
		const master = readFileSync(join(out, 'master.m3u8'), 'utf8');
		assert.deepEqual(masterVariants(master).map((v) => [v.rung, v.attrs.RESOLUTION]), [['240p', '426x240']]);
		assert.match(master, /TYPE=AUDIO/);
		assert.doesNotMatch(master + readFileSync(join(out, '240p/index.m3u8'), 'utf8'), /abcd|http/, 'nothing tells where the clear version is');
		const seen = streams(join(out, '240p/index.m3u8'));
		assert.deepEqual(seen.streams.map((s) => [s.codec_name, s.width, s.height]), [['h264', 426, 240]]);
		assert.ok(Math.abs(Number(seen.format.duration) - 9) < 0.3);
		const sound = streams(join(out, 'audio/index.m3u8'));
		assert.deepEqual(sound.streams.map((s) => s.codec_name), ['aac']);
		assert.ok(Math.abs(Number(sound.format.duration) - 9) < 0.3);
		for (const file of ['240p/index.m3u8', 'thumb.jpg']) {
			const [before, now] = [detail(join(clear, file === 'thumb.jpg' ? file : '360p/index.m3u8')), detail(join(out, file))];
			assert.ok(before > 5 && now < 1.5, `${file}: ${before} became ${now}`);
		}
	});

	it('of a tall video without sound is tall and silent, and begins with its files, not with its playlists', async () => {
		rendition('tall', 'tall-silent.mp4', { width: 720, height: 1280 }, false);
		const { answer, log } = await make('tall', 'tall-silent.mp4');
		assert.equal(answer?.body.status, 'ready', log);
		const master = readFileSync(join(dir, 'tall-out', 'priv/test/ef01', 'master.m3u8'), 'utf8');
		assert.deepEqual(masterVariants(master).map((v) => v.attrs.RESOLUTION), ['240x426']);
		assert.doesNotMatch(master, /AUDIO/);
	});

	it('of a rendition that is gone fails for good and leaves no playlist', async () => {
		mkdirSync(join(dir, 'gone-out'), { recursive: true });
		const { answer } = await make('gone', 'wide.mp4');
		assert.deepEqual([answer?.body.status, answer?.body.fatal], ['failed', true]);
		assert.equal(existsSync(join(dir, 'gone-out', 'priv/test/ef01', 'master.m3u8')), false);
	});

	it('finds the sound of older renditions in the rung itself', () => {
		const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720,CODECS="avc1.640015,mp4a.40.2"\n720p/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,CODECS="avc1.640015,mp4a.40.2"\n360p/index.m3u8\n';
		assert.deepEqual([veilSource(master, false)?.rung, veilSource(master, false)?.audio], ['360p', '360p']);
		assert.equal(veilSource(master, true)?.audio, 'audio');
		assert.equal(veilSource(master.replaceAll(',mp4a.40.2', ''), false)?.audio, null);
		assert.equal(veilSource('#EXTM3U\n', false), null);
		assert.deepEqual(veilSize({ width: 640, height: 360 }), { dots: { width: 32, height: 18 }, size: { width: 426, height: 240 } });
	});
});
