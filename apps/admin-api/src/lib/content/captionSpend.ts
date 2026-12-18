/**
 * Today's caption spend for the videos admin's Captions jobs view (REPORTS_DB, UTC day).
 *
 * `ai_usage_daily` holds what the caption model calls really cost (feature 'captions');
 * `ai_budget_daily.reserved` is the same spend plus the steps running now, in neurons: the
 * number the processor compares with the day's cap before each step (processor moderation/budget.ts).
 */
import type { D1Database } from '../types';

export const CAPTIONS_FEATURE = 'captions';
/** Workers AI: $0.011 per 1,000 neurons (processor moderation/pricing.ts USD_PER_NEURON). */
export const USD_PER_NEURON = 0.011 / 1000;

export const utcDay = (now: Date) => now.toISOString().slice(0, 10);

export interface CaptionSpendToday {
  day: string;
  /** What the model calls cost today */
  chargedUsd: number;
  /** Charged plus the steps running now (what the cap is checked against) */
  reservedUsd: number;
}

export async function captionSpendToday(db: D1Database | undefined, now = new Date()): Promise<CaptionSpendToday | null> {
  if (!db) return null;
  const day = utcDay(now);
  const [charged, reserved] = await Promise.all([
    db.prepare('SELECT COALESCE(SUM(usd), 0) AS usd FROM ai_usage_daily WHERE day = ? AND feature = ?').bind(day, CAPTIONS_FEATURE).first<{ usd: number }>(),
    db.prepare('SELECT reserved FROM ai_budget_daily WHERE day = ? AND feature = ?').bind(day, CAPTIONS_FEATURE).first<{ reserved: number }>(),
  ]);
  const chargedUsd = Number(charged?.usd ?? 0);
  const reservedUsd = reserved ? Number(reserved.reserved) * USD_PER_NEURON : chargedUsd;
  return { day, chargedUsd, reservedUsd: Math.max(chargedUsd, reservedUsd) };
}
