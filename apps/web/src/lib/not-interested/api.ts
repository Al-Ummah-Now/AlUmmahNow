'use client';

/**
 * The account's "Not interested" list (api-videos /api/not-interested, Epic 29.11):
 * - GET    /api/not-interested?details=true
 * - POST   /api/not-interested            { id }
 * - POST   /api/not-interested/merge      { ids }
 * - DELETE /api/not-interested/:id
 * - POST   /api/not-interested/details    { ids } no sign-in: the videos of a signed-out device's list
 */
import type { VideoObject } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';
import { getClientAuthHeaders } from '@/lib/auth/client-token';

export interface NotInterestedItem {
  id: string;
  /** null: not public any more */
  video: VideoObject | null;
}

async function send(path: string, init: { method?: string; body?: unknown; signedIn?: boolean } = {}): Promise<Response | null> {
  const { method = 'GET', body, signedIn = true } = init;
  try {
    const response = await fetch(`${getApiUrl()}/api/not-interested${path}`, {
      method,
      headers: { ...(signedIn ? await getClientAuthHeaders() : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.ok) return response;
    logger.warn('[NotInterested] Request failed', { method, path, status: response.status });
  } catch (error) {
    logger.warn('[NotInterested] Request error', { method, path, error: error instanceof Error ? error.message : String(error) });
  }
  return null;
}

async function items(response: Response | null): Promise<NotInterestedItem[] | null> {
  const body = (await response?.json().catch(() => null)) as { items?: NotInterestedItem[] } | null | undefined;
  return Array.isArray(body?.items) ? body.items : null;
}

/** The account's list with its videos, newest first; null when it couldn't be read. */
export const fetchAccountList = async (): Promise<NotInterestedItem[] | null> => items(await send('?details=true'));

/** The videos of a signed-out device's list; null when they couldn't be read. */
export const fetchDeviceVideos = async (ids: string[]): Promise<NotInterestedItem[] | null> =>
  items(await send('/details', { method: 'POST', body: { ids }, signedIn: false }));

export const addToAccount = async (id: string): Promise<boolean> => !!(await send('', { method: 'POST', body: { id } }));

export const removeFromAccount = async (id: string): Promise<boolean> => !!(await send(`/${encodeURIComponent(id)}`, { method: 'DELETE' }));

export const mergeIntoAccount = async (ids: string[]): Promise<boolean> => !!(await send('/merge', { method: 'POST', body: { ids } }));
