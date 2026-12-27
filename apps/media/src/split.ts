/**
 * One long encode on several containers (pure; the Transcoder keeps the state and calls these).
 *
 * The job's own container (`main`) cuts the source into windows (container/windows.mjs), encodes some, and
 * joins them all. Its helpers are containers of their own that only encode windows. Every one of them asks this
 * table, kept in the job's Durable Object, for its next window, so no window is encoded twice or forgotten:
 * - a window is taken for LEASE_MS at a time; whoever is silent longer loses it, and it is given out again;
 * - every take has a token of its own, which is in the names of the files it saves (jobs.ts workKey): two takes
 *   of a window never write the same file, and the window's .json names the files that count;
 * - a helper's failure frees its window for the main container only, which fails the attempt or not as it always did.
 * The first window is the main container's: it also shows how sound and picture line up.
 */

/** A window whose encoder is not heard from for this long is given to another. Encoders report every few seconds. */
export const SPLIT_LEASE_MS = 3 * 60 * 1000;
/** A helper is started for at least this many windows: fewer do not pay for its start. */
export const WINDOWS_PER_HELPER = 3;

/** A helper has this long to start (an image pull after a release takes minutes) and to be heard from again. */
export const HELPER_SILENT_MS = 6 * 60 * 1000;
export const HELPER_FAILURES_MAX = 5;

export const MAIN = 'main';

export interface SplitWindow {
	state: 'free' | 'taken' | 'done';
	/** Its length in the source */
	seconds: number;
	by?: string;
	take?: string;
	until?: number;
	/** Seconds of it encoded so far */
	at?: number;
	/** A helper could not encode it, or what it saved could not be used */
	mainOnly?: true;
}

export interface SplitHelper {
	since: number;
	/** Last heard from */
	seen: number;
	/** Which start of it this is: an earlier one's container is not listened to */
	token: string;
}

export interface SplitState {
	jobId: string;
	/** What the windows are encoded from and with (windowed-encode.mjs encodeKey) */
	key: string;
	windows: SplitWindow[];
	openedAt: number;
	/** Seconds that were done when it was opened: they say nothing about the speed */
	seconds0: number;
	helpers: Record<string, SplitHelper>;
	/** Helpers that broke: after HELPER_FAILURES_MAX no more are started for this attempt */
	failures?: number;
}

export type Claim = { window: number; take: string } | { wait: true };

const free = ({ seconds, mainOnly }: SplitWindow): SplitWindow => ({ state: 'free', seconds, ...(mainOnly ? { mainOnly } : {}) });
const each = (state: SplitState, change: (w: SplitWindow, i: number) => SplitWindow): SplitState => ({ ...state, windows: state.windows.map(change) });
/** Windows whose encoder went silent are free again. */
const lapsed = (state: SplitState, now: number): SplitState => each(state, (w) => (w.state === 'taken' && (w.until ?? 0) <= now ? free(w) : w));

/**
 * The main container begins (or begins again: a later attempt). What is done, and what helpers are encoding, stays
 * when it is the same encode; what an earlier main container had taken is free.
 */
export function openSplit(prev: SplitState | undefined, o: { jobId: string; key: string; seconds: number[] }, now: number): SplitState {
	const same = prev && prev.jobId === o.jobId && prev.key === o.key && prev.windows.length === o.seconds.length;
	const state: SplitState = same
		? each(lapsed(prev, now), (w) => (w.state === 'taken' && w.by === MAIN ? free(w) : w))
		: { jobId: o.jobId, key: o.key, windows: o.seconds.map((seconds) => ({ state: 'free', seconds })), openedAt: now, seconds0: 0, helpers: {} };
	return { ...state, openedAt: now, seconds0: secondsDone(state), failures: 0 };
}

/** The next window for `by`; `wait` when there is none now (one that is being encoded may come free). */
export function claimWindow(prev: SplitState, by: string, take: string, now: number): { state: SplitState; claim: Claim } {
	const state = lapsed(prev, now);
	const can = (w: SplitWindow | undefined, i: number) => w?.state === 'free' && (by === MAIN || (i > 0 && !w.mainOnly));
	// The last window is up to twice as long as the others: begun last, everyone would wait for it
	const last = state.windows.length - 1;
	const window = by !== MAIN && can(state.windows[last], last) && state.windows[last]!.seconds > state.windows[0]!.seconds ? last : state.windows.findIndex(can);
	if (window < 0) return { state, claim: { wait: true } };
	return {
		state: each(state, (w, i) => (i === window ? { ...free(w), state: 'taken', by, take, until: now + SPLIT_LEASE_MS, at: 0 } : w)),
		claim: { window, take },
	};
}

