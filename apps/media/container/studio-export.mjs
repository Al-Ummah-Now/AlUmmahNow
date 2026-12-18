import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { colourOf, colourPlan, cubeText, toSdrFilters } from './colour.mjs';
import { displaySize } from './ladder.mjs';

const frameSize = (width, height) => `${width}x${height}`;
const px = (value) => Math.round(value);
const seconds = (value) => (value / 1000).toFixed(3);
const rect = (x, y, w, h) => `rectangle ${px(x)},${px(y)} ${px(x + w)},${px(y + h)}`;
const offset = (x, y) => `+${Math.max(0, px(x))}+${Math.max(0, px(y))}`;
const over = (path, x, y) => [path, '-geometry', offset(x, y), '-compose', 'Over', '-composite'];

async function pngSize(file) {
	const bytes = await readFile(file);
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** Lay out the already-shaped glyphs with the same picture-space margins and order as Desktop Studio. */
async function paintTitle(run, spec, title, dir, index, logo) {
	const { width, height, decor } = spec;
	const { style, placement, lines } = title;
	const centered = style.position === 'center';
	const minimal = !centered && decor.template === 'minimal';
	const box = !!style.background && !minimal;
	const fontPx = style.sizePt * 96 / 72 * height / 720;
	const padY = box ? fontPx * 0.45 : 0;
	const padX = Math.min(padY, width * 0.075);
	const gap = fontPx * 0.15;
	const logoGap = Math.min(fontPx * 0.4, width * 0.05);
	const stripe = !centered && box && decor.template === 'bar'
		? Math.min(width * 0.08, Math.max(2, fontPx * 0.3, width * 0.012)) : 0;
	const logoAspect = logo && !centered ? Math.min(logo.width / logo.height, 2.5) : 0;
	const logoLimit = width * 0.2;
	const margin = width * 0.05;
	const blockLimit = width - margin * 2;
	const estimatedHeight = fontPx * (1.25 + Math.max(0, lines.length - 1) * 0.72 * 1.25);
	const reserve = logoAspect ? Math.min(estimatedHeight * logoAspect, logoLimit) + logoGap : 0;
	const preferred = width * (centered ? 0.90 : 0.62) - padX * 2 - stripe - reserve;
	const textLimit = blockLimit - padX * 2 - stripe - (logoAspect ? logoLimit + logoGap : 0);
	const maxWidth = Math.max(1, Math.floor(Math.min(textLimit, Math.max(fontPx * 2, preferred))));
	const rendered = [];
	for (const [i, line] of lines.entries()) {
		if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(line.locale) || line.locale.length > 35 || line.text.includes('\0')) {
			throw new Error('Invalid Studio title language or text');
		}
		const raw = join(dir, `title-${index}-${i}-raw.png`);
		const cropped = join(dir, `title-${index}-${i}.png`);
		// Text is one argument with markup disabled. The Pango engine shapes Arabic and Latin independently.
		await run('pango-view', ['--no-display', '--pixels', '--margin=2', '--background=transparent',
			`--foreground=${style.color}`, `--width=${maxWidth}`, '--wrap=word-char',
			`--font=Noto Sans Arabic ${i === 0 ? 'Bold ' : ''}${Math.max(1, px(fontPx * (i === 0 ? 1 : 0.72)))}`,
			`--language=${line.locale}`, ...(line.direction === 'rtl' ? ['--rtl'] : []),
			`--text=${line.text}`, `--output=${raw}`]);
		await run('magick', [raw, '-trim', '+repage', '-resize', `${maxWidth}x>`, `PNG32:${cropped}`]);
		rendered.push({ file: cropped, ...await pngSize(cropped) });
	}
	const textWidth = Math.max(...rendered.map((line) => line.width));
	const textHeight = rendered.reduce((total, line) => total + line.height, 0) + gap * (rendered.length - 1);
	const logoWidth = Math.min(logoLimit, logoAspect * textHeight);
	const contentWidth = stripe + padX * 2 + textWidth + (logoWidth ? logoWidth + logoGap : 0);
	const scale = Math.min(1, height * 0.84 / (textHeight + padY * 2));
	const blockWidth = Math.min(blockLimit, stripe ? Math.max(width * 0.45, contentWidth * scale) : contentWidth * scale);
	const blockHeight = (textHeight + padY * 2) * scale;
	const anchoredX = placement.side === 'center' ? (width - blockWidth) / 2 : placement.side === 'left' ? margin : width - margin - blockWidth;
	const x = Math.min(Math.max(0, anchoredX), width - blockWidth);
	const anchoredY = centered ? (height - blockHeight) / 2 : style.position === 'top' ? height * 0.08 : height * 0.92 - blockHeight;
	const y = Math.min(Math.max(0, anchoredY), height - blockHeight);
	const rtl = placement.direction === 'rtl';
	const inward = (start, w) => rtl ? x + blockWidth - start - w : x + start;
	const args = ['-size', frameSize(width, height), 'xc:none'];
	if (box) args.push('-fill', style.background, '-draw', rect(x, y, blockWidth, blockHeight));
	if (stripe) args.push('-fill', decor.accent, '-draw', rect(inward(0, stripe * scale), y, stripe * scale, blockHeight));
	if (minimal) args.push('-fill', decor.accent, '-draw', rect(
		x, y + blockHeight + fontPx * scale * 0.12, Math.min(blockWidth, Math.max(textWidth, fontPx) * scale), Math.max(2, fontPx * scale * 0.08),
	));
	if (logoWidth && logo) {
		const rounded = frameSize(Math.max(1, px(logoWidth * scale)), Math.max(1, px(logoWidth * scale / logoAspect)));
		args.push('(', logo.file, '-resize', rounded, ')', '-geometry', offset(inward((stripe + padX) * scale, logoWidth * scale), y + padY * scale), '-compose', 'Over', '-composite');
	}
	const start = (stripe + padX + (logoWidth ? logoWidth + logoGap : 0)) * scale;
	let top = y + padY * scale;
	for (const line of rendered) {
		const lineWidth = line.width * scale;
		const left = centered || (placement.side === 'center' && !box) ? x + (blockWidth - lineWidth) / 2 : inward(start, lineWidth);
		if (scale < 1) {
			const size = frameSize(Math.max(1, px(lineWidth)), Math.max(1, px(line.height * scale)));
			args.push('(', line.file, '-resize', size, ')', '-geometry', offset(left, top), '-compose', 'Over', '-composite');
		} else {
			args.push(...over(line.file, left, top));
		}
		top += (line.height + gap) * scale;
	}
	const file = join(dir, `overlay-${index}.png`);
	await run('magick', [...args, `PNG32:${file}`]);
	return file;
}

