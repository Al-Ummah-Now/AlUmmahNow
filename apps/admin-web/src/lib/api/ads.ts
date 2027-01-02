'use server';

/** Direct ads (admin-api /api/ads, docs/features/ads.md). */
import type { AdExclusionType, AdsAdminState, AdView } from '@al-ummah/shared-types';
import type { AdsResult } from '@/lib/ads/model';
import { AdminApiError } from './errors';
import { fetchAdmin, navigateForPasskey } from './request';

const path = (...parts: string[]) => ['/api/ads', ...parts.map(encodeURIComponent)].join('/');

async function change<T>(endpoint: string, method: string, body?: FormData | object): Promise<AdsResult<T>> {
  try {
    const data = await fetchAdmin<T>(endpoint, { method, ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}) });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (!(error instanceof AdminApiError)) return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
    return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.fields ? { fields: error.fields } : {}) };
  }
}

export async function getAds(): Promise<AdView[]> {
  return (await fetchAdmin<AdsAdminState>(path())).ads;
}

/** `form`: `ad` as JSON, and `image` and `video` when a file was chosen. `id`: the ad it changes; a new one has its id in `ad`. */
export async function saveAd(id: string | null, form: FormData) {
  return change<{ ad: AdView }>(id ? path(id) : path(), id ? 'PUT' : 'POST', form);
}

export async function turnAd(id: string, on: boolean) {
  return change<{ ad: AdView }>(path(id, 'on'), 'POST', { on });
}

export async function deleteAd(id: string) {
  return change<{ id: string }>(path(id), 'DELETE');
}

/** Is this video or channel without ads? */
export async function getNoAds(type: AdExclusionType, id: string): Promise<boolean> {
  return (await fetchAdmin<{ excluded: boolean }>(path('exclusions', type, id))).excluded;
}

export async function setNoAds(type: AdExclusionType, id: string, excluded: boolean) {
  return change<{ excluded: boolean }>(path('exclusions', type, id), 'PUT', { excluded });
}
