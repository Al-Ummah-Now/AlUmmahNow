/** What the team decides about the women in a video: who is blurred then, when a version is made for it, and that it lasts. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { blurPlay, forgetFeatureSwitches, isWomenJobMessage, writeFeatureSwitch, type WomenPlaces } from '@al-ummah/shared-types';
import { blurWomenOn, forgetBlurWomen } from '../src/lib/blur-women';
import { caseFor, CorrectionError, decideCorrection, finishCorrections, MARK_MARGIN_MS, readCorrection, requestCorrection, saveVideoCheck, TELL_MS, tellOwners, undoDecision, type Decision } from '../src/lib/media/blur-corrections';
import { applyVersionReport, checkFirst, forgetVideoBlur, orderVersion, playsAlready, remakeForTracks, versionForDecision, versionWanted, versionWork } from '../src/lib/media/video-blur-make';
import { blursAnybody, coveredBy, decidedPlaces, EVERYBODY_SHOWN, NOTHING, peopleOf, printOf, saidOf, saidOfOthers, thatFits } from '../src/lib/media/video-blur-people';
import { checksOverview, nextVideo, recheckVideos, saveCheck } from '../src/lib/media/video-blur-queue';
import { maskSize, masks } from '../../media/container/women.mjs';
import { askAsOwner, MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2027-01-20T12:00:00Z');
const ID = '912859ed-e618-4d04-8438-874a74a251dd';
type Box = [number, number, number, number];
const LEFT: Box = [0.1, 0.1, 0.3, 0.9];
const RIGHT: Box = [0.6, 0.1, 0.8, 0.9];
const at = [0, 10_000, 20_000];
const track = (box: Box, blur: boolean) => ({ at, box: [box, box, box], blur: [blur, blur, blur] });
/** 1: a woman on the left. 2: a man on the right */
const MIDDLE: Box = [0.4, 0, 0.5, 1];
const mark = (ms: number, margin = 1000, box = MIDDLE) => ({ fromMs: ms - margin, toMs: ms + margin, box });
const marks = (ms: number, margin = 1000) => ({ people: { people: [], marks: [mark(ms, margin)] } });
/** That place, as the maker of the version reads it */
const marked = (ms: number, margin = 1000, box = MIDDLE) => ({ at: [ms - margin, ms + margin], box: [box, box], blur: [true, true] });
const PLACES: WomenPlaces = { tracks: [track(LEFT, true), track(RIGHT, false)] };

