/**
 * Data retention enforcement (Story 1.3, AC 5).
 *
 * Runs once a day from the api-videos cron trigger (see `scheduled` in src/index.ts and
 * `triggers.crons` in wrangler.jsonc). Periods are documented in
 * docs/compliance/GDPR.md; change them here and there together.
 *
 * Each sweep has its own share of the run's operations (SWEEP_SHARES), so none can starve another,
 * and deletes each page as it lists it. No object bodies are read. Two kinds:
 *
 * - By date: keys that sort by time, oldest first (the processor's event archive
 *   `YYYY-MM-DDTHH-mm-ss.<id>`, and its copies of section and tab messages
 *   `channel-sections|channel-tabs/YYYY/MM/DD/<ms>-<id>.json`). It stops at the first key inside the
 *   period, and needs no saved position: what it deleted is gone.
 * - By position: keys in another order (watch history by user; the section and tab events under
 *   `analytics/` by channel). All of them have to be listed, so a run goes on where the last one
 *   stopped (STATE_KEY in global_settings) and starts over once it reached the end.
 *
 * Watch history entries are rewritten on every progress update, so the object's `uploaded` time is the
 * last time the video was watched. Archive objects can be rewritten long after the event (an erasure
 * replaces titles), so their age comes from the key. Aggregated rollups (`analytics/rollups/`) hold no
 * personal data, are read by Studio analytics, and are never listed here.
 */

import { logger } from '../logger';
import { BucketLike, OperationBudget, deleteKeys } from './scan';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Watch history: 18 months after the video was last watched. */
export const WATCH_HISTORY_RETENTION_DAYS = 548;
/** Raw event archive (views, likes, analytics beacons, section and tab events): 13 months. */
export const EVENT_ARCHIVE_RETENTION_DAYS = 395;
/** A sweep that has not reached its end for this long is behind: an admin is told. */
export const RETENTION_BEHIND_DAYS = 7;

/** Where the sweeps go on (global_settings). One write a run. */
export const RETENTION_STATE_KEY = 'ops/retention-sweep.json';

/** Operations of each sweep per run: a page listed is one, a page with something to delete two. */
export const SWEEP_SHARES = {
	watchHistory: 500,
	events: 250,
	channelSections: 25,
	channelTabs: 25,
	sectionEvents: 50,
	tabEvents: 50,
} as const;
export type SweepName = keyof typeof SWEEP_SHARES;

/** A cron invocation may run for 15 minutes: stop early enough to save the positions. */
const RUN_LIMIT_MS = 10 * 60 * 1000;
const PAGE = 1000;

interface SweepState {
	/** Last key handled by an unfinished pass */
	after?: string;
	/** When a pass last reached the end; the first run's time until then */
	okAt: string;
}
type RetentionState = Partial<Record<SweepName, SweepState>>;

export interface SweepOutcome {
	deleted: number;
	/** Reached the end, or the first key inside the period */
	complete: boolean;
	operations: number;
}

export interface RetentionResult {
	sweeps: Partial<Record<SweepName, SweepOutcome>>;
	/** Every sweep reached its end in this run */
	complete: boolean;
	/** Sweeps that have not reached their end for RETENTION_BEHIND_DAYS */
	behind: { sweep: SweepName; since: string }[];
	/** Sweeps that stopped on an error; the others still ran */
	failures: { sweep: SweepName; error: unknown }[];
}

export function cutoff(now: Date, days: number): Date {
	return new Date(now.getTime() - days * DAY_MS);
}

const ARCHIVE_KEY_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:\D|$)/;
const MESSAGE_COPY_TIME = /^channel-(?:sections|tabs)\/\d{4}\/\d{2}\/\d{2}\/(\d{13})-/;
const METRIC_TIME = /\/(\d{13})\.json$/;

/** The event's time in an archive key; null for a key of another layout (never deleted). */
export function archiveKeyDate(key: string): Date | null {
	const dated = ARCHIVE_KEY_TIME.exec(key);
	if (dated) {
		const [year, month, day, hour, minute, second] = dated.slice(1).map(Number);
		return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
	}
	const ms = (MESSAGE_COPY_TIME.exec(key) ?? METRIC_TIME.exec(key))?.[1];
	return ms ? new Date(Number(ms)) : null;
}

interface Sweep {
	name: SweepName;
	bucket: BucketLike;
	prefix?: string;
	limit: Date;
	ageOf: (object: { key: string; uploaded?: Date }) => Date | null;
	/** Keys sort by time: stop at the first one inside the period */
	byDate: boolean;
}

