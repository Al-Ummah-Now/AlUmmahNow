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
	/** The answer was taken. Kept, as only the first telling says whether a version is made */
	told?: { making: boolean };
	due: number;
}
export interface VideosState {
	run?: Run;
	/** Starts in a row that failed, and when the next may be */
	rest?: { failed: number; until: number };
}
export type VideoAnswer = { state: 'running' } | { state: 'women' } | { state: 'none' } | { state: 'long' } | { state: 'failed'; error: string } | null;
export type Result = { result: 'women'; places: ArrayBuffer } | { result: 'none' } | { result: 'long' } | { result: 'failed'; reason: string };

export interface VideosHost {
	load(): Promise<VideosState | undefined>;
	save(state: VideosState): Promise<void>;
	/** The longest one check may run, by the month's limit. 0: not known */
	longest(): Promise<number>;
	next(maxSeconds: number): Promise<Next | null>;
	release(jobId: string): Promise<void>;
	/** `making`: the blurred version is ordered */
	tell(jobId: string, result: Result, usedSeconds: number): Promise<{ making: boolean }>;
	reserve(tryId: string, seconds: number): Promise<{ granted: boolean; reason?: string }>;
	settle(tryId: string, seconds: number): Promise<void>;
	/** Keeps the money for the blurred version, and gives it back */
	hold(videoId: string, seconds: number): Promise<void>;
	unhold(videoId: string): Promise<void>;
	/** A new container with the video in it; one that still runs is ended first */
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
	const state = (await host.load()) ?? {};
	if (state.run) {
		if (host.now() > state.run.due + DEAD_MS) await plan(host, state, state.run);
		return;
	}
	if (state.rest && host.now() < state.rest.until) return;
	const longest = await host.longest();
	const next = longest > START_SECONDS ? await host.next(Math.floor((longest - START_SECONDS) / LEAST_A_SECOND)) : null;
	if (!next) return;
	const limit = Math.min(longest, Math.ceil(START_SECONDS + next.seconds * MOST_A_SECOND));
	const tryId = `video:${next.jobId}`;
	const asked = await host.reserve(tryId, limit + MARGIN_SECONDS + next.makeSeconds);
	if (!asked.granted) {
		host.log('Videos wait: nothing may be spent', { reason: asked.reason });
		await host.release(next.jobId);
		await host.save({ rest: { failed: state.rest?.failed ?? 0, until: host.now() + NO_MONEY_REST_MS } });
		return;
	}
	const startedAt = host.now();
	// Kept, and the next look planned, before the start: a container nobody remembers would run without an end
	const run = await plan(host, state, { ...next, tryId, startedAt, until: startedAt + limit * 1000, silent: 0, tells: 0, due: 0 });
	try {
		await host.start({ jobId: next.jobId, seconds: next.seconds, limit: limit - START_SECONDS });
	} catch (error) {
		host.log('A check did not start', { videoId: next.videoId, error: text(error) });
		await host.stop();
		await settle(host, run);
		// Not the video's fault, and no try of it
		await host.release(next.jobId).catch(() => undefined);
		const failed = (state.rest?.failed ?? 0) + 1;
		await host.save({ rest: { failed, until: host.now() + Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** Math.min(failed - 1, 10)) } });
	}
}

/** Every minute while one runs. */
export async function tickVideo(host: VideosHost): Promise<void> {
	const state = (await host.load()) ?? {};
	const { run } = state;
	// Before its plan: an older look
	if (!run || host.now() < run.due - 1000) return;
	const over = host.now() >= run.until;
	const answer = await host.ask().catch(() => null);
	const silent = answer ? 0 : run.silent + 1;
	if ((answer?.state === 'running' || !answer) && !over && silent < MAX_SILENT) return void await plan(host, state, { ...run, silent });
	let told = run.told;
	if (!told && run.tells < MAX_TELLS) {
		try {
			const result: Result = answer?.state === 'women' ? { result: 'women', places: await host.places() }
				: answer?.state === 'none' || answer?.state === 'long' ? { result: answer.state }
					: answer?.state === 'failed' ? { result: 'failed', reason: answer.error || 'failed' }
						: over && answer ? { result: 'long' } : { result: 'failed', reason: 'no answer from its container' };
			// Before it is told: the making may begin at once
			if (result.result === 'women') await host.hold(run.videoId, run.makeSeconds);
			told = await host.tell(run.jobId, result, used(host, run));
			await host.save({ ...state, run: { ...run, told } });
		} catch (error) {
			host.log('The answer was not taken', { videoId: run.videoId, tells: run.tells + 1, error: text(error) });
			if (!over) return void await plan(host, state, { ...run, silent, tells: run.tells + 1 });
		}
	}
	if (!told?.making) await host.unhold(run.videoId).catch(() => undefined);
	// Not stopped: it is still counted as running, and looked at again
	try {
		await host.stop();
	} catch {
		return void await plan(host, state, { ...run, told: told ?? { making: false } });
	}
	await settle(host, run);
	await host.save({});
	await beginVideo(host);
}

async function plan(host: VideosHost, state: VideosState, run: Run): Promise<Run> {
	const next = { ...run, due: host.now() + TICK_SECONDS * 1000 };
	await host.save({ ...state, run: next });
	await host.again(TICK_SECONDS);
	return next;
}

const used = (host: VideosHost, run: Run) => Math.ceil((host.now() - run.startedAt) / 1000);
/** Not settled: the whole reservation stays counted */
const settle = (host: VideosHost, run: Run) => host.settle(run.tryId, used(host, run)).catch(() => undefined);
const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