describe('a decision on top of what the check found', () => {
	const blurred = (p: WomenPlaces) => p.tracks.map((t) => t.blur.every(Boolean));
	const show = (box: Box, [from, to] = [0, 20_000]) => ({ show: true, places: [from, (from + to) / 2, to].map((atMs) => ({ atMs, box })) });
	const blur = (atMs: number, box: Box) => ({ show: false, places: [{ atMs, box }] });
	const shownAs = (found: WomenPlaces, ...people: Parameters<typeof decidedPlaces>[1]['people']) => decidedPlaces(found, { ...NOTHING, people }).tracks.map((t) => t.blur);
	it('shows or blurs the one who is at that place then', () => {
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people: [show([0.12, 0.1, 0.32, 0.9])] })), [false, false]);
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people: [blur(9900, RIGHT)] })), [true, true], 'somebody it took for a man');
		assert.deepEqual(blurred(PLACES), [true, false], 'what was found is not changed');
	});
	it('blurs a marked place beside what was found, which stays as it is; nobody to show there changes nothing', () => {
		assert.deepEqual(decidedPlaces(PLACES, { ...NOTHING, marks: [mark(2000), mark(4000, 1000, RIGHT)] }).tracks, [...PLACES.tracks, marked(2000), marked(4000, 1000, RIGHT)]);
		for (const [who, why] of [[show([0.2, 0.1, 0.4, 0.9]), 'close beside her'], [show(LEFT, [15_000, 25_000]), 'when nobody looked'], [show(MIDDLE), 'where nobody is']] as const) assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people: [who] })), [true, false], why);
	});
	it('to show somebody all places have to be theirs, and only that time is shown', () => {
		const YES = [true, true, true];
		// A new check follows a woman who only crosses the place where he was
		const crossing = { tracks: [{ at, box: [RIGHT, LEFT, RIGHT], blur: YES }] };
		assert.deepEqual(shownAs(crossing, show(LEFT)), [YES]);
		// It follows him, and then a woman who comes to his place
		const longer = { tracks: [{ at: [0, 10_000, 20_000, 30_000], box: [LEFT, LEFT, LEFT, LEFT], blur: [true, true, true, true] }] };
		assert.deepEqual(shownAs(longer, show(LEFT)), [[false, false, false, true]]);
		// It could be either of two: neither is shown
		const near: Box = [0.13, 0.1, 0.33, 0.9];
		const other: Box = [0.07, 0.1, 0.27, 0.9];
		assert.deepEqual(shownAs({ tracks: [track(near, true), track(other, true)] }, show(LEFT)), [YES, YES]);
		// But in the check that was decided about it is known who is meant
		const two = { tracks: [track(LEFT, true), track(near, true)] };
		assert.deepEqual(shownAs(two, saidOf(two.tracks[0]!, true, two.tracks.slice(1))), [[false, false, false], YES]);
		// To blur somebody one place is enough
		assert.deepEqual(shownAs({ tracks: [{ ...crossing.tracks[0]!, blur: [false, false, false] }] }, blur(10_000, LEFT)), [YES]);
	});
	// Somebody who is looked at every second, by where they are then
	const looks = (boxes: Box[], blur: boolean, from = 0) => ({ at: boxes.map((_, i) => from + i * 1000), box: boxes, blur: boxes.map(() => blur) });
	const stay = (box: Box, n: number): Box[] => Array.from({ length: n }, () => box);
	it('a track that joins two people shows only the one who was decided about, also where the other one is there for a few seconds', () => {
		const he = looks(stay(LEFT, 61), true);
		// The new check follows him, from 20 to 29 s a woman on the right, and then him again
		const joined = looks([...stay(LEFT, 20), ...stay(RIGHT, 10), ...stay(LEFT, 31)], true);
		const [after] = shownAs({ tracks: [joined] }, saidOf(he, true, []));
		assert.ok(after!.slice(20, 30).every(Boolean), 'she stays blurred');
		assert.ok(after!.slice(0, 18).concat(after!.slice(33)).every((b) => !b), 'he is shown');
	});
	it('one fitting place shows nobody, and nobody is shown beyond the last', () => {
		const he = looks(stay(LEFT, 61), true);
		const passes = looks([...stay(RIGHT, 30), LEFT, ...stay(RIGHT, 30)], true);
		assert.ok(shownAs({ tracks: [passes] }, saidOf(he, true, []))[0]!.every(Boolean));
		const longer = shownAs({ tracks: [looks(stay([0.11, 0.1, 0.31, 0.9], 90), true)] }, saidOf(he, true, []))[0]!;
		assert.deepEqual([longer.slice(0, 61).some(Boolean), longer.slice(61).every(Boolean)], [false, true]);
	});
	it('who was shown stays shown where a new check has them in two parts', () => {
		const parts = { tracks: [looks(stay([0.11, 0.1, 0.31, 0.9], 30), true), looks(stay([0.11, 0.1, 0.31, 0.9], 31), true, 30_000)] };
		for (const part of shownAs(parts, saidOf(looks(stay(LEFT, 61), true), true, []))) assert.ok(part.filter(Boolean).length <= 3, String(part));
	});
	it('who is to be blurred is blurred in every part of them, and of two who may be it both are', () => {
		const her = saidOf(looks(stay(LEFT, 61), false), false, []);
		const parts = { tracks: [0, 20_000, 40_000].map((from) => looks(stay([0.12, 0.1, 0.32, 0.9], 20), false, from)) };
		assert.ok(shownAs(parts, her).flat().every(Boolean));
		const two = { tracks: [looks(stay([0.12, 0.1, 0.32, 0.9], 61), false), looks(stay([0.05, 0.1, 0.25, 0.9], 61), false)] };
		assert.ok(shownAs(two, her).flat().every(Boolean));
		// Somebody who only passes her is not blurred for all of the video
		const passes = { tracks: [looks([...stay(RIGHT, 30), ...stay([0.12, 0.1, 0.32, 0.9], 3), ...stay(RIGHT, 28)], false)] };
		const [he] = shownAs(passes, her);
		assert.deepEqual([he!.slice(30, 33).every(Boolean), he!.slice(0, 26).some(Boolean), he!.slice(37).some(Boolean)], [true, false, false]);
		// In the check that was decided about she alone is meant, however near somebody else is
		const crowd = { tracks: [looks(stay(LEFT, 61), false), looks(stay([0.12, 0.1, 0.32, 0.9], 61), false)] };
		assert.deepEqual(shownAs(crowd, her).map((b) => b.some(Boolean)), [true, false]);
	});
	it('a new decision about one part of somebody leaves what was said about the other parts', () => {
		const parts = { tracks: [looks(stay([0.12, 0.1, 0.32, 0.9], 30), false), looks(stay([0.12, 0.1, 0.32, 0.9], 30), false, 30_000)] };
		const her = saidOf(looks(stay(LEFT, 60), false), false, []);
		const now = [...saidOfOthers(parts, [her], new Set([1])), saidOf(parts.tracks[0]!, true, [])];
		assert.deepEqual(shownAs(parts, ...now).map((b) => b.some(Boolean)), [false, true]);
		assert.deepEqual(saidOfOthers(parts, [her], new Set([3])), [her]);
	});
	it('places are kept every few seconds, and fewer of each when there are too many', () => {
		const said = saidOf(looks(stay(LEFT, 61), true), true, []);
		assert.ok(said.places.every(({ atMs }, i) => !i || atMs - said.places[i - 1]!.atMs <= 3000));
		assert.equal(said.places.at(-1)!.atMs, 60_000);
		const few = thatFits([said, said], 500);
		assert.ok(JSON.stringify(few).length <= 500 && few.every((s) => s.places[0]!.atMs === 0 && s.places.at(-1)!.atMs === 60_000), JSON.stringify(few));
		assert.ok(saidOf(looks(stay(LEFT, 7200), true), true, []).places.length <= 301);
	});
	// An hour of somebody who stays: their places are kept 12 seconds apart
	const HOUR = 3600;
	it('in a long video somebody else who is there between two places is not shown, however a new check joins them', () => {
		const he = saidOf(looks(stay(LEFT, HOUR), true), true, []);
		const step = he.places[1]!.atMs - he.places[0]!.atMs;
		assert.ok(step > 10_000, String(step));
		const from = he.places[40]!.atMs / 1000 + 1;
		const joined = looks(stay(LEFT, HOUR), true);
		for (let s = from; s < from + 10; s++) joined.box[s] = RIGHT;
		const [after] = shownAs({ tracks: [joined] }, he);
		assert.ok(after!.slice(from, from + 10).every(Boolean), 'she stays blurred');
		assert.ok(after!.filter(Boolean).length < 2 * step / 1000, 'and he is shown but around her');
		// Who walks from one of the two places to the other is at neither for a while
		const walks = { show: true, places: [{ atMs: 0, box: LEFT }, { atMs: 12_000, box: RIGHT }] };
		assert.ok(shownAs({ tracks: [looks(Array.from({ length: 13 }, (_, i) => LEFT.map((v, n) => v + ((RIGHT[n]! - v) * i) / 12) as Box), true)] }, walks)[0]!.every(Boolean), 'in doubt blurred');
	});
	it('in a long video every part of who is to be blurred is blurred, also one between two places, and where she goes', () => {
		const her = saidOf(looks(stay(LEFT, HOUR), false), false, []);
		const parts = { tracks: Array.from({ length: HOUR / 4 }, (_, i) => looks(stay([0.12, 0.1, 0.32, 0.9], 4), false, i * 4000)) };
		assert.ok(shownAs(parts, her).flat().every(Boolean));
		// Nobody else is, also close to where she is, but for who is at her place
		assert.ok(!shownAs({ tracks: parts.tracks.map((t) => ({ ...t, box: stay([0.25, 0.1, 0.45, 0.9], 4) })) }, her).flat().some(Boolean));
		// A small one in front of her, who stays, is somebody else
		assert.ok(!shownAs({ tracks: [looks(stay([0.18, 0.4, 0.24, 0.6], 4), false, 4000)] }, her).flat().some(Boolean));
		const goes = { show: false, places: [{ atMs: 0, box: LEFT }, { atMs: 24_000, box: RIGHT }] };
		const on = (box: Box, from = 10_000) => shownAs({ tracks: [looks(stay(box, 4), false, from)] }, goes)[0]!.every(Boolean);
		assert.deepEqual([on([0.35, 0.1, 0.55, 0.9]), on([0.5, 0.1, 0.7, 0.9], 2000), on([0.5, 0.1, 0.7, 0.9], 26_000), on([0.85, 0.1, 0.99, 0.9]), on([0.35, 0.1, 0.55, 0.9], 2000)], [true, true, false, false, true]);
	});
	it('a man who is shown gives his place to no woman close beside him, whom alone a later check finds', () => {
		const near: Box = [0.14, 0.1, 0.34, 0.9];
		const crowd = [looks(stay(LEFT, 61), true), looks([...stay(RIGHT, 30), ...stay(near, 31)], true)];
		const he = saidOf(crowd[0]!, true, crowd.slice(1));
		const later = { tracks: [looks(stay(near, 61), true), looks(stay(MIDDLE, 61), true)] };
		const [she, other] = shownAs(later, he);
		assert.ok(she!.slice(29).every(Boolean) && other!.every(Boolean));
		assert.ok(!she!.slice(0, 26).some(Boolean), 'where he was alone it is he');
		// Kept less often it is in doubt all the same; and in the check that was decided about he is shown
		const [few] = thatFits([he], 400);
		assert.ok(few!.places.length < he.places.length && shownAs(later, few!)[0]!.slice(29).every(Boolean));
		for (const said of [he, few!]) assert.deepEqual(shownAs({ tracks: crowd }, said).map((b) => b.some(Boolean)), [false, true]);
		// What is said anew about a part of him, after a decision about the other one, knows it too
		const parts = [looks(stay(LEFT, 30), true), looks(stay(LEFT, 31), true, 30_000), looks(stay(near, 31), true, 30_000)];
		const [rest] = saidOfOthers({ tracks: parts }, [{ show: true, places: he.places.map(({ atMs, box }) => ({ atMs, box })) }], new Set([1]));
		assert.ok(rest!.places.length > 5 && rest!.places.every((p) => p.doubt), JSON.stringify(rest));
		assert.deepEqual(shownAs({ tracks: parts }, rest!).map((b) => b.some(Boolean)), [true, false, true]);
	});
	it('somebody just beside him is in doubt as well, and of two who are nearly as close to his place neither is shown', () => {
		const moved = (by: number): Box => [0.1 + by, 0.1, 0.3 + by, 0.9];
		// They have 0.29 in common
		const beside = looks(stay(moved(0.11), 61), true);
		const he = saidOf(looks(stay(LEFT, 61), true), true, [beside]);
		assert.ok(he.places.slice(0, -1).every((p) => p.doubt));
		assert.ok(shownAs({ tracks: [looks(stay(moved(0.05), 61), true)] }, he)[0]!.every(Boolean), 'she may be the one who is found');
		assert.ok(!saidOf(looks(stay(LEFT, 61), true), true, [looks(stay(moved(0.15), 61), true)]).places.some((p) => p.doubt));
		const alone = saidOf(looks(stay(LEFT, 61), true), true, []);
		const found = (...by: number[]) => shownAs({ tracks: by.map((b) => looks(stay(moved(b), 61), true)) }, alone).map((b) => b.some((v) => !v));
		// 0.6 and 0.48, then 0.9 and 0.48 in common with his place
		assert.deepEqual([found(0.05, 0.07), found(0.01, 0.07), found(0.05)], [[false, false], [true, false], [true]]);
		// She comes only at the end of him
		const late = shownAs({ tracks: [looks(stay(moved(0.05), 61), true), looks(stay(moved(0.07), 11), true, 50_000)] }, alone)[0]!;
		assert.deepEqual([late.slice(0, 46).some(Boolean), late.slice(49).every(Boolean)], [false, true]);
	});
	it('of two who follow each other at the same place the one who was meant is blurred, and not the one before', () => {
		const two = [{ ...looks(stay(LEFT, 1), false), at: [0, 1000, 2000, 3000, 3800], box: stay(LEFT, 5), blur: [false, false, false, false, false] }, { at: [4000, 4300, 4600], box: stay(LEFT, 3), blur: [false, false, false] }];
		assert.deepEqual(shownAs({ tracks: two }, saidOf(two[1]!, false, [two[0]!])).map((b) => b.some(Boolean)), [false, true]);
		assert.deepEqual(shownAs({ tracks: [...two].reverse() }, saidOf(two[1]!, false, [two[0]!])).map((b) => b.some(Boolean)), [true, false]);
	});
	it('of an older record with one place or none: to be blurred is who may be it, and nobody is shown', () => {
		const old = (show: boolean, more: object) => ({ show, ...more }) as unknown as Parameters<typeof shownAs>[1];
		const none = [true, true, true];
		for (const more of [{ places: [] }, {}]) {
			assert.deepEqual(shownAs(PLACES, old(true, more)), [none, [false, false, false]]);
			assert.deepEqual(shownAs(PLACES, old(false, more)), [none, none]);
			assert.equal(saidOfOthers(PLACES, [old(true, more)], new Set([1])).length, 1);
			assert.equal(thatFits([old(true, more), saidOf(PLACES.tracks[0]!, true, [])], 100).length, 2);
		}
		for (const more of [{ places: [{ atMs: 9900, box: RIGHT }] }, { atMs: 9900, box: RIGHT }]) {
			assert.deepEqual(shownAs({ tracks: [...PLACES.tracks, track(MIDDLE, false)] }, old(false, more)), [none, none, [false, false, false]]);
			assert.deepEqual(shownAs({ tracks: [track(RIGHT, true)] }, old(true, more)), [none]);
		}
	});
	it('two marks a little apart are in one mask of the maker, and count together', () => {
		const shape = { width: 1920, height: 1080 };
		for (const gap of [301, 350, 400, 450, 499]) {
			const list = [{ fromMs: 1000, toMs: 3000, box: [0, 0, 0.5, 1] as Box }, { fromMs: 3000 + gap, toMs: 5000 + gap, box: [0.5, 0, 1, 1] as Box }];
			assert.ok(coveredBy(list, shape) > 0.8, String(gap));
			assert.ok(coveredBy([{ ...list[0]!, fromMs: 3000 + gap, toMs: 5000 + gap }, { ...list[1]!, fromMs: 1000, toMs: 3000 }], shape) > 0.8, 'the other way round');
			for (let shift = 0; shift < 100; shift += 7) {
				const moved = list.map((m) => ({ ...m, fromMs: m.fromMs + shift, toMs: m.toMs + shift }));
				for (const mask of masks(decidedPlaces({ tracks: [] }, { ...NOTHING, marks: moved }), { size: maskSize(shape), source: shape, durationMs: 8000 })) {
					const most = (mask as Buffer).filter(Boolean).length / mask.length;
					assert.ok(coveredBy(moved, shape) >= most, `${gap} ${shift}`);
				}
			}
		}
	});
	it('blurs rather than shows where two say different things', () => {
		for (const people of [[blur(0, LEFT), show(LEFT)], [show(LEFT), blur(0, LEFT)]]) assert.deepEqual(blurred(decidedPlaces(PLACES, { ...NOTHING, people })), [true, false]);
		assert.deepEqual(blurred(decidedPlaces(PLACES, { ...EVERYBODY_SHOWN, people: [blur(0, LEFT)] })), [true, false]);
		assert.deepEqual([blursAnybody({ tracks: [] }), blursAnybody(PLACES), blursAnybody(decidedPlaces(PLACES, EVERYBODY_SHOWN)), blursAnybody(decidedPlaces({ tracks: [] }, { ...NOTHING, marks: [mark(1000)] }))], [false, true, false, true]);
	});
	it('the same picture has the same print, in whatever order and whoever is shown beside it', async () => {
		const [a, b] = [mark(1000), mark(5000, 1000, RIGHT)];
		const print = (marks: (typeof a)[], found = PLACES) => printOf(decidedPlaces(found, { ...NOTHING, marks }));
		assert.equal(await print([a, b]), await print([b, a]));
		assert.equal(await print([a]), await print([a], { tracks: [PLACES.tracks[0]!] }));
		assert.notEqual(await print([a]), await print([b]));
		assert.equal(await printOf({ tracks: [track(LEFT, false)] }), null);
	});
	it('what marks cover together is what the maker of the version blurs, never less', () => {
		const shapes = [{ width: 1920, height: 1080 }, { width: 608, height: 1080 }];
		const lists = [[mark(2000, 1000, [0, 0.1, 1, 0.9])], [mark(2000, 1000, [0, 0, 0.5, 1]), mark(3500, 1000, [0.5, 0, 1, 1])], [mark(2000, 1000, [0, 0, 0.5, 1]), mark(9000, 1000, [0.5, 0, 1, 1])], [mark(2000)]];
		for (const shape of shapes) for (const list of lists) {
			const size = maskSize(shape);
			let most = 0;
			for (const mask of masks(decidedPlaces({ tracks: [] }, { ...NOTHING, marks: list }), { size, source: shape, durationMs: 12_000 })) most = Math.max(most, (mask as Buffer).filter(Boolean).length / mask.length);
			const said = coveredBy(list, shape);
			assert.ok(said >= most && said < most + 0.13, `${said} ${most}`);
		}
		assert.deepEqual(lists.map((list) => coveredBy(list, shapes[0]!) > 0.8), [true, true, false, false]);
	});
	it('a thousand people and two hundred names take no long time', () => {
		const long = Array.from({ length: 600 }, (_, i) => i * 1000);
		const crowd = { tracks: Array.from({ length: 1000 }, (_, i) => { const box: Box = [(i % 40) / 50, Math.floor(i / 40) / 30, (i % 40) / 50 + 0.02, Math.floor(i / 40) / 30 + 0.03]; return { at: long, box: long.map(() => box), blur: long.map(() => true) }; }) };
		const people = crowd.tracks.slice(0, 200).map((t) => saidOf(t, true, []));
		const from = performance.now();
		assert.equal(saidOfOthers(crowd, people, new Set(people.map((_, i) => i + 1))).length, 0);
		assert.equal(decidedPlaces(crowd, { ...NOTHING, people }).tracks.filter((t) => !t.blur.some(Boolean)).length, 200);
		assert.ok(performance.now() - from < 1500, String(performance.now() - from));
	});
	it('the team sees everybody by number, as they are blurred now', () => {
		assert.deepEqual(peopleOf(PLACES, { ...NOTHING, people: [blur(10_000, RIGHT)] }), [
			{ n: 1, fromMs: 0, toMs: 20_000, atMs: 10_000, box: LEFT, blurred: true }, { n: 2, fromMs: 0, toMs: 20_000, atMs: 10_000, box: RIGHT, blurred: true }]);
	});
});

