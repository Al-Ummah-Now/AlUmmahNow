'use client';

import type { StudioEdl } from '@al-ummah/shared-types';
import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

export interface StudioProjectState {
  revision: string | null;
  project: StudioEdl;
  captionTimingReview?: boolean;
  activeExportId?: string;
}

export interface StudioExportState {
  exportId: string;
  status: 'queued' | 'ready' | 'failed';
}

export interface StudioPublication {
  videoId: string;
  status: 'processing' | 'ready' | 'failed';
  captionTimingReview?: boolean;
}

async function request<T>(channelId: string, videoId: string, path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const endpoint = `${getApiUrl().replace(/\/$/, '')}/api/studio/projects/${encodeURIComponent(videoId)}${path}`;
  const send = async (refresh: boolean) => {
    const token = await fetchClientAuthToken(refresh);
    if (!token) throw new Error('authentication_required');
    const headers = { Authorization: `Bearer ${token}`, channelId, ...(body ? { 'Content-Type': 'application/json' } : {}) };
    return fetch(endpoint, { method, headers, body: body ? JSON.stringify(body) : undefined, signal, cache: 'no-store' });
  };
  let result = await send(false);
  if (result.status === 401) result = await send(true);
  const json = await result.json() as { success: boolean; data?: T; code?: string; error?: string };
  if (!result.ok || !json.success || json.data === undefined) {
    throw new Error(json.code ?? (result.status === 409 ? 'project_changed' : `studio_request_${result.status}`));
  }
  return json.data;
}

export const loadProject = (channel: string, video: string, signal?: AbortSignal) =>
  request<StudioProjectState>(channel, video, '', 'GET', undefined, signal);
export const saveProject = (channel: string, video: string, body: StudioProjectState) =>
  request<StudioProjectState>(channel, video, '', 'PUT', body);
export const exportProject = (channel: string, video: string, revision: string) =>
  request<StudioExportState>(channel, video, '/exports', 'POST', { revision });
export const getExport = (channel: string, video: string, id: string, signal?: AbortSignal) =>
  request<StudioExportState>(channel, video, `/exports/${encodeURIComponent(id)}`, 'GET', undefined, signal);
export const publishExport = (channel: string, video: string, id: string, mode: 'replace' | 'draft') =>
  request<StudioPublication>(channel, video, `/exports/${encodeURIComponent(id)}/publish`, 'POST', { mode });
export const getPublication = (channel: string, video: string, id: string, mode: 'replace' | 'draft' | 'revert', signal?: AbortSignal) =>
  request<StudioPublication>(channel, video, `/exports/${encodeURIComponent(id)}/publish?mode=${mode}`, 'GET', undefined, signal);
export const revertPublication = (channel: string, video: string, id: string) =>
  request<StudioPublication>(channel, video, `/exports/${encodeURIComponent(id)}/publish`, 'POST', { mode: 'revert' });
export const dismissCaptionReview = (channel: string, video: string) =>
  request<true>(channel, video, '/caption-timing-review', 'DELETE');

export const getTimelineSource = (channel: string, video: string, sourceVideo: string, signal?: AbortSignal) =>
  request<{ source: StudioEdl['sources'][number]; title: string; playUrl: string }>(
    channel, video, `/sources/${encodeURIComponent(sourceVideo)}`, 'GET', undefined, signal,
  );
