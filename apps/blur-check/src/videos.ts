/**
 * The check of videos, one at a time (api-videos lib/media/video-blur-queue.ts says which). No Cloudflare types here, so it
 * can be tested.
 *
 * Before a check starts, the most it may cost is reserved together with the making of its blurred version, as the one
 * is worth nothing without the other. What is running is stored first, and looked at every minute, so a reset of the object loses nothing.
 */

export const TICK_SECONDS = 60;
/** Container seconds for a second of video: the least and the most that was measured, with some to spare. Shorter than the least can't fit */
export const LEAST_A_SECOND = 3;
export const MOST_A_SECOND = 40;
/** The start, and fetching the file */
export const START_SECONDS = 600;
/** A look is a minute apart, and stopping takes a moment */
const MARGIN_SECONDS = 2 * TICK_SECONDS;
const MAX_SILENT = 5;
/** Times the answer is told, one a minute, before it is given up */
const MAX_TELLS = 60;
/** A run whose next look is this late is looked at again by the cron */
const DEAD_MS = 10 * 60 * 1000;
const FIRST_REST_MS = 30 * 60 * 1000;
const LONGEST_REST_MS = 24 * 3600 * 1000;
/** The limit is reached, so nothing is asked for a while: it frees itself only when a job ends or the month does */
const NO_MONEY_REST_MS = 6 * 3600 * 1000;
/** The limit could not be read, or api-videos is away */
const SHORT_REST_MS = 10 * 60 * 1000;
/** So often it is asked whether the video is still to be checked */
const WANTED_MS = 5 * 60 * 1000;
/** Videos without a file that are passed over at once */
const PASSED_OVER = 10;
/** So often the same video may be lost before its check began, which a deploy does, until that counts as its failure */
const MAX_LOST = 3;
/** The video's file could not be handed over: that is about the video, and not about the container */
export class NoFile extends Error {}

export interface Next {
	videoId: string;
	jobId: string;
	seconds: number;
	makeSeconds: number;
}
interface Run extends Next {
	tryId: string;
	startedAt: number;
	until: number;
	silent: number;
	tells: number;
	/** The container has the video */
	started?: true;
	/** When it was last asked whether it is still wanted */
	asked?: number;
	/** The money for its blurred version is kept. Once: that may be used already when the answer is told again */
	held?: true;
	/** Stopped, and its time is being paid: never twice */
	settled?: true;
	/** The answer was taken. Kept, as only the first telling says whether a version is made */
	told?: { making: boolean };
	due: number;
}
export interface VideosState {
	run?: Run;
	/** Starts in a row that failed, and when the next may be */
	rest?: { failed: number; until: number };
	/** How often in a row this video was lost before its check began */
	lost?: { videoId: string; times: number };
	/** How often in a row it could not be asked whether this video's file is there */
	unasked?: { videoId: string; times: number };
}
/** ready: it has no video */
export type VideoAnswer = { state: 'ready' } | { state: 'running' } | { state: 'women' } | { state: 'none' } | { state: 'long' } | { state: 'failed'; error: string } | null;
export type Result = { result: 'women'; places: ArrayBuffer } | { result: 'none' } | { result: 'long' } | { result: 'dropped' } | { result: 'failed'; reason: string };