async function buildOverlay(run, spec, dir, logo) {
	const titles = [];
	for (const [index, title] of spec.titles.entries()) {
		if (!title.lines.length || title.startMs >= spec.durationMs) continue;
		titles.push({
			start: title.startMs,
			end: Math.min(spec.durationMs, title.startMs + title.durationMs),
			file: await paintTitle(run, spec, title, dir, index, logo),
		});
	}
	if (!titles.length) return null;
	const cuts = [...new Set([0, spec.durationMs, ...titles.flatMap(({ start, end }) => [start, end])])].sort((a, b) => a - b);
	const track = ['ffconcat version 1.0'];
	let last;
	for (const [i, from] of cuts.slice(0, -1).entries()) {
		const active = titles.filter(({ start, end }) => from >= start && from < end);
		const file = `frame-${i}.png`;
		await run('magick', ['-size', frameSize(spec.width, spec.height), 'xc:none',
			...active.flatMap((item) => over(item.file, 0, 0)), `PNG32:${join(dir, file)}`]);
		track.push(`file ${file}`, 'option framerate 1000', `duration ${seconds(cuts[i + 1] - from)}`);
		last = file;
	}
	track.push(`file ${last}`, 'option framerate 1000');
	const timeline = join(dir, 'titles.ffconcat');
	await writeFile(timeline, track.join('\n'));
	return timeline;
}

