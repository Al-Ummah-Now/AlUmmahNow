'use client';

/**
 * Studio "Suggest Shorts" client (wiki AUN-SHORTS-SUGGEST §9, §11.3): the per-video run and its
 * suggestions, the channel's list, dismissing, and the channel's automatic setting. Every call
 * names the Studio channel in the `channelId` header, as the other Studio clients do.
 */

import type {
  ShortSuggestSettingsInput,
  ShortSuggestSettingsView,
  ShortSuggestionRunView,
  ShortSuggestionStatus,
  ShortSuggestionView,
} from '@al-ummah/shared-types';
import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

/** A refused request: `code` is the API's reason code; `extra` holds its facts (e.g. the 402 allowance). */
export class ShortSuggestionsRequestError extends Error {
  constructor(readonly code: string, readonly status: number, readonly extra: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ShortSuggestionsRequestError';
  }
}

async function call<T>(channelId: string, path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; data: T }> {
  const endpoint = `${getApiUrl().replace(/\/$/, '')}/api/studio${path}`;
  const send = async (refresh: boolean) => {
    const token = await fetchClientAuthToken(refresh);
    if (!token) throw new ShortSuggestionsRequestError('authentication_required', 401);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, channelId };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(endpoint, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal, cache: 'no-store' });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  const json = (await response.json().catch(() => null)) as ({ success?: boolean; data?: T; code?: string } & Record<string, unknown>) | null;
  if (!response.ok || !json?.success || json.data === undefined) {
    const { success: _s, data: _d, code, ...extra } = json ?? {};
    throw new ShortSuggestionsRequestError(typeof code === 'string' ? code : `request_${response.status}`, response.status, extra);
  }
  return { status: response.status, data: json.data };
}

const project = (videoId: string) => `/projects/${encodeURIComponent(videoId)}/short-suggestions`;

export interface ShortSuggestionsState {
  run: ShortSuggestionRunView | null;
  suggestions: ShortSuggestionView[];
}

export interface ShortSuggestRunResult extends ShortSuggestionsState {
  state: 'cached' | 'existing' | 'started' | 'needs_captions';
}

/** Starts a run (or joins the running one, or returns the stored answer; `force` analyses again). */
export async function requestShortSuggestions(channelId: string, videoId: string, options: { force?: boolean } = {}, signal?: AbortSignal): Promise<ShortSuggestRunResult> {
  return (await call<ShortSuggestRunResult>(channelId, project(videoId), 'POST', { force: options.force === true }, signal)).data;
}

/** The video's latest run and its suggestions. */
export async function getVideoShortSuggestions(channelId: string, videoId: string, includeDismissed = false, signal?: AbortSignal): Promise<ShortSuggestionsState> {
  const query = includeDismissed ? '?includeDismissed=1' : '';
  return (await call<ShortSuggestionsState>(channelId, `${project(videoId)}${query}`, 'GET', undefined, signal)).data;
}

export interface ShortSuggestionListFilters {
  status?: ShortSuggestionStatus;
  videoId?: string;
  minSec?: number;
  maxSec?: number;
  sort?: 'score' | 'recent';
  cursor?: string | null;
  limit?: number;
}

/** The channel's suggestions across its videos, a page at a time. */
export async function listChannelShortSuggestions(channelId: string, query: ShortSuggestionListFilters = {}, signal?: AbortSignal): Promise<{ items: ShortSuggestionView[]; nextCursor: string | null }> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  const qs = params.toString();
  return (await call<{ items: ShortSuggestionView[]; nextCursor: string | null }>(channelId, `/short-suggestions${qs ? `?${qs}` : ''}`, 'GET', undefined, signal)).data;
}

export async function dismissShortSuggestion(channelId: string, id: string): Promise<ShortSuggestionView> {
  return (await call<ShortSuggestionView>(channelId, `/short-suggestions/${encodeURIComponent(id)}/dismiss`, 'POST')).data;
}

export async function bulkDismissShortSuggestions(channelId: string, ids: readonly string[]): Promise<number> {
  return (await call<{ dismissed: number }>(channelId, '/short-suggestions/bulk-dismiss', 'POST', { ids: [...ids] })).data.dismissed;
}

export async function getShortSuggestSettings(channelId: string, signal?: AbortSignal): Promise<ShortSuggestSettingsView> {
  return (await call<ShortSuggestSettingsView>(channelId, '/short-suggest-settings', 'GET', undefined, signal)).data;
}

export async function saveShortSuggestSettings(channelId: string, settings: ShortSuggestSettingsInput): Promise<ShortSuggestSettingsView> {
  return (await call<ShortSuggestSettingsView>(channelId, '/short-suggest-settings', 'PUT', settings)).data;
}

/**
 * Epic 1's extractor opened on a suggestion (AUN-SHORTS-SUGGEST §7.4): the range, the title in the
 * interface language and the suggestion id, read by `parseShortQuery` (lib/studio/shorts.ts).
 */
export function extractShortHref({ locale, channelId, videoId, suggestion, lang }: {
  locale: string;
  channelId: string;
  videoId: string;
  suggestion: Pick<ShortSuggestionView, 'id' | 'startSec' | 'endSec' | 'titleEn' | 'titleAr'>;
  lang: string;
}): string {
  const title = (lang === 'ar' ? suggestion.titleAr : suggestion.titleEn) || suggestion.titleEn || suggestion.titleAr;
  return `/${locale}/studio/${encodeURIComponent(channelId)}/content/videos/${encodeURIComponent(videoId)}/extract-short?start=${suggestion.startSec}&end=${suggestion.endSec}&title=${encodeURIComponent(title)}&suggestionId=${encodeURIComponent(suggestion.id)}`;
}

/** The suggestion's title in the interface language. */
export const suggestionTitle = (s: Pick<ShortSuggestionView, 'titleEn' | 'titleAr'>, lang: string): string => (lang === 'ar' ? s.titleAr || s.titleEn : s.titleEn || s.titleAr);
