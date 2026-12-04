import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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
		filters.push(`[${inputIndex}:v:0]setpts=PTS/${clip.speed},${normalize}:start_time=0,tpad=stop_mode=clone:stop_duration=${length},trim=duration=${length}[v${index}]`);
		filters.push(audioStreams.get(clip.source)
			? `[${inputIndex}:a:0]aresample=48000:async=1:first_pts=0,${tempo(clip.speed)},volume=${clip.volume},aformat=channel_layouts=stereo,apad,atrim=duration=${length}[a${index}]`
			: `anullsrc=r=48000:cl=stereo:d=${length}[a${index}]`);
		pairs.push(`[v${index}][a${index}]`);
		cursor = clip.timelineStartMs + clip.durationMs;
	}
	filters.push(`${pairs.join('')}concat=n=${pairs.length}:v=1:a=1[base][sound]`);
	return filters;
}

/** Render one EDL video lane and its timed title layers into an MP4. Older saved title exports use the full source. */
export async function renderStudioTitles(run, spec, { dir, source, inputs = [source], logoPath, output }) {
	let logo;
	if (logoPath) {
		const thumbnail = join(dir, 'logo.png');
		await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', logoPath,
			'-vf', "scale='min(512,iw)':-1", '-frames:v', '1', '-update', '1', thumbnail]);
		logo = { file: thumbnail, ...await pngSize(thumbnail) };
	}
	const overlay = await buildOverlay(run, spec, dir, logo);
	const { width, height, fps } = spec;
	const normalize = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}`;
	const clipTimeline = !!spec.clips?.length;
	const filters = clipTimeline ? await timelineFilters(run, spec, inputs, normalize) : [`[0:v]${normalize}[base]`];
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