function tempo(rate) {
	if (rate > 2) return `atempo=2,atempo=${rate / 2}`;
	if (rate < 0.5) return `atempo=0.5,atempo=${rate * 2}`;
	return `atempo=${rate}`;
}

async function timelineFilters(run, spec, inputs, normalize) {
	const audioStreams = new Map(await Promise.all([...new Set(spec.clips.map(({ source }) => source))].map(async (source) => {
		const streams = await run('ffprobe', [
			'-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'csv=p=0', inputs[source],
		]);
		return [source, streams.trim().length > 0];
	})));
	const filters = [];
	const pairs = [];
	let cursor = 0;

	for (const [inputIndex, clip] of spec.clips.entries()) {
		if (clip.timelineStartMs > cursor) {
			const gap = seconds(clip.timelineStartMs - cursor);
			const index = pairs.length;
			filters.push(`color=c=black:s=${spec.width}x${spec.height}:r=${spec.fps}:d=${gap},setsar=1[v${index}]`);
			filters.push(`anullsrc=r=48000:cl=stereo:d=${gap}[a${index}]`);
			pairs.push(`[v${index}][a${index}]`);
		}
		const index = pairs.length;
		const length = seconds(clip.durationMs);
		filters.push(`[${inputIndex}:v:0]setpts=PTS/${clip.speed},${normalize(clip.source, inputIndex)}:start_time=0,tpad=stop_mode=clone:stop_duration=${length},trim=duration=${length}[v${index}]`);
		filters.push(audioStreams.get(clip.source)
			? `[${inputIndex}:a:0]aresample=48000:async=1:first_pts=0,${tempo(clip.speed)},volume=${clip.volume},aformat=channel_layouts=stereo,apad,atrim=duration=${length}[a${index}]`
			: `anullsrc=r=48000:cl=stereo:d=${length}[a${index}]`);
		pairs.push(`[v${index}][a${index}]`);
		cursor = clip.timelineStartMs + clip.durationMs;
	}
	filters.push(`${pairs.join('')}concat=n=${pairs.length}:v=1:a=1[base][sound]`);
	return filters;
}

/** Where `crop` sits without a `cropX` (shared-types STUDIO_REFRAME_DEFAULT_CROP_X). */
const DEFAULT_CROP_X = 0.5;
const ASPECTS = { '9:16': [9, 16], '1:1': [1, 1] };
const evenDown = (n) => Math.max(2, Math.floor(n / 2) * 2);
const clamp01 = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_CROP_X);

/** The letterbox every export used before reframing (and still uses without `spec.reframe`). */
export const letterboxFilter = ({ width, height, fps }) =>
	`scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`;

/**
 * The largest box of the reframe's aspect inside the spec's width × height (no aspect: the spec's own
 * size). 1080 × 1920 with `1:1` is 1080 × 1080.
 */
export function reframeTarget(spec) {
	const aspect = spec.reframe?.mode !== 'original' && ASPECTS[spec.reframe?.aspect];
	if (!aspect) return { width: spec.width, height: spec.height };
	const [aw, ah] = aspect;
	const k = Math.min(spec.width / aw, spec.height / ah);
	return { width: evenDown(aw * k), height: evenDown(ah * k) };
}

/** The crop window of the target's aspect inside the source: even, never larger than it, panned by `cropX`. */
export function cropBox(src, target, cropX = DEFAULT_CROP_X) {
	const aspect = target.width / target.height;
	const wide = src.width / src.height > aspect;
	const width = Math.min(evenDown(src.width), evenDown(wide ? src.height * aspect : src.width));
	const height = Math.min(evenDown(src.height), evenDown(wide ? src.height : src.width / aspect));
	return {
		width,
		height,
		x: Math.floor(((src.width - width) * clamp01(cropX)) / 2) * 2,
		y: Math.floor((src.height - height) / 4) * 2,
	};
}

