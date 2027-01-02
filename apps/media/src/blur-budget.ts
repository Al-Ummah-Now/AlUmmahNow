/**
 * The spending limit of blurring women in videos (docs/features/blur-women.md §The spending limit): $30 a month
 * for everything together, tests and measuring included. Each environment has its own fixed part of it
 * (BLUR_BUDGET_CENTS in the wrangler files), so no two can spend the same dollar; brands share their environment's.
 *
 * A job reserves the most it can cost before it starts, by the longest time its container may run, and is not
 * started when that would pass the limit. Each try is a new reservation. What the try really used takes its
 * place at the end. Every doubt counts as spent: an amount that can't be read or kept starts nothing, and a try
 * that never reported back keeps its whole reservation.
 *
 * Kept in one object ('blur-budget' of TranscodeSlots, which answers one call at a time).
 */
import type { Env } from './env';

/** Millionths of a dollar: whole numbers, so that sums are exact. */
type Micros = number;

/**
 * A second of a standard-4 container kept fully busy: 4 vCPU, 12 GiB and 20 GB at Cloudflare's prices
 * (https://developers.cloudflare.com/containers/pricing/, read 2026-12-31). About $0.40 an hour.
 */
const MICROS_PER_SECOND = 4 * 20 + 12 * 2.5 + 20 * 0.07;
export const containerCost = (seconds: number): Micros => Math.ceil(seconds * MICROS_PER_SECOND);

/** No job of this feature runs longer; a reservation older than this was lost and stays counted in full. */
export const BLUR_MAX_SECONDS = 24 * 3600;
/**
 * How far each kind of job may bring the month's total, in hundredths of the limit, so that one kind leaves something for the
 * next: checks of videos, each with the making of its blurred version, as the one is worth nothing without the other; then the
 * pictures people upload (a second or two each); then later tries of a blurred version (`women`). What can't be paid for any more is not blurred: it is shown as it is.
 */
export const CEILING = { check: 80, picture: 90, women: 100 } as const;
/** What the check of one video may cost at most, in hundredths of the limit, so that a long one doesn't use up the month alone */
const ONE_VIDEO = 10;
/** Tries kept in the month's list; a limit of a few dollars never gets near it. */
const MAX_OPEN = 500;

export type BlurJobKind = keyof typeof CEILING;
export type BlurRefusal = 'limit' | 'unreadable' | 'bad_request' | 'already_reserved';
export type BlurReservation = { granted: true; seconds: number } | { granted: false; reason: BlurRefusal };

export interface BlurBudget {
	/** UTC month, YYYY-MM */
	month: string;
	spent: Micros;
	open: Record<string, { amount: Micros; at: number }>;
	/** When a job was first refused this month because of the limit */
	reachedAt?: number;
}

const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7);
export const emptyBudget = (now: number): BlurBudget => ({ month: monthOf(now), spent: 0, open: {} });
const reserved = (b: BlurBudget): Micros => Object.values(b.open).reduce((sum, r) => sum + r.amount, 0);

/** This month's state. A try still open when the month changes counts in the new one; a lost one in the month it began. */
export function currentBudget(b: BlurBudget, now: number): BlurBudget {
	const month = monthOf(now);
	const next: BlurBudget = b.month === month ? { ...b, open: {} } : emptyBudget(now);
	for (const [id, r] of Object.entries(b.open)) {
		if (now - r.at <= BLUR_MAX_SECONDS * 1000) next.open[id] = r;
		else if (monthOf(r.at) === month) next.spent += r.amount;
	}
	return next;
}

const validSeconds = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= BLUR_MAX_SECONDS;

/** The environment's part, from its setting. Null: not set or not a number, and then nothing starts. */
export function blurLimit(cents: string | undefined): Micros | null {
	return cents !== undefined && /^\d{1,4}$/.test(cents) ? Number(cents) * 10_000 : null;
}

/**
 * `seconds`: the longest the container may run; the caller stops it then. `tryId`: new for every try. `held`: what an earlier
 * job kept for this one (holdBlur), whose place it takes.
 */
export function reserveBlur(before: BlurBudget, limit: Micros | null, tryId: string, kind: BlurJobKind, seconds: number, now: number, held?: string): { state: BlurBudget; answer: BlurReservation } {
	const state = currentBudget(before, now);
	const refuse = (reason: BlurRefusal) => ({ state, answer: { granted: false, reason } as const });
	if (limit === null) return refuse('unreadable');
	if (!tryId || !validSeconds(seconds) || !Object.hasOwn(CEILING, kind)) return refuse('bad_request');
	if (state.open[tryId]) return refuse('already_reserved');
	const amount = containerCost(seconds);
	const allowed = Math.floor((limit * CEILING[kind]) / 100);
	const kept = (held && state.open[held]?.amount) || 0;
	if (state.spent + reserved(state) - kept + amount > allowed || Object.keys(state.open).length >= MAX_OPEN) {
		state.reachedAt ??= now;
		return refuse('limit');
	}
	if (held) delete state.open[held];
	state.open[tryId] = { amount, at: now };
	return { state, answer: { granted: true, seconds } };
}

/** Keeps a part of a running job's own reservation for the job that follows it. Not asked against the limit: it was, as a part of that one, which is settled next. */
export function holdBlur(before: BlurBudget, id: string, seconds: number, now: number): BlurBudget {
	const state = currentBudget(before, now);
	state.open[id] = { amount: containerCost(validSeconds(seconds) ? seconds : BLUR_MAX_SECONDS), at: now };
	return state;
}

/**
 * The try ended after `seconds`. A time that is no number keeps the whole reservation. A try nobody reserved
 * (or reserved so long ago that it is counted already) is added: what ran was paid for.
 */
export function settleBlur(before: BlurBudget, tryId: string, seconds: number, now: number): BlurBudget {
	const state = currentBudget(before, now);
	const held = state.open[tryId]?.amount ?? 0;
	delete state.open[tryId];
	state.spent += typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? containerCost(seconds) : held;
	return state;
}

export interface BlurBudgetView {
	month: string;
	/** Dollars */
	limit: number | null;
	spent: number;
	reserved: number;
	/** The longest the container of one video's check may run */
	videoSeconds: number;
	/** New checks wait: one was refused this month */
	reachedAt: string | null;
}

export function viewBudget(before: BlurBudget, limit: Micros | null, now: number): BlurBudgetView {
	const state = currentBudget(before, now);
	return {
		month: state.month, limit: limit === null ? null : limit / 1e6, spent: state.spent / 1e6, reserved: reserved(state) / 1e6,
		videoSeconds: Math.min(BLUR_MAX_SECONDS / 2, Math.floor(((limit ?? 0) * ONE_VIDEO) / 100 / MICROS_PER_SECOND)),
		reachedAt: state.reachedAt ? new Date(state.reachedAt).toISOString() : null,
	};
}

/** The object that keeps the amount, one for all brands (TRANSCODE_SLOTS is a platform binding). */
export const budgetOf = (env: Pick<Env, 'TRANSCODE_SLOTS'>) => env.TRANSCODE_SLOTS.get(env.TRANSCODE_SLOTS.idFromName('blur-budget'));

/** Ask before every start. Never throws: an answer that doesn't come is a refusal. */
export async function reserveBlurSpend(env: Pick<Env, 'TRANSCODE_SLOTS'>, tryId: string, kind: BlurJobKind, seconds: number, held?: string): Promise<BlurReservation> {
	try {
		return await budgetOf(env).reserveBlur(tryId, kind, seconds, held);
	} catch {
		return { granted: false, reason: 'unreadable' };
	}
}
