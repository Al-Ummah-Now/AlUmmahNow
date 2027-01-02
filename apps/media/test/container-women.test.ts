/** The version with only the women blurred, made by the real container server with real FFmpeg from a finished rendition. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ffmpegArgs, ladderFor, masterVariants, publishedMaster } from '../container/ladder.mjs';
import { WOMEN_AUDIO_MASTER, womenSource } from '../container/women.mjs';
import { type ContainerOptions, runContainer } from './fixtures/run-container';

const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
const streams = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json', file], { encoding: 'utf8' })) as { streams: { codec_name: string; width?: number; height?: number }[]; format: { duration: string } };
/** How much one half of a picture changes from dot to dot: fine squares, or nothing of them */
const contrast = (file: string, side: 'left' | 'right', seconds = 0) => {
	const raw = execFileSync('ffmpeg', ['-v', 'error', ...(file.endsWith('.m3u8') ? ['-allowed_extensions', 'ALL'] : []), '-i', file, '-ss', String(seconds), '-frames:v', '1', '-vf', `crop=iw*0.3:ih*0.6:iw*${side === 'left' ? 0.1 : 0.6}:ih*0.2,scale=96:64:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
	return Math.max(...raw) - Math.min(...raw);
};

describe('the version with only the women blurred', () => {
	let dir = '';
	before(() => {
		dir = mkdtempSync(join(tmpdir(), 'women-'));
		const squares = (size: string) => `color=white:s=${size}:r=24,format=gray,geq=lum='255*mod(floor(X/40)+floor(Y/40),2)',format=yuv420p`;
		ffmpeg(['-f', 'lavfi', '-i', squares('1280x720'), '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', join(dir, 'wide.mp4')]);
		ffmpeg(['-f', 'lavfi', '-i', squares('720x1280'), '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', join(dir, 'tall-silent.mp4')]);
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
		return out;
	}
	/** She stands in the left half, all the time */
	const HER = { tracks: [{ at: [0, 6000], box: [[0.05, 0.1, 0.45, 0.9], [0.05, 0.1, 0.45, 0.9]], blur: [true, true] }] };
	const make = (name: string, source: string, { tracks, onStart, places = HER, seconds = 6 }: { tracks?: unknown[]; onStart?: ContainerOptions['onStart']; places?: object | null; seconds?: number } = {}) => runContainer(dir, name, source, {
		request: { path: '/women', body: { jobId: 'women-job-1', prefix: 'priv/test/ef01', durationSeconds: seconds, ...(tracks ? { tracks } : {}) } }, asked: true, onStart, env: places ? { TEST_PLACES: JSON.stringify(places) } : {},
	});
	const ORIGINAL = { id: 'orig', language: 'ar', label: 'العربية', kind: 'original', isDefault: true };
	const ENGLISH = { id: 'trk12345', language: 'en', label: 'English', kind: 'dub', isDefault: false };

	it('blurs her in every size, the cover and the preview, and leaves the rest, the sound and the length as they were', async () => {
		const clear = rendition('wide', 'wide.mp4', { width: 1280, height: 720 }, true);
		const { answer, log } = await make('wide', 'wide.mp4');
		assert.equal(answer?.body.status, 'ready', log);
		const out = join(dir, 'wide-out', 'priv/test/ef01');
		const master = readFileSync(join(out, 'master.m3u8'), 'utf8');
		assert.deepEqual(masterVariants(master).map((v) => [v.rung, v.attrs.RESOLUTION]).sort(), [['360p', '640x360'], ['720p', '1280x720']]);
		assert.match(master, /TYPE=AUDIO/);
		assert.doesNotMatch(master + readFileSync(join(out, '720p/index.m3u8'), 'utf8'), /abcd|http/, 'nothing tells where the clear version is');
		assert.ok(contrast(join(clear, '720p/index.m3u8'), 'left') > 150);
		for (const file of ['360p/index.m3u8', '720p/index.m3u8', 'thumb.jpg', 'thumb_640.jpg']) {
			assert.ok(contrast(join(out, file), 'left') < 50, `${file}: ${contrast(join(out, file), 'left')}`);
			assert.ok(contrast(join(out, file), 'right') > 150, `${file}, beside her`);
		}
		assert.ok(contrast(join(out, '720p/index.m3u8'), 'left', 5.5) < 50, 'to the end');
		// Some FFmpegs on a developer's computer can't write WebP; the container's can
		if (execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('libwebp')) assert.ok(existsSync(join(out, 'preview.webp')));
		assert.ok(Math.abs(Number(streams(join(out, '720p/index.m3u8')).format.duration) - 6) < 0.3);
		const sound = (from: string) => execFileSync('ffmpeg', ['-v', 'error', '-allowed_extensions', 'ALL', '-i', join(from, 'audio/index.m3u8'), '-c', 'copy', '-f', 'adts', '-']);
		assert.ok(sound(out).equals(sound(clear)), 'copied');
	});

	it('of a tall video without sound is tall and silent, and its playlists come last, the master after all', async () => {
		rendition('tall', 'tall-silent.mp4', { width: 720, height: 1280 }, false);
		const { answer, log } = await make('tall', 'tall-silent.mp4', { seconds: 3 });
		assert.equal(answer?.body.status, 'ready', log);
		const out = join(dir, 'tall-out', 'priv/test/ef01');
		const master = readFileSync(join(out, 'master.m3u8'), 'utf8');
		assert.deepEqual(masterVariants(master).map((v) => v.attrs.RESOLUTION).sort(), ['360x640', '720x1280']);
		assert.doesNotMatch(master, /AUDIO/);
		const uploads = [...log.matchAll(/^uploaded priv\/test\/ef01\/(\S+)$/gm)].map((m) => m[1]!);
		const first = uploads.findIndex((file) => file.endsWith('.m3u8'));
		assert.ok(['720p/stream.mp4', 'thumb.jpg'].every((file) => uploads.indexOf(file) >= 0 && uploads.indexOf(file) < first), String(uploads));
		assert.ok(uploads.slice(first).every((file) => file.endsWith('.m3u8')), 'nothing after the first playlist but playlists');
		assert.equal(uploads.at(-1), 'master.m3u8');
	});

	it('has the separate sound tracks in a master of their own, and is made without them when one is gone', async () => {
		for (const name of ['tracks', 'track-gone']) {
			const clear = rendition(name, 'wide.mp4', { width: 1280, height: 720 }, true);
			if (name === 'tracks') cpSync(join(clear, 'audio'), join(clear, 'a', ENGLISH.id), { recursive: true });
			const { answer, log } = await make(name, 'wide.mp4', { tracks: [ORIGINAL, ENGLISH] });
			assert.equal(answer?.body.status, 'ready', log);
			const out = join(dir, `${name}-out`, 'priv/test/ef01');
			assert.doesNotMatch(readFileSync(join(out, 'master.m3u8'), 'utf8'), /trk12345/);
			assert.equal((answer?.body as { audio?: boolean }).audio, name === 'tracks' ? true : undefined);
			assert.equal(existsSync(join(out, WOMEN_AUDIO_MASTER)), name === 'tracks');
			assert.equal(existsSync(join(out, 'a')), name === 'tracks');
			if (name !== 'tracks') continue;
			const uris = [...readFileSync(join(out, WOMEN_AUDIO_MASTER), 'utf8').matchAll(/TYPE=AUDIO[^\n]*URI="([^"]+)"/g)].map((m) => m[1]!);
			assert.deepEqual(uris, ['audio/index.m3u8', `a/${ENGLISH.id}/index.m3u8`]);
			for (const uri of uris) assert.deepEqual(streams(join(out, uri)).streams.map((x) => x.codec_name), ['aac']);
		}
	});

	it('is the only work of its container, and is ended only when the Worker heard how it went', async () => {
		rendition('busy', 'wide.mp4', { width: 1280, height: 720 }, true);
		let second: Promise<number> | undefined;
		let seen = '';
		const { answer, log } = await make('busy', 'wide.mp4', { onStart: (server) => {
			server.stdout!.on('data', (data) => {
				const port = /"msg":"listening".*?"port":(\d+)/.exec(seen += String(data))?.[1];
				if (!port || second) return;
				second = (async () => {
					for (;;) {
						const state = await (await fetch(`http://127.0.0.1:${port}/women`)).json() as { status: string };
						if (state.status === 'running') break;
						assert.equal(state.status, 'idle', 'the work was over too soon for this test');
						await sleep(5);
					}
					const res = await fetch(`http://127.0.0.1:${port}/women`, { method: 'POST', body: JSON.stringify({ jobId: 'women-job-2', prefix: 'priv/test/ef02', durationSeconds: 6 }) });
					// The platform's word that it will end: the work goes on, and its end can still be asked for
					server.kill('SIGTERM');
					return res.status;
				})();
			});
		} });
		assert.equal(await second, 409);
		assert.equal(answer?.body.status, 'ready', log);
		assert.equal(existsSync(join(dir, 'busy-out', 'priv/test/ef02')), false);
	});

	it('fails and leaves no playlist where the rendition is gone, which may be tried again, or nobody says where she is', async () => {
		for (const [name, places, fatal] of [['gone', HER, false], ['nowhere', null, true]] as const) {
			mkdirSync(join(dir, `${name}-out`), { recursive: true });
			const { answer } = await make(name, 'wide.mp4', { places });
			assert.deepEqual([answer?.body.status, answer?.body.fatal], ['failed', fatal], name);
			assert.equal(existsSync(join(dir, `${name}-out`, 'priv/test/ef01', 'master.m3u8')), false);
		}
	});

	it('reads the smallest size that is enough, and finds the sound of older renditions in it', () => {
		const one = (height: number, sound = ',mp4a.40.2') => `#EXT-X-STREAM-INF:BANDWIDTH=${height},RESOLUTION=${(height * 16) / 9}x${height},CODECS="avc1.640015${sound}"\n${height}p/index.m3u8\n`;
		const master = `#EXTM3U\n${one(1080)}${one(720)}${one(360)}`;
		assert.equal(womenSource(`#EXTM3U\n${one(1440)}${one(1080)}${one(720)}`, false)?.rung, '1080p');
		assert.deepEqual([womenSource(master, false)?.rung, womenSource(master, false)?.audio, womenSource(master, true)?.audio], ['1080p', '1080p', 'audio']);
		assert.equal(womenSource(`#EXTM3U\n${one(360, '')}`, false)?.rung, '360p');
		assert.equal(womenSource(`#EXTM3U\n${one(360, '')}`, false)?.audio, null);
		assert.equal(womenSource('#EXTM3U\n', false), null);
	});
});
