import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { studioExportSpecSchema } from '@al-ummah/shared-types';
import { buildReframeFilter, cropBox, letterboxFilter, reframeOutputSize, reframeTarget, renderStudioTitles } from '../container/studio-export.mjs';

const exec = promisify(execFile);
const toolsPresent = ['ffmpeg', 'ffprobe'].every((command) => spawnSync(command, ['-version']).status === 0);

type Reframe = { mode: 'crop' | 'blur_fit' | 'original'; aspect?: '9:16' | '1:1'; cropX?: number };
const short = (reframe?: Reframe) => ({ width: 1080, height: 1920, fps: 30, ...(reframe ? { reframe } : {}) });
const hd = { width: 1920, height: 1080 };

test('without reframe the filter is exactly the letterbox exports always had', () => {
	const spec = { width: 1280, height: 720, fps: 25 };
	const expected = 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25';
	assert.equal(letterboxFilter(spec), expected);
	assert.equal(buildReframeFilter(spec, hd), expected);
	assert.equal(buildReframeFilter(spec, { width: 640, height: 480 }), expected);
	assert.deepEqual(reframeOutputSize(spec, [hd]), { width: 1280, height: 720 });
});

test('16:9 → 9:16 crop: an even full-height window, panned left, centre and right, never upscaled', () => {
	assert.deepEqual(reframeTarget(short({ mode: 'crop' })), { width: 1080, height: 1920 });
	// 1080 × 9/16 = 607.5 → 606; a 1080p source gives 606 × 1080, not an upscaled 1080 × 1920
	assert.deepEqual(reframeOutputSize(short({ mode: 'crop' }), [hd]), { width: 606, height: 1080 });
	assert.equal(buildReframeFilter(short({ mode: 'crop', cropX: 0 }), hd), 'crop=606:1080:0:0,scale=606:1080:flags=lanczos,setsar=1,fps=30');
	assert.equal(buildReframeFilter(short({ mode: 'crop' }), hd), 'crop=606:1080:656:0,scale=606:1080:flags=lanczos,setsar=1,fps=30');
	assert.equal(buildReframeFilter(short({ mode: 'crop', cropX: 0.5 }), hd), 'crop=606:1080:656:0,scale=606:1080:flags=lanczos,setsar=1,fps=30');
	assert.equal(buildReframeFilter(short({ mode: 'crop', cropX: 1 }), hd), 'crop=606:1080:1314:0,scale=606:1080:flags=lanczos,setsar=1,fps=30');
	// Out of range (a spec that skipped validation) is clamped to the edges
	assert.equal(cropBox(hd, { width: 9, height: 16 }, 7).x, 1314);
	assert.equal(cropBox(hd, { width: 9, height: 16 }, -1).x, 0);
	assert.equal(cropBox(hd, { width: 9, height: 16 }, Number.NaN).x, 656);
});

test('a 4K landscape source fills the whole 1080 × 1920 Short', () => {
	const uhd = { width: 3840, height: 2160 };
	assert.deepEqual(reframeOutputSize(short({ mode: 'crop' }), [uhd]), { width: 1080, height: 1920 });
	assert.equal(buildReframeFilter(short({ mode: 'crop', cropX: 0.25 }), uhd), 'crop=1214:2160:656:0,scale=1080:1920:flags=lanczos,setsar=1,fps=30');
});

test('720p is cropped to 404 × 720 and stays that size (no upscale)', () => {
	const src = { width: 1280, height: 720 };
	assert.deepEqual(reframeOutputSize(short({ mode: 'crop' }), [src]), { width: 404, height: 720 });
	assert.equal(buildReframeFilter(short({ mode: 'crop' }), src), 'crop=404:720:438:0,scale=404:720:flags=lanczos,setsar=1,fps=30');
	for (const mode of ['crop', 'blur_fit', 'original'] as const) {
		const out = reframeOutputSize(short({ mode }), [src]);
		assert.ok(out.width % 2 === 0 && out.height % 2 === 0, `${mode} is even`);
		assert.ok(out.height <= 1920 && out.width <= 1080, `${mode} stays inside the Short`);
	}
});

test('16:9 → 9:16 blur_fit: blurred cover background, fitted foreground, centred overlay', () => {
	assert.deepEqual(reframeOutputSize(short({ mode: 'blur_fit' }), [hd]), { width: 1080, height: 1920 });
	const filter = buildReframeFilter(short({ mode: 'blur_fit' }), hd, { tag: 3 });
	assert.equal(filter, [
		'split=2[rfbg3][rffg3]',
		'[rfbg3]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=luma_radius=min(h\\,w)/20:luma_power=2,eq=brightness=-0.08[rfb3]',
		'[rffg3]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos[rff3]',
		'[rfb3][rff3]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30',
	].join(';'));
	// A small source gets a smaller frame so its picture is shown at most at its own size
	assert.deepEqual(reframeOutputSize(short({ mode: 'blur_fit' }), [{ width: 640, height: 360 }]), { width: 640, height: 1136 });
});