beforeEach(() => {
	forgetFeatureSwitches();
	forgetBlurWomen();
});

async function setup(found: WomenPlaces | null | 'unchecked' = PLACES) {
	const rev = 'aaaaaaaa11111111';
	const env = {
		videos: new MemoryBucket(), global_settings: new MemoryBucket(), MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(), TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		queue: new MemoryQueue(), channels: new MemoryBucket(), SEARCH_DB: new SqliteD1() as never, MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	} as any;
	const real = env.MEDIA_PRIVATE.get.bind(env.MEDIA_PRIVATE);
	env.MEDIA_PRIVATE.get = async (key: string) => { const o = await real(key); return o && { ...o, body: await o.text() }; };
	await writeFeatureSwitch(env, { key: 'blurWomen', enabled: true, expectedVersion: 0, actorId: 'usr_admin1', currentStored: false });
	forgetFeatureSwitches();
	forgetBlurWomen();
	await blurWomenOn(env);
	// A private one, so that no files move
	await env.videos.put(ID, JSON.stringify({
		id: ID, userId: 'owner', title: 't', visibility: 'private', isPublic: false, uploadStatus: 'ready', media: { providers: { r2: { status: 'ready' } } },
		r2: { status: 'ready', jobId: 'encode-1', rev, access: 'priv', attempts: 1, queuedAt: 'x', readyAt: 'x', result: { rungs: [{ name: '360p', width: 640, height: 360, maxrate: 1, bandwidth: 1, bytes: 1, segments: 1 }], objects: 1, bytes: 1, durationSeconds: 60, source: {}, timings: {}, thumbnail: 'thumb.jpg' } },
	}));
	await env.SEARCH_DB.prepare('INSERT INTO search_videos (id, visible, views, created_at, payload) VALUES (?, 1, 0, ?, ?)').bind(ID, NOW, JSON.stringify({ id: ID })).run();
	await env.SEARCH_DB.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at, duration_seconds) VALUES (?, 'encode-1', 'ready', 'priv', 'x', 'x', 60)").bind(ID).run();
	const read = async () => JSON.parse(env.videos.store.get(ID));
	const row = () => env.SEARCH_DB.prepare('SELECT * FROM video_blur WHERE video_id = ?').bind(ID).first() as Promise<any>;
	const one = () => env.SEARCH_DB.prepare('SELECT * FROM blur_cases WHERE subject = ?').bind(ID).first() as Promise<any>;
	const sent = () => env.TRANSCODE_QUEUE.messages.map((m: any) => m.body ?? m).filter(isWomenJobMessage) as { videoId: string; jobId: string; stop?: true }[];
	const jobs = () => sent().filter((m) => !m.stop);
	const stopped = () => sent().filter((m) => m.stop).map((m) => m.jobId);
	/** apps/media makes the last version that was ordered: what it was told to blur */
	const make = async () => {
		const job = jobs().at(-1)!;
		const work = (await versionWork(env, job, NOW))!;
		assert.ok(work);
		const places = JSON.parse(env.MEDIA_PRIVATE.store.get(work.places)) as WomenPlaces;
		await env.MEDIA_PRIVATE.put(`priv/${ID}/${work.rev}/master.m3u8`, 'blurred');
		assert.deepEqual(await applyVersionReport(env, { videoId: ID, jobId: job.jobId, rev: work.rev, type: 'ready' }, NOW), { applied: true });
		return places;
	};
	const check = async (places: WomenPlaces | null) => saveCheck(env, (await nextVideo(env, 7000, NOW))!.jobId, places ? { result: 'women', places } : { result: 'none' }, 60, NOW);
	if (found !== 'unchecked') {
		await check(found);
		if (found) await make();
	}
	const decide = async (decision: Decision, more: object = {}, now = NOW) => {
		const id = await caseFor(env, 'video', ID, now);
		return { id, ...(await decideCorrection(env, { id, actorId: 'mod', decision, version: (await one()).version, ...more }, now)) };
	};
	const placeFiles = () => [...env.MEDIA_PRIVATE.store.keys()].filter((k: string) => k.includes('/places/')).length;
	const plays = async () => blurPlay(await read()).play;
	return { env, read, row, one, jobs, stopped, make, check, decide, placeFiles, plays };
}
const refused = (code: string) => (error: unknown) => error instanceof CorrectionError && error.code === code;

