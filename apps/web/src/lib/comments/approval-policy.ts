'use client';

/**
 * The site-wide "All comments need channel approval" switch (admin Comments → Settings), read from
 * api-videos `GET /api/comments/policy`. One request per page per minute, shared by every screen that
 * says so. It only adds a note: the API decides whether a comment waits, and a channel's own setting is
 * never changed by it. Until it answers, and when it cannot be read, no note is shown.
 */
import { useEffect, useState } from 'react';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';

const TTL_MS = 60_000;
let current = false;
let fetchedAt = 0;
let inflight: Promise<boolean> | null = null;

/** Whether new comments wait for the channel, read again once a minute. Exported for tests (`fetchImpl`, `now`). */
export async function loadCommentApproval(fetchImpl?: typeof fetch, now = Date.now()): Promise<boolean> {
  if (fetchedAt && now - fetchedAt < TTL_MS) return current;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const doFetch = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
      // No fetch here (server render, tests): no note
      if (!doFetch) return current;
      const res = await doFetch(`${getApiUrl()}/api/comments/policy`);
      const body = res.ok ? ((await res.json()) as { result?: { approvalRequired?: unknown } } | null) : null;
      const required = body?.result?.approvalRequired;
      if (typeof required === 'boolean') current = required;
      else logger.warn('[comments] Approval policy answer not usable', { status: res.status });
    } catch (error) {
      logger.warn('[comments] Approval policy request failed', { error });
    } finally {
      fetchedAt = now;
      inflight = null;
    }
    return current;
  })();
  return inflight;
}

/** Tests only: forget the cached answer. */
export function resetCommentApproval(): void {
  current = false;
  fetchedAt = 0;
  inflight = null;
}

/** True while every channel's new comments wait for its approval. */
export function useCommentApproval(): boolean {
  const [required, setRequired] = useState(current);
  useEffect(() => {
    let live = true;
    void loadCommentApproval().then((value) => {
      if (live) setRequired(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return required;
}
