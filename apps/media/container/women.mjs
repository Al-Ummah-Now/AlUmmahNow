// The version of a video with only the women blurred (docs/features/blur-women.md §The blurred version). The check says where
// each woman is and when; a small grey picture, ten a second, tells FFmpeg which places show the blurred picture.
import { AUDIO_GROUP, AUDIO_RENDITION, GOP_SECONDS, hlsArgs, ladderFor, masterVariants, RUNGS } from './ladder.mjs';
import { packageMaster } from './audio.mjs';
import { SDR_END } from './colour.mjs';

/** Masks a second. Each covers everywhere she is until the next one, so a slower mask blurs a little more, never less */
export const MASKS_A_SECOND = 10;
/** The longer side of a mask */
const MASK_SIDE = 128;
/** Around her place, as a part of its longer side: hair and arms stand out of it, and she moves between two looks */
const PAD = 0.08;
/** So many places of the mask around that fade from blurred to clear */
const FADE = 2;
/** Between two looks, and before the first and after the last one, she may be there unseen (check.py LOOKS_A_SECOND) */
const LOOK_MS = 200;
/** What is left of the picture where she is: 2 dots on its shorter side. With 3 it could still be made out that somebody sits there, with 18 hair and shoulders */
const DOTS = 2;

/** Its master that names the separate sound tracks (shared-types BLUR_AUDIO_MASTER), and the id of the video's own sound among them */
export const WOMEN_AUDIO_MASTER = 'master_a1.m3u8';
export const ORIGINAL_TRACK = 'orig';

/** What of a rendition is read: the smallest size that is enough for the largest one made, and where its sound is: shared, in that size itself (older renditions), or nowhere. */
export function womenSource(master, shared) {
	const rungs = masterVariants(master).map(({ rung, attrs }) => {
		const [width, height] = String(attrs.RESOLUTION || '').split('x').map(Number);
		return { rung, width, height, sound: /mp4a\./.test(attrs.CODECS || '') };
	}).filter((r) => r.width > 0 && r.height > 0).sort((a, b) => a.width * a.height - b.width * b.height);
	const one = rungs.find((r) => Math.min(r.width, r.height) >= RUNGS[RUNGS.length - 1].short) ?? rungs[rungs.length - 1];
	return one ? { ...one, audio: shared ? AUDIO_RENDITION : one.sound ? one.rung : null } : null;
}

/** The master beside `master` that also names the separate sound tracks (`a/<id>/`). The video's own sound is the one it has already. */
export function womenAudioMaster(master, tracks) {
	return packageMaster({ variants: masterVariants(master), tracks, shared: true }).replace(`URI="a/${ORIGINAL_TRACK}/index.m3u8"`, `URI="${AUDIO_RENDITION}/index.m3u8"`);
}

/** The size of a mask for a picture of this shape. */
export function maskSize({ width, height }) {
	const by = MASK_SIDE / Math.max(width, height);
	return { width: Math.max(2, Math.round(width * by)), height: Math.max(2, Math.round(height * by)) };
}

/**
 * Where to blur, as stretches: from `from` to `to` (ms) she goes from `a` to `b` ([left, top, right, bottom], 0 to 1).
 * A track has its looks (`at`, `box`, `blur`); a stretch is blurred when either of its ends is. `whole`: times in which all of
 * the picture is, which only a person decides.
 */
export function stretches({ tracks, whole = [] }) {
	const out = whole.map(({ from, to }) => ({ from, to, whole: true }));
	for (const { at, box, blur } of tracks) {
		at.forEach((t, i) => {
			if (blur[i] && i === 0) out.push({ from: t - LOOK_MS, to: t, a: box[0], b: box[0] });
			if (i && (blur[i] || blur[i - 1])) out.push({ from: at[i - 1], to: t, a: box[i - 1], b: box[i] });
			if (blur[i] && i === at.length - 1) out.push({ from: t, to: t + LOOK_MS, a: box[i], b: box[i] });
		});
	}
	return out.sort((x, y) => x.from - y.from);
}

/** All the masks of the video, one after the other, each a grey picture of `size`: 255 is blurred. */
export function* masks(places, { size, source, durationMs }) {
	const step = 1000 / MASKS_A_SECOND;
	const list = stretches(places);
	// The length on the record can be too short, and she is blurred to her last look
	const end = list.reduce((last, s) => Math.max(last, s.to), durationMs);
	let next = 0;
	let live = [];
	const { width: W, height: H } = size;
	// One more than it needs: the last one stands for what is left
	for (let n = 0; n <= Math.ceil(end / step); n++) {
		const from = n * step;
		const to = from + step;
		while (next < list.length && list[next].from < to) live.push(list[next++]);
		live = live.filter((s) => s.to > from);
		const mask = Buffer.alloc(W * H);
		for (const s of live) {
			if (s.whole) {
				mask.fill(255);
				break;
			}
			const at = (t) => {
				const k = Math.min(1, Math.max(0, (t - s.from) / Math.max(1, s.to - s.from)));
				return s.a.map((v, i) => v + (s.b[i] - v) * k);
			};
			const [p, q] = [at(from), at(to)];
			const box = [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[2], q[2]), Math.max(p[3], q[3])];
			const pad = PAD * Math.max((box[2] - box[0]) * source.width, (box[3] - box[1]) * source.height);
			const [x, y] = [pad / source.width, pad / source.height];
			// What fades is outside of her place: the fade, and one more as the mask is made large with soft edges
			const more = FADE + 1;
			const [x0, y0] = [Math.max(0, Math.floor((box[0] - x) * W) - more), Math.max(0, Math.floor((box[1] - y) * H) - more)];
			const [x1, y1] = [Math.min(W, Math.ceil((box[2] + x) * W) + more), Math.min(H, Math.ceil((box[3] + y) * H) + more)];
			for (let row = y0; row < y1; row++) if (x1 > x0) mask.fill(255, row * W + x0, row * W + x1);
		}
		yield mask;
	}
}

