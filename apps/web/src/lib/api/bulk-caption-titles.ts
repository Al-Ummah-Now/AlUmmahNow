'use client';

import type { BulkCaptionTitleRequest, BulkCaptionTitleResponse } from '@al-ummah/shared-types';
import { fetchClientAuthInfo } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

export async function bulkCaptionTitles(input: BulkCaptionTitleRequest): Promise<BulkCaptionTitleResponse> {
  const call = async (refresh: boolean) => {
    const { accessToken } = await fetchClientAuthInfo(refresh);
    if (!accessToken) throw new Error('unauthorized');
    return fetch(`${getApiUrl().replace(/\/$/, '')}/api/videos/bulk/caption-titles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(input),
    });
  };
  let response = await call(false);
  if (response.status === 401) response = await call(true);
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(body.code ?? body.error ?? 'request_failed');
  return body.result;
}