/** How much this source's picture would be enlarged to fill `out` (above 1 is an upscale). */
function enlargement(mode, out, src, target) {
	// The crop keeps the target's aspect to within a pixel of rounding: its height decides
	if (mode === 'crop') return out.height / cropBox(src, target).height;
	// blur_fit's foreground and original are fitted inside the frame
	return Math.min(out.width / src.width, out.height / src.height);
}

/**
 * The size every clip of a reframed export is drawn at (titles too), AUN-SHORTS-EXTRACT SE5: the target
 * (for `original`, the first source fitted inside the spec's size), shrunk until no source is upscaled.
 * Without `reframe`, the spec's own size (the letterbox).
 * @param {{ width: number, height: number, reframe?: { mode: string, aspect?: string, cropX?: number } }} spec
 * @param {{ width: number, height: number }[]} sources display sizes (rotation applied)
 */
export function reframeOutputSize(spec, sources) {
	if (!spec.reframe || !sources.length) return { width: spec.width, height: spec.height };
	const { mode } = spec.reframe;
	const target = reframeTarget(spec);
	const [first] = sources;
	const fit = Math.min(1, spec.width / first.width, spec.height / first.height);
	const base = mode === 'original' ? { width: first.width * fit, height: first.height * fit } : target;
	const shrink = Math.min(1, ...sources.map((src) => 1 / enlargement(mode, base, src, target)));
	const width = evenDown(base.width * shrink);
	const height = evenDown(base.height * shrink);
	// Never wider than the narrowest crop window (rounding must not upscale it by a pixel)
	return mode === 'crop' ? { width: Math.min(width, ...sources.map((src) => cropBox(src, target).width)), height } : { width, height };
}

/**
 * The filters that turn one decoded source frame into the export's frame (pure; ends in `fps=<fps>` so
 * the timeline can add `:start_time=0`). Without `spec.reframe`, exactly the letterbox exports always
 * had. `out` is reframeOutputSize (default: this source alone); `tag` keeps blur_fit's pad labels
 * unique when several clips are in one graph.
 * @param {{ width: number, height: number, fps: number, reframe?: { mode: 'crop' | 'blur_fit' | 'original', aspect?: '9:16' | '1:1', cropX?: number } }} spec
 * @param {{ width: number, height: number }} src the source's display size
 * @param {{ out?: { width: number, height: number }, tag?: string | number }} [o]
 */
export function buildReframeFilter(spec, src, o = {}) {
	if (!spec.reframe) return letterboxFilter(spec);
	const { width, height } = o.out ?? reframeOutputSize(spec, [src]);
	const end = `setsar=1,fps=${spec.fps}`;
	if (spec.reframe.mode === 'crop') {
		const box = cropBox(src, reframeTarget(spec), spec.reframe.cropX);
		return `crop=${box.width}:${box.height}:${box.x}:${box.y},scale=${width}:${height}:flags=lanczos,${end}`;
	}
	if (spec.reframe.mode === 'blur_fit') {
		const t = o.tag ?? '';
		// The background only needs to be a soft wash: a box blur after the cover crop, darkened so the picture reads
		return [
			`split=2[rfbg${t}][rffg${t}]`,
			`[rfbg${t}]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=luma_radius=min(h\\,w)/20:luma_power=2,eq=brightness=-0.08[rfb${t}]`,
			`[rffg${t}]scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos[rff${t}]`,
			`[rfb${t}][rff${t}]overlay=(W-w)/2:(H-h)/2,${end}`,
		].join(';');
	}
	// original: its own framing, only resized down (never distorted: out keeps the source's aspect)
	return `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,${end}`;
}

/**
 * What the reframe needs to know about each source: its display size and how it becomes SDR BT.709
 * (colour.mjs; an HDR source is tone mapped before it is framed). Throws (fatal) for a source no
 * player shows right.
 */
