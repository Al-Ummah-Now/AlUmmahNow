/**
 * The caption and inline-translation budgets as the admin set them now (caption settings,
 * SEARCH_DB `caption_settings`, api-videos migration 0149), so a change applies to jobs already
 * queued: a job's payload only carries the budget it was queued with, used when a value has no
 * row or the table can't be read.
 *
 * Monthly budget × daily share: a UTC day may reserve 1/share of the month; share null = no daily
 * limit, only the month's total (moderation/budget.ts 'month' period).
 */
import {
  CAPTION_BUDGET_DAILY_SHARE_DEFAULT,
  checkCaptionSetting,
  dailyAllowanceUsd,
  defaultCaptionSettings,
  type CaptionBudgetSpec,
  type CaptionSettingPath,
  type D1Database,
  perTenant,
} from '@al-ummah/shared-types';
import { USD_PER_NEURON } from '../moderation/pricing';
import type { BudgetPeriod } from '../moderation/budget';

export interface LiveBudget {
  /** The cap for reserveBudget in neurons (per day, or for the month when `period` is 'month') */
  capNeurons: number;
  period: BudgetPeriod;
  /** Today's allowance in USD (the month's budget when there is no daily limit) */
  dailyUsd: number;
  monthlyUsd: number;
  dailyShare: number | null;
}

export interface LiveBudgetFallback {
  dailyBudgetUsd: number;
  budget?: CaptionBudgetSpec | undefined;
}

interface WarnLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

const CACHE_MS = 60_000;
const cache = perTenant<{ at: number; rows: Map<string, unknown> } | null>(() => null);

/** Tests: forget the cached rows. */
export function resetLiveBudgetCache(): void {
  cache.value = null;
}

const PATHS: CaptionSettingPath[] = ['budgetDailyShare', 'monthlyBudgetUsd', 'inline.monthlyBudgetUsd'];

async function settingRows(db: D1Database | undefined, now: number, logger?: WarnLogger): Promise<Map<string, unknown>> {
  if (cache.value && now - cache.value.at < CACHE_MS) return cache.value.rows;
  const rows = new Map<string, unknown>();
  if (!db) return rows;
  try {
    const result = await db
      .prepare(`SELECT path, value FROM caption_settings WHERE path IN (${PATHS.map(() => '?').join(', ')})`)
      .bind(...PATHS)
      .all<{ path: string; value: string }>();
    for (const row of result.results ?? []) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      const checked = checkCaptionSetting(row.path as CaptionSettingPath, parsed);
      if (checked.ok) rows.set(row.path, checked.value);
    }
    cache.value = { at: now, rows };
  } catch (error) {
    // Unreadable settings never stop a job: the budget it was queued with applies
    (logger ?? console).warn('[Captions] Caption settings unreadable; using the queued budget', { error: error instanceof Error ? error.message : String(error) });
  }
  return rows;
}

/** The budget to enforce now for `kind` (captions: transcription and caption translation; inline: inline and viewer-side). */
export async function liveBudget(
  env: { SEARCH_DB?: D1Database },
  kind: 'captions' | 'inline',
  fallback: LiveBudgetFallback,
  now: number = Date.now(),
  logger?: WarnLogger,
): Promise<LiveBudget> {
  const rows = await settingRows(env.SEARCH_DB, now, logger);
  const monthlyPath = kind === 'captions' ? 'monthlyBudgetUsd' : 'inline.monthlyBudgetUsd';
  const share = rows.has('budgetDailyShare')
    ? (rows.get('budgetDailyShare') as number | null)
    : fallback.budget
      ? fallback.budget.dailyShare
      : CAPTION_BUDGET_DAILY_SHARE_DEFAULT;
  const monthly = rows.has(monthlyPath)
    ? (rows.get(monthlyPath) as number)
    : (fallback.budget?.monthlyBudgetUsd ?? fallback.dailyBudgetUsd * CAPTION_BUDGET_DAILY_SHARE_DEFAULT);
  const dailyUsd = dailyAllowanceUsd(monthly, share);
  return share === null
    ? { capNeurons: monthly / USD_PER_NEURON, period: 'month', dailyUsd, monthlyUsd: monthly, dailyShare: null }
    : { capNeurons: dailyUsd / USD_PER_NEURON, period: 'day', dailyUsd, monthlyUsd: monthly, dailyShare: share };
}

/**
 * The caption budget where no job's payload is at hand (the admin's notice, waking the waiting jobs): what an
 * admin never saved is the environment's default, as api-videos reads it, never a budget of zero.
 */
export function liveCaptionBudget(env: { SEARCH_DB?: D1Database; ENVIRONMENT?: string }, now: number, logger?: WarnLogger): Promise<LiveBudget> {
  const d = defaultCaptionSettings(env.ENVIRONMENT === undefined ? {} : { ENVIRONMENT: env.ENVIRONMENT });
  return liveBudget(env, 'captions', { dailyBudgetUsd: dailyAllowanceUsd(d.monthlyBudgetUsd, d.budgetDailyShare), budget: { monthlyBudgetUsd: d.monthlyBudgetUsd, dailyShare: d.budgetDailyShare } }, now, logger);
}

/** The refusal wording: when the budget comes back. */
export function budgetSpentText(budget: LiveBudget): string {
  return budget.period === 'month'
    ? `the month's budget ($${budget.monthlyUsd}) is spent until the 1st (UTC)`
    : `until tomorrow ($${budget.dailyUsd}/day)`;
}
