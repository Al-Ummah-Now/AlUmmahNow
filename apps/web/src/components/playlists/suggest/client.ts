'use client';

import { useEffect } from 'react';
import { parseApiError, type PlaylistSuggestJob } from '@al-ummah/shared-types';
import { refreshFeatures } from '@/hooks/useFeatures';
import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';
import type { SuggestLocale } from './strings';
import { apiErrorMessage } from '@/lib/brand';

export class SuggestApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** `/api/v1/playlist-suggestions` + suffix, signed in, localized errors (the duplicates client's pattern). */
export async function suggestRequest<T>(locale: SuggestLocale, suffix: string, body?: object, signal?: AbortSignal): Promise<T> {
  const key = body ? crypto.randomUUID() : undefined;
  const endpoint = getApiUrl().replace(/\/$/, '') + '/api/v1/playlist-suggestions' + suffix;
  const send = async (refresh: boolean) => {
    const token = await fetchClientAuthToken(refresh);
    if (!token) throw new SuggestApiError('authentication_required', apiErrorMessage('authentication_required', 401, locale));
    return fetch(endpoint, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token, 'X-App-Locale': locale,
        ...(key ? { 'Idempotency-Key': key, 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal, cache: 'no-store',
    });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  const payload = await response.json().catch(() => null) as { success?: boolean; data?: T } | null;
  if (!response.ok || !payload?.success || payload.data === undefined) {
    const error = parseApiError(response.status, payload);
    if (error.code === 'feature_off') void refreshFeatures();
    throw new SuggestApiError(error.code, error.message || apiErrorMessage(error.code, response.status, locale));
  }
  return payload.data;
}

export const suggestJobActive = (job: PlaylistSuggestJob | null) => !!job && ['queued', 'running', 'retrying'].includes(job.status);

/** Polls a running search from two seconds, backing off with jitter to 30 seconds. */
export function useSuggestJob(
  locale: SuggestLocale, channelId: string, job: PlaylistSuggestJob | null,
  onJob: (job: PlaylistSuggestJob) => void, onError: (error: unknown) => void,
) {
  const id = suggestJobActive(job) ? job!.id : null;
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await suggestRequest<PlaylistSuggestJob>(locale, '/jobs/' + encodeURIComponent(id) + '?channelId=' + encodeURIComponent(channelId), undefined, controller.signal);
        if (controller.signal.aborted) return;
        onJob(next);
        if (!suggestJobActive(next)) return;
      } catch (error) {
        if (controller.signal.aborted) return;
        onError(error);
        if (error instanceof SuggestApiError && ['feature_off', 'not_found', 'forbidden'].includes(error.code)) return;
      }
      delay = Math.min(30000, delay * 1.7);
      timer = setTimeout(poll, delay * (0.85 + Math.random() * 0.3));
    };
    timer = setTimeout(poll, delay);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, locale, channelId, onJob, onError]);
}