const holds = (w: SplitWindow | undefined, take: string) => w?.state === 'taken' && w.take === take;

/** `take` is still being encoded, `at` seconds in. False: it was given to another, or is done: its encoder stops. */
export function renewWindow(prev: SplitState, window: number, take: string, at: number, now: number): { state: SplitState; ok: boolean } {
	const own = prev.windows[window];
	if (!holds(own, take)) return { state: prev, ok: false };
	const seconds = Math.min(Math.max(own!.at ?? 0, Number.isFinite(at) ? at : 0), own!.seconds);
	return { state: each(prev, (w, i) => (i === window ? { ...w, at: seconds, until: now + SPLIT_LEASE_MS } : w)), ok: true };
}

/** Its files and their .json are saved. The first take to say so is the one; a later one changes nothing. */
export function windowDone(prev: SplitState, window: number, take: string): { state: SplitState; ok: boolean } {
	const own = prev.windows[window];
	// After its lease ran out and before anyone else took it, it is as good as in time
	if (!own || own.state === 'done' || (own.state === 'taken' && own.take !== take)) return { state: prev, ok: false };
	return { state: each(prev, (w, i) => (i === window ? { state: 'done', seconds: w.seconds, take } : w)), ok: true };
}

/** `take` failed on a helper: the main container encodes it. */
export function windowFailed(prev: SplitState, window: number, take: string): SplitState {
	return holds(prev.windows[window], take) ? each(prev, (w, i) => (i === window ? { ...free(w), mainOnly: true } : w)) : prev;
}

/** What was saved of a done window could not be read or joined: the main container encodes it again. */
export function windowLost(prev: SplitState, window: number): SplitState {
	return prev.windows[window]?.state === 'done' ? each(prev, (w, i) => (i === window ? { ...free(w), mainOnly: true } : w)) : prev;
}

/** A helper is gone: its window is free for anyone. `failed`: it broke, and was not just done or told to stop. */
export function helperGone(prev: SplitState, by: string, failed = false): SplitState {
	const helpers = Object.fromEntries(Object.entries(prev.helpers).filter(([name]) => name !== by));
	return { ...each(prev, (w) => (w.state === 'taken' && w.by === by ? free(w) : w)), helpers, failures: (prev.failures ?? 0) + (failed ? 1 : 0) };
}

export const helperSeen = (prev: SplitState, by: string, now: number): SplitState =>
	(prev.helpers[by] ? { ...prev, helpers: { ...prev.helpers, [by]: { ...prev.helpers[by], seen: now } } } : prev);

/** Helpers that are gone without a word. */
export const helpersSilent = (state: SplitState, now: number): string[] =>
	Object.entries(state.helpers).filter(([, h]) => now - h.seen > HELPER_SILENT_MS).map(([name]) => name);

const secondsDone = (state: SplitState) => state.windows.reduce((n, w) => n + (w.state === 'done' ? w.seconds : w.state === 'taken' ? w.at ?? 0 : 0), 0);

/**
 * How many helpers the job has use for now, under `machines` containers in all: one for every
 * WINDOWS_PER_HELPER windows nobody has begun.
 */
export function helpersWanted(state: SplitState, machines: number): number {
	if ((state.failures ?? 0) >= HELPER_FAILURES_MAX) return 0;
	const left = state.windows.filter((w, i) => w.state === 'free' && i > 0 && !w.mainOnly).length;
	const have = Object.keys(state.helpers).length;
	return Math.max(0, Math.min(Math.floor(left / WINDOWS_PER_HELPER), machines - 1 - have));
}

export interface SplitView {
	/** Seconds of the source encoded, those of unfinished windows included */
	seconds: number;
	done: number;
	total: number;
	machines: number;
	/** Null until there is a speed to go by */
	secondsLeft: number | null;
}

/** What the main container reports from, and what the admin sees. */
export function splitView(state: SplitState, now: number): SplitView {
	const seconds = secondsDone(state);
	const total = state.windows.reduce((n, w) => n + w.seconds, 0);
	const [took, made] = [(now - state.openedAt) / 1000, seconds - state.seconds0];
	return {
		seconds,
		done: state.windows.filter((w) => w.state === 'done').length,
		total: state.windows.length,
		machines: 1 + Object.keys(state.helpers).length,
		secondsLeft: took >= 30 && made > 0 ? Math.round(((total - seconds) * took) / made) : null,
	};
}
