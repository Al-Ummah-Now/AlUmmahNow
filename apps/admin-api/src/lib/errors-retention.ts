/**
 * Daily retention for error data (admin-api cron): D1 samples, references
 * and hourly counts older than the error retention (Platform settings → Retention, 30 days by
 * default; lib/errors-store.ts pruneErrorData),
 * and private source maps in R2 older than 90 days.
 *
 * Diagnostic bundles live in R2 (DIAGNOSTICS) with a fixed 30-day lifecycle rule: that is their
 * ceiling whatever the setting says. With a shorter error retention this run deletes the bundles
 * older than it first, so none outlives its D1 row.
 */
import { effectiveErrorDays, loadRetention, type RetentionBucket } from '@al-ummah/shared-types';
import { pruneErrorData, retireCaptionReviewActions } from './errors-store';
import { DIAGNOSTIC_RETENTION_DAYS } from './error-diagnostics';
import { logger } from './logger';
import { loadTenantRetention } from './tenant-retention';
import type { D1Database } from './types';

// QA's bucket (al-ummah-now-sourcemaps-qa) also has an R2 lifecycle rule, `expire-14d`, set 2026-11-13:
// QA deploys add 2-4 GB of maps a day, more than this daily prune's 20 list pages delete.
export const SOURCEMAP_RETENTION_DAYS = 90;

export interface ListableBucket {
  list(opts: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: { key: string; uploaded: Date }[]; truncated: boolean; cursor?: string }>;
  delete(keys: string | string[]): Promise<void>;
}

/** Deletes source maps uploaded more than `days` ago; at most `maxPages` list pages per run. */
export async function pruneSourceMaps(bucket: ListableBucket | undefined, now: Date, days = SOURCEMAP_RETENTION_DAYS, maxPages = 20): Promise<number> {
  if (!bucket) return 0;
  const cutoff = now.getTime() - days * 86400_000;
  let cursor: string | undefined;
  let deleted = 0;
  for (let page = 0; page < maxPages; page++) {
    const res = await bucket.list({ cursor, limit: 1000 });
    const old = res.objects.filter((o) => new Date(o.uploaded).getTime() < cutoff).map((o) => o.key);
    for (let i = 0; i < old.length; i += 1000) await bucket.delete(old.slice(i, i + 1000));
    deleted += old.length;
    if (!res.truncated || !res.cursor) break;
    cursor = res.cursor;
  }
  return deleted;
}

export interface DeletableBucket {
  delete(keys: string | string[]): Promise<void>;
}

/**
 * Deletes the R2 bundles of diagnostics created before `cutoff` (ISO), then their rows, oldest
 * first through idx_error_diagnostics_created; at most `maxRounds` × 500 per run. Only needed when
 * the error retention is shorter than the bucket's 30-day lifecycle rule.
 */
export async function pruneDiagnosticBlobs(db: D1Database, bucket: DeletableBucket | undefined, cutoff: string, maxRounds = 10): Promise<number> {
  if (!bucket) return 0;
  let deleted = 0;
  for (let round = 0; round < maxRounds; round++) {
    const { results } = await db
      .prepare('SELECT r2_key FROM error_diagnostics WHERE created_at < ? ORDER BY created_at LIMIT 500')
      .bind(cutoff)
      .all<{ r2_key: string }>();
    const keys = [...new Set((results ?? []).map((r) => r.r2_key).filter(Boolean))];
    if (!keys.length) break;
    await bucket.delete(keys);
    // The rows go only once their bundles have (bound parameters: at most 100 per statement)
    for (let i = 0; i < keys.length; i += 90) {
      const chunk = keys.slice(i, i + 90);
      await db
        .prepare(`DELETE FROM error_diagnostics WHERE created_at < ? AND r2_key IN (${chunk.map(() => '?').join(', ')})`)
        .bind(cutoff, ...chunk)
        .run();
    }
    deleted += keys.length;
    if ((results ?? []).length < 500) break;
  }
  return deleted;
}

export interface ErrorRetentionEnv {
  REPORTS_DB: D1Database;
  SOURCEMAPS?: ListableBucket;
  DIAGNOSTICS?: DeletableBucket;
  global_settings?: RetentionBucket;
}

/** Step 1 of the errors purge: diagnostic bundles older than the error window (only when it is shorter than their 30-day expiry). */
export async function purgeErrorBundles(env: ErrorRetentionEnv, now: Date): Promise<number> {
  const errorDays = effectiveErrorDays(now.getTime());
  return errorDays < DIAGNOSTIC_RETENTION_DAYS ? pruneDiagnosticBlobs(env.REPORTS_DB, env.DIAGNOSTICS, new Date(now.getTime() - errorDays * 86400_000).toISOString()) : 0;
}

/** Step 2: events, samples, references and hourly counts older than the error window (the longer old one during a transition). */
/** Stale error groups the purge run deletes per events step (each is a batch of its own); the rest go next run. */
export const PURGE_GROUPS_PER_STEP = 100;

export async function purgeErrorEvents(env: ErrorRetentionEnv, now: Date, groupLimit?: number): Promise<{ events: number; groups: number }> {
  return pruneErrorData(env.REPORTS_DB, now, effectiveErrorDays(now.getTime()), groupLimit);
}

/** Step 3: private source maps older than their fixed 90 days. */
export function purgeOldSourceMaps(env: ErrorRetentionEnv, now: Date): Promise<number> {
  return pruneSourceMaps(env.SOURCEMAPS, now);
}

/**
 * The whole errors purge in one go (the steps above, plus retiring caption-review actions). The daily cron
 * runs the steps through a purge run instead (lib/retention-purge.ts), so admins see it; this stays for callers
 * that want it at once.
 */
export async function runErrorRetention(
  env: ErrorRetentionEnv,
  now = new Date(),
): Promise<void> {
  try {
    await loadTenantRetention(env, now.getTime(), true);
    // The window in force: the longer old one while a shortening is in transition
    const errorDays = effectiveErrorDays(now.getTime());
    const retiredCaptionReviews = await retireCaptionReviewActions(env.REPORTS_DB, now);
    const diagnostics = await purgeErrorBundles(env, now);
    const d1 = await purgeErrorEvents(env, now);
    const maps = await purgeOldSourceMaps(env, now);
    logger.info('[Errors] Retention done', { ...d1, errorDays, diagnostics, sourceMaps: maps, retiredCaptionReviews });
  } catch (error) {
    logger.error('[Errors] Retention failed', { error: error instanceof Error ? error.message : String(error) });
  }
}
