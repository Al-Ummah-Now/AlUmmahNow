/**
 * Daily AI budget reservations (table ai_budget_daily, SCALABILITY-AUDIT PR-9).
 *
 * A scan reserves its worst-case cost before calling Workers AI, in one
 * conditional UPDATE, and settles to what it really spent afterwards. Every
 * scan in flight is counted in `reserved`, so the cap can only be crossed by
 * the one scan that starts below it, however many consumers run at once.
 */
import type { D1Database } from '@al-ummah/shared-types';
import { LOOK_TOKENS, lookTokens } from '../text-check/judge';
import { MESSAGE_LOOK, MESSAGE_POLICY, TEXT_LOOK, TEXT_POLICY } from '../text-check/rules';
import { MODELS, neuronsFor } from './pricing';
import { estimateTokens } from './text';
import { USAGE_FEATURE, utcDay } from './usage';

/** Prompt tokens the models add around the text (system prompts, templates). */
const GUARD_PROMPT_TOKENS = 450;
const EXTENSIONS_PROMPT_TOKENS = 700;
const EXTENSIONS_MAX_OUTPUT = 300;
const GUARD_MAX_OUTPUT = 20;

/** Categories a second look is asked about at most, and what it is told besides the text (names, rules, answered examples) */
const LOOK_CATEGORIES = 6;
const LOOK_EXTRA_TOKENS = 1200;

/** Most a scan of this text can cost, in neurons (translation, up to two guard runs, extensions, the shared looks). */
export function estimateScanNeurons(text: string, opts: { arabic: boolean; latin: boolean; extensions: boolean; sayings?: boolean; title?: boolean; shared?: boolean }): number {
	const t = estimateTokens(text);
	const look = neuronsFor(MODELS.extensions, t + estimateTokens(opts.title ? TEXT_LOOK : MESSAGE_LOOK) + LOOK_EXTRA_TOKENS, lookTokens(LOOK_CATEGORIES));
	if (opts.title) {
		const first = neuronsFor(MODELS.extensions, t + estimateTokens(TEXT_POLICY) + 100, LOOK_TOKENS.policy);
		return (first + look + (opts.arabic ? neuronsFor(MODELS.translate, t, t * 2) : 0)) * 1.25;
	}
	let neurons = 0;
	let guardRuns = 1;
	if (opts.arabic) {
		neurons += neuronsFor(MODELS.translate, t, t * 2);
		if (opts.latin) guardRuns = 2;
	}
	neurons += guardRuns * neuronsFor(MODELS.guard, t * 2 + GUARD_PROMPT_TOKENS, GUARD_MAX_OUTPUT);
	const shared = opts.shared ?? true;
	if (shared) neurons += look + neuronsFor(MODELS.extensions, t + estimateTokens(MESSAGE_POLICY) + 100, LOOK_TOKENS.policy);
	if (opts.extensions && (!shared || opts.sayings)) neurons += neuronsFor(MODELS.extensions, t + EXTENSIONS_PROMPT_TOKENS, EXTENSIONS_MAX_OUTPUT);
	return neurons * 1.25;
}

/** Whether a cap is per UTC day or for the whole UTC month (caption settings "no daily limit"). */
export type BudgetPeriod = 'day' | 'month';

/** The first UTC day of `now`'s month (YYYY-MM-01). */
export function utcMonthStart(now: number = Date.now()): string {
	return `${utcDay(now).slice(0, 7)}-01`;
}

/** The first UTC day of the next month: the month's rows are `day >= utcMonthStart AND day < this`. */
export function utcNextMonthStart(now: number = Date.now()): string {
	const d = new Date(now);
	return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

/**
 * Read-only fast-path: returns true when the period's reservations have already reached `cap`,
 * avoiding D1 writes on ai_budget_daily and ai_rate_minute once the budget is spent.
 * 'month' sums the feature's days of the UTC month.
 */
export async function isBudgetSpent(db: D1Database, cap: number | null, now: number = Date.now(), feature: string = USAGE_FEATURE, period: BudgetPeriod = 'day'): Promise<boolean> {
	if (cap === null) return false;
	if (period === 'month') {
		const row = await db
			.prepare('SELECT COALESCE(SUM(reserved), 0) AS reserved FROM ai_budget_daily WHERE feature = ?1 AND day >= ?2 AND day < ?3')
			.bind(feature, utcMonthStart(now), utcNextMonthStart(now))
			.first<{ reserved: number }>();
		return Number(row?.reserved ?? 0) >= cap;
	}
	const row = await db
		.prepare('SELECT reserved FROM ai_budget_daily WHERE day = ?1 AND feature = ?2')
		.bind(utcDay(now), feature)
		.first<{ reserved: number }>();
	return row !== null && row !== undefined && Number(row.reserved) >= cap;
}

/**
 * Reserves `estimate` neurons for today when the period's reservations are still
 * under `cap` (null = no cap; the reservation is still recorded so a cap set
 * later in the day sees the day's spend). Returns false when the cap is reached.
 * 'month' checks the sum of the month's days inside the same conditional UPDATE, so
 * concurrent consumers can only cross the cap by the one reservation that starts below it.
 */
export async function reserveBudget(db: D1Database, cap: number | null, estimate: number, now: number = Date.now(), feature: string = USAGE_FEATURE, period: BudgetPeriod = 'day'): Promise<boolean> {
	if (await isBudgetSpent(db, cap, now, feature, period)) return false;
	const day = utcDay(now);
	const [, claim] = await db.batch<{ reserved: number }>([
		db
			.prepare(
				`INSERT OR IGNORE INTO ai_budget_daily (day, feature, reserved)
				 VALUES (?1, ?2, (SELECT COALESCE(SUM(neurons), 0) FROM ai_usage_daily WHERE day = ?1 AND feature = ?2))`,
			)
			.bind(day, feature),
		period === 'month'
			? db
					.prepare(
						`UPDATE ai_budget_daily SET reserved = reserved + ?3
						 WHERE day = ?1 AND feature = ?2
						   AND (?4 IS NULL OR (SELECT COALESCE(SUM(m.reserved), 0) FROM ai_budget_daily m WHERE m.feature = ?2 AND m.day >= ?5 AND m.day < ?6) < ?4)
						 RETURNING reserved`,
					)
					.bind(day, feature, estimate, cap, utcMonthStart(now), utcNextMonthStart(now))
			: db
					.prepare(
						`UPDATE ai_budget_daily SET reserved = reserved + ?3
						 WHERE day = ?1 AND feature = ?2 AND (?4 IS NULL OR reserved < ?4)
						 RETURNING reserved`,
					)
					.bind(day, feature, estimate, cap),
	]);
	return (claim?.results?.length ?? 0) > 0;
}

/** Replaces a reservation with what the scan really spent. */
export async function settleBudget(db: D1Database, estimate: number, spent: number, now: number = Date.now(), feature: string = USAGE_FEATURE): Promise<void> {
	await db
		.prepare('UPDATE ai_budget_daily SET reserved = max(0, reserved + ? - ?) WHERE day = ? AND feature = ?')
		.bind(spent, estimate, utcDay(now), feature)
		.run();
}