export interface VideosHost {
	load(): Promise<VideosState | undefined>;
	save(state: VideosState): Promise<void>;
	/** The longest one check may run, by the month's limit. 0: not known */
	longest(): Promise<number>;
	next(maxSeconds: number): Promise<Next | null>;
	release(jobId: string): Promise<void>;
	/** False: it was deleted, replaced or taken down, or the switch is off. `file`: its file is there too */
	wanted(jobId: string, file: boolean): Promise<boolean>;
	/** `making`: the blurred version is ordered */
	tell(jobId: string, result: Result, usedSeconds: number): Promise<{ making: boolean }>;
	reserve(tryId: string, seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settle(tryId: string, seconds: number): Promise<void>;
	/** Keeps the money for the blurred version, and gives it back */
	hold(videoId: string, seconds: number): Promise<void>;
	unhold(videoId: string): Promise<void>;
	/** A new container with the video in it; one that still runs is ended first. Throws NoFile when only the video is at fault */
	start(run: { jobId: string; seconds: number; limit: number }): Promise<void>;
	/** Null: no answer */
	ask(): Promise<VideoAnswer>;
	places(): Promise<ArrayBuffer>;
	stop(): Promise<void>;
	/** Calls tick() after so many seconds */
	again(seconds: number): Promise<void>;
	now(): number;
	log(text: string, data: object): void;
}

/** The cron, and after each video. Nothing starts while one runs. */
export async function beginVideo(host: VideosHost): Promise<void> {
	let state = (await host.load()) ?? {};
	if (state.run) {
		if (host.now() > state.run.due + DEAD_MS) await plan(host, state, state.run);
		return;
	}
	if (state.rest && host.now() < state.rest.until) return;
	const longest = await host.longest();
	if (longest <= START_SECONDS) return;
	// Given out, but asking for its file failed each time. Whether that is about the video or about api-videos, the next one's shows
	let suspect: Next | undefined;
	const release = (one: Next | undefined) => one && host.release(one.jobId).catch(() => undefined);
	const wait = async (...given: (Next | undefined)[]) => {
		for (const one of given) await release(one);
		await host.save({ ...state, rest: { failed: state.rest?.failed ?? 0, until: host.now() + SHORT_REST_MS } });
	};
	for (let passed = 0; passed < PASSED_OVER; passed++) {
		const next = await host.next(Math.floor((longest - START_SECONDS) / LEAST_A_SECOND)).catch(async (error: unknown) => {
			await release(suspect);
			throw error;
		});
		if (!next) return suspect && wait(suspect);
		let there: boolean;
		try {
			there = await host.wanted(next.jobId, true);
		} catch (error) {
			host.log('A file could not be asked for', { videoId: next.videoId, error: text(error) });
			if (suspect) return wait(suspect, next);
			const times = (state.unasked?.videoId === next.videoId ? state.unasked.times : 0) + 1;
			state = { ...state, unasked: { videoId: next.videoId, times } };
			if (times < MAX_LOST) return wait(next);
			suspect = next;
			continue;
		}
		try {
			if (suspect) await host.tell(suspect.jobId, { result: 'failed', reason: 'its file can not be asked for' }, 0);
			suspect = undefined;
			// Before anything is paid, and the next one does not wait for it
			if (!there) await host.tell(next.jobId, { result: 'failed', reason: 'its file is not there' }, 0);
		} catch (error) {
			host.log('A video without a file could not be told', { videoId: next.videoId, error: text(error) });
			return wait(suspect, next);
		}
		state = lasting(state);
		if (there) return start(host, state, next, longest);
	}
	if (suspect) await wait(suspect);
}

/** What stays when a video goes on, or ends */
const lasting = ({ rest, lost }: VideosState): VideosState => ({ ...(rest ? { rest } : {}), ...(lost ? { lost } : {}) });

async function start(host: VideosHost, state: VideosState, next: Next, longest: number): Promise<void> {
	const limit = Math.min(longest, Math.ceil(START_SECONDS + next.seconds * MOST_A_SECOND));
	const tryId = `video:${next.jobId}`;
	const asked = await host.reserve(tryId, limit + MARGIN_SECONDS + next.makeSeconds);
	if (!asked.granted) {
		host.log('Videos wait: nothing may be spent', { reason: asked.reason });
		await host.release(next.jobId).catch(() => undefined);
		return void await host.save({ ...state, rest: { failed: state.rest?.failed ?? 0, until: host.now() + (asked.reason === 'limit' ? NO_MONEY_REST_MS : SHORT_REST_MS) } });
	}
	const startedAt = host.now();
	// Kept, and the next look planned, before the start: a container nobody remembers would run without an end
	const run = await plan(host, state, { ...next, tryId, startedAt, until: startedAt + limit * 1000, silent: 0, tells: 0, due: 0 });
	try {
		await host.start({ jobId: next.jobId, seconds: next.seconds, limit: limit - START_SECONDS });
		await host.save({ ...state, run: { ...run, started: true } });
	} catch (error) {
		host.log('A check did not start', { videoId: next.videoId, error: text(error) });
		await host.stop();
		const settled = await settle(host, state, run);
		if (!(error instanceof NoFile)) {
			await host.release(next.jobId).catch(() => undefined);
			return void await host.save(resting(host, settled));
		}
		// What is wrong with the video is a try of it: it waits a day then, and another one is next. The rests of a container that does not start don't grow with it
		await host.tell(next.jobId, { result: 'failed', reason: `its file could not be handed over: ${text(error)}`.slice(0, 300) }, used(host, run)).catch(() => host.release(next.jobId)).catch(() => undefined);
		await host.save({ ...lasting(settled), rest: { failed: state.rest?.failed ?? 0, until: host.now() + FIRST_REST_MS } });
	}
}

/** Nothing starts for a while, longer after each start in a row that failed */
function resting(host: VideosHost, state: VideosState): VideosState {
	const failed = (state.rest?.failed ?? 0) + 1;
	return { ...lasting(state), rest: { failed, until: host.now() + Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** Math.min(failed - 1, 10)) } };
}

