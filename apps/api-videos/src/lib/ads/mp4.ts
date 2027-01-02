/**
 * An ad's video file (docs/features/ads.md §Media): a whole MP4 of at most AD_VIDEO.maxSeconds whose picture every browser
 * we support plays (H.264). Its boxes are walked, never its samples. What people or cameras write beside the video (a
 * place, a name, a comment: `udta`, `meta`, `uuid`) is blanked where it stands, so nothing else in the file moves.
 */
import { AD_VIDEO } from '@al-ummah/shared-types';

export type Mp4Problem = 'invalid_video' | 'video_size' | 'video_long';
type Result = { bytes: Uint8Array; problem: null } | { bytes: null; problem: Mp4Problem };

/** Boxes that only hold other boxes, on the way to a track's format */
const HOLDERS: readonly string[] = ['moov', 'trak', 'mdia', 'minf', 'stbl'];
const ABOUT: readonly string[] = ['udta', 'meta', 'uuid'];
const H264: readonly string[] = ['avc1', 'avc3'];
/** Encoders round the last frame up */
const SLACK_SECONDS = 0.5;

export function cleanMp4(source: Uint8Array): Result {
	const no = (problem: Mp4Problem): Result => ({ bytes: null, problem });
	const bytes = source.slice();
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const name = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
	const seen = new Set<string>();
	let seconds = 0;
	let video = 0;
	let other = 0;

	/** Every box from `at` to `end`; false when one does not fit */
	const walk = (at: number, end: number): boolean => {
		while (at < end) {
			if (end - at < 8) return false;
			let size = view.getUint32(at);
			let head = 8;
			if (size === 1) {
				if (end - at < 16 || view.getUint32(at + 8) !== 0) return false;
				size = view.getUint32(at + 12);
				head = 16;
			} else if (size === 0) size = end - at;
			if (size < head || at + size > end) return false;
			const type = name(at + 4);
			const body = at + head;
			const next = at + size;
			seen.add(type);
			if (HOLDERS.includes(type)) {
				if (!walk(body, next)) return false;
			} else if (ABOUT.includes(type)) {
				bytes.set([0x66, 0x72, 0x65, 0x65], at + 4); // "free"
				bytes.fill(0, body, next);
			} else if (type === 'mvhd') {
				const long = bytes[body] === 1;
				if (next - body < (long ? 32 : 20)) return false;
				const scale = view.getUint32(body + (long ? 20 : 12));
				const length = long ? view.getUint32(body + 24) * 2 ** 32 + view.getUint32(body + 28) : view.getUint32(body + 16);
				seconds = length / scale;
			} else if (type === 'stsd') {
				if (next - body < 16) return false;
				const format = name(body + 12);
				if (H264.includes(format)) video++;
				else if (format !== 'mp4a') other++;
			}
			at = next;
		}
		return true;
	};
	if (bytes.length < 12 || name(4) !== 'ftyp' || !walk(0, bytes.length)) return no('invalid_video');
	if (!seen.has('mdat') || seen.has('moof') || video !== 1 || other || !(seconds > 0) || !Number.isFinite(seconds)) return no('invalid_video');
	return seconds > AD_VIDEO.maxSeconds + SLACK_SECONDS ? no('video_long') : { bytes, problem: null };
}
