/**
 * One run over the uploaded pictures that wait (api-videos lib/media/picture-check.ts). No Cloudflare types here, so it
 * can be tested.
 */

/** No new picture is begun after this */
export const WORK_SECONDS = 8 * 60;
/** Reserved of the spending limit, about $0.15: the work, a restart at its end, and a container that stops by itself */
export const RUN_MAX_SECONDS = WORK_SECONDS + 15 * 60;
const MAX_LOST = 3;
/** Most of a run is the start, so it waits until there is enough to do, or somebody waited long enough */
export const ENOUGH = 20;
export const LONGEST_WAIT_MS = 3600 * 1000;
const FIRST_REST_MS = 30 * 60 * 1000;
const LONGEST_REST_MS = 24 * 3600 * 1000;

export type Answer = { result: 'none' } | { result: 'women'; bytes: ArrayBuffer; ext: string } | { result: 'failed'; reason: string };
/** Runs in a row that checked nothing, and when the next may start */
export interface Rest {
	failed: number;
	until: number;
}

export interface PicturesHost {
	waiting(): Promise<{ waiting: number; oldest: number | null }>;
	rest(): Promise<Rest | undefined>;
	keepRest(rest: Rest | undefined): Promise<void>;
	next(): Promise<{ rev: string; bytes: ArrayBuffer } | null>;
	save(rev: string, answer: Answer): Promise<void>;
	/** The picture was given out but never looked at */
	release(rev: string): Promise<void>;
	reserve(tryId: string, seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settle(tryId: string, seconds: number): Promise<void>;
	/** A new container; one that still runs is ended first */
	start(): Promise<void>;
	/** Throws when no answer came: what it worked on may still run */
	check(bytes: ArrayBuffer): Promise<Answer>;
	stop(): Promise<void>;
	now(): number;
	log(text: string, data: object): void;
}

/**
 * Checks pictures until none waits. A picture whose check is lost has no answer: it is given out again later, and the
 * next one gets a new container, so a slow picture takes nothing from the others. After MAX_LOST in a row the run
 * ends, because then it is not the picture.
 */
export async function checkPictures(host: PicturesHost): Promise<{ checked: number; lost: number; note?: string }> {
	const { waiting, oldest } = await host.waiting();
	const startedAt = host.now();
	if (!waiting || (waiting < ENOUGH && startedAt - (oldest ?? startedAt) < LONGEST_WAIT_MS)) return { checked: 0, lost: 0 };
	const rest = await host.rest();
	if (rest && startedAt < rest.until) return { checked: 0, lost: 0, note: 'rests after failed runs' };
	const tryId = `pictures:${startedAt}`;
	const asked = await host.reserve(tryId, RUN_MAX_SECONDS);
	if (!asked.granted) {
		host.log('Pictures wait: nothing may be spent', { reason: asked.reason });
		return { checked: 0, lost: 0, note: asked.reason ?? 'refused' };
	}
	let checked = 0;
	let lost = 0;
	let inARow = 0;
	let started = false;
	const time = () => host.now() - startedAt < WORK_SECONDS * 1000;
	try {
		// Before the container: rows whose picture is gone end here, and nothing starts for them
		let picture = await host.next();
		while (picture) {
			if (!started) {
				// Kept before the start, so that a run that dies in it counts as failed
				if (!checked) await host.keepRest(restAfter(rest, host.now()));
				try {
					await host.start();
				} catch (error) {
					await host.release(picture.rev).catch(() => undefined);
					throw error;
				}
				started = true;
			}
			try {
				await host.save(picture.rev, await host.check(picture.bytes));
				if (!checked++) await host.keepRest(undefined);
				inARow = 0;
			} catch (error) {
				lost++;
				inARow++;
				// It may still work on that picture
				started = false;
				host.log('A picture was not checked; it is tried again later', { rev: picture.rev, error: String(error).slice(0, 200) });
			}
			picture = inARow < MAX_LOST && time() ? await host.next() : null;
		}
	} finally {
		// Not stopped for sure: the whole reservation stays counted
		await host.stop();
		await host.settle(tryId, Math.ceil((host.now() - startedAt) / 1000)).catch(() => undefined);
	}
	return { checked, lost };
}

const restAfter = (before: Rest | undefined, now: number): Rest => {
	const failed = (before?.failed ?? 0) + 1;
	return { failed, until: now + Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** Math.min(failed - 1, 10)) };
};
