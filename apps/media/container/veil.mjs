// The fully blurred version of a finished rendition (docs/features/blur-women.md §The fully blurred version): one small
// size made from the smallest rung, and the sound as it is. The picture is first made so small that nobody can be
// made out, and only then large again.
import { AUDIO_GROUP, AUDIO_RENDITION, GOP_SECONDS, hlsArgs, masterVariants } from './ladder.mjs';
import { packageMaster } from './audio.mjs';
import { SDR_END } from './colour.mjs';

/** Its master that names the separate sound tracks (shared-types BLUR_AUDIO_MASTER), and the id of the video's own sound among them */
export const VEIL_AUDIO_MASTER = 'master_a1.m3u8';
export const ORIGINAL_TRACK = 'orig';
/** The folder of its one size, named like a rung */
export const VEIL_RUNG = '240p';
const SHORT_SIDE = 240;
/**
 * What is left of the picture: 4 x 2 dots of a wide video. Chosen on close-ups of women in nine clips: with 18 on the short side hair and
 * shoulders could be made out, with 4 and 3 still that somebody sits there; with 2 only colours are left.
 */
const DOTS = 2;

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Dots and size for a picture of this shape. */
export function veilSize({ width, height }) {
	const short = Math.min(width, height);
	const by = (side, round) => ({ width: round((width / short) * side), height: round((height / short) * side) });
	return { dots: by(DOTS, Math.round), size: by(SHORT_SIDE, even) };
}

// Made large in two steps: in one, the few dots leave stripes
const blur = (dots, size) => `scale=${dots.width}:${dots.height}:flags=area,scale=${dots.width * 6}:${dots.height * 6}:flags=bilinear,gblur=sigma=4,scale=${size.width}:${size.height}:flags=bicubic`;

/** The smallest rung of a master playlist, and where its sound is: shared, in the rung itself (older renditions), or nowhere. */
export function veilSource(master, shared) {
	const rungs = masterVariants(master).map(({ rung, attrs }) => {
		const [width, height] = String(attrs.RESOLUTION || '').split('x').map(Number);
		return { rung, width, height, sound: /mp4a\./.test(attrs.CODECS || '') };
	}).filter((r) => r.width > 0 && r.height > 0).sort((a, b) => a.width * a.height - b.width * b.height);
	const smallest = rungs[0];
	if (!smallest) return null;
	return { ...smallest, audio: shared ? AUDIO_RENDITION : smallest.sound ? smallest.rung : null };
}

/**
 * `from`: the rendition's folder or address.
 * @param {{ from: string, out: string, source: NonNullable<ReturnType<typeof veilSource>> }} o
 */
export function veilArgs({ from, out, source }) {
	const input = (dir) => ['-allowed_extensions', 'ALL', '-i', `${from}/${dir}/index.m3u8`];
	const { dots, size } = veilSize(source);
	const apart = source.audio && source.audio !== source.rung;
	return [
		'-hide_banner', '-nostdin', '-y', ...input(source.rung), ...(apart ? input(source.audio) : []),
		'-filter_complex', `[0:v]${blur(dots, size)},format=yuv420p,${SDR_END}[v]`,
		'-map', '[v]', '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'veryfast', '-crf', '23', '-maxrate', '300k', '-bufsize', '600k',
		...(source.audio ? ['-map', `${apart ? 1 : 0}:a:0`, '-c:a', 'copy'] : []),
		'-sc_threshold', '0', '-force_key_frames', `expr:gte(t,n_forced*${GOP_SECONDS})`,
		...hlsArgs(out),
		'-var_stream_map', source.audio ? `a:0,agroup:${AUDIO_GROUP},name:${AUDIO_RENDITION} v:0,agroup:${AUDIO_GROUP},name:${VEIL_RUNG}` : `v:0,name:${VEIL_RUNG}`,
		`${out}/%v/index.m3u8`,
	];
}

/** The cover: the rendition's own, blurred the same way. */
export function veilCoverArgs({ input, output, source }) {
	const { dots, size } = veilSize(source);
	return ['-hide_banner', '-nostdin', '-y', '-i', input, '-frames:v', '1', '-vf', `${blur(dots, { width: size.width * 2, height: size.height * 2 })},format=yuvj420p`, '-q:v', '4', output];
}

/** The master beside `master` that also names the separate sound tracks (`a/<id>/`). The video's own sound is the one it has already. */
export function veilAudioMaster(master, tracks) {
	return packageMaster({ variants: masterVariants(master), tracks, shared: true }).replace(`URI="a/${ORIGINAL_TRACK}/index.m3u8"`, `URI="${AUDIO_RENDITION}/index.m3u8"`);
}
