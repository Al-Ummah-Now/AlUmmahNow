'use client';

/**
 * The community post upload sizes admins set (#1430; admin Platform settings → Community post uploads),
 * read from api-videos `GET /api/community/upload-limits`. One request per page per minute, shared by
 * every form; until it answers, and when it cannot be read, the built-in defaults apply (the same
 * values the API falls back to). The API checks every upload again, so this only saves a wasted upload.
 */
import { useEffect, useState } from 'react';
import { COMMUNITY_UPLOAD_LIMITS, communityUploadLimitsOf, type CommunityUploadLimits } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';

const TTL_MS = 60_000;
let current: CommunityUploadLimits = { ...COMMUNITY_UPLOAD_LIMITS };
let fetchedAt = 0;
let inflight: Promise<CommunityUploadLimits> | null = null;

function parse(body: unknown): CommunityUploadLimits | null {
  const result = (body as { result?: { imageMb?: unknown; gifMb?: unknown } } | null)?.result;
  if (!result || typeof result.imageMb !== 'number' || typeof result.gifMb !== 'number') return null;
  if (result.imageMb <= 0 || result.gifMb <= 0) return null;
  return communityUploadLimitsOf({ imageMb: result.imageMb, gifMb: result.gifMb });
}

/** The current limits, read again once a minute. Exported for tests (`fetchImpl`, `now`). */
export async function loadCommunityUploadLimits(fetchImpl?: typeof fetch, now = Date.now()): Promise<CommunityUploadLimits> {
  if (fetchedAt && now - fetchedAt < TTL_MS) return current;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const doFetch = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
      // No fetch here (server render, tests): the defaults
      if (!doFetch) return current;
      const res = await doFetch(`${getApiUrl()}/api/community/upload-limits`);
      const parsed = res.ok ? parse(await res.json()) : null;
      if (parsed) current = parsed;
      else logger.warn('[community] Upload limits answer not usable', { status: res.status });
    } catch (error) {
      logger.warn('[community] Upload limits request failed', { error });
    } finally {
      fetchedAt = now;
      inflight = null;
    }
    return current;
  })();
  return inflight;
}

/** Tests only: forget the cached answer. */
export function resetCommunityUploadLimits(): void {
  current = { ...COMMUNITY_UPLOAD_LIMITS };
  fetchedAt = 0;
  inflight = null;
}

/** The limits for a form: the defaults first, the admin's values once read. */
export function useCommunityUploadLimits(): CommunityUploadLimits {
  const [limits, setLimits] = useState<CommunityUploadLimits>(current);
  useEffect(() => {
    let live = true;
    void loadCommunityUploadLimits().then((value) => {
      if (live) setLimits(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return limits;
}