test('1:1 square crop and blur_fit inside a 1080 × 1920 spec', () => {
	const square = short({ mode: 'crop', aspect: '1:1' });
	assert.deepEqual(reframeTarget(square), { width: 1080, height: 1080 });
	assert.deepEqual(reframeOutputSize(square, [hd]), { width: 1080, height: 1080 });
	assert.equal(buildReframeFilter(square, hd), 'crop=1080:1080:420:0,scale=1080:1080:flags=lanczos,setsar=1,fps=30');
	assert.deepEqual(reframeOutputSize(short({ mode: 'blur_fit', aspect: '1:1' }), [hd]), { width: 1080, height: 1080 });
	// A portrait source is cropped on its height, centred
	assert.deepEqual(cropBox({ width: 1080, height: 1920 }, { width: 1080, height: 1080 }), { width: 1080, height: 1080, x: 0, y: 420 });
});

test('a vertical source with original keeps its framing, never distorted or upscaled', () => {
	const phone = { width: 1080, height: 1920 };
	assert.deepEqual(reframeOutputSize(short({ mode: 'original' }), [phone]), { width: 1080, height: 1920 });
	assert.equal(buildReframeFilter(short({ mode: 'original' }), phone),
		'scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30');
	assert.deepEqual(reframeOutputSize(short({ mode: 'original' }), [{ width: 720, height: 1280 }]), { width: 720, height: 1280 });
	assert.deepEqual(reframeOutputSize(short({ mode: 'original' }), [{ width: 2160, height: 3840 }]), { width: 1080, height: 1920 });
	// The aspect is ignored for original; a square source stays square
	assert.deepEqual(reframeOutputSize(short({ mode: 'original', aspect: '9:16' }), [{ width: 1440, height: 1440 }]), { width: 1080, height: 1080 });
});

test('several sources share the frame of the smallest so none is upscaled', () => {
	assert.deepEqual(reframeOutputSize(short({ mode: 'crop' }), [{ width: 3840, height: 2160 }, { width: 1280, height: 720 }]), { width: 404, height: 720 });
});

test('the spec schema takes a reframe and refuses bad ones', () => {
	const base = { width: 1080, height: 1920, fps: 30, durationMs: 60_000, titles: [], decor: { template: 'bar', side: 'start', accent: '#112233', logo: false } };
	assert.equal(studioExportSpecSchema.safeParse(base).success, true);
	assert.deepEqual(studioExportSpecSchema.parse({ ...base, reframe: { mode: 'crop', aspect: '9:16', cropX: 0.3 } }).reframe, { mode: 'crop', aspect: '9:16', cropX: 0.3 });
	assert.equal(studioExportSpecSchema.safeParse({ ...base, reframe: { mode: 'blur_fit', aspect: '1:1' } }).success, true);
	assert.equal(studioExportSpecSchema.safeParse({ ...base, reframe: { mode: 'original' } }).success, true);
	for (const reframe of [{ mode: 'crop', cropX: 1.5 }, { mode: 'crop', cropX: -0.1 }, { mode: 'zoom' }, { mode: 'crop', aspect: '4:5' }, { mode: 'crop', focus: 1 }]) {
		assert.equal(studioExportSpecSchema.safeParse({ ...base, reframe }).success, false, JSON.stringify(reframe));
	}
});

/** A fake `run`: ffprobe answers with this video stream (and an audio stream), ffmpeg is recorded. */
function fakeRun(stream: Record<string, unknown>) {
	const commands: [string, string[]][] = [];
	const run = async (name: string, args: string[]) => {
		commands.push([name, args]);
		if (name !== 'ffprobe') return '';
		return args.includes('-print_format') ? JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', ...stream }] }) : '1';
	};
	return { run, commands };
}
const clip = { source: 0, inMs: 3_600_000, outMs: 3_690_000, timelineStartMs: 0, durationMs: 90_000, speed: 1, volume: 1 };
const shortSpec = (reframe: Reframe) => ({ ...short(reframe), durationMs: 90_000, titles: [], clips: [clip], decor: { template: 'bar', side: 'start', accent: '#112233', logo: false } });

test('a reframed 90 s clip of a 2 h video seeks on the input and frames the clip', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'reframe-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const { run, commands } = fakeRun({ width: 1920, height: 1080 });
	await renderStudioTitles(run, shortSpec({ mode: 'crop', cropX: 0 }), { dir, source: 'http://127.0.0.1:9/source', logoPath: undefined, output: 'out.mp4' });
	const args = commands.at(-1)![1];
	assert.deepEqual(args.slice(4, args.indexOf('-filter_complex')), ['-threads', '1', '-ss', '3600.000', '-to', '3690.000', '-i', 'http://127.0.0.1:9/source']);
	const graph = args[args.indexOf('-filter_complex') + 1];
	assert.match(graph, /^\[0:v:0\]setpts=PTS\/1,crop=606:1080:0:0,scale=606:1080:flags=lanczos,setsar=1,fps=30:start_time=0,tpad=/);
	assert.doesNotMatch(graph, /lut3d|colorspace/, 'SDR BT.709 is not touched');
});

