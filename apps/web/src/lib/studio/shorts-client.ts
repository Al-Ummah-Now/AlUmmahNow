'use client';

/**
 * Studio "Make a Short" client (wiki AUN-SHORTS-EXTRACT §5.3): the five extraction routes under
 * /api/studio/projects/:videoId/shorts. Every call names the Studio channel in the `channelId`
 * header, as the other Studio clients do: the API checks the video is that channel's, and the
 * status read that hands a rendered Short to the upload path runs in that channel's context.
 */

import type { ShortExtractRequestInput, ShortExtractionView } from '@al-ummah/shared-types';
import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { logger } from '@/lib/logger-client';
import { getApiUrl } from '@/lib/runtime-config';

/** A refused request: `code` is the API's reason code (`upgrade_required`, `range_invalid`, …). */
export class ShortsRequestError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
    this.name = 'ShortsRequestError';
  }
}

async function call<T>(channelId: string, path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; data: T }> {
  const endpoint = `${getApiUrl().replace(/\/$/, '')}/api/studio${path}`;
  const send = async (refresh: boolean) => {
    const token = await fetchClientAuthToken(refresh);
    if (!token) throw new ShortsRequestError('authentication_required', 401);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, channelId };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(endpoint, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal, cache: 'no-store' });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  const json = (await response.json().catch(() => null)) as { success?: boolean; data?: T; code?: string; error?: string } | null;
  if (!response.ok || !json?.success || json.data === undefined) {
    const code = json?.code ?? `request_${response.status}`;
    throw new ShortsRequestError(code, response.status);
  }
  return { status: response.status, data: json.data };
}

const project = (videoId: string) => `/projects/${encodeURIComponent(videoId)}/shorts`;
const one = (videoId: string, extractId: string) => `${project(videoId)}/${encodeURIComponent(extractId)}`;

export async function createShortExtraction(channelId: string, videoId: string, body: ShortExtractRequestInput): Promise<ShortExtractionView> {
  return (await call<ShortExtractionView>(channelId, project(videoId), 'POST', body)).data;
}

export async function listShortExtractions(channelId: string, videoId: string, signal?: AbortSignal): Promise<ShortExtractionView[]> {
  return (await call<{ items: ShortExtractionView[] }>(channelId, project(videoId), 'GET', undefined, signal)).data.items;
}

export async function getShortExtraction(channelId: string, videoId: string, extractId: string, signal?: AbortSignal): Promise<ShortExtractionView> {
  return (await call<ShortExtractionView>(channelId, one(videoId, extractId), 'GET', undefined, signal)).data;
}

export async function retryShortExtraction(channelId: string, videoId: string, extractId: string): Promise<ShortExtractionView> {
  return (await call<ShortExtractionView>(channelId, `${one(videoId, extractId)}/retry`, 'POST')).data;
}

/** Cancels a running extraction or dismisses a failed one. */
export async function deleteShortExtraction(channelId: string, videoId: string, extractId: string): Promise<ShortExtractionView> {
  return (await call<ShortExtractionView>(channelId, one(videoId, extractId), 'DELETE')).data;
}

/**
 * Tells AUN-SHORTS-SUGGEST that its suggestion became this Short. Best effort: the suggestions
 * feature may be off (404 `feature_off`) or the suggestion gone; making the Short never depends
 * on it, so every failure is swallowed (and only logged at debug level).
 */
export async function markSuggestionExtracted(channelId: string, suggestionId: string, shortVideoId: string): Promise<boolean> {
  try {
    await call<unknown>(channelId, `/short-suggestions/${encodeURIComponent(suggestionId)}/extracted`, 'POST', { shortVideoId });
    return true;
  } catch (error) {
    logger.debug('[Studio shorts] Suggestion not marked as extracted', { suggestionId, code: error instanceof ShortsRequestError ? error.code : 'network' });
    return false;
  }
}
