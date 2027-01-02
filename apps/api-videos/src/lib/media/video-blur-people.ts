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
	/** Somebody it did not follow, or took for a man */
	missed: { atMs: number; box: Box }[];
	/** Around these moments all of the picture is blurred */
	whole: { atMs: number; marginMs: number }[];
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
/** Somebody who was marked by hand, and whom the check did not follow, is blurred for so long before and after */
export const MARKED_MS = 5000;
export const NOTHING: VideoDecision = { people: [], missed: [], whole: [] };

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

/** What the version is made from. What the check found is not changed. */
export function decidedPlaces(found: WomenPlaces, { people, missed, whole }: VideoDecision): WomenPlaces {
	const tracks = found.tracks.map((track) => ({ ...track }));
	const marked: Track[] = [];
	const set = ({ atMs, box }: { atMs: number; box: number[] }, blurred: boolean) => {
		const one = whoIs(tracks, atMs, box);
		if (one) one.blur = one.at.map(() => blurred);
		else if (blurred) marked.push({ at: [Math.max(0, atMs - MARKED_MS), atMs + MARKED_MS], box: [[...box], [...box]], blur: [true, true] });
	};
	// Who is to be blurred counts last, should two decisions be about the same person
	for (const one of people.filter((p) => p.show)) set(one, false);
	for (const one of [...people.filter((p) => !p.show), ...missed]) set(one, true);
	return { tracks: [...tracks, ...marked], ...(whole.length ? { whole: whole.map(({ atMs, marginMs }) => ({ from: Math.max(0, atMs - marginMs), to: atMs + marginMs })) } : {}) };
}

export const blursAnybody = ({ tracks, whole }: WomenPlaces): boolean => !!whole?.length || tracks.some((t) => t.blur.some(Boolean));

/** For the team: everybody the check followed, in its order, as they are blurred now. */
export function peopleOf(found: WomenPlaces, decision: VideoDecision): Person[] {
	const now = decidedPlaces(found, decision).tracks;
	return found.tracks.map(({ at, box }, i) => {
		const middle = at.length >> 1;
		return { n: i + 1, fromMs: at[0]!, toMs: at.at(-1)!, atMs: at[middle]!, box: box[middle] as Box, blurred: now[i]!.blur.some(Boolean) };
	});
}