describe('a decision about a video', () => {
	it('person by person: what plays stays until the new version is there, and the case is done with it', async () => {
		const s = await setup();
		const before = (await s.read()).womenBlur.blurred.rev;
		const { id, applied } = await s.decide('people', { people: { people: [{ n: 1, show: true }, { n: 2, show: false }], marks: [] } });
		assert.deepEqual([applied, s.jobs().length, (await s.read()).womenBlur.blurred.rev], ['waits', 2, before]);
		assert.deepEqual((await readCorrection(s.env, id, NOW)).video!.people.map((p) => p.blurred), [false, true]);
		assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, true]);
		assert.notEqual((await s.read()).womenBlur.blurred.rev, before);
		assert.deepEqual([(await s.one()).apply, blurPlay(await s.read()).play], ['done', 'blurred']);
		// Somebody else is decided about later: the first one stays as decided
		await s.decide('people', { people: { people: [{ n: 2, show: true }], marks: [mark(50_000, 1000, RIGHT)] } });
		assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, false, true]);
		await assert.rejects(s.decide('people', { people: { people: [{ n: 3, show: true }], marks: [] } }), refused('nothing_to_correct'));
		await assert.rejects(s.decide('people', { people: { people: [], marks: [mark(61_000)] } }), refused('past_end'));
	});

	it('with everybody shown nobody is blurred, and nothing is made', async () => {
		const s = await setup();
		const { applied } = await s.decide('people', { people: { people: [{ n: 1, show: true }], marks: [] } });
		assert.deepEqual([applied, s.jobs().length, (await s.read()).womenBlur.result, blurPlay(await s.read()).play], ['done', 1, 'none', 'clear']);
	});

	it('a marked place, which a video has to have: the team sees the times of the reports, and nothing is blurred by those alone', async () => {
		const s = await setup(null);
		for (const [userId, atMs] of [['a', undefined], ['b', 30_000], ['c', 90_000]] as const) await askAsOwner(s.env, ID, userId, () => requestCorrection(s.env, { kind: 'video', subject: ID, userId, want: 'blur', atMs }, NOW));
		await assert.rejects(s.decide('blur'), refused('no_place'));
		assert.equal(s.jobs().length, 0);
		const { id } = await s.decide('people', marks(30_000, MARK_MARGIN_MS));
		const seen = await readCorrection(s.env, id, NOW);
		assert.deepEqual([seen.requests.map((r) => r.atMs), seen.video], [[null, 30_000, 60_000], { check: 'done', failed: false, people: [], marks: [mark(30_000, 10_000)], marginMs: 10_000 }], 'never after its end');
		assert.equal(blurPlay(await s.read()).play, 'clear', 'until it is there');
		assert.deepEqual(await s.make(), { tracks: [marked(30_000, 10_000)] });
		assert.equal(blurPlay(await s.read()).play, 'blurred');
		await assert.rejects(s.decide('people', marks(30_000, 10_000)), refused('nothing_to_correct'), 'it is so already');
		// Those sent now are all there are; one ends with the video
		await s.decide('people', { people: { people: [], marks: [mark(59_500)] } });
		assert.deepEqual(await s.make(), { tracks: [{ ...marked(59_500), at: [58_500, 60_000] }] });
		// None any more: nobody is blurred
		assert.equal((await s.decide('people', { people: { people: [], marks: [] } })).applied, 'done');
		assert.equal(blurPlay(await s.read()).play, 'clear');
	});

	it('stays after a new check of the same file, whatever that finds, and ends with another file', async () => {
		for (const found of [{ tracks: [track(RIGHT, false), track([0.11, 0.1, 0.31, 0.9], true)] }, null]) {
			const s = await setup();
			await s.decide('people', { people: { people: [{ n: 1, show: true }], marks: [mark(30_000)] } });
			await s.make();
			await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
			assert.deepEqual(await s.check(found), { saved: true, making: true });
			const made = await s.make();
			assert.deepEqual(made.tracks.filter((t) => t.blur[0]), [marked(30_000)], 'she has another number now');
			assert.equal(blurPlay(await s.read()).play, 'blurred');
			if (found) {
				// By her new number she can be blurred again, whatever was decided by the old one
				await s.decide('people', { people: { people: [{ n: 2, show: false }], marks: [] } });
				assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, true]);
				await s.decide('people', { people: { people: [{ n: 2, show: true }], marks: [mark(30_000)] } });
				assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, false, true]);
			}
			await s.env.videos.put(ID, JSON.stringify({ ...(await s.read()), uploadRound: 1 }));
			await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-2'").run();
			await s.check(PLACES);
			assert.deepEqual([(await s.row()).decided_json, (await s.make()).tracks.map((t) => t.blur[0])], [null, [true, false]]);
		}
	});

	it('its undo makes what was there before, also while the new one is made', async () => {
		for (const late of [false, true]) {
			const s = await setup();
			const { id, version } = await s.decide('people', marks(30_000));
			if (late) await s.make();
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
			// The version of before still plays, or has to be made again
			assert.deepEqual([(await s.one()).apply, s.jobs().length, s.stopped().length], late ? ['waits', 3, 0] : ['done', 2, 1]);
			if (late) assert.deepEqual(await s.make(), PLACES);
			assert.deepEqual([(await s.row()).decided_json, (await s.row()).state, (await s.one()).apply, await s.plays()], [null, 'done', 'done', 'blurred'], String(late));
		}
		// Nobody had been found: nothing is made, and what is under way is not taken
		for (const late of [false, true]) {
			const s = await setup(null);
			const { id, version } = await s.decide('people', marks(30_000));
			if (late) await s.make();
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
			assert.deepEqual([(await s.read()).womenBlur.result, blurPlay(await s.read()).play, s.jobs().length], ['none', 'clear', 1], String(late));
			assert.equal(await versionWork(s.env, s.jobs()[0]!, NOW), null);
		}
	});

	it('`show` and its undo make nothing: the version is still there', async () => {
		const s = await setup();
		const { id, version } = await s.decide('show');
		assert.equal(blurPlay(await s.read()).play, 'clear');
		await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
		assert.deepEqual([blurPlay(await s.read()).play, s.jobs().length, (await s.one()).apply], ['blurred', 1, 'done']);
	});

	it('one that waits for its check is refused and checked next', async () => {
		const s = await setup('unchecked');
		await assert.rejects(s.decide('people', marks(1)), refused('not_checked'));
		assert.deepEqual([(await s.row()).rank, (await s.row()).state, s.jobs().length, blurPlay(await s.read()).play], [1, 'waiting', 0, 'clear']);
		await s.check(null);
		assert.equal((await s.row()).rank, 0, 'nobody waits any more');
		assert.equal((await s.decide('people', marks(1))).applied, 'waits');
	});

	/** Its check was given up: it failed twice, or the video is too long */
	const givenUp = async (how: 'failed' | 'long') => {
		const s = await setup('unchecked');
		if (how === 'long') assert.equal(await nextVideo(s.env, 10, NOW), null);
		else for (let tries = 0; tries < 2; tries++) {
			await saveCheck(s.env, (await nextVideo(s.env, 7000, NOW))!.jobId, { result: 'failed', reason: 'x' }, 60, NOW);
			await s.env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = 0').run();
		}
		assert.equal((await s.row()).state, how);
		await askAsOwner(s.env, ID, 'a', () => requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'a', want: 'blur', atMs: 30_000 }, NOW));
		return s;
	};
	it('a check that was given up is not paid for again by looking at the case, which can be closed', async () => {
		for (const how of ['failed', 'long'] as const) for (const decision of ['keep', 'show'] as const) {
			const s = await givenUp(how);
			const { id } = await s.one();
			for (let i = 0; i < 3; i++) assert.equal((await readCorrection(s.env, id, NOW)).video!.check, how);
			assert.deepEqual([(await s.row()).state, await nextVideo(s.env, how === 'long' ? 10 : 7000, NOW)], [how, null]);
			assert.equal((await s.decide(decision)).applied, 'done');
			assert.deepEqual([(await s.one()).status, await s.plays(), (await s.row()).state, s.jobs().length], ['decided', 'clear', how, 0], `${how} ${decision}`);
			assert.equal((await readCorrection(s.env, id, NOW)).video!.check, decision === 'show' ? 'done' : how, 'where a person said that there is no woman, no check is missing');
			// Tried again when somebody asks for it: then it is the next one
			assert.equal(await recheckVideos(s.env, ID, NOW), 1);
			assert.equal((await readCorrection(s.env, id, NOW)).video!.check, decision === 'keep' ? 'waiting' : 'done');
			assert.equal((await s.row()).rank, 1);
			assert.deepEqual(await s.check(PLACES), { saved: true, making: decision === 'keep' });
			if (decision === 'keep') await s.make();
			assert.equal(await s.plays(), decision === 'keep' ? 'blurred' : 'clear', 'a `keep` without a check says nothing about what it finds');
		}
	});
	it('without a check the version is made of marks alone, and again of others; a check that answers later adds who it finds', async () => {
		for (const how of ['failed', 'long'] as const) {
			const s = await givenUp(how);
			assert.equal((await s.decide('people', marks(30_000))).applied, 'waits');
			assert.equal(await s.plays(), 'clear');
			assert.deepEqual(await s.make(), { tracks: [marked(30_000)] });
			assert.deepEqual([(await s.one()).apply, await s.plays()], ['done', 'blurred']);
			const second = await s.decide('people', { people: { people: [], marks: [mark(40_000)] } });
			assert.equal(second.applied, 'waits');
			// It can't be made: "Try again" orders it, and no check
			await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'x', final: true }, NOW);
			const seen = await readCorrection(s.env, second.id, NOW);
			assert.deepEqual([seen.applied, seen.video!.failed], ['failed', true]);
			const ordered = s.jobs().length;
			const both = await Promise.all([recheckVideos(s.env, ID, NOW), recheckVideos(s.env, ID, NOW)]);
			assert.deepEqual([both.sort(), await recheckVideos(s.env, ID, NOW), s.jobs().length - ordered, (await s.row()).state], [[0, 1], 0, 1, 'making'], 'two presses at once order one version');
			assert.deepEqual(await s.make(), { tracks: [marked(40_000)] });
			await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0, tries = 0").run();
			assert.deepEqual(await s.check(PLACES), { saved: true, making: true });
			assert.deepEqual((await s.make()).tracks, [...PLACES.tracks, marked(40_000)]);
		}
	});
	it('the undo of marks without a check goes back to the check that was given up, and pays for no other', async () => {
		for (const how of ['failed', 'long'] as const) {
			const s = await givenUp(how);
			const { id, version } = await s.decide('people', marks(30_000));
			assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'done');
			assert.deepEqual([s.stopped().length, await s.plays(), (await s.one()).status], [1, 'clear', 'open']);
			await readCorrection(s.env, id, NOW);
			assert.equal(await nextVideo(s.env, how === 'long' ? 10 : 7000, NOW), null);
			assert.equal((await readCorrection(s.env, id, NOW)).video!.check, how);
		}
	});
	it('the undo takes away a version that was made of marks alone, and a later `keep` does not bring it back', async () => {
		for (const how of ['failed', 'long'] as const) for (const again of [false, true]) {
			const s = await givenUp(how);
			const { id, version } = await s.decide('people', marks(30_000));
			await s.make();
			assert.equal(await s.plays(), 'blurred');
			// "Try again" meanwhile: that check goes on
			if (again) assert.equal(await recheckVideos(s.env, ID, NOW), 1);
			assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'done');
			const { womenBlur } = await s.read();
			assert.deepEqual([await s.plays(), womenBlur.result, womenBlur.blurred], ['clear', undefined, undefined]);
			if (again) {
				await s.check(PLACES);
				assert.deepEqual(await s.make(), PLACES);
				continue;
			}
			assert.equal(await nextVideo(s.env, how === 'long' ? 10 : 7000, NOW), null);
			const seen = (await readCorrection(s.env, id, NOW)).video!;
			assert.deepEqual([seen.check, seen.marks], [how, []]);
			assert.equal((await s.decide('keep')).applied, 'done');
			assert.deepEqual([await s.plays(), s.jobs().length], ['clear', 1]);
		}
	});
	it('of two decisions about marks alone the undo of the second leaves the first', async () => {
		const s = await givenUp('failed');
		await s.decide('people', marks(30_000));
		await s.make();
		const { id, version } = await s.decide('people', marks(40_000));
		await s.make();
		assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'waits');
		assert.equal(await s.plays(), 'blurred');
		assert.deepEqual(await s.make(), { tracks: [marked(30_000)] });
	});
	it('back to the marks whose version plays: the newer order is stopped, and the one that is there stays as it is', async () => {
		const s = await givenUp('failed');
		await s.decide('people', marks(30_000));
		await s.make();
		await s.decide('people', marks(40_000));
		assert.equal((await s.decide('people', marks(30_000))).applied, 'done');
		assert.deepEqual([s.stopped().length, (await s.row()).state, await s.plays()], [1, 'done', 'blurred']);
	});
	it('"Try again" has a video checked whose version was made of marks alone, and who it finds is blurred beside them', async () => {
		const s = await givenUp('failed');
		const { id } = await s.decide('people', marks(30_000));
		await s.make();
		assert.equal((await readCorrection(s.env, id, NOW)).video!.check, 'failed', 'others there were never looked for');
		assert.equal(await recheckVideos(s.env, ID, NOW), 1);
		assert.deepEqual([(await s.row()).state, (await s.row()).rank, await s.plays()], ['waiting', 1, 'blurred']);
		// Without an answer all stays, and it can be tried again: the same version is not made once more
		for (let tries = 0; tries < 2; tries++) {
			await saveCheck(s.env, (await nextVideo(s.env, 7000, NOW))!.jobId, { result: 'failed', reason: 'x' }, 60, NOW);
			await s.env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = 0').run();
		}
		assert.deepEqual([(await s.row()).state, await recheckVideos(s.env, ID, NOW), (await s.row()).state, s.jobs().length], ['failed', 1, 'waiting', 1]);
		await s.check(PLACES);
		assert.deepEqual((await s.make()).tracks, [...PLACES.tracks, marked(30_000)]);
		assert.equal((await readCorrection(s.env, id, NOW)).video!.check, 'done');
		assert.equal(await recheckVideos(s.env, ID, NOW), 0, 'nothing is left to check');
	});
	it('a check that finds nobody beside the marks pays for no second version of them', async () => {
		const s = await givenUp('failed');
		const { id } = await s.decide('people', marks(30_000));
		await s.make();
		const before = (await s.read()).womenBlur.blurred.rev;
		await recheckVideos(s.env, ID, NOW);
		assert.deepEqual(await s.check(null), { saved: true, making: false });
		assert.deepEqual([s.jobs().length, (await s.row()).state, (await s.read()).womenBlur.blurred.rev, await s.plays(), (await s.one()).apply], [1, 'done', before, 'blurred', 'done']);
		const { check, marks: kept } = (await readCorrection(s.env, id, NOW)).video!;
		assert.deepEqual([check, kept.length], ['done', 1]);
		// Other marks are another version
		assert.equal((await s.decide('people', marks(40_000))).applied, 'waits');
		assert.deepEqual(await s.make(), { tracks: [marked(40_000)] });
		// A decision that waited for this check has its own version made
		const waits = await givenUp('failed');
		await waits.decide('people', marks(30_000));
		await waits.make();
		await recheckVideos(waits.env, ID, NOW);
		assert.equal((await waits.decide('people', marks(40_000))).applied, 'due');
		assert.deepEqual(await waits.check(null), { saved: true, making: true });
		assert.deepEqual(await waits.make(), { tracks: [marked(40_000)] });
	});
	it('sound tracks that came during such a check get into the version after it', async () => {
		const s = await givenUp('failed');
		await s.decide('people', marks(30_000));
		await s.make();
		await recheckVideos(s.env, ID, NOW);
		const { jobId } = (await nextVideo(s.env, 7000, NOW))!;
		const video = await s.read();
		const track = { id: 'dub-ar', language: 'ar', label: 'x', kind: 'dub', status: 'ready', isDefault: false };
		s.env.videos.store.set(ID, JSON.stringify({ ...video, audioPackage: { rev: video.r2.rev, access: video.r2.access, master: 'audio-1.m3u8', trackIds: ['dub-ar'] }, audioTracks: [track] }));
		await remakeForTracks(s.env, ID);
		assert.equal(s.jobs().length, 1, 'the check is under way, and would order one');
		assert.equal((await saveCheck(s.env, jobId, { result: 'none' }, 60, NOW)).saved, true);
		assert.equal(s.jobs().length, 2);
		assert.equal((await versionWork(s.env, s.jobs().at(-1)!, NOW))!.audio?.of, 'audio-1.m3u8');
	});
	it('only the version that plays counts as made already, not one that was ordered after it', async () => {
		const s = await givenUp('failed');
		await s.decide('people', marks(30_000));
		await s.make();
		const decided = JSON.parse((await s.row()).decided_json);
		assert.equal(await playsAlready(s.env, ID, decided), true);
		for (const column of ['rev', 'made_rev']) {
			const was = (await s.row())[column];
			assert.ok(was);
			s.env.SEARCH_DB.db.prepare(`UPDATE video_blur SET ${column} = 'ffffffff99999999'`).run();
			assert.equal(await playsAlready(s.env, ID, decided), false, column);
			s.env.SEARCH_DB.db.prepare(`UPDATE video_blur SET ${column} = ?`).run(was);
		}
		assert.equal(await playsAlready(s.env, ID, decided), true);
	});
	it('women who were found after marks alone, and not placed, are not said to be done', async () => {
		const s = await givenUp('failed');
		await s.decide('people', marks(30_000));
		await s.make();
		await recheckVideos(s.env, ID, NOW);
		const files = s.env.MEDIA_PRIVATE.put;
		for (let tries = 0; tries < 2; tries++) {
			s.env.MEDIA_PRIVATE.put = async () => { throw new Error('away'); };
			await assert.rejects(s.check(PLACES));
			s.env.MEDIA_PRIVATE.put = files;
			await s.env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = 0').run();
		}
		assert.equal(await nextVideo(s.env, 7000, NOW), null);
		assert.equal((await s.decide('keep')).applied, 'due');
		assert.deepEqual([(await s.row()).state, (await s.row()).rank, await s.plays()], ['waiting', 1, 'blurred']);
		await s.check(PLACES);
		assert.deepEqual((await s.make()).tracks, [...PLACES.tracks, marked(30_000)]);
	});

	it('asking again while it waits gives no new tries, and nothing checked is checked again', async () => {
		const s = await setup('unchecked');
		await assert.rejects(caseFor(s.env, 'video', ID, NOW), refused('not_checked'));
		await saveCheck(s.env, (await nextVideo(s.env, 7000, NOW))!.jobId, { result: 'failed', reason: 'x' }, 60, NOW);
		const before = await s.row();
		await assert.rejects(caseFor(s.env, 'video', ID, NOW + 1), refused('not_checked'));
		assert.deepEqual([before.tries, await s.row()], [1, before]);
		const done = await setup();
		await done.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed'").run();
		await checkFirst(done.env, ID, NOW);
		assert.deepEqual([(await done.row()).state, (await done.row()).rank], ['failed', 0]);
	});

	it('an order lasts through an answer that comes before it, and through a new encode', async () => {
		const s = await setup();
		const { id } = await s.decide('people', marks(30_000));
		await s.env.SEARCH_DB.prepare("UPDATE blur_cases SET apply = 'due'").run();
		assert.equal(await saveVideoCheck(s.env, ID, { of: (await s.read()).r2.rev, result: 'women' }, NOW), 'written');
		assert.equal((await s.one()).apply, 'due');
		await s.env.SEARCH_DB.prepare("UPDATE blur_cases SET apply = 'waits'").run();
		const video = await s.read();
		await s.env.videos.put(ID, JSON.stringify({ ...video, r2: { ...video.r2, rev: 'bbbbbbbb22222222' }, womenBlur: { ...video.womenBlur, of: 'bbbbbbbb22222222' } }));
		await readCorrection(s.env, id, NOW).catch(() => undefined);
		await askAsOwner(s.env, ID, 'a', () => requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'a', want: 'blur' }, NOW));
		assert.deepEqual([(await s.one()).of_rev, (await s.one()).apply], ['bbbbbbbb22222222', 'waits']);
	});

	it('a decision is never used for another file, and what the team shows is not made by asking again', async () => {
		const s = await setup();
		await s.decide('people', marks(30_000));
		await s.make();
		const video = await s.read();
		await s.env.videos.put(ID, JSON.stringify({ ...video, uploadRound: 1 }));
		assert.equal(await orderVersion(s.env, ID, undefined, NOW), false);
		const shown = await setup();
		await shown.decide('show');
		await shown.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'failed', error = 'x'").run();
		assert.deepEqual([await recheckVideos(shown.env, ID, NOW), shown.jobs().length], [0, 1]);
	});

	it('a version that ends while a newer one is ordered leaves the case waiting, also when the newer one then fails', async () => {
		const s = await setup();
		const first = await s.decide('people', marks(30_000));
		const job = s.jobs().at(-1)!;
		const { rev } = (await versionWork(s.env, job, NOW))!;
		// The second decision comes when the end of the first version is being written down
		const put = s.env.videos.put.bind(s.env.videos);
		s.env.videos.put = async (...args: unknown[]) => {
			s.env.videos.put = put;
			const done = await put(...args);
			await s.decide('people', { people: { people: [{ n: 2, show: false }], marks: [mark(30_000)] } });
			return done;
		};
		await applyVersionReport(s.env, { videoId: ID, jobId: job.jobId, rev, type: 'ready' }, NOW);
		assert.deepEqual([(await s.one()).apply, s.jobs().length, (await s.row()).job_id], ['waits', 3, s.jobs().at(-1)!.jobId]);
		await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'x', final: true }, NOW);
		assert.equal((await readCorrection(s.env, first.id, NOW)).applied, 'failed');
		assert.equal((await s.decide('keep')).applied, 'waits');
		assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [true, true, true]);
		assert.equal((await s.one()).apply, 'done');
	});

	describe('the notice to the owner who said that somebody is blurred by mistake', () => {
		const asked = async () => {
			const s = await setup();
			await requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'owner', want: 'show' }, NOW);
			const told = async (now = NOW) => {
				await tellOwners(s.env, now + TELL_MS);
				return s.env.queue.messages.splice(0).filter((m: any) => m.payload?.notificationKey?.startsWith('blur')).map(({ payload: p }: any) => [p.recipientUserId, p.notificationKey, p.params.videoTitle, p.actionUrl]);
			};
			const notice = (key: string) => [['owner', key, 't', `/studio/video/${ID}/edit`]];
			return { ...s, told, notice };
		};
		const people = (...list: { n: number; show: boolean }[]) => ({ people: { people: list, marks: [] } });
		it('nobody is blurred any more, or all stays', async () => {
			for (const [decision, key] of [['show', 'blurVideoShown'], ['keep', 'blurVideoKept']] as const) {
				const s = await asked();
				assert.equal((await s.decide(decision)).tellsOwner, true);
				assert.deepEqual(await s.told(-TELL_MS + NOW), []);
				assert.deepEqual(await s.told(), s.notice(key));
				assert.deepEqual(await s.told(NOW + TELL_MS), []);
			}
		});
		it('some are shown: not before the new version plays, also when it failed first', async () => {
			const s = await asked();
			const { id } = await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }));
			assert.deepEqual(await s.told(), []);
			await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'x', final: true }, NOW);
			assert.deepEqual(await s.told(NOW + TELL_MS), []);
			const { applied, tellsOwner } = await readCorrection(s.env, id, NOW);
			assert.deepEqual([applied, tellsOwner], ['failed', true], 'the team sees it');
			await s.decide('keep');
			await s.make();
			assert.deepEqual(await s.told(), s.notice('blurVideoPartly'), 'what the two decisions say together');
		});
		it('only others were blurred: for the owner it stays; everybody shown one by one is all shown', async () => {
			const more = await asked();
			await more.decide('people', people({ n: 2, show: false }));
			await more.make();
			assert.deepEqual(await more.told(), more.notice('blurVideoKept'));
			const all = await asked();
			await all.decide('people', people({ n: 1, show: true }));
			assert.deepEqual(await all.told(), all.notice('blurVideoShown'));
		});
		it('who was told that some are shown hears nothing of a later mark, but again when they ask again or nobody is shown any more', async () => {
			const s = await asked();
			await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }));
			await s.make();
			assert.deepEqual(await s.told(), s.notice('blurVideoPartly'));
			assert.equal((await s.decide('people', marks(30_000), NOW + 1)).tellsOwner, false);
			await s.make();
			assert.deepEqual(await s.told(NOW + 1), []);
			// Undone: what it showed does not count with the next one
			const { id, version } = await s.decide('people', people({ n: 2, show: true }), NOW + 2);
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 3);
			await requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'owner', want: 'show' }, NOW + 4);
			s.env.SEARCH_DB.db.prepare("UPDATE blur_requests SET created_at = ? WHERE user_id = 'owner'").run(NOW + 4);
			await finishCorrections(s.env, NOW + 4);
			assert.equal((await s.decide('keep', {}, NOW + 5)).tellsOwner, true);
			if ((await s.one()).apply === 'waits') await s.make();
			assert.deepEqual(await s.told(NOW + 5), s.notice('blurVideoKept'));
			await s.decide('people', people({ n: 1, show: false }), NOW + 6);
			await s.make();
			assert.deepEqual(await s.told(NOW + 6), [], 'they were told that it stays');
			const back = await asked();
			await back.decide('people', people({ n: 1, show: true }, { n: 2, show: false }));
			await back.make();
			await back.told();
			await back.decide('people', people({ n: 1, show: false }), NOW + 1);
			await back.make();
			assert.deepEqual(await back.told(NOW + 1), back.notice('blurVideoBlurred'), 'not "it stays": some had been shown');
		});
		it('blurred after they were told that nobody is: not said to stay', async () => {
			const s = await asked();
			await s.decide('show');
			assert.deepEqual(await s.told(), s.notice('blurVideoShown'));
			await s.decide('people', marks(30_000), NOW + 1);
			await s.make();
			assert.deepEqual(await s.told(NOW + 1), s.notice('blurVideoBlurred'));
		});
		it('what was shown in a decision that told nobody is not told with a later one', async () => {
			const s = await setup();
			await askAsOwner(s.env, ID, 'usr_x', () => requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'usr_x', want: 'blur' }, NOW));
			assert.equal((await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }))).tellsOwner, false);
			await s.make();
			await requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'owner', want: 'show' }, NOW + 1);
			assert.equal((await s.decide('keep', {}, NOW + 2)).tellsOwner, true);
			await tellOwners(s.env, NOW + 2 + TELL_MS);
			const [notice, ...more] = s.env.queue.messages.map((m: any) => m.payload).filter((p: any) => p?.notificationKey?.startsWith('blur'));
			assert.deepEqual([notice.notificationKey, notice.entityId, more.length], ['blurVideoKept', ID, 0], 'nothing was corrected for them, and it is about the video');
		});
		it('a check of another file ends what the team was told about a notice of the one before', async () => {
			const s = await asked();
			Object.assign(s.env, { ERRORS_INGEST_URL: 'https://errors.test/ingest', INTERNAL_API_KEY: 'k' });
			const { id } = await s.one();
			s.env.SEARCH_DB.db.prepare("UPDATE blur_cases SET source = 'the file before'").run();
			const real = globalThis.fetch;
			const gone: string[] = [];
			globalThis.fetch = (async (_url: string, init: RequestInit) => {
				gone.push(...(JSON.parse(init.body as string).resolved ?? []).map((r: { key: string }) => r.key));
				return new Response(null);
			}) as never;
			try {
				await saveVideoCheck(s.env, ID, { of: (await s.read()).r2.rev, result: 'none' }, NOW);
				await new Promise((done) => setTimeout(done, 5));
			} finally {
				globalThis.fetch = real;
			}
			assert.deepEqual(gone, [`blur-notice:${id}`]);
		});
		it('nothing is told while no version can be played', async () => {
			const s = await asked();
			await s.decide('keep');
			const whole = s.env.videos.store.get(ID);
			const video = JSON.parse(whole);
			video.womenBlur.blurred.rev = 'broken';
			s.env.videos.store.set(ID, JSON.stringify(video));
			assert.equal(await s.plays(), 'wait');
			assert.deepEqual(await s.told(), []);
			assert.equal(JSON.parse((await s.one()).tell_json).failed, undefined, 'that is no failure');
			s.env.videos.store.set(ID, whole);
			assert.deepEqual(await s.told(NOW + 3600_000), s.notice('blurVideoKept'));
		});
		it('the undo of a second decision leaves what the first one showed', async () => {
			for (const second of ['keep', { n: 1, show: false }] as const) {
				const s = await asked();
				await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }));
				await s.make();
				const { id, version } = second === 'keep' ? await s.decide('keep', {}, NOW + 1) : await s.decide('people', people(second), NOW + 1);
				await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 2);
				await finishCorrections(s.env, NOW + 2);
				await s.decide('keep', {}, NOW + 3);
				if ((await s.one()).apply === 'waits') await s.make();
				assert.deepEqual(await s.told(NOW + 3), s.notice('blurVideoPartly'));
			}
		});
		it('also when the second one would have told nobody', async () => {
			const s = await asked();
			await s.decide('keep');
			assert.deepEqual(await s.told(), s.notice('blurVideoKept'));
			await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }), NOW + 1);
			await s.make();
			const { id, version, tellsOwner } = await s.decide('people', people({ n: 1, show: false }), NOW + 2);
			assert.equal(tellsOwner, false);
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 3);
			await finishCorrections(s.env, NOW + 3);
			await s.decide('keep', {}, NOW + 4);
			if ((await s.one()).apply === 'waits') await s.make();
			assert.deepEqual(await s.told(NOW + 4), s.notice('blurVideoPartly'));
		});
		it('who was shown before they asked is no correction', async () => {
			const s = await setup({ tracks: [...PLACES.tracks, { at: [0, 1000, 2000], box: [[0.4, 0, 0.5, 0.1], [0.4, 0, 0.5, 0.1], [0.4, 0, 0.5, 0.1]], blur: [true, true, true] }] });
			await askAsOwner(s.env, ID, 'usr_x', () => requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'usr_x', want: 'show' }, NOW));
			await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }));
			await s.make();
			await requestCorrection(s.env, { kind: 'video', subject: ID, userId: 'owner', want: 'show' }, NOW + 1);
			await s.decide('people', people({ n: 3, show: true }), NOW + 2);
			await s.make();
			await s.decide('people', people({ n: 3, show: false }), NOW + 3);
			await s.make();
			await tellOwners(s.env, NOW + 3 + TELL_MS);
			assert.deepEqual(s.env.queue.messages.flatMap((m: any) => (m.payload?.notificationKey?.startsWith('blur') ? [m.payload.notificationKey] : [])), ['blurVideoKept']);
		});
		it('what an undone decision showed is not told with the next one', async () => {
			const s = await asked();
			const { id, version } = await s.decide('people', people({ n: 1, show: true }, { n: 2, show: false }));
			await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
			await finishCorrections(s.env, NOW + 1);
			await s.decide('keep', {}, NOW + 2);
			assert.deepEqual(await s.told(NOW + 2), s.notice('blurVideoKept'));
		});
	});

	it('women were found but their version could never be ordered, and nobody kept where they are: any decision has it checked again first', async () => {
		for (const [decision, more, blurred] of [['people', marks(30_000), [true, false, true]], ['keep', {}, [true, false]]] as const) {
			const s = await setup('unchecked');
			const files = s.env.MEDIA_PRIVATE.put;
			for (let tries = 0; tries < 2; tries++) {
				s.env.MEDIA_PRIVATE.put = async () => { throw new Error('away'); };
				await assert.rejects(s.check(PLACES));
				s.env.MEDIA_PRIVATE.put = files;
				await s.env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = 0').run();
			}
			assert.equal(await nextVideo(s.env, 7000, NOW), null);
			assert.deepEqual([(await s.row()).state, (await s.row()).places, (await s.row()).checked_at, (await s.read()).womenBlur.result], ['failed', null, null, 'women']);
			assert.equal((await s.decide(decision, more)).applied, 'due');
			assert.deepEqual([(await s.row()).state, (await s.row()).rank, s.jobs().length], ['waiting', 1, 0]);
			// That check fails too: the decision waits, and no other check is paid for until somebody decides again
			for (let tries = 0; tries < 2; tries++) {
				await saveCheck(s.env, (await nextVideo(s.env, 7000, NOW))!.jobId, { result: 'failed', reason: 'x' }, 60, NOW);
				await s.env.SEARCH_DB.prepare('UPDATE video_blur SET next_at = 0').run();
			}
			for (const hours of [2, 4, 30]) await finishCorrections(s.env, NOW + hours * 3600_000);
			assert.deepEqual([(await s.row()).state, (await s.one()).apply, await nextVideo(s.env, 7000, NOW + 30 * 3600_000)], ['failed', 'due', null]);
			// The team sees why, and has the same choices as for any check that was given up: to close it, or to mark her
			const { id } = await s.one();
			assert.equal((await readCorrection(s.env, id, NOW)).video!.check, 'failed');
			assert.equal((await s.decide(decision, more)).applied, decision === 'keep' ? 'done' : 'waits');
			if (decision === 'people') assert.deepEqual(await s.make(), { tracks: [marked(30_000)] });
			await finishCorrections(s.env, NOW + 31 * 3600_000);
			assert.deepEqual([(await s.one()).apply, s.jobs().length, await s.plays(), (await s.row()).state === 'waiting'], ['done', decision === 'keep' ? 0 : 1, decision === 'keep' ? 'clear' : 'blurred', false]);
			// Or to try it again: then both count
			assert.equal((await readCorrection(s.env, id, NOW)).video!.check, 'failed');
			assert.equal(await recheckVideos(s.env, ID, NOW), 1);
			await s.check(PLACES);
			assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [...blurred], decision);
			await finishCorrections(s.env, NOW + 40 * 3600_000);
			assert.deepEqual([(await s.one()).apply, await s.plays(), (await readCorrection(s.env, id, NOW)).video!.check], ['done', 'blurred', 'done']);
		}
	});

	it('a check whose version could not be ordered says so, and is not a finished one', async () => {
		const s = await setup('unchecked');
		const job = (await nextVideo(s.env, 7000, NOW))!;
		// Put on while the answer is kept: the order finds the video held
		const put = s.env.videos.put.bind(s.env.videos);
		s.env.videos.put = async (key: string, value: string) => { s.env.videos.put = put; return put(key, JSON.stringify({ ...JSON.parse(value), isDeleted: true })); };
		assert.deepEqual(await saveCheck(s.env, job.jobId, { result: 'women', places: PLACES }, 60, NOW), { saved: true, making: false });
		assert.deepEqual([(await s.row()).state, (await s.row()).error, s.placeFiles()], ['failed', 'its version could not be ordered', 1]);
		const { isDeleted: _, ...video } = await s.read();
		await s.env.videos.put(ID, JSON.stringify(video));
		assert.equal(await recheckVideos(s.env, null, NOW), 1);
		assert.deepEqual((await s.make()).tracks, PLACES.tracks);
	});

	it('a job that stops as the video has another file gives its place to the check of that one at once', async () => {
		const s = await setup();
		await s.decide('people', marks(30_000));
		await s.env.videos.put(ID, JSON.stringify({ ...(await s.read()), uploadRound: 1 }));
		await s.env.SEARCH_DB.prepare("UPDATE media_jobs SET job_id = 'encode-2'").run();
		await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'not wanted any more', limit: true }, NOW);
		assert.deepEqual([await s.row(), s.placeFiles()], [null, 0]);
		assert.equal((await nextVideo(s.env, 7000, NOW))!.videoId, ID);
	});

	it('leaves no file of places behind', async () => {
		const s = await setup();
		for (const n of [1, 2, 3]) {
			await s.decide('people', marks(n * 1000));
			await s.make();
			assert.equal(s.placeFiles(), 1, 'the check\'s');
		}
		// One that had begun and is given up
		await s.decide('people', marks(9000));
		await versionWork(s.env, s.jobs().at(-1)!, NOW);
		assert.equal(s.placeFiles(), 2);
		await s.decide('show');
		assert.equal(s.placeFiles(), 1);
		await forgetVideoBlur(s.env, ID);
		assert.equal(s.placeFiles(), 0);
	});

	it('a version counts only when it is the one that was ordered: what was given up is made again after the undo', async () => {
		const s = await setup();
		const before = (await s.read()).womenBlur.blurred.rev;
		await s.decide('people', marks(30_000));
		const { id, version } = await s.decide('show');
		assert.deepEqual([await s.plays(), s.stopped()], ['clear', [s.jobs()[1]!.jobId]], 'its work is stopped');
		assert.equal(await versionWork(s.env, s.jobs()[1]!, NOW), null);
		assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'waits');
		assert.deepEqual([await s.plays(), (await s.read()).womenBlur.blurred.rev, s.jobs().length], ['blurred', before, 3], 'what played before');
		assert.deepEqual((await s.make()).tracks.at(-1), marked(30_000));
	});

	it('one that could not be made is shown as that, and is ordered again by a `keep`', async () => {
		const s = await setup();
		const { id } = await s.decide('people', marks(30_000));
		await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'x', final: true }, NOW);
		assert.equal((await readCorrection(s.env, id, NOW)).applied, 'failed');
		assert.equal((await s.decide('keep')).applied, 'waits');
		assert.equal(s.jobs().length, 3);
		assert.deepEqual((await s.make()).tracks.at(-1), marked(30_000));
		assert.equal((await readCorrection(s.env, id, NOW)).applied, 'done');
	});

	it('after `show` a mark blurs her alone, and nobody until her version is there', async () => {
		const s = await setup();
		const { id } = await s.decide('show');
		const people = async () => (await readCorrection(s.env, id, NOW)).video!.people.map((p) => p.blurred);
		assert.deepEqual(await people(), [false, false]);
		await s.decide('people', marks(30_000));
		assert.deepEqual([await s.plays(), await people()], ['clear', [false, false]]);
		// A check of the same file meanwhile changes nothing of that
		await saveVideoCheck(s.env, ID, { of: (await s.read()).womenBlur.of, result: 'women' }, NOW);
		assert.equal(await s.plays(), 'clear');
		assert.deepEqual((await s.make()).tracks.filter((t) => t.blur[0]), [marked(30_000)]);
		assert.equal(await s.plays(), 'blurred');
		await saveVideoCheck(s.env, ID, { of: (await s.read()).womenBlur.of, result: 'women' }, NOW);
		assert.equal(await s.plays(), 'blurred', 'and nothing of it is taken back later');
	});

	it('the same picture is paid once', async () => {
		const s = await setup();
		const two = [mark(30_000), mark(50_000, 1000, RIGHT)];
		await s.decide('people', { people: { people: [], marks: two } });
		await s.make();
		await assert.rejects(s.decide('people', { people: { people: [], marks: [...two].reverse() } }), refused('nothing_to_correct'));
		// He was not blurred before either
		assert.equal((await s.decide('people', { people: { people: [{ n: 2, show: true }], marks: two } })).applied, 'done');
		const { id, version } = await s.decide('show');
		await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
		assert.deepEqual([await s.plays(), s.jobs().length], ['blurred', 2]);
	});

	it('marks that take nearly all of the picture together are refused', async () => {
		const s = await setup();
		const halves = [mark(30_000, 1000, [0, 0, 0.5, 1]), mark(31_000, 1000, [0.5, 0, 1, 1])];
		for (const list of [[mark(30_000, 1000, [0, 0.1, 1, 0.9])], halves]) await assert.rejects(s.decide('people', { people: { people: [], marks: list } }), refused('too_large'));
		await s.decide('people', { people: { people: [], marks: [halves[0]!, { ...halves[1]!, fromMs: 40_000, toMs: 41_000 }] } });
	});

	it('the limit counts the marks there are now, not those that were taken away or undone, in the shape of the video', async () => {
		const [left, right] = [mark(30_000, 1000, [0, 0, 0.55, 1]), mark(30_000, 1000, [0.45, 0, 1, 1])];
		const s = await setup();
		const { id, version } = await s.decide('people', { people: { people: [], marks: [left] } });
		await assert.rejects(s.decide('people', { people: { people: [], marks: [left, right] } }), refused('too_large'));
		await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
		assert.deepEqual((await readCorrection(s.env, id, NOW)).video!.marks, []);
		await s.decide('people', { people: { people: [], marks: [right] } });
		await s.decide('people', { people: { people: [], marks: [left] } });
		// What is added around a place is a part of its longer side, so the same box takes more of a tall picture; also while another encode is made
		const box: Box = [0.2, 0, 0.8, 0.96];
		const [wide, tall] = [{ width: 640, height: 360 }, { width: 360, height: 640 }];
		assert.ok(coveredBy([mark(30_000, 1000, box)], wide) < 0.8 && coveredBy([mark(30_000, 1000, box)], tall) > 0.8, `${coveredBy([mark(30_000, 1000, box)], wide)} ${coveredBy([mark(30_000, 1000, box)], tall)}`);
		for (const again of [false, true]) {
			const t = await setup();
			const video = await t.read();
			Object.assign(video.r2.result.rungs[0], tall);
			await t.env.videos.put(ID, JSON.stringify(again ? { ...video, r2: { status: 'processing', jobId: 'encode-2', rev: 'bbbbbbbb22222222', access: 'priv', attempts: 1, queuedAt: 'x', previous: video.r2 } } : video));
			await assert.rejects(t.decide('people', { people: { people: [], marks: [mark(30_000, 1000, box)] } }), refused('too_large'), String(again));
			await assert.rejects(t.decide('people', marks(61_000)), refused('past_end'));
		}
	});

	it('the undo of `show` goes back to what a check found meanwhile, which is kept though nobody was blurred', async () => {
		for (const first of [true, false]) {
			const s = await setup(first ? 'unchecked' : PLACES);
			if (first) await s.env.videos.put(ID, JSON.stringify({ ...(await s.read()), womenBlur: { of: 'aaaaaaaa11111111', result: 'none' } }));
			const { id, version } = await s.decide('show');
			if (!first) await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
			const found = { tracks: [...PLACES.tracks, track(MIDDLE, true)] };
			assert.deepEqual(await s.check(found), { saved: true, making: false });
			assert.deepEqual([await s.plays(), (await s.row()).state, s.placeFiles()], ['clear', 'done', 1]);
			assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'waits');
			assert.deepEqual(await s.make(), found);
			assert.deepEqual([await s.plays(), (await s.one()).apply], ['blurred', 'done'], String(first));
		}
	});

	it('the undo of a second decision blurs whom a check found since the first, beside whom that one shows', async () => {
		const s = await setup();
		await s.decide('people', { people: { people: [{ n: 1, show: true }], marks: [] } });
		const { id, version } = await s.decide('show');
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
		await s.check({ tracks: [...PLACES.tracks, track(MIDDLE, true)] });
		assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'waits');
		assert.equal(await s.plays(), 'clear', 'the version of before has him blurred');
		assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, false, true]);
		assert.deepEqual([await s.plays(), (await s.one()).apply], ['blurred', 'done']);
	});

	it('an order never takes back a decision that was written since it read', async () => {
		const s = await setup();
		const get = s.env.videos.get.bind(s.env.videos);
		await s.decide('people', marks(10_000));
		// Sound tracks are ordered anew; while it reads the record, somebody decides
		let once = true;
		s.env.videos.get = async (key: string) => {
			if (once && key === ID) { once = false; await s.decide('people', marks(30_000)); }
			return get(key);
		};
		assert.equal(await orderVersion(s.env, ID, undefined, NOW), true);
		assert.equal(once, false);
		assert.equal(JSON.parse((await s.row()).decided_json).marks.length, 1);
		assert.deepEqual((await s.make()).tracks.at(-1), marked(30_000));
	});

	it('an end that finds the row changed looks again: what another one ordered meanwhile is stopped too', async () => {
		const s = await setup();
		const { prepare } = s.env.SEARCH_DB;
		let once = true;
		s.env.SEARCH_DB.prepare = function (sql: string) {
			const statement = prepare.call(this, sql);
			if (!once || !sql.includes('SET decided_json = ?4')) return statement;
			once = false;
			const { bind } = statement;
			statement.bind = (...values: unknown[]) => {
				const bound = bind.apply(statement, values);
				const { run } = bound;
				bound.run = async () => { await orderVersion(s.env, ID, undefined, NOW, { decided: { ...NOTHING, marks: [mark(30_000)] } }); return run.call(bound); };
				return bound;
			};
			return statement;
		};
		assert.equal((await s.decide('show')).applied, 'done');
		assert.equal(once, false);
		assert.deepEqual([(await s.row()).state, s.jobs().length, s.stopped().length], ['done', 2, 1]);
	});

	it('a decision while the first check is at its end waits for it, and the version of both is ordered once', async () => {
		const s = await setup('unchecked');
		const { jobId } = (await nextVideo(s.env, 7000, NOW))!;
		const put = s.env.MEDIA_PRIVATE.put.bind(s.env.MEDIA_PRIVATE);
		s.env.MEDIA_PRIVATE.put = async () => { throw new Error('away'); };
		await assert.rejects(saveCheck(s.env, jobId, { result: 'women', places: PLACES }, 60, NOW));
		s.env.MEDIA_PRIVATE.put = put;
		assert.equal((await s.decide('people', marks(30_000))).applied, 'due');
		assert.deepEqual([(await s.row()).state, s.jobs().length], ['checking', 0]);
		// Told again
		assert.deepEqual(await saveCheck(s.env, jobId, { result: 'women', places: PLACES }, 60, NOW), { saved: true, making: true });
		await finishCorrections(s.env, NOW + 1);
		assert.deepEqual([(await s.one()).apply, s.jobs().length], ['waits', 1]);
		assert.deepEqual((await s.make()).tracks, [...PLACES.tracks, marked(30_000)]);
		assert.deepEqual([(await s.one()).apply, await s.plays()], ['done', 'blurred']);
	});

	it('somebody new whom a check finds: the version of before does not come back, and the case waits until hers is there', async () => {
		for (const ends of ['made', 'failed'] as const) {
			const s = await setup();
			const { id } = await s.decide('people', { people: { people: [{ n: 1, show: true }], marks: [] } });
			assert.equal(await s.plays(), 'clear');
			await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
			await s.check({ tracks: [...PLACES.tracks, track(MIDDLE, true)] });
			assert.deepEqual([await s.plays(), (await s.one()).apply], ['clear', 'waits']);
			if (ends === 'made') await s.make();
			else await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'x', final: true }, NOW);
			assert.deepEqual([await s.plays(), (await readCorrection(s.env, id, NOW)).applied], ends === 'made' ? ['blurred', 'done'] : ['clear', 'failed']);
			if (ends === 'failed') {
				assert.equal((await s.decide('keep')).applied, 'waits');
				assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, false, true]);
				assert.equal(await s.plays(), 'blurred');
			}
		}
	});

	it('a version is asked for while it is made, and not wanted once somebody decided otherwise, the file is another one, or the feature is off', async () => {
		const s = await setup();
		await s.decide('people', marks(30_000));
		const job = s.jobs().at(-1)!;
		assert.equal(await versionWanted(s.env, job), true);
		const before = s.env.videos.store.get(ID);
		for (const more of [{ uploadRound: 1 }, { isDeleted: true }]) {
			s.env.videos.store.set(ID, JSON.stringify({ ...JSON.parse(before), ...more }));
			assert.equal(await versionWanted(s.env, job), false, JSON.stringify(more));
		}
		s.env.videos.store.set(ID, before);
		await s.decide('show');
		assert.equal(await versionWanted(s.env, job), false);
	});

	it('a file that changes while it is carried out is left alone', async () => {
		const s = await setup();
		const get = s.env.SEARCH_DB.prepare.bind(s.env.SEARCH_DB);
		// Right before the version is looked for
		s.env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes('made_rev AS madeRev')) {
				s.env.SEARCH_DB.prepare = get;
				const video = JSON.parse(s.env.videos.store.get(ID));
				s.env.videos.store.set(ID, JSON.stringify({ ...video, uploadRound: 1 }));
			}
			return get(sql);
		};
		const { applied } = await s.decide('people', marks(30_000));
		assert.deepEqual([applied, s.jobs().length], ['moot', 1]);
		assert.equal(await versionForDecision(s.env, ID, '0', 'none', null, NOW), 'moot');
		assert.equal(await orderVersion(s.env, ID, PLACES, NOW, { source: '0' }), false);
	});

	it('what was undone does not come back with a later check', async () => {
		const s = await setup(null);
		const { id, version } = await s.decide('people', marks(30_000));
		await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1);
		assert.equal((await s.row()).decided_json, null);
		await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
		await s.check(PLACES);
		assert.deepEqual(await s.make(), PLACES);
	});

	it('people who were shown one by one say nothing about others whom a new check finds', async () => {
		for (const [found, play] of [[PLACES, 'clear'], [{ tracks: [...PLACES.tracks, track(MIDDLE, true)] }, 'blurred']] as const) {
			const s = await setup();
			await s.decide('people', { people: { people: [{ n: 1, show: true }], marks: [] } });
			await s.env.SEARCH_DB.prepare("UPDATE video_blur SET state = 'waiting', next_at = 0").run();
			await s.check(found);
			if (play === 'blurred') assert.deepEqual((await s.make()).tracks.map((t) => t.blur[0]), [false, false, true]);
			assert.deepEqual([await s.plays(), s.jobs().length], [play, play === 'clear' ? 1 : 2]);
		}
	});

	it('can be undone after its version was made of a newer encode, and the log says who and where', async () => {
		const s = await setup();
		const { id, version } = await s.decide('people', { people: { people: [{ n: 2, show: false }], marks: [mark(30_000)] } });
		const video = await s.read();
		await s.env.videos.put(ID, JSON.stringify({ ...video, r2: { ...video.r2, rev: 'bbbbbbbb22222222' } }));
		await s.make();
		assert.equal((await s.read()).womenBlur.of, 'bbbbbbbb22222222');
		assert.equal((await undoDecision(s.env, { id, actorId: 'mod', version }, NOW + 1)).applied, 'waits');
		assert.deepEqual(await s.make(), PLACES);
		const [line] = (await readCorrection(s.env, id, NOW)).log;
		assert.deepEqual([line!.action, line!.people, line!.marks], ['people', [{ n: 2, show: false }], [mark(30_000)]]);
	});

	it('a `keep` while the version is made asks for no other, and leaves what is to come', async () => {
		const s = await setup();
		await s.decide('show');
		await s.decide('people', marks(30_000));
		const { applied } = await s.decide('keep');
		assert.deepEqual([applied, s.jobs().length, s.stopped().length, await s.plays()], ['waits', 2, 0, 'clear']);
		assert.deepEqual((await s.make()).tracks.filter((t) => t.blur[0]), [marked(30_000)]);
		assert.equal(await s.plays(), 'blurred');
	});

	it('a version that the record lost is made again, one in which nobody is blurred never', async () => {
		const s = await setup();
		const { womenBlur, ...video } = await s.read();
		await s.env.videos.put(ID, JSON.stringify({ ...video, womenBlur: { of: womenBlur.of, result: 'women' } }));
		assert.equal((await s.decide('keep')).applied, 'waits');
		assert.equal(s.jobs().length, 2);
		assert.equal(await orderVersion(s.env, ID, { tracks: [track(RIGHT, false)] }, NOW), false);
		assert.equal((await s.row()).state, 'making');
		await s.decide('show');
		assert.equal((await s.row()).decided_json, null, 'nothing is left of it for a later check');
	});

	it('the failures name one with marks alone as one with women', async () => {
		const s = await setup(null);
		await s.decide('people', marks(30_000));
		await applyVersionReport(s.env, { videoId: ID, jobId: s.jobs().at(-1)!.jobId, type: 'failed', error: 'x', final: true }, NOW);
		assert.deepEqual((await checksOverview(s.env, NOW)).failures.map((f) => f.women), [true]);
		assert.deepEqual([await recheckVideos(s.env, ID, NOW), s.jobs().length], [1, 2]);
	});

	it('is not made without the places of the check, should those be gone', async () => {
		const s = await setup();
		await s.decide('people', marks(1000));
		await s.env.MEDIA_PRIVATE.delete((await s.row()).places);
		await assert.rejects(versionWork(s.env, s.jobs().at(-1)!, NOW), /gone/);
	});
});
