'use client';

/**
 * Which user-facing features this person sees (api-videos GET /api/me/features;
 * shared-types features.ts, wiki "Product rules → Hidden when off"). The one
 * client source for hiding a tab, button, link or help entry: a feature that is
 * off, unconfigured or outside the tier is not rendered at all.
 *
 * `channelId` asks about work on that channel (its owner's tier, the caller's
 * role there). Answers are shared by every caller on the page, read again when
 * the tab regains focus and when the account switches. Until an answer
 * arrives, and when it cannot be read, every feature is hidden (fail closed).
 */
import { useEffect, useMemo, useState } from 'react';
import { NO_FEATURES, parseUserFeatures, type UserFeatures } from '@al-ummah/shared-types';
import { fetchClientAuthInfo } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';
import { useActiveUserId } from '@/hooks/useMultiAccount';

export interface FeaturesState {
  /** False until the first answer for this account and channel */
  ready: boolean;
  features: UserFeatures;
  /** The answer is for an account (a token was sent), not for someone signed out */
  asAccount?: boolean;
}

interface Entry {
  state: FeaturesState;
  inflight: Promise<void> | null;
  lastFetch: number;
  listeners: Set<(state: FeaturesState) => void>;
}

const DEFAULT_FEATURES = { ...NO_FEATURES, playerCredits: true };
const LOADING: FeaturesState = { ready: false, features: DEFAULT_FEATURES };
const REFRESH_MS = 5000;
const entries = new Map<string, Entry>();
let generation = 0;
let cachedFor: string | null = null;

const keyOf = (channelId?: string | null) => channelId ?? '';

function entryFor(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { state: LOADING, inflight: null, lastFetch: 0, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function publish(entry: Entry, state: FeaturesState) {
  entry.state = state;
  for (const listener of entry.listeners) listener(state);
}

/** Exported for tests. */
export async function fetchFeatures(channelId?: string | null, fetchImpl: typeof fetch = fetch): Promise<UserFeatures> {
  return (await readFeatures(channelId, fetchImpl)).features;
}

async function readFeatures(channelId?: string | null, fetchImpl: typeof fetch = fetch): Promise<{ features: UserFeatures; asAccount: boolean }> {
  const auth = await fetchClientAuthInfo().catch(() => ({ accessToken: null as string | null, unavailable: true, signInEnded: false }));
  const asAccount = !!auth.accessToken;
  const query = channelId ? `?channelId=${encodeURIComponent(channelId)}` : '';
  try {
    const res = await fetchImpl(`${getApiUrl()}/api/me/features${query}`, {
      headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {},
      cache: 'no-store',
    });
    if (res.ok) {
      const features = parseUserFeatures(await res.json());
      // An account without a token, or nobody could say whether there is one: that may be a paying member (docs/features/ads.md)
      return { features: (auth.unavailable || auth.signInEnded) && !asAccount ? { ...features, ads: false } : features, asAccount };
    }
    logger.warn('[features] Unexpected answer', { status: res.status });
  } catch (error) {
    logger.warn('[features] Request failed', { error });
  }
  return { features: DEFAULT_FEATURES, asAccount };
}

export function refreshFeatures(channelId?: string | null): Promise<void> {
  const entry = entryFor(keyOf(channelId));
  if (entry.inflight) return entry.inflight;
  entry.lastFetch = Date.now();
  const mine = generation;
  const request: Promise<void> = readFeatures(channelId)
    .then((answer) => {
      // An answer for the account before a switch is dropped
      if (mine === generation) publish(entry, { ready: true, ...answer });
    })
    .finally(() => {
      if (entry.inflight === request) entry.inflight = null;
    });
  entry.inflight = request;
  return request;
}

/** Tests: forget every cached answer. */
export function resetFeaturesCache(): void {
  entries.clear();
  generation += 1;
  cachedFor = null;
}

export function useFeatures(channelId?: string | null): FeaturesState {
  const key = keyOf(channelId);
  const [state, setState] = useState<FeaturesState>(() => entryFor(key).state);
  const activeUserId = useActiveUserId();

  useEffect(() => {
    if (!activeUserId || activeUserId === cachedFor) return;
    const first = cachedFor === null;
    cachedFor = activeUserId;
    // Another account: drop every answer at once, then read this one's
    if (!first) {
      generation += 1;
      for (const entry of entries.values()) {
        entry.inflight = null;
        publish(entry, LOADING);
      }
      void refreshFeatures(channelId);
    }
  }, [activeUserId, channelId]);

  useEffect(() => {
    const entry = entryFor(key);
    entry.listeners.add(setState);
    setState(entry.state);
    if (!entry.state.ready || Date.now() - entry.lastFetch > REFRESH_MS) void refreshFeatures(channelId);
    const onFocus = () => {
      if (Date.now() - entry.lastFetch > REFRESH_MS) void refreshFeatures(channelId);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      entry.listeners.delete(setState);
      window.removeEventListener('focus', onFocus);
    };
  }, [key, channelId]);

  // Signed in here, but without a token to send: the answer was for someone signed out, and this may be a paying member
  const unknownPerson = !!activeUserId && !state.asAccount;
  return useMemo(() => (unknownPerson && state.features.ads ? { ...state, features: { ...state.features, ads: false } } : state), [state, unknownPerson]);
}
