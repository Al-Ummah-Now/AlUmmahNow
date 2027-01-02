/**
 * Concurrent R2 transcodes as an autoscaling range (shared-types transcode-limit.ts; videos admin →
 * Video providers → Cloudflare R2 settings).
 *
 * The container's max_instances is Cloudflare's own limit (production 3,371 standard-4: the account's
 * 15,000 vCPU; stage and QA 2, as the account limit is shared). The admin's
 * min–max range is enforced here: one TranscodeSlots object (named 'global') holds a lease per video
 * that is transcoding. The queue consumer asks for a slot before it starts a job:
 * - up to `allowed` slots are in use at once; `allowed` is min normally;
 * - a job that can't start under it waits (its message is sent again in SLOT_WAIT_SECONDS, without
 *   using up a delivery), oldest first, and while jobs wait `allowed` grows by one per job start or
 *   finish (scaleStep) up to max; with nothing waiting it falls back to min.
 * `min` is a concurrency floor, not warm instances: nothing runs (or is billed) without a job.
 *
 * A Studio export also has a line of its own per channel (SlotLine): past its `max` it waits however many
 * slots are free, and while it waits for its line it holds nobody else back.
 *
 * A long video is encoded on several containers when some are free (split.ts): its helpers are listed beside the
 * leases and stop as soon as a job needs their place.
 *
 * Leases: taken by the consumer, kept alive by the Transcoder's watchdog every minute (and up to its
 * next retry while it waits for one), given back when the job is ready, failed for good or cancelled.
 * A lease nobody renews lapses after LEASE_MS, so a slot is never lost for good.
 */
import { effectiveTranscodeRange, parseTranscodeLimitDoc, scaleStep, transcodeCeilingOf, TRANSCODE_LIMIT_CACHE_MS, TRANSCODE_LIMIT_DEFAULT_MIN, TRANSCODE_LIMIT_KEY, type ExportWait, type TranscodeRange, perTenant, STUDIO_EXPORTS_PER_CHANNEL } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import type { TranscodeSlots } from './slots';

/** A lease the watchdog stops renewing lapses after this long. */
export const LEASE_MS = 10 * 60 * 1000;
/** A waiting job that has not asked again for this long has gone (cancelled, given up) and loses its place. */
export const WAITER_MS = 5 * 60 * 1000;
/** A job with no free slot asks again after this long. */
export const SLOT_WAIT_SECONDS = 60;

/** SlotLine.key of a channel's Studio exports: this and the channel's id. */
export const STUDIO_LINE = 'studio:';

export interface Lease {
	jobId: string;
	since: number;
	until: number;
	/** The line it runs in (SlotLine.key) */
	line?: string;
}
/** Jobs of one kind and channel, of which only `max` run at once. */
export interface SlotLine {
	key: string;
	max: number;
	/** A newer job stands in for this one: it does not start any more (one that already runs goes on) */
	replaced?: boolean;
}
/** A container that only encodes windows of another video's long transcode (split.ts). */
export interface HelperLease extends Lease {
	videoId: string;
	/** No helper but work nobody waits for (acquireSpare). It is the first to go */
	spare?: true;
}
export interface Waiter {
	jobId: string;
	since: number;
	seen: number;
	/** The line it waits in; `held` while that line is full, so it waits for no slot */
	line?: string;
	held?: boolean;
}
export interface SlotState {
	leases: Record<string, Lease>;
	waiters: Record<string, Waiter>;
	/** By the helper's object id (a name would need its tenant). They have no slot of their own: see acquireHelpers */
	helpers: Record<string, HelperLease>;
	/** Slots that may be in use now (min..max, autoscaled) */
	allowed: number;
	/** A job started or finished since the last step up */
	stepArmed: boolean;
	/** The range of the last request (a finish falls back to its min when nothing waits) */
	min: number;
}
export interface SlotAnswer {
	granted: boolean;
	/** Slots in use after this call */
	inUse: number;
	/** Slots that may be in use now (autoscaled within the range) */
	allowed: number;
	/** Jobs waiting longer than this one (0 when granted) */
	ahead: number;
	/** Jobs waiting (this one included when it waits) */
	waiting: number;
	/** Its line was full, or a newer job stands in for it */
	reason?: 'line_full' | 'replaced';
}

const waitsForSlot = (state: SlotState) => Object.values(state.waiters).filter((w) => !w.held).length;

/** Fresh: `allowed` 0 reads as the range's min on the first request. */
export const emptySlots = (): SlotState => ({ leases: {}, waiters: {}, helpers: {}, allowed: 0, stepArmed: false, min: TRANSCODE_LIMIT_DEFAULT_MIN });

/** Drops lapsed leases and gone waiters. Pure (returns a new state). */
export function pruneSlots(state: SlotState, now: number): SlotState {
	const base = { ...emptySlots(), ...state };
	const leases = Object.fromEntries(Object.entries(base.leases).filter(([, l]) => l.until > now));
	const waiters = Object.fromEntries(Object.entries(base.waiters).filter(([, w]) => now - w.seen < WAITER_MS));
	const helpers = Object.fromEntries(Object.entries(base.helpers).filter(([, h]) => h.until > now));
	return { ...base, leases, waiters, helpers };
}

