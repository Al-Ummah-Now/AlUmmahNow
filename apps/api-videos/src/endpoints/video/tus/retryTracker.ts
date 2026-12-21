/**
 * Tracks designed-retry 503 responses in the TUS proxy (#868).
 *
 * A single transient failure (Bunny 5xx/429, network blip, brief KV/R2 unavailability)
 * is retried automatically by tus-js-client and must not create a production Errors-page
 * entry. Escalate to a real error only when:
 * - the same upload gets TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD consecutive transient
 *   retries within TUS_RETRY_WINDOW_MS (default: 5 in 2 minutes), or
 * - the aggregate transient retry rate across uploads reaches
 *   TUS_GLOBAL_RETRY_ESCALATE_THRESHOLD within TUS_RETRY_WINDOW_MS (default: 20 in 2 minutes),
 *   firing at most once per window so an upstream outage is surfaced without flooding.
 */
import { perTenant, tenantMap } from '@al-ummah/shared-types';

export const TUS_RETRY_WINDOW_MS = 2 * 60_000;
export const TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD = 5;
export const TUS_GLOBAL_RETRY_ESCALATE_THRESHOLD = 20;
export const TUS_TRACKED_UPLOADS_MAX = 500;

export interface TusRetryDecision {
  /** Consecutive transient retries for this upload within the window. */
  count: number;
  /** Total transient retries across all uploads within the window. */
  globalCount: number;
  /** True when this retry should escalate to an Errors-page error. */
  escalate: boolean;
  /** Why it escalated, when `escalate` is true. */
  reason?: 'upload_retries' | 'global_rate';
}

const perUpload = tenantMap<string, number[]>();
const globalEvents = perTenant<number[]>(() => []);
const lastGlobalEscalationAt = perTenant(() => -Infinity);

function prune(timestamps: number[], cutoff: number): number[] {
  let i = 0;
  while (i < timestamps.length && timestamps[i] < cutoff) i++;
  return i > 0 ? timestamps.slice(i) : timestamps;
}

/**
 * Records a designed-retry transient failure for `key` (uploadId / videoId / sessionId)
 * and returns whether to escalate it to a reported error.
 */
export function recordTusTransientRetry(key: string, now: number = Date.now()): TusRetryDecision {
  const cutoff = now - TUS_RETRY_WINDOW_MS;

  globalEvents.value = prune(globalEvents.value, cutoff);
  globalEvents.value.push(now);
  const globalCount = globalEvents.value.length;

  const prev = perUpload.get(key);
  const list = prev ? prune(prev, cutoff) : [];
  list.push(now);
  const count = list.length;

  if (count >= TUS_UPLOAD_RETRY_ESCALATE_THRESHOLD) {
    // Reset this upload's consecutive streak so 5 retries produce one error, not a flood
    perUpload.delete(key);
    return { count, globalCount, escalate: true, reason: 'upload_retries' };
  }

  // Refresh insertion order and bound memory
  if (perUpload.has(key)) perUpload.delete(key);
  perUpload.set(key, list);
  while (perUpload.size > TUS_TRACKED_UPLOADS_MAX) {
    const oldest = perUpload.keys().next().value;
    if (oldest === undefined) break;
    perUpload.delete(oldest);
  }

  if (globalCount >= TUS_GLOBAL_RETRY_ESCALATE_THRESHOLD && now - lastGlobalEscalationAt.value >= TUS_RETRY_WINDOW_MS) {
    lastGlobalEscalationAt.value = now;
    return { count, globalCount, escalate: true, reason: 'global_rate' };
  }

  return { count, globalCount, escalate: false };
}

/** Resets consecutive transient retries for `key` after a request succeeds. */
export function resetTusTransientRetries(key: string): void {
  perUpload.delete(key);
}

/** Test hook: clears all tracked retry windows. */
export function clearTusRetryTracker(): void {
  perUpload.clear();
  globalEvents.value = [];
  lastGlobalEscalationAt.value = -Infinity;
}
