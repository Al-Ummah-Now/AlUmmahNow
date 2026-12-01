/**
 * Per-minute pacing of Workers AI calls across every queue consumer (REPORTS_DB `ai_rate_minute`,
 * admin-api migration 0058).
 *
 * Workers AI limits requests per minute per account ("3021: rate limiting: inference request per
 * min rate reached"). The videos queue scales its consumers out, so a bulk import of caption
 * translations ran hundreds of model calls at once and 147 jobs failed on the limit (prod
 * 2026-12-01). Each step now takes a numbered slot in its minute with one upsert. Slot n of a
 * minute with `perMinute` slots runs now when n ≤ perMinute; later slots are sent to the minute
 * their number falls in (n = 41 at 20 a minute waits about two minutes), with a random second so
 * they don't arrive together. A queue of jobs therefore drains at the pace instead of retrying in
 * a loop, and each deferred step costs one re-queue.
 *
 * Fails open: if the table can't be read (not migrated yet, D1 busy) the call goes ahead, and the
 * rate-limit backoff in translate.ts still catches a 3021.
 */
import type { Logger } from '@al-ummah/logger';
import type { D1Database } from '@al-ummah/shared-types';

const MINUTE_MS = 60_000;

export type PaceResult = { ok: true } | { ok: false; delaySeconds: number };

export async function takeModelSlot(db: D1Database | undefined, scope: string, perMinute: number, now: number, logger: Logger, random: () => number = Math.random): Promise<PaceResult> {
  if (!db) return { ok: true };
  const minute = Math.floor(now / MINUTE_MS);
  let n: number;
  try {
    const row = await db
      .prepare('INSERT INTO ai_rate_minute (scope, minute, n) VALUES (?1, ?2, 1) ON CONFLICT (scope, minute) DO UPDATE SET n = n + 1 RETURNING n')
      .bind(scope, minute)
      .first<{ n: number }>();
    n = Number(row?.n);
    if (!Number.isFinite(n) || n < 1) return { ok: true };
  } catch (error) {
    logger.warn('[Captions] Model pacing unavailable; the call goes ahead', { scope, error: error instanceof Error ? error.message : String(error) });
    return { ok: true };
  }
  if (n <= perMinute) return { ok: true };
  const minutesAhead = Math.floor((n - 1) / perMinute);
  const intoMinute = Math.floor((now % MINUTE_MS) / 1000);
  return { ok: false, delaySeconds: Math.max(1, minutesAhead * 60 - intoMinute + Math.floor(random() * 60)) };
}

/** Deletes slots older than an hour (hourly cron). */
export async function purgeModelSlots(db: D1Database | undefined, now: number): Promise<void> {
  if (!db) return;
  await db
    .prepare('DELETE FROM ai_rate_minute WHERE minute < ?1')
    .bind(Math.floor(now / MINUTE_MS) - 60)
    .run();
}