/**
 * One job asks for a slot. Its own video's lease (a redelivery, a newer job of the same video) is
 * always granted. Otherwise it starts while the slots in use plus the jobs waiting longer than it are
 * under `allowed`, so the oldest waiting job gets the next free slot. A job that can't start waits,
 * and while jobs wait `allowed` steps up (one per job start or finish, up to max). `evicted`: helpers that
 * have to stop now, so that this job has a container. Pure.
 */
export function acquireSlot(prev: SlotState, videoId: string, jobId: string, range: TranscodeRange, now: number, line?: SlotLine): { state: SlotState; answer: SlotAnswer; evicted: string[] } {
	const state = pruneSlots({ ...prev, min: range.min }, now);
	const inUse = Object.keys(state.leases).length;
	const evicted: string[] = [];
	const answer = (granted: boolean, ahead: number): SlotAnswer => ({ granted, inUse: Object.keys(state.leases).length, allowed: state.allowed, ahead, waiting: Object.keys(state.waiters).length });
	if (state.leases[videoId]) {
		state.leases[videoId] = { ...state.leases[videoId]!, jobId, until: now + LEASE_MS };
		delete state.waiters[videoId];
		return { state, answer: answer(true, 0), evicted };
	}
	const since = state.waiters[videoId]?.since ?? now;
	if (line?.replaced) {
		delete state.waiters[videoId];
		return { state, answer: { ...answer(false, 0), reason: 'replaced' }, evicted };
	}
	if (line) {
		const running = Object.values(state.leases).filter((l) => l.line === line.key).length;
		const before = Object.entries(state.waiters).filter(([id, w]) => id !== videoId && w.line === line.key && w.since < since).length;
		if (running + before >= line.max) {
			state.waiters[videoId] = { jobId, since, seen: now, line: line.key, held: true };
			return { state, answer: { ...answer(false, before), reason: 'line_full' }, evicted };
		}
	}
	const inLine = line ? { line: line.key } : {};
	const ahead = Object.entries(state.waiters).filter(([id, w]) => id !== videoId && !w.held && w.since < since).length;
	const grant = () => {
		state.leases[videoId] = { jobId, since: now, until: now + LEASE_MS, ...inLine };
		delete state.waiters[videoId];
		// A start: the next waiting job may open one more slot
		state.stepArmed = true;
		evicted.push(...evictOver(state, range));
		return { state, answer: answer(true, 0), evicted };
	};
	// Within the current allowance (min, or what autoscaling has opened)
	state.allowed = Math.min(Math.max(state.allowed, range.min), range.max);
	if (inUse + ahead < state.allowed) return grant();
	// Can't start: it waits, and the queue is not empty, so autoscaling may open one more slot
	state.waiters[videoId] = { jobId, since, seen: now, ...inLine };
	const step = scaleStep(state, waitsForSlot(state), range);
	state.allowed = step.allowed;
	state.stepArmed = step.stepArmed;
	if (inUse + ahead < state.allowed) return grant();
	return { state, answer: answer(false, ahead), evicted };
}

/** Who has to stop so that no more containers run than may: what nobody waits for first, then the newest helper, which has done the least. Changes `state`. `spare`: only the former. */
function evictOver(state: SlotState, range: TranscodeRange, spare = false): string[] {
	const over = Object.keys(state.leases).length + Object.keys(state.helpers).length - range.max;
	const names = Object.entries(state.helpers).filter(([, h]) => !spare || h.spare).sort(([, a], [, b]) => Number(!!b.spare) - Number(!!a.spare) || b.since - a.since).slice(0, Math.max(0, over)).map(([name]) => name);
	for (const name of names) delete state.helpers[name];
	return names;
}

/**
 * Up to `names.length` helpers for a long video, only from what no job uses or waits for, below the range's max.
 * They never count against a job that asks for a slot (acquireSlot evicts them), and work that nobody waits for makes room for them (`evicted`). Pure.
 */
export function acquireHelpers(prev: SlotState, videoId: string, jobId: string, names: string[], range: TranscodeRange, now: number): { state: SlotState; granted: string[]; evicted: string[] } {
	const state = pruneSlots(prev, now);
	if (waitsForSlot(state) || state.leases[videoId]?.jobId !== jobId) return { state, granted: [], evicted: [] };
	const room = Math.max(0, range.max - Object.keys(state.leases).length - Object.values(state.helpers).filter((h) => !h.spare).length);
	const granted = names.filter((name) => !state.helpers[name]).slice(0, room);
	for (const name of granted) state.helpers[name] = { videoId, jobId, since: now, until: now + LEASE_MS };
	return { state, granted, evicted: evictOver(state, range, true) };
}

/**
 * A place for work that nobody waits for (the version with only the women blurred): one at a time, only while no job waits, and where more than
 * one container may run, one stays free for the next job. Like a helper it counts against no job, and stops when one needs its place. Pure.
 */