/** Every minute while one runs. */
export async function tickVideo(host: VideosHost): Promise<void> {
	const state = (await host.load()) ?? {};
	// Before its plan: an older look
	if (!state.run || host.now() < state.run.due - 1000) return;
	// It was paid when the object was reset
	if (state.run.settled) return ended(host, {});
	let run = state.run;
	const over = host.now() >= run.until;
	const answer = await host.ask().catch(() => null);
	if (!run.started && (!answer || answer.state === 'ready')) {
		const times = (state.lost?.videoId === run.videoId ? state.lost.times : 0) + 1;
		if (times < MAX_LOST) return lost(host, { ...state, lost: { videoId: run.videoId, times } }, run);
	}
	const silent = answer ? 0 : run.silent + 1;
	let dropped = false;
	if ((answer?.state === 'running' || (!answer && run.started)) && !over && silent < MAX_SILENT) {
		const due = host.now() - (run.asked ?? run.startedAt) >= WANTED_MS;
		dropped = due && !(await host.wanted(run.jobId, false).catch(() => true));
		if (!dropped) return void await plan(host, state, { ...run, silent, ...(answer ? { started: true as const } : {}), ...(due ? { asked: host.now() } : {}) });
	}
	if (!run.told && run.tells < MAX_TELLS) {
		try {
			const result: Result = dropped ? { result: 'dropped' }
				: answer?.state === 'women' ? { result: 'women', places: await host.places() }
					: answer?.state === 'none' || answer?.state === 'long' ? { result: answer.state }
						: answer?.state === 'failed' ? { result: 'failed', reason: answer.error || 'failed' }
							: answer?.state === 'ready' || !run.started ? { result: 'failed', reason: 'its container was lost' }
								: over && answer ? { result: 'long' } : { result: 'failed', reason: 'no answer from its container' };
			// Before it is told: the making may begin at once
			if (result.result === 'women' && !run.held) {
				await host.hold(run.videoId, run.makeSeconds);
				await host.save({ ...state, run: (run = { ...run, held: true }) });
			}
			run = { ...run, told: await host.tell(run.jobId, result, used(host, run)) };
			await host.save({ ...state, run });
		} catch (error) {
			host.log('The answer was not taken', { videoId: run.videoId, tells: run.tells + 1, error: text(error) });
			if (!over) return void await plan(host, state, { ...run, silent, tells: run.tells + 1 });
		}
	}
	if (!run.told?.making) await host.unhold(run.videoId).catch(() => undefined);
	// Not stopped: it is still counted as running, and looked at again
	try {
		await host.stop();
	} catch {
		return void await plan(host, state, { ...run, told: run.told ?? { making: false } });
	}
	await settle(host, state, run);
	await ended(host, {});
}

async function ended(host: VideosHost, state: VideosState): Promise<void> {
	await host.save(state);
	await beginVideo(host);
}

/** The container has no video, as it or this object began anew in the middle of the start. Nobody looked at it: that is no try. */
async function lost(host: VideosHost, state: VideosState, run: Run): Promise<void> {
	host.log('A check was lost before it began', { videoId: run.videoId, times: state.lost?.times });
	try {
		await host.stop();
	} catch {
		return void await plan(host, state, run);
	}
	const settled = await settle(host, state, run);
	await host.release(run.jobId).catch(() => undefined);
	await host.save(resting(host, settled));
}

async function plan(host: VideosHost, state: VideosState, run: Run): Promise<Run> {
	const next = { ...run, due: host.now() + TICK_SECONDS * 1000 };
	await host.save({ ...state, run: next });
	await host.again(TICK_SECONDS);
	return next;
}

const used = (host: VideosHost, run: Run) => Math.ceil((host.now() - run.startedAt) / 1000);
/** Kept first, so that it is paid once. Not settled: the whole reservation stays counted */
async function settle(host: VideosHost, state: VideosState, run: Run): Promise<VideosState> {
	const next = { ...state, run: { ...run, settled: true as const } };
	await host.save(next);
	await host.settle(run.tryId, used(host, run)).catch((error: unknown) => host.log('A check was not settled; its whole reservation counts', { videoId: run.videoId, error: text(error) }));
	return next;
}
const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
