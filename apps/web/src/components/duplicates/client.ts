'use client';

import { useEffect } from 'react';
import { parseApiError, type DuplicateJob } from '@al-ummah/shared-types';
import { refreshFeatures } from '@/hooks/useFeatures';
import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';
import { apiErrorMessage } from '@/lib/brand';

export type DuplicateLocale = 'en' | 'ar';

export class DuplicateApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function duplicateRequest<T>(
  locale: DuplicateLocale, suffix: string, body?: object, signal?: AbortSignal,
): Promise<T> {
  const key = body ? crypto.randomUUID() : undefined;
  const endpoint = getApiUrl().replace(/\/$/, '') + '/api/v1/duplicates' + suffix;
  const send = async (refresh: boolean) => {
    const token = await fetchClientAuthToken(refresh);
    if (!token) throw new DuplicateApiError('authentication_required', apiErrorMessage('authentication_required', 401, locale));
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
    throw new DuplicateApiError(error.code, error.message || apiErrorMessage(error.code, response.status, locale));
  }
  return payload.data;
}

export const duplicateJobActive = (job: DuplicateJob) => ['queued', 'running', 'retrying'].includes(job.status);

export function useDuplicateJob(
  locale: DuplicateLocale, job: DuplicateJob | null,
  onJob: (job: DuplicateJob) => void, onError: (error: unknown) => void,
) {
  const id = job && duplicateJobActive(job) ? job.id : null;
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await duplicateRequest<DuplicateJob>(locale, '/jobs/' + encodeURIComponent(id), undefined, controller.signal);
        if (controller.signal.aborted) return;
        onJob(next);
        if (!duplicateJobActive(next)) return;
      } catch (error) {
        if (controller.signal.aborted) return;
        onError(error);
        if (error instanceof DuplicateApiError && ['feature_off', 'not_found', 'forbidden'].includes(error.code)) return;
      }
      delay = Math.min(30000, delay * 1.7);
      timer = setTimeout(poll, delay * (0.85 + Math.random() * 0.3));
    };
    timer = setTimeout(poll, delay);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, locale, onJob, onError]);
}