// Made large in two steps: in one, the few dots leave stripes
const dotsOf = ({ width, height }, short = Math.min(width, height)) => ({ width: Math.max(1, Math.round((width / short) * DOTS)), height: Math.max(1, Math.round((height / short) * DOTS)) });
const blurOf = (size, dots = dotsOf(size)) => `scale=${dots.width}:${dots.height}:flags=area,scale=${dots.width * 6}:${dots.height * 6}:flags=bilinear,gblur=sigma=4,scale=${size.width}:${size.height}:flags=bicubic`;

/**
 * The picture of `v` with the places of `m` blurred, at `size`. The edge of each place fades over FADE of the mask's own dots. It ends with
 * the picture (`shortest`): after the last mask that one stays, and masks beyond the end add nothing.
 */
export const womenFilter = (v, m, size, out) => `[${v}]scale=${size.width}:${size.height}:flags=bicubic,format=yuv420p,split[clear][b];[b]${blurOf(size)}[soft];[${m}]boxblur=${FADE}:1,scale=${size.width}:${size.height}:flags=bilinear,format=gray[mask];[soft][mask]alphamerge[over];[clear][over]overlay=shortest=1:format=yuv420[${out}]`;

/**
 * FFmpeg's arguments; the masks go to its standard input. Its sizes are the ones of every video (ladder.mjs), so that text in it stays readable on a large screen. `input`: the rung to blur, `audio`: where the sound is, copied.
 *
 * Every time stays what it is in the rendition (`-copyts`, and no rounding of the picture's), or a sound that begins later than the picture
 * would go out of step, and so would the separate sound tracks, which are copied beside it. `start`: when the picture begins (seconds); the check counts
 * from its first picture, so the masks begin there. `reorders`: the rendition has B-frames. They move the start, so one without them gets none.
 * @param {{ input: string, audio?: string, out: string, source: { width: number, height: number }, start?: number, reorders?: boolean }} o
 */
export function womenArgs({ input, audio, out, source, start = 0, reorders = true }) {
	const sizes = ladderFor(source);
	const top = sizes[sizes.length - 1];
	const mask = maskSize(source);
	const read = (from) => ['-allowed_extensions', 'ALL', '-i', from];
	const apart = audio && audio !== input;
	return [
		'-hide_banner', '-y', '-copyts', ...(/\.m3u8$/.test(input) ? read(input) : ['-i', input]),
		'-f', 'rawvideo', '-pixel_format', 'gray', '-video_size', `${mask.width}x${mask.height}`, '-framerate', String(MASKS_A_SECOND), '-i', 'pipe:0',
		...(apart ? read(audio) : []),
		'-filter_complex', [
			// Not `-itsoffset`: that counts in masks, and until the first one all of the picture is blurred. A hair before the picture, as the times are rounded
			`[1:v]settb=AVTB,setpts=PTS+${Math.max(0, start - 0.001)}/TB[places]`,
			womenFilter('0:v', 'places', top, 'done'),
			`[done]split=${sizes.length}${sizes.map((_, i) => `[s${i}]`).join('')}`,
			...sizes.map((s, i) => `[s${i}]scale=${s.width}:${s.height}:flags=bicubic,format=yuv420p,${SDR_END}[v${i}]`),
		].join(';'),
		...sizes.flatMap((s, i) => ['-map', `[v${i}]`, `-c:v:${i}`, 'libx264', `-profile:v:${i}`, Math.min(s.width, s.height) >= 720 ? 'high' : 'main', `-crf:v:${i}`, '23', `-maxrate:v:${i}`, String(s.maxrate), `-bufsize:v:${i}`, String(s.maxrate * 2)]),
		...(audio ? ['-map', `${apart ? 2 : 0}:a:0`, '-c:a', 'copy'] : []),
		'-fps_mode', 'passthrough', '-enc_time_base:v', 'demux', ...(reorders ? [] : ['-bf', '0']),
		'-preset', 'veryfast', '-sc_threshold', '0', '-force_key_frames', `expr:gte(t,n_forced*${GOP_SECONDS})`,
		...hlsArgs(out),
		'-var_stream_map', [...(audio ? [`a:0,agroup:${AUDIO_GROUP},name:${AUDIO_RENDITION}`] : []), ...sizes.map((s, i) => `v:${i}${audio ? `,agroup:${AUDIO_GROUP}` : ''},name:${s.name}`)].join(' '),
		`${out}/%v/index.m3u8`,
	];
}