/** Runs one sweep from `position.after`, which moves on with every page, so an error loses nothing. */
async function runSweep(sweep: Sweep, position: { after?: string }, budget: OperationBudget, deadline: number): Promise<{ deleted: number; complete: boolean }> {
	let deleted = 0;
	let cursor: string | undefined;
	for (;;) {
		// One page: its listing and the deletion of what it found
		if (budget.remaining < 2 || Date.now() >= deadline) return { deleted, complete: false };
		budget.spend();
		const from = cursor ? { cursor } : position.after ? { startAfter: position.after } : {};
		const page = await sweep.bucket.list({ prefix: sweep.prefix, limit: PAGE, ...from });
		const expired: string[] = [];
		let reachedKept = false;
		for (const object of page.objects) {
			const age = sweep.ageOf(object);
			if (!age) continue;
			if (age.getTime() < sweep.limit.getTime()) expired.push(object.key);
			else if (sweep.byDate) {
				reachedKept = true;
				break;
			}
		}
		if (expired.length > 0) deleted += await deleteKeys(sweep.bucket, expired, budget);
		position.after = page.objects.at(-1)?.key ?? position.after;
		cursor = page.truncated ? page.cursor : undefined;
		if (reachedKept || !cursor) {
			position.after = undefined;
			return { deleted, complete: true };
		}
	}
}

function sweepsOf(buckets: RetentionBuckets, now: Date): Sweep[] {
	const sweeps: Sweep[] = [
		{
			name: 'watchHistory',
			bucket: buckets.watch_history as BucketLike,
			limit: cutoff(now, WATCH_HISTORY_RETENTION_DAYS),
			ageOf: ({ uploaded }) => (uploaded ? new Date(uploaded) : null),
			byDate: false,
		},
	];
	if (!buckets.analytics_rollups) return sweeps;
	const archive = {
		bucket: buckets.analytics_rollups as BucketLike,
		limit: cutoff(now, EVENT_ARCHIVE_RETENTION_DAYS),
		ageOf: ({ key }: { key: string }) => archiveKeyDate(key),
	};
	sweeps.push(
		// `2`: the years. The bucket's other keys start with a letter and have sweeps of their own
		{ ...archive, name: 'events', prefix: '2', byDate: true },
		{ ...archive, name: 'channelSections', prefix: 'channel-sections/', byDate: true },
		{ ...archive, name: 'channelTabs', prefix: 'channel-tabs/', byDate: true },
		{ ...archive, name: 'sectionEvents', prefix: 'analytics/sections/', byDate: false },
		{ ...archive, name: 'tabEvents', prefix: 'analytics/tabs/', byDate: false },
	);
	return sweeps;
}

export interface RetentionBuckets {
	watch_history: unknown;
	analytics_rollups?: unknown;
	/** Holds the saved positions */
	global_settings: unknown;
}

async function loadState(settings: BucketLike): Promise<RetentionState> {
	const stored = await settings.get(RETENTION_STATE_KEY);
	if (!stored) return {};
	try {
		const state = await stored.json<RetentionState | null>();
		return state && typeof state === 'object' ? state : {};
	} catch {
		logger.warn('[Retention] Saved positions are unreadable: every sweep starts over');
		return {};
	}
}

const validTime = (iso: unknown): iso is string => typeof iso === 'string' && Number.isFinite(Date.parse(iso));

export async function enforceRetention(
	buckets: RetentionBuckets,
	now: Date,
	options: { shares?: Partial<Record<SweepName, number>>; runLimitMs?: number } = {},
): Promise<RetentionResult> {
	const settings = buckets.global_settings as BucketLike;
	const saved = await loadState(settings);
	const next: RetentionState = {};
	const result: RetentionResult = { sweeps: {}, complete: true, behind: [], failures: [] };
	const deadline = Date.now() + (options.runLimitMs ?? RUN_LIMIT_MS);

	// Side by side: a slow sweep takes no time from the others either
	await Promise.all(
		sweepsOf(buckets, now).map(async (sweep) => {
			const before = saved[sweep.name];
			const position = { after: !sweep.byDate && typeof before?.after === 'string' ? before.after : undefined };
			const budget = new OperationBudget(options.shares?.[sweep.name] ?? SWEEP_SHARES[sweep.name]);
			let outcome = { deleted: 0, complete: false };
			try {
				outcome = await runSweep(sweep, position, budget, deadline);
			} catch (error) {
				result.failures.push({ sweep: sweep.name, error });
			}
			result.sweeps[sweep.name] = { ...outcome, operations: budget.spent };
			if (!outcome.complete) result.complete = false;

			const okAt = outcome.complete || !validTime(before?.okAt) ? now.toISOString() : before.okAt;
			next[sweep.name] = { okAt, ...(position.after && !sweep.byDate ? { after: position.after } : {}) };
			if (now.getTime() - Date.parse(okAt) > RETENTION_BEHIND_DAYS * DAY_MS) result.behind.push({ sweep: sweep.name, since: okAt });
		}),
	);

	await settings.put(RETENTION_STATE_KEY, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' } });
	return result;
}