test('an HDR source is tone mapped before it is framed', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'reframe-hdr-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const { run, commands } = fakeRun({ width: 3840, height: 2160, color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc', pix_fmt: 'yuv420p10le' });
	await renderStudioTitles(run, shortSpec({ mode: 'blur_fit' }), { dir, source: 'in.mp4', logoPath: undefined, output: 'out.mp4' });
	const args = commands.at(-1)![1];
	const graph = args[args.indexOf('-filter_complex') + 1];
	const toneMap = graph.indexOf('lut3d=');
	assert.ok(toneMap > 0, 'tone mapped');
	assert.ok(toneMap < graph.indexOf('split=2[rfbg0][rffg0]'), 'before the frame is split');
	assert.match(graph, /setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,split=2/);
	assert.match(graph, /\[rfb0\]\[rff0\]overlay=\(W-w\)\/2:\(H-h\)\/2,setsar=1,fps=30:start_time=0,tpad=/);
});

test('a source no player shows right is refused as fatal', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'reframe-dv-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const { run } = fakeRun({ width: 1920, height: 1080, side_data_list: [{ dv_profile: 5, dv_bl_signal_compatibility_id: 0 }] });
	await assert.rejects(renderStudioTitles(run, shortSpec({ mode: 'crop' }), { dir, source: 'in.mp4', logoPath: undefined, output: 'out.mp4' }), { message: 'dolby_vision_5', fatal: true });
});

test('a rotated phone video is framed by its display size', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'reframe-rot-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const { run, commands } = fakeRun({ width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] });
	await renderStudioTitles(run, shortSpec({ mode: 'original' }), { dir, source: 'in.mp4', logoPath: undefined, output: 'out.mp4' });
	const args = commands.at(-1)![1];
	assert.match(args[args.indexOf('-filter_complex') + 1], /scale=1080:1920:force_original_aspect_ratio=decrease/);
});

test('without reframe the timeline graph is unchanged (no probe of the picture)', async () => {
	const { run, commands } = fakeRun({ width: 1920, height: 1080 });
	await renderStudioTitles(run, { ...shortSpec({ mode: 'crop' }), reframe: undefined, width: 1280, height: 720 }, { dir: '.', source: 'in.mp4', logoPath: undefined, output: 'out.mp4' });
	assert.equal(commands.filter(([name, args]) => name === 'ffprobe' && args.includes('-print_format')).length, 0);
	const args = commands.at(-1)![1];
	assert.equal(args[args.indexOf('-filter_complex') + 1], [
		'[0:v:0]setpts=PTS/1,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30:start_time=0,tpad=stop_mode=clone:stop_duration=90.000,trim=duration=90.000[v0]',
		'[0:a:0]aresample=48000:async=1:first_pts=0,atempo=1,volume=1,aformat=channel_layouts=stereo,apad,atrim=duration=90.000[a0]',
		'[v0][a0]concat=n=1:v=1:a=1[base][sound]',
	].join(';'));
});

test('real crop, blur_fit and original exports have the reframed size', { skip: !toolsPresent }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'reframe-real-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const landscape = join(dir, 'landscape.mp4');
	const portrait = join(dir, 'portrait.mp4');
	await exec('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=d=2',
		'-c:v', 'libx264', '-c:a', 'aac', '-shortest', landscape]);
	await exec('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=30:d=2', '-c:v', 'libx264', portrait]);
	const real = async (command: string, args: string[]) => (await exec(command, args)).stdout;
	const size = async (file: string) => (await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file])).stdout.trim();
	const cases: [Reframe, string, string][] = [
		[{ mode: 'crop', cropX: 1 }, landscape, '100,180'],
		[{ mode: 'blur_fit' }, landscape, '320,568'],
		[{ mode: 'crop', aspect: '1:1' }, landscape, '180,180'],
		[{ mode: 'original' }, portrait, '180,320'],
	];
	for (const [i, [reframe, source, expected]] of cases.entries()) {
		const output = join(dir, `out-${i}.mp4`);
		const spec = { ...shortSpec(reframe), durationMs: 1000, clips: [{ ...clip, inMs: 500, outMs: 1500, durationMs: 1000 }] };
		await renderStudioTitles(real, spec, { dir, source, logoPath: undefined, output });
		assert.equal(await size(output), expected, JSON.stringify(reframe));
	}
});
