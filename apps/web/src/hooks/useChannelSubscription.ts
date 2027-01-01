'use client';

import { useCallback, useEffect, useState } from 'react';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';
import { getClientAuthHeaders } from '@/lib/auth/client-token';
import { subscriptionsChanged } from '@/lib/subscriptions/menu-store';

export interface SubscriptionStatusResult {
  channelId: string;
  isSubscribed: boolean;
  subscriberCount: number;
}

interface SubscriptionApiResponse {
  success?: boolean;
  result?: SubscriptionStatusResult;
  error?: string;
}

/** Whether the active account subscribes to a channel, and its count; null when the API did not say. */
export async function readSubscriptionStatus(channelId: string): Promise<SubscriptionStatusResult | null> {
  const headers = await getClientAuthHeaders();
  const response = await fetch(`${getApiUrl()}/api/channels/${channelId}/subscriptions/status`, { headers });
  if (!response.ok) {
    logger.warn('[useChannelSubscription] Status request failed', { channelId, status: response.status });
    return null;
  }
  return ((await response.json()) as SubscriptionApiResponse).result ?? null;
}

export interface UseChannelSubscriptionOptions {
  /** Target channel id */
  channelId: string;
  /** Whether to query status (false for anonymous users / channel owners) */
  enabled: boolean;
  /** Initial subscriber count shown until the API responds */
  initialSubscriberCount?: number;
  /** What the server read for this viewer, shown until the API responds */
  initialSubscribed?: boolean;
  /** Who is looking */
  viewerId?: string;
}

export interface UseChannelSubscriptionReturn {
  isSubscribed: boolean;
  subscriberCount: number | undefined;
  isChecking: boolean;
  isUpdating: boolean;
  error: string | null;
  toggle: () => Promise<boolean>;
}

/** What a viewer chose on this page load: newer than `initialSubscribed` on a page the router kept */
const chosen = new Map<string, boolean>();

/**
 * Subscription status + subscribe/unsubscribe for a channel, calling
 * api-videos directly from the browser with the active account's token.
 *
 * GET    /api/channels/:id/subscriptions/status
 * POST   /api/channels/:id/subscriptions
 * DELETE /api/channels/:id/subscriptions
 */
export function useChannelSubscription({
  channelId,
  enabled,
  initialSubscriberCount,
  initialSubscribed = false,
  viewerId,
}: UseChannelSubscriptionOptions): UseChannelSubscriptionReturn {
  const [isSubscribed, setIsSubscribed] = useState(() => chosen.get(`${viewerId}:${channelId}`) ?? initialSubscribed);
  const [subscriberCount, setSubscriberCount] = useState<number | undefined>(initialSubscriberCount);
  const [isChecking, setIsChecking] = useState(enabled);
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSubscriberCount(initialSubscriberCount);
  }, [initialSubscriberCount]);

  useEffect(() => {
    let cancelled = false;

    async function check() {
      if (!enabled || !channelId) {
        setIsChecking(false);
        return;
      }
      setIsChecking(true);
      try {
        const status = await readSubscriptionStatus(channelId);
        if (!cancelled && status) {
          setIsSubscribed(status.isSubscribed);
          setSubscriberCount(status.subscriberCount);
        }
      } catch (err) {
        logger.error('[useChannelSubscription] Error checking subscription status', { channelId, error: err });
      } finally {
        if (!cancelled) setIsChecking(false);
      }
    }

    check();
    return () => {
      cancelled = true;
    };
  }, [channelId, enabled]);

  const toggle = useCallback(async (): Promise<boolean> => {
    setIsUpdating(true);
    setError(null);
    const method = isSubscribed ? 'DELETE' : 'POST';
    try {
      const headers = await getClientAuthHeaders();
      if (!headers['Authorization']) {
        logger.warn('[useChannelSubscription] Missing auth token', { channelId });
        setError('auth');
        return false;
      }
      // With a channel active the API subscribes as that channel (the channelId
      // header); without one, as the signed-in member themselves
      logger.debug('[useChannelSubscription] Updating subscription', { channelId, method, as: headers['channelId'] ? 'channel' : 'member' });
      const response = await fetch(`${getApiUrl()}/api/channels/${channelId}/subscriptions`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
      });
      const data: SubscriptionApiResponse = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) {
        logger.error('[useChannelSubscription] Subscription update failed', { channelId, method, status: response.status, error: data.error });
        setError(data.error || 'request');
        return false;
      }
      const now = data.result?.isSubscribed ?? !isSubscribed;
      setIsSubscribed(now);
      if (viewerId) chosen.set(`${viewerId}:${channelId}`, now);
      if (data.result) setSubscriberCount(data.result.subscriberCount);
      subscriptionsChanged(method === 'DELETE' ? channelId : undefined);
      return true;
    } catch (err) {
      logger.error('[useChannelSubscription] Subscription update error', { channelId, method, error: err });
      setError('network');
      return false;
    } finally {
      setIsUpdating(false);
    }
  }, [channelId, isSubscribed, viewerId]);

  return { isSubscribed, subscriberCount, isChecking, isUpdating, error, toggle };
}
