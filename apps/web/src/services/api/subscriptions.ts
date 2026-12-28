'use client';

/**
 * The member's subscriptions (Story 29.15), read from the browser. Not Server Actions: those share the
 * router's queue and would hold a page change while the side menu loads.
 *
 * Endpoints (api-videos, all authenticated; every one is the member's, whichever channel is active):
 * - GET  /api/profile/subscriptions          ?page&pageSize&sort&filter&q&lang
 * - GET  /api/profile/subscriptions/menu     ?page&pageSize: the channels of the side menu and the Subscriptions page's row
 * - POST /api/profile/subscriptions/visits   { target: 'channel', channelId } | { target: 'all' } | { target: 'feed' }
 * Undo of an unsubscribe: POST /api/channels/:id/subscriptions, PUT /api/notifications/channels/:id/bell
 */
import type { Channel } from '@al-ummah/shared-types';
import { clearClientAuthToken, fetchClientAuthToken } from '@/lib/auth/client-token';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';

export type SubscriptionSort = 'activity' | 'name' | 'recent' | 'oldest';
export type SubscriptionFilter = 'all' | 'new' | 'live';

export interface SubscribedChannel extends Channel {
  latestVideoAt?: string | null;
  isLive?: boolean;
  hasNew?: boolean;
}

export interface SubscriptionPage {
  data: SubscribedChannel[];
  /** Channels that match, over all pages */
  total: number;
  counts: { all: number; new: number; live: number };
}

export interface MenuChannel {
  id: string;
  name: string;
  nameLocalized?: Record<string, string>;
  avatarUrl?: string;
  handle?: string;
  isLive: boolean;
  hasNew: boolean;
}

export interface SubscriptionMenu {
  data: MenuChannel[];
  /** Every subscription, also those not in `data` because they can't be shown */
  total: number;
  hasMore?: boolean;
}

export type SubscriptionVisit = { target: 'channel'; channelId: string } | { target: 'all' } | { target: 'feed' };

/** Null when it could not be read (logged); the callers say so. */
async function request<T>(path: string, init: RequestInit = {}, base = '/api/profile/subscriptions'): Promise<T | null> {
  try {
    const token = await fetchClientAuthToken();
    if (!token || init.signal?.aborted) return null;
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` };
    if (init.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${getApiUrl()}${base}${path}`, { ...init, headers });
    if (response.status === 401) clearClientAuthToken();
    if (!response.ok) {
      logger.warn('[Subscriptions] Request failed', { status: response.status, path: path.split('?')[0] });
      return null;
    }
    return (await response.json()) as T;
  } catch (error) {
    if (!init.signal?.aborted) logger.warn('[Subscriptions] Request failed', { path: path.split('?')[0], error });
    return null;
  }
}

export interface SubscriptionQuery {
  page: number;
  pageSize: number;
  sort: SubscriptionSort;
  filter: SubscriptionFilter;
  q: string;
  lang: string;
}

export const SubscriptionsService = {
  list({ page, pageSize, sort, filter, q, lang }: SubscriptionQuery, signal?: AbortSignal) {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort, filter, lang });
    if (q) params.set('q', q);
    return request<SubscriptionPage>(`?${params}`, { signal });
  },
  menu: (page: number, pageSize: number) => request<SubscriptionMenu>(`/menu?page=${page}&pageSize=${pageSize}`),
  /**
   * Undo of an unsubscribe with scope=all: `identities` and `bell` are its answer (`me`, or a channel of the
   * member's). Each step can be repeated, so a failed Undo can be tried again.
   */
  async resubscribe(channelId: string, identities: string[], bell?: string): Promise<boolean> {
    const id = encodeURIComponent(channelId);
    for (const identity of identities) {
      const headers = identity === 'me' ? undefined : { channelId: identity };
      if (!(await request('/subscriptions', { method: 'POST', headers }, `/api/channels/${id}`))) return false;
    }
    // `highlights` is what a new subscription has
    if (!bell || bell === 'highlights') return true;
    return !!(await request('/bell', { method: 'PUT', body: JSON.stringify({ bell }) }, `/api/notifications/channels/${id}`));
  },
  visit: (visit: SubscriptionVisit) => request<{ success: boolean }>('/visits', { method: 'POST', body: JSON.stringify(visit) }),
};
