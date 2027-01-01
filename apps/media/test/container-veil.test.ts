/** The fully blurred version, made by the real container server with real FFmpeg from a finished rendition. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ffmpegArgs, ladderFor, masterVariants, publishedMaster } from '../container/ladder.mjs';
import { VEIL_AUDIO_MASTER, veilSize, veilSource } from '../container/veil.mjs';
import { type ContainerOptions, runContainer } from './fixtures/run-container';

const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
const streams = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json', file], { encoding: 'utf8' })) as { streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]; format: { duration: string } };
/** One frame as grey numbers, after `filters` */
const grey = (file: string, filters = '') => execFileSync('ffmpeg', ['-v', 'error', ...(file.endsWith('.m3u8') ? ['-allowed_extensions', 'ALL'] : []), '-i', file, '-frames:v', '1', '-vf', `scale=426:240:flags=area,format=gray${filters}`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 });
/** How much of the picture is finer than 8 x 4 dots, where the outline of a person can be made out */
const detail = (file: string) => {
	const [all, coarse] = [grey(file), grey(file, ',scale=8:4:flags=area,scale=426:240:flags=bicubic')];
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
	const make = (name: string, source: string, tracks?: unknown[], onStart?: ContainerOptions['onStart']) => runContainer(dir, name, source, { request: { path: '/veil', body: { jobId: 'veil-job-1', prefix: 'priv/test/ef01', ...(tracks ? { tracks } : {}) } }, asked: true, onStart });
	const ORIGINAL = { id: 'orig', language: 'ar', label: 'العربية', kind: 'original', isDefault: true };
	const ENGLISH = { id: 'trk12345', language: 'en', label: 'English', kind: 'dub', isDefault: false };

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

	it('of a tall video without sound is tall and silent, and its playlists come last, the master after all', async () => {
		rendition('tall', 'tall-silent.mp4', { width: 720, height: 1280 }, false);
		const { answer, log } = await make('tall', 'tall-silent.mp4');
		assert.equal(answer?.body.status, 'ready', log);
		const master = readFileSync(join(dir, 'tall-out', 'priv/test/ef01', 'master.m3u8'), 'utf8');
		assert.deepEqual(masterVariants(master).map((v) => v.attrs.RESOLUTION), ['240x426']);
		assert.doesNotMatch(master, /AUDIO/);
		const at = (file: string) => statSync(join(dir, 'tall-out', 'priv/test/ef01', file), { bigint: true }).mtimeNs;
		const order = ['240p/stream.mp4', 'thumb.jpg', '240p/index.m3u8', 'master.m3u8'].map(at);
		assert.ok(order[2]! > order[0]! && order[2]! > order[1]! && order[3]! > order[2]!, String(order));
	});

	it('has the separate sound tracks in a master of their own, and is made without them when one is gone', async () => {
		for (const name of ['tracks', 'track-gone']) {
			const clear = rendition(name, 'wide.mp4', { width: 1280, height: 720 }, true);
			if (name === 'tracks') cpSync(join(clear, 'audio'), join(clear, 'a', ENGLISH.id), { recursive: true });
			const { answer, log } = await make(name, 'wide.mp4', [ORIGINAL, ENGLISH]);
			assert.equal(answer?.body.status, 'ready', log);
			const out = join(dir, `${name}-out`, 'priv/test/ef01');
			assert.doesNotMatch(readFileSync(join(out, 'master.m3u8'), 'utf8'), /trk12345/);
			assert.equal((answer?.body as { audio?: boolean }).audio, name === 'tracks' ? true : undefined);
			assert.equal(existsSync(join(out, VEIL_AUDIO_MASTER)), name === 'tracks');
			assert.equal(existsSync(join(out, 'a')), name === 'tracks');
			if (name !== 'tracks') continue;
			const master = readFileSync(join(out, VEIL_AUDIO_MASTER), 'utf8');
			const uris = [...master.matchAll(/TYPE=AUDIO[^\n]*URI="([^"]+)"/g)].map((m) => m[1]!);
			assert.deepEqual(uris, ['audio/index.m3u8', `a/${ENGLISH.id}/index.m3u8`]);
			assert.deepEqual(masterVariants(master).map((v) => v.rung), ['240p']);
			for (const uri of uris) assert.deepEqual(streams(join(out, uri)).streams.map((x) => x.codec_name), ['aac']);
		}
	});

	it('is the only work of its container, and is ended only when the Worker heard how it went', async () => {
		rendition('busy', 'wide.mp4', { width: 1280, height: 720 }, true);
		let second: Promise<number> | undefined;
		let asleep = '';
		const { answer, log } = await make('busy', 'wide.mp4', undefined, (server) => {
			server.stdout!.on('data', (data) => {
				const port = /"msg":"listening".*?"port":(\d+)/.exec(asleep += String(data))?.[1];
				if (!port || second) return;
				second = (async () => {
					for (;;) {
						const state = await (await fetch(`http://127.0.0.1:${port}/veil`)).json() as { status: string };
						if (state.status === 'running') break;
						assert.equal(state.status, 'idle', 'the work was over too soon for this test');
						await sleep(5);
					}
					const res = await fetch(`http://127.0.0.1:${port}/veil`, { method: 'POST', body: JSON.stringify({ jobId: 'veil-job-2', prefix: 'priv/test/ef02' }) });
					// The platform's word that it will end: the work goes on, and its end can still be asked for
					server.kill('SIGTERM');
					return res.status;
				})();
			});
		});
		assert.equal(await second, 409);
		assert.equal(answer?.body.status, 'ready', log);
		assert.equal(existsSync(join(dir, 'busy-out', 'priv/test/ef02')), false);
	});

	it('of a rendition that is gone fails, may be tried again, and leaves no playlist', async () => {
		mkdirSync(join(dir, 'gone-out'), { recursive: true });
		const { answer } = await make('gone', 'wide.mp4');
		assert.deepEqual([answer?.body.status, answer?.body.fatal], ['failed', false]);
		assert.equal(existsSync(join(dir, 'gone-out', 'priv/test/ef01', 'master.m3u8')), false);
	});

	it('finds the sound of older renditions in the rung itself', () => {
		const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720,CODECS="avc1.640015,mp4a.40.2"\n720p/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,CODECS="avc1.640015,mp4a.40.2"\n360p/index.m3u8\n';
		assert.deepEqual([veilSource(master, false)?.rung, veilSource(master, false)?.audio], ['360p', '360p']);
		assert.equal(veilSource(master, true)?.audio, 'audio');
		assert.equal(veilSource(master.replaceAll(',mp4a.40.2', ''), false)?.audio, null);
		assert.equal(veilSource('#EXTM3U\n', false), null);
		assert.deepEqual(veilSize({ width: 640, height: 360 }), { dots: { width: 4, height: 2 }, size: { width: 426, height: 240 } });
	});
});
