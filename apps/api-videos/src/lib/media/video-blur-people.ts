/**
 * What a person decided about the women in a video, put on top of what the check found (docs/features/blur-women.md §Corrections). Everybody is
 * named by where they are at one moment, not by a number, so a decision also fits the places that a later check of the same file finds.
 */
import type { WomenPlaces } from '@al-ummah/shared-types';

type Track = WomenPlaces['tracks'][number];
type Box = [number, number, number, number];
interface Place {
	atMs: number;
	box: Box;
}
/** To be blurred: whoever is at that place then. To be shown: only who is at all of these places, and only from the first to the last moment */
export type Said = (Place & { show: false }) | { show: true; fromMs: number; toMs: number; places: Place[] };
export interface VideoDecision {
	/** "No woman in this video": nobody that a check finds is blurred, but for who is named in `people` */
	all?: true;
	/** People the check followed */
	people: Said[];
	/** Places that a person marked, for somebody the check missed: the box is blurred all of that time. Who moves has several */
	marks: Mark[];
}
export interface Mark {
	fromMs: number;
	toMs: number;
	box: Box;
}
/** Somebody in the video, by the number the team sees */
export interface Person {
	n: number;
	fromMs: number;
	toMs: number;
	/** Where they are in the middle of that time */
	atMs: number;
	box: Box;
	blurred: boolean;
}

/** A look further away than this says nothing about the moment */
const NEAR_MS = 1000;
/** The share of both places that is common, from which on it may be the same person: to blur somebody, and to show somebody */
const SAME = 0.3;
const SAME_TO_SHOW = 0.5;
/** From here on it is the very same place, as the check that was decided about found it */
const EXACT = 0.99;
/** Places kept of somebody who is shown */
const PLACES = 7;
export const NOTHING: VideoDecision = { people: [], marks: [] };
export const EVERYBODY_SHOWN: VideoDecision = { all: true, people: [], marks: [] };

function common(a: number[], b: number[]): number {
	const side = (i: 0 | 1) => Math.max(0, Math.min(a[i + 2]!, b[i + 2]!) - Math.max(a[i]!, b[i]!));
	const size = (p: number[]) => Math.max(0, p[2]! - p[0]!) * Math.max(0, p[3]! - p[1]!);
	const both = side(0) * side(1);
	return both ? both / (size(a) + size(b) - both) : 0;
}

/** The look nearest to a moment. `at` goes up. */
function lookAt({ at }: Track, ms: number): number {
	let [low, high] = [0, at.length - 1];
	while (low < high) {
		const mid = (low + high) >> 1;
		if (at[mid]! < ms) low = mid + 1;
		else high = mid;
	}
	return low && ms - at[low - 1]! <= at[low]! - ms ? low - 1 : low;
}

const partAt = (track: Track, { atMs, box }: Place): number => {
	if (track.at[0]! - atMs > NEAR_MS || atMs - track.at.at(-1)! > NEAR_MS) return 0;
	const i = lookAt(track, atMs);
	return Math.abs(track.at[i]! - atMs) > NEAR_MS ? 0 : common(track.box[i]!, box);
};

/** Who is meant, by the place in the list. -1: nobody, or to show somebody, more than one it could be */
function whoIs(tracks: readonly Track[], said: Said): number {
	const places = said.show ? said.places : [said as Place];
	const same = said.show ? SAME_TO_SHOW : SAME;
	let best = { i: -1, part: 0 };
	let others = 0;
	tracks.forEach((track, i) => {
		let part = 1;
		for (const place of places) {
			part = Math.min(part, partAt(track, place));
			if (part < same) return;
		}
		others++;
		if (part > best.part) best = { i, part };
	});
	return said.show && others > 1 && best.part < EXACT ? -1 : best.i;
}

/** What is kept of a decision about somebody the check followed */
export function saidOf({ at, box }: Track, show: boolean): Said {
	const place = (i: number): Place => ({ atMs: at[i]!, box: box[i]!.map((v) => Math.round(v * 1e5) / 1e5) as Box });
	if (!show) return { ...place(at.length >> 1), show: false };
	const looks = new Set(Array.from({ length: PLACES }, (_, n) => Math.round((n * (at.length - 1)) / (PLACES - 1))));
	return { show: true, fromMs: at[0]!, toMs: at.at(-1)!, places: [...looks].map(place) };
}

