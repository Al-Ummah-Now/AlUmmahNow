'use client';

import type { BulkTranslateRequest, BulkTranslateResponse } from '@al-ummah/shared-types';
import { fetchClientAuthInfo } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

/** Studio's "Translate titles" run: start, progress, texts to review, retry, cancel (nothing is saved on the videos). */
export async function bulkTranslate(input: BulkTranslateRequest): Promise<BulkTranslateResponse> {
  const call = async (refresh: boolean) => {
    const { accessToken } = await fetchClientAuthInfo(refresh);
    if (!accessToken) throw new Error('unauthorized');
    return fetch(`${getApiUrl().replace(/\/$/, '')}/api/videos/bulk/translate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(input),
    });
  };
  let response = await call(false);
  if (response.status === 401) response = await call(true);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) throw new Error(body?.code ?? body?.error ?? 'request_failed');
  return body.result;
}
