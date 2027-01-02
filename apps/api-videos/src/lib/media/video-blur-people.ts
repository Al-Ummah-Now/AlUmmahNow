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
/** Somebody, by where they are every few seconds. To be blurred: everybody who may be it. To be shown: only who is at two places that follow each other, and only between them */
export interface Said {
	show: boolean;
	places: Place[];
}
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
/** Somebody's places are kept so often, and for a long time at most so many */
const EVERY_MS = 3000;
const PLACES = 300;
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

type Stretch = [fromMs: number, toMs: number];
/** The box around everywhere somebody is: most of two never meet, and need no closer look */
function around(boxes: readonly (readonly number[])[]): Box {
	const all: Box = [1, 1, 0, 0];
	for (const b of boxes) for (const i of [0, 1, 2, 3]) all[i] = i < 2 ? Math.min(all[i]!, b[i]!) : Math.max(all[i]!, b[i]!);
	return all;
}
const meet = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** Who in the list is meant, by their place in it, and when. In the check that was decided about it is one alone; a later one may have them in parts, or together with somebody else. */
function meant(tracks: readonly Track[], { show, places }: Said, everywhere: readonly Box[] = tracks.map((t) => around(t.box))): Map<number, Stretch[]> {
	const out = new Map<number, Stretch[]>();
	const whole = around(places.map((p) => p.box));
	const near: { i: number; parts: number[] }[] = [];
	tracks.forEach((track, i) => {
		if (!meet(everywhere[i]!, whole)) return;
		const parts = places.map((place) => partAt(track, place));
		if (parts.some((part) => part >= SAME)) near.push({ i, parts });
	});
	const [first, last] = [places[0]!.atMs, places.at(-1)!.atMs];
	const very = near.find(({ parts }) => parts.every((part) => part >= EXACT));
	if (very) return out.set(very.i, [show ? [first, last] : [-Infinity, Infinity]]);
	const add = (i: number, stretch: Stretch) => void out.set(i, [...(out.get(i) ?? []), stretch]);
	if (show) {
		for (let k = 0; k < Math.max(1, places.length - 1); k++) {
			const next = Math.min(k + 1, places.length - 1);
			const part = (one: { parts: number[] }) => Math.min(one.parts[k]!, one.parts[next]!);
			const fit = near.filter((one) => part(one) >= SAME_TO_SHOW);
			// More than one that it could be: nobody, but for the very same
			const same = fit.length === 1 ? fit : fit.filter((one) => part(one) >= EXACT);
			if (same.length === 1) add(same[0]!.i, [places[k]!.atMs, places[next]!.atMs]);
		}
		return out;
	}
	for (const { i, parts } of near) {
		const { at } = tracks[i]!;
		const there = places.filter(({ atMs }) => atMs >= at[0]! - NEAR_MS && atMs <= at.at(-1)! + NEAR_MS).length;
		// At most of the places: it is all them. At a few: around those, as somebody else may only have passed
		if (parts.filter((part) => part >= SAME).length * 2 >= there) add(i, [-Infinity, Infinity]);
		else parts.forEach((part, k) => {
			const step = (places[k + 1]?.atMs ?? places[k]!.atMs) - places[k]!.atMs || places[k]!.atMs - places[k - 1]!.atMs;
			if (part >= SAME) add(i, [places[k - 1]?.atMs ?? places[k]!.atMs - step, places[k + 1]?.atMs ?? places[k]!.atMs + step]);
		});
	}
	return out;
}
const within = (stretches: readonly Stretch[], ms: number) => stretches.some(([from, to]) => ms >= from && ms <= to);

/** What is kept of a decision about somebody the check followed */
export function saidOf({ at, box }: Pick<Track, 'at' | 'box'>, show: boolean): Said {
	const step = Math.max(EVERY_MS, (at.at(-1)! - at[0]!) / (PLACES - 1));
	const looks: number[] = [];
	at.forEach((ms, i) => {
		if (!i || i === at.length - 1 || ms - at[looks.at(-1)!]! >= step) looks.push(i);
	});
	return { show, places: looks.map((i) => ({ atMs: at[i]!, box: box[i]!.map((v) => Math.round(v * 1e5) / 1e5) as Box })) };
}

/** What a decision may take in the database, in characters: it is there twice, with its undo */
export const MOST_KEPT = 600_000;
/** With so many people for so long that it would not fit, their places are kept less often */
export function thatFits(people: Said[], most = MOST_KEPT): Said[] {
	let kept = people;
	while (JSON.stringify(kept).length > most && kept.some((said) => said.places.length > 2)) kept = kept.map((said) => ({ ...said, places: said.places.filter((_, i, all) => i % 2 === 0 || i === all.length - 1) }));
	return kept;
}

/** What was said before about others than these, in the order of the list. Of somebody whom this check has in parts, what was said about the other parts stays. */
export function saidOfOthers({ tracks }: WomenPlaces, before: readonly Said[], now: ReadonlySet<number>): Said[] {
	const everywhere = tracks.map((t) => around(t.box));
	return before.flatMap((said) => {
		const who = [...meant(tracks, said, everywhere)];
		if (!who.some(([i]) => now.has(i + 1))) return [said];
		return who.filter(([i]) => !now.has(i + 1)).flatMap(([i, stretches]) => {
			const { at, box } = tracks[i]!;
			return stretches.flatMap((stretch) => {
				const looks = at.flatMap((ms, n) => (within([stretch], ms) ? [n] : []));
				return looks.length ? [saidOf({ at: looks.map((n) => at[n]!), box: looks.map((n) => box[n]!) }, said.show)] : [];
			});
		});
	});
}

/** What the version is made from: the places that were found, as decided, and those that were marked. What the check found is not changed. */
export function decidedPlaces(found: WomenPlaces, { all, people, marks }: VideoDecision): WomenPlaces {
	const tracks = found.tracks.map((track) => (all ? { ...track, blur: track.at.map(() => false) } : { ...track }));
	const everywhere = tracks.map((t) => around(t.box));
	// Who is to be blurred counts last, should two decisions be about the same person
	for (const said of [...people].sort((a, b) => Number(b.show) - Number(a.show))) {
		for (const [i, stretches] of meant(tracks, said, everywhere)) tracks[i]!.blur = tracks[i]!.at.map((ms, n) => (within(stretches, ms) ? !said.show : tracks[i]!.blur[n]!));
	}
	return { tracks: [...tracks, ...marks.map(({ fromMs, toMs, box }) => ({ at: [fromMs, toMs], box: [[...box], [...box]], blur: [true, true] }))] };
}

/** The same for all places that give the same picture, in whatever order and whoever is shown beside them. Null: nobody is blurred. */
export async function printOf({ tracks }: WomenPlaces): Promise<string | null> {
	const blurred = tracks.filter((t) => t.blur.some(Boolean)).map(({ at, box, blur }) => JSON.stringify([at, box, blur])).sort();
	if (!blurred.length) return null;
	return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(blurred.join('\n'))))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** As apps/media/container/women.mjs makes its masks (a test compares them): their longer side, what is added around a place, its soft edge in places of the mask, and how far apart two marks may be in one mask:
 * each lasts 200 ms longer at both ends, and a mask 100 ms */
const MASK_SIDE = 128;
const PAD = 0.08;
const EDGE = 5;
const AROUND_MS = 500;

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
