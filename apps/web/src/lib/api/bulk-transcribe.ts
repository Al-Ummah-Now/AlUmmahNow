'use client';

import type { BulkTranscribeRequest, BulkTranscribeResponse } from '@al-ummah/shared-types';
import { fetchClientAuthInfo } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

/** A refused request: `message` is the API's code, `status` its HTTP status (0: no answer) */
export class BulkTranscribeError extends Error {
  constructor(code: string, readonly status: number) {
    super(code);
  }
}

export async function bulkTranscribe(input: BulkTranscribeRequest): Promise<BulkTranscribeResponse> {
  const call = async (refresh: boolean) => {
    const { accessToken } = await fetchClientAuthInfo(refresh);
    if (!accessToken) throw new BulkTranscribeError('unauthorized', 401);
    return fetch(`${getApiUrl().replace(/\/$/, '')}/api/videos/bulk/transcribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(input),
    }).catch(() => { throw new BulkTranscribeError('network', 0); });
  };
  let response = await call(false);
  if (response.status === 401) response = await call(true);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) throw new BulkTranscribeError(body?.code ?? 'request_failed', response.status);
  return body.result;
}
