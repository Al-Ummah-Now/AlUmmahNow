'use client';

import { fetchClientAuthToken } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';

export interface BrandKit {
  name: { en?: string; ar?: string };
  colors: { primary: string; secondary: string; text: string; background: string };
  logo?: string;
  intro?: string;
  outro?: string;
  lowerThird: { style: 'bar' | 'box' | 'minimal'; position: 'start' | 'center' | 'end' };
  watermark: 'none' | 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end';
}

export interface StudioAsset {
  id: string;
  kind: 'image' | 'video' | 'audio';
  name: string;
  contentType: string;
  bytes: number;
  createdAt: string;
}

export interface StudioAssets {
  assets: StudioAsset[];
  bytes: number;
  limits: { maxAssets: number; maxAssetBytes: number; maxTotalBytes: number };
  canEdit: boolean;
}

export class StudioBrandError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Studio brand request failed (${status})`);
  }
}

async function request(channelId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const send = async (force: boolean) => {
    const token = await fetchClientAuthToken(force);
    if (!token) throw new StudioBrandError(401);
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('channelId', channelId);
    return fetch(`${getApiUrl().replace(/\/$/, '')}/api/studio/${path}`, { ...init, headers, cache: 'no-store' });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  if (!response.ok) {
    const problem = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new StudioBrandError(response.status, typeof problem?.error === 'string' ? problem.error : undefined);
  }
  return response;
}

async function data<T>(response: Response): Promise<T> {
  const body = await response.json() as { success: boolean; data?: T };
  if (!body.success || body.data === undefined) throw new StudioBrandError(502);
  return body.data;
}

export async function getBrandKit(channelId: string, signal?: AbortSignal) {
  return data<{ kit: BrandKit; canEdit: boolean }>(await request(channelId, 'brand-kit', { signal }));
}

export async function saveBrandKit(channelId: string, kit: BrandKit) {
  return data<{ kit: BrandKit }>(await request(channelId, 'brand-kit', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(kit),
  }));
}

export async function listStudioAssets(channelId: string, signal?: AbortSignal) {
  return data<StudioAssets>(await request(channelId, 'assets', { signal }));
}

export async function uploadStudioAsset(channelId: string, file: File, name: string) {
  return data<StudioAsset>(await request(channelId, `assets?${new URLSearchParams({ name })}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  }));
}

export async function removeStudioAsset(channelId: string, assetId: string) {
  await request(channelId, `assets/${encodeURIComponent(assetId)}`, { method: 'DELETE' });
}

export async function fetchStudioAsset(channelId: string, assetId: string, signal?: AbortSignal) {
  const response = await request(channelId, `assets/${encodeURIComponent(assetId)}`, { signal });
  return response.blob();
}