export function acquireSpare(prev: SlotState, name: string, videoId: string, jobId: string, range: TranscodeRange, now: number): { state: SlotState; granted: boolean } {
	const state = pruneSlots(prev, now);
	const held = state.helpers[name];
	const used = Object.keys(state.leases).length + Object.keys(state.helpers).length;
	const granted = !!held?.spare || (!waitsForSlot(state) && !Object.values(state.helpers).some((h) => h.spare) && used + 1 <= Math.max(1, range.max - 1));
	if (granted) state.helpers[name] = { videoId, jobId, since: held?.since ?? now, until: now + LEASE_MS, spare: true };
	return { state, granted };
}

/** False when it has no place any more (it was evicted): the helper stops. Pure. */
export function renewHelper(prev: SlotState, name: string, jobId: string, now: number): { state: SlotState; kept: boolean } {
	const state = pruneSlots(prev, now);
	const held = state.helpers[name];
	if (held?.jobId !== jobId) return { state, kept: false };
	state.helpers[name] = { ...held, until: now + LEASE_MS };
	return { state, kept: true };
}

export function releaseHelper(prev: SlotState, name: string, jobId: string, now: number): SlotState {
	const state = pruneSlots(prev, now);
	if (state.helpers[name]?.jobId === jobId) delete state.helpers[name];
	return state;
}

/** Studio exports that wait (instances named `studio:<video>:<export>[:<run>]`), the longest wait first. Pure. */
export function waitingExports(prev: SlotState, now: number): ExportWait[] {
	const state = pruneSlots(prev, now);
	const free = Object.keys(state.leases).length < state.allowed;
	const waiters = Object.entries(state.waiters).sort(([, a], [, b]) => a.since - b.since);
	return waiters.flatMap(([id, w]) => {
		const [kind, videoId, exportId] = id.split(':');
		if (kind !== 'studio' || !videoId || !exportId) return [];
		const running = w.line ? Object.values(state.leases).filter((l) => l.line === w.line).length : 0;
		return [{
			videoId, exportId, since: new Date(w.since).toISOString(), running,
			channelId: w.line?.startsWith(STUDIO_LINE) ? w.line.slice(STUDIO_LINE.length) : null,
			reason: w.line && running >= STUDIO_EXPORTS_PER_CHANNEL ? 'channel' as const : free ? 'turn' as const : 'slots' as const,
			ahead: waiters.filter(([, o]) => o.line === w.line && o.since < w.since).length,
		}];
	});
}

/** The running job keeps its slot until `until` (the watchdog; a retry's time). Re-taken if it lapsed. Pure. */
export function renewSlot(prev: SlotState, videoId: string, jobId: string, until: number, now: number): SlotState {
	const state = pruneSlots(prev, now);
	const held = state.leases[videoId];
	state.leases[videoId] = { ...held, jobId, since: held?.since ?? now, until: Math.max(until, now + LEASE_MS) };
	return state;
}

/**
 * The job is over: its slot is free (a finish arms the next step up). With nothing waiting the queue
 * has drained, so autoscaling falls back to min. Only the job that holds it can give it back. Pure.
 */
export function releaseSlot(prev: SlotState, videoId: string, jobId: string, now: number): SlotState {
	const state = pruneSlots(prev, now);
	if (state.leases[videoId]?.jobId === jobId) {
		delete state.leases[videoId];
		state.stepArmed = true;
	}
	delete state.waiters[videoId];
	if (!waitsForSlot(state)) state.allowed = state.min;
	return state;
}

// ---------------------------------------------------------------------------
// The admin's setting, read by the consumer (cached per isolate)
// ---------------------------------------------------------------------------

const limitCache = perTenant<{ at: number; value: TranscodeRange } | null>(() => null);

export function clearTranscodeLimitCache(): void {
	limitCache.value = null;
}

/** The admin's range under MEDIA_TRANSCODE_CEILING; the defaults when unset or unreadable. Cached TRANSCODE_LIMIT_CACHE_MS. */
export async function readTranscodeLimit(env: Pick<Env, 'GLOBAL_SETTINGS' | 'MEDIA_TRANSCODE_CEILING'>, now = Date.now()): Promise<TranscodeRange> {
	if (limitCache.value && now - limitCache.value.at < TRANSCODE_LIMIT_CACHE_MS) return limitCache.value.value;
	const ceiling = transcodeCeilingOf(env.MEDIA_TRANSCODE_CEILING);
	let doc = null;
	try {
		const obj = await env.GLOBAL_SETTINGS?.get(TRANSCODE_LIMIT_KEY);
		if (obj) doc = parseTranscodeLimitDoc(await obj.json());
	} catch (error) {
		log.warn('[MediaSlots] Could not read the transcode limit; using the default', { error: errorText(error) });
	}
	const value = effectiveTranscodeRange(doc, ceiling);
	limitCache.value = { at: now, value };
	return value;
}

/** The one slots object of this environment. */
export function slotsOf(env: Pick<Env, 'TRANSCODE_SLOTS'>): DurableObjectStub<TranscodeSlots> {
	return env.TRANSCODE_SLOTS.get(env.TRANSCODE_SLOTS.idFromName('global'));
}
