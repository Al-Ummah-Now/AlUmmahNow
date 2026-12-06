'use client';

/**
 * Studio › Customization › Design (wiki AUN-CHANNEL-DESIGN §9): the draft, publish, restore and job
 * reads. Errors keep the API's code and field (403 channel_design_not_in_tier, 409
 * channel_design_conflict, 400 invalid_channel_design with the field).
 */

import type { ChannelDesignInput, ChannelDesignJobView, ChannelDesignStudioView } from '@al-ummah/shared-types';
import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

export class DesignRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string | null;
  constructor(status: number, code: string, field: string | null = null) {
    super(`Channel design request failed (${status} ${code})`);
    this.name = 'DesignRequestError';
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

async function request<T>(channelId: string, path: string, init: RequestInit = {}): Promise<T> {
  const send = async (force: boolean) => {
    const token = await fetchClientAuthToken(force);
    if (!token) throw new DesignRequestError(401, 'unauthorized');
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('channelId', channelId);
    if (init.body) headers.set('Content-Type', 'application/json');
    return fetch(`${getApiUrl().replace(/\/$/, '')}/api/channels/${encodeURIComponent(channelId)}/design${path}`, { ...init, headers, cache: 'no-store' });
  };
  let response: Response;
  try {
    response = await send(false);
    if (response.status === 401) response = await send(true);
  } catch (error) {
    if (error instanceof DesignRequestError) throw error;
    throw new DesignRequestError(0, 'network_error');
  }
  const body = (await response.json().catch(() => null)) as { result?: T; error?: unknown; field?: unknown } | null;
  if (!response.ok) throw new DesignRequestError(response.status, typeof body?.error === 'string' ? body.error : 'request_failed', typeof body?.field === 'string' ? body.field : null);
  return (body?.result ?? {}) as T;
}

export const getDesignStudio = (channelId: string) => request<ChannelDesignStudioView>(channelId, '/draft');

export const saveDesignDraft = (channelId: string, draft: ChannelDesignInput, etag: string | null) =>
  request<{ draft: ChannelDesignInput; etag: string }>(channelId, '/draft', { method: 'PUT', body: JSON.stringify({ draft, etag }) });

export const publishDesign = async (channelId: string, etag: string, idempotencyKey: string) =>
  (await request<{ job: ChannelDesignJobView }>(channelId, '/publish', { method: 'POST', body: JSON.stringify({ etag, idempotencyKey }) })).job;

export const restoreDesign = async (channelId: string, version: number, idempotencyKey: string) =>
  (await request<{ job: ChannelDesignJobView }>(channelId, '/restore', { method: 'POST', body: JSON.stringify({ version, idempotencyKey }) })).job;

export const getDesignJob = async (channelId: string, jobId: string) =>
  (await request<{ job: ChannelDesignJobView }>(channelId, `/jobs/${encodeURIComponent(jobId)}`)).job;