export async function probeReframeSources(run, inputs, dir) {
	const facts = [];
	for (const input of inputs) {
		const json = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-print_format', 'json', '-show_streams', input]) || '{}');
		const v = (json.streams || [])[0];
		if (!v) throw Object.assign(new Error('no_video'), { fatal: true });
		const rotation = Number(v.tags?.rotate ?? (v.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation ?? 0);
		const plan = colourPlan(colourOf(v));
		if (plan.kind === 'unsupported') throw Object.assign(new Error(plan.reason), { fatal: true });
		let cube;
		if (plan.kind === 'hlg' || plan.kind === 'pq') {
			cube = join(dir, `${plan.kind}.cube`);
			await writeFile(cube, cubeText(plan.kind));
		}
		facts.push({ size: displaySize({ width: v.width, height: v.height, rotation }), sdr: toSdrFilters(plan, { cube }) });
	}
	return facts;
}

/**
 * Render one EDL video lane and its timed title layers into an MP4. Older saved title exports use the full source.
 * Every clip is its own input seeked with -ss before -i, so a source given as a URL (a kept original through
 * openOriginalInput, a Studio export or Bunny's MP4) is read only around the clip's range.
 * With `spec.reframe` the frame is the reframed size (reframeOutputSize), not spec.width × spec.height.
 */
export async function renderStudioTitles(run, spec, { dir, source, inputs = [source], logoPath, output }) {
	let logo;
	if (logoPath) {
		const thumbnail = join(dir, 'logo.png');
		await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', logoPath,
			'-vf', "scale='min(512,iw)':-1", '-frames:v', '1', '-update', '1', thumbnail]);
		logo = { file: thumbnail, ...await pngSize(thumbnail) };
	}
	const clipTimeline = !!spec.clips?.length;
	let normalize = () => letterboxFilter(spec);
	if (spec.reframe) {
		// A Short (AUN-SHORTS-EXTRACT): every source framed into one portrait size, tone mapped first when HDR
		const used = clipTimeline ? [...new Set(spec.clips.map(({ source: index }) => index))] : [0];
		const facts = await probeReframeSources(run, used.map((index) => clipTimeline ? inputs[index] : source), dir);
		const bySource = new Map(used.map((index, i) => [index, facts[i]]));
		const out = reframeOutputSize(spec, facts.map(({ size }) => size));
		const asked = spec;
		normalize = (index = 0, tag = 0) => {
			const { size, sdr } = bySource.get(index);
			return `${sdr ? `${sdr},` : ''}${buildReframeFilter(asked, size, { out, tag })}`;
		};
		// Titles, gaps and the overlay are drawn at the reframed size
		spec = { ...spec, width: out.width, height: out.height };
	}
	const overlay = await buildOverlay(run, spec, dir, logo);
	const filters = clipTimeline ? await timelineFilters(run, spec, inputs, normalize) : [`[0:v]${normalize()}[base]`];
	// Independent, seekable demuxers let concat consume each clip in timeline order without buffering other ranges.
	const clipInputs = clipTimeline ? spec.clips.flatMap((clip) => [
		'-threads', '1', '-ss', seconds(clip.inMs), '-to', seconds(clip.outMs), '-i', inputs[clip.source],
	]) : ['-i', source];
	if (overlay) filters.push(`[base][${clipTimeline ? spec.clips.length : 1}:v:0]overlay=eof_action=pass[picture]`);
	const args = [
		...clipInputs,
		...(overlay ? ['-f', 'concat', '-safe', '0', '-i', overlay] : []),
		'-filter_complex', filters.join(';'), '-map', overlay ? '[picture]' : '[base]', '-map', clipTimeline ? '[sound]' : '0:a:0?',
	];
	await run('ffmpeg', [
		'-nostdin', '-hide_banner', '-loglevel', 'error', ...args,
		'-map_metadata', '-1', '-map_chapters', '-1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
		'-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output,
	]);
}