/** What was said before about others than these, in the order of the list */
export const saidOfOthers = (found: WomenPlaces, before: readonly Said[], now: ReadonlySet<number>): Said[] => before.filter((said) => !now.has(whoIs(found.tracks, said) + 1));

/** What the version is made from: the places that were found, as decided, and those that were marked. What the check found is not changed. */
export function decidedPlaces(found: WomenPlaces, { all, people, marks }: VideoDecision): WomenPlaces {
	const tracks = found.tracks.map((track) => (all ? { ...track, blur: track.at.map(() => false) } : { ...track }));
	// Who is to be blurred counts last, should two decisions be about the same person
	for (const said of [...people].sort((a, b) => Number(b.show) - Number(a.show))) {
		const one = tracks[whoIs(tracks, said)];
		if (one) one.blur = one.at.map((ms, i) => (said.show ? one.blur[i]! && (ms < said.fromMs || ms > said.toMs) : true));
	}
	return { tracks: [...tracks, ...marks.map(({ fromMs, toMs, box }) => ({ at: [fromMs, toMs], box: [[...box], [...box]], blur: [true, true] }))] };
}

/** The same for all places that give the same picture, in whatever order and whoever is shown beside them. Null: nobody is blurred. */
export async function printOf({ tracks }: WomenPlaces): Promise<string | null> {
	const blurred = tracks.filter((t) => t.blur.some(Boolean)).map(({ at, box, blur }) => JSON.stringify([at, box, blur])).sort();
	if (!blurred.length) return null;
	return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(blurred.join('\n'))))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** As apps/media/container/women.mjs makes its masks (a test compares them): their longer side, what is added around a place, its soft edge in places of the mask, and the time around it */
const MASK_SIDE = 128;
const PAD = 0.08;
const EDGE = 5;
const AROUND_MS = 300;

/** The largest part of the picture that these marks blur together at any moment, with what is added around each. */
export function coveredBy(marks: readonly Mark[], { width, height }: { width: number; height: number }): number {
	const by = MASK_SIDE / Math.max(width, height);
	const [W, H] = [Math.max(2, Math.round(width * by)), Math.max(2, Math.round(height * by))];
	let most = 0;
	// It is the most when one begins
	for (const { fromMs } of marks) {
		const mask = new Uint8Array(W * H);
		for (const { box: [x0, y0, x1, y1] } of marks.filter((m) => m.fromMs <= fromMs + AROUND_MS && m.toMs >= fromMs - AROUND_MS)) {
			const pad = PAD * Math.max((x1 - x0) * width, (y1 - y0) * height);
			const [left, right] = [Math.max(0, Math.floor((x0 - pad / width) * W) - EDGE), Math.min(W, Math.ceil((x1 + pad / width) * W) + EDGE)];
			const [top, bottom] = [Math.max(0, Math.floor((y0 - pad / height) * H) - EDGE), Math.min(H, Math.ceil((y1 + pad / height) * H) + EDGE)];
			for (let row = top; row < bottom; row++) mask.fill(1, row * W + left, row * W + right);
		}
		most = Math.max(most, mask.reduce((sum, v) => sum + v, 0) / mask.length);
	}
	return most;
}

export const blursAnybody = ({ tracks }: WomenPlaces): boolean => tracks.some((t) => t.blur.some(Boolean));

/** For the team: everybody the check followed, in its order, as they are blurred now. */
export function peopleOf(found: WomenPlaces, decision: VideoDecision): Person[] {
	const now = decidedPlaces(found, decision).tracks;
	return found.tracks.map(({ at, box }, i) => {
		const middle = at.length >> 1;
		return { n: i + 1, fromMs: at[0]!, toMs: at.at(-1)!, atMs: at[middle]!, box: box[middle] as Box, blurred: now[i]!.blur.some(Boolean) };
	});
}
