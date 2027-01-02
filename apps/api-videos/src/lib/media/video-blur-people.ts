/**
 * What a person decided about the women in a video, put on top of what the check found (docs/features/blur-women.md §Corrections). Everybody is
 * named by where they are at one moment, not by a number, so a decision also fits the places that a later check of the same file finds.
 */
import type { WomenPlaces } from '@al-ummah/shared-types';

type Track = WomenPlaces['tracks'][number];
type Box = [number, number, number, number];
export interface VideoDecision {
	/** People the check followed */
	people: { atMs: number; box: Box; show: boolean }[];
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
/** The share of both places that is common, from which on it is the same person */
const SAME = 0.3;
export const NOTHING: VideoDecision = { people: [], marks: [] };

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

function whoIs(tracks: Track[], atMs: number, box: number[]): Track | undefined {
	let best: { track: Track; part: number } | undefined;
	for (const track of tracks) {
		const i = lookAt(track, atMs);
		if (Math.abs(track.at[i]! - atMs) > NEAR_MS) continue;
		const part = common(track.box[i]!, box);
		if (part >= SAME && part > (best?.part ?? 0)) best = { track, part };
	}
	return best?.track;
}

/** The number of whoever is at that place then. 0: nobody the check followed */
export const numberAt = (found: WomenPlaces, { atMs, box }: { atMs: number; box: number[] }): number => found.tracks.indexOf(whoIs(found.tracks, atMs, box)!) + 1;

/** What the version is made from: the places that were found, as decided, and those that were marked. What the check found is not changed. */
export function decidedPlaces(found: WomenPlaces, { people, marks }: VideoDecision): WomenPlaces {
	const tracks = found.tracks.map((track) => ({ ...track }));
	// Who is to be blurred counts last, should two decisions be about the same person
	for (const { atMs, box, show } of [...people].sort((a, b) => Number(b.show) - Number(a.show))) {
		const one = whoIs(tracks, atMs, box);
		if (one) one.blur = one.at.map(() => !show);
	}
	return { tracks: [...tracks, ...marks.map(({ fromMs, toMs, box }) => ({ at: [fromMs, toMs], box: [[...box], [...box]], blur: [true, true] }))] };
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
