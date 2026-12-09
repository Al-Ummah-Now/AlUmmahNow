'use client';

/**
 * How long deleted videos stay restorable (#1432; admin Platform settings → Retention), read from
 * api-videos `GET /api/retention` for the Studio copy. One request per page per minute; until it
 * answers, and when it cannot be read, the 30-day default (the same value the API falls back to).
 * Each deleted video's own deadline comes from the API (`purgeAfter`), so only the wording waits.
 */
import { useEffect, useState } from 'react';
import { RETENTION_RANGE, SOFT_DELETE_RETENTION_DAYS } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';

const TTL_MS = 60_000;
let current = SOFT_DELETE_RETENTION_DAYS;
let fetchedAt = 0;
let inflight: Promise<number> | null = null;

function parse(body: unknown): number | null {
  const days = (body as { result?: { softDeleteDays?: unknown } } | null)?.result?.softDeleteDays;
  return typeof days === 'number' && Number.isInteger(days) && days >= RETENTION_RANGE.min && days <= RETENTION_RANGE.max ? days : null;
}

/** The restore window in days, read again once a minute. Exported for tests (`fetchImpl`, `now`). */
export async function loadRestoreDays(fetchImpl?: typeof fetch, now = Date.now()): Promise<number> {
  if (fetchedAt && now - fetchedAt < TTL_MS) return current;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const doFetch = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
      // No fetch here (server render, tests): the defaults
      if (!doFetch) return current;
      const res = await doFetch(`${getApiUrl()}/api/retention`);
      const parsed = res.ok ? parse(await res.json()) : null;
      if (parsed !== null) current = parsed;
      else logger.warn('[studio] Retention answer not usable', { status: res.status });
    } catch (error) {
      logger.warn('[studio] Retention request failed', { error });
    } finally {
      fetchedAt = now;
      inflight = null;
    }
    return current;
  })();
  return inflight;
}

/** Tests only: forget the cached answer. */
export function resetRestoreDays(): void {
  current = SOFT_DELETE_RETENTION_DAYS;
  fetchedAt = 0;
  inflight = null;
}

/** The restore window for the copy: the default first, the admin's value once read. */
export function useRestoreDays(): number {
  const [days, setDays] = useState(current);
  useEffect(() => {
    let live = true;
    void loadRestoreDays().then((value) => {
      if (live) setDays(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return days;
}
