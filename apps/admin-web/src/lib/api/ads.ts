'use server';

/** Our own ads (admin-api /api/ads, docs/features/ads.md): sponsors, campaigns, pictures, platforms, where ads are off. */
import type {
  AdCampaignInput,
  AdCampaignState,
  AdCampaignView,
  AdExclusionType,
  AdExclusionView,
  AdPlatform,
  AdPlatformView,
  AdResults,
  AdsAdminState,
  AdSponsorInput,
  AdSponsorView,
} from '@al-ummah/shared-types';
import type { AdsResult } from '@/lib/ads/model';
import { AdminApiError } from './errors';
import type { ContentAuditEntry } from './content-types';
import { fetchAdmin, navigateForPasskey } from './request';

const LIST_MAX = 100;
const path = (...parts: string[]) => `/api/ads/${parts.map(encodeURIComponent).join('/')}`;
const query = (values: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== '') q.set(key, String(value));
  return q.size ? `?${q}` : '';
};

async function change<T>(endpoint: string, method: string, body?: unknown): Promise<AdsResult<T>> {
  try {
    const data = await fetchAdmin<T>(endpoint, { method, ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }) });
    return { ok: true, data };
  } catch (error) {
    await navigateForPasskey(error);
    if (!(error instanceof AdminApiError)) return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
    return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.fields ? { fields: error.fields } : {}) };
  }
}

interface Page<T> {
  items: T[];
  next: string | null;
}
/** `link.seen: false`: the site turned our checker away, so a person has to open the link. */
type Saved = { campaign: AdCampaignView; link: { seen: boolean } | null };

export async function getAdsState(): Promise<AdsAdminState> {
  return fetchAdmin<AdsAdminState>('/api/ads');
}

export async function setAdPlatform(platform: AdPlatform, enabled: boolean) {
  return change<{ platforms: AdPlatformView[] }>(path('platforms', platform), 'PUT', { enabled });
}

export async function listAdSponsors(opts: { deleted?: boolean; cursor?: string; limit?: number } = {}): Promise<Page<AdSponsorView>> {
  return fetchAdmin<Page<AdSponsorView>>(`${path('sponsors')}${query({ cursor: opts.cursor, limit: opts.limit ?? LIST_MAX, deleted: opts.deleted ? 1 : undefined })}`);
}

/** Null when there is no such sponsor. */
export async function getAdSponsor(id: string): Promise<AdSponsorView | null> {
  try {
    return (await fetchAdmin<{ sponsor: AdSponsorView }>(path('sponsors', id))).sponsor;
  } catch (error) {
    if (error instanceof AdminApiError && error.status === 404) return null;
    throw error;
  }
}

/** Every sponsor an ad can be written for, for the form's list; `current`, the campaign's own, also when it was refused. */
export async function listUsableSponsors(current?: string): Promise<AdSponsorView[]> {
  const all: AdSponsorView[] = [];
  let cursor: string | undefined;
  do {
    const page = await listAdSponsors({ cursor });
    all.push(...page.items.filter((s) => !s.refused || s.id === current));
    cursor = page.next ?? undefined;
  } while (cursor);
  return all;
}

export async function createAdSponsor(input: AdSponsorInput) {
  return change<{ sponsor: AdSponsorView }>(path('sponsors'), 'POST', input);
}

export async function updateAdSponsor(id: string, updatedAt: string, input: AdSponsorInput) {
  return change<{ sponsor: AdSponsorView }>(path('sponsors', id), 'PUT', { ...input, updatedAt });
}

export async function deleteAdSponsor(id: string) {
  return change<{ sponsor: AdSponsorView }>(path('sponsors', id), 'DELETE');
}

export async function restoreAdSponsor(id: string) {
  return change<{ sponsor: AdSponsorView }>(path('sponsors', id, 'restore'), 'POST', {});
}

/** Takes back a refusal made after a report. */
export async function acceptAdSponsor(id: string, reason: string) {
  return change<{ sponsor: AdSponsorView }>(path('sponsors', id, 'accept'), 'POST', { reason });
}

export async function listAdCampaigns(opts: { state?: AdCampaignState; sponsorId?: string; deleted?: boolean; cursor?: string; limit?: number } = {}): Promise<Page<AdCampaignView> & { totals: Record<string, { shown: number; opened: number }> }> {
  const { deleted, limit = LIST_MAX, ...rest } = opts;
  return fetchAdmin<Page<AdCampaignView> & { totals: Record<string, { shown: number; opened: number }> }>(`${path('campaigns')}${query({ ...rest, limit, deleted: deleted ? 1 : undefined })}`);
}

/** Null when there is no such campaign. */
export async function getAdCampaign(id: string): Promise<AdCampaignView | null> {
  try {
    return (await fetchAdmin<{ campaign: AdCampaignView }>(path('campaigns', id))).campaign;
  } catch (error) {
    if (error instanceof AdminApiError && error.status === 404) return null;
    throw error;
  }
}

/** What its ads did, over all its versions, with today so far. */
export async function getAdResults(id: string): Promise<AdResults> {
  return (await fetchAdmin<{ results: AdResults }>(path('campaigns', id, 'results'))).results;
}

/** `id`: made by the form, so a save that is pressed again after a lost answer is the same campaign (`repeated`: it was stored the first time). */
export async function createAdCampaign(id: string, input: AdCampaignInput) {
  return change<Saved & { repeated?: boolean }>(path('campaigns'), 'POST', { ...input, id });
}

export async function updateAdCampaign(id: string, updatedAt: string, input: AdCampaignInput) {
  return change<Saved>(path('campaigns', id), 'PUT', { ...input, updatedAt });
}

export async function proposeAdCampaign(id: string, revision: number, reason: string) {
  return change<Saved>(path('campaigns', id, 'propose'), 'POST', { revision, reason });
}

export async function stopAdCampaign(id: string, reason: string) {
  return change<{ campaign: AdCampaignView }>(path('campaigns', id, 'stop'), 'POST', { reason });
}

/** `updatedAt`: of the version on the page, so a newer one of someone else is not deleted */
export async function deleteAdCampaign(id: string, updatedAt: string) {
  return change<{ campaign: AdCampaignView }>(`${path('campaigns', id)}${query({ updatedAt })}`, 'DELETE');
}

export async function restoreAdCampaign(id: string) {
  return change<{ campaign: AdCampaignView }>(path('campaigns', id, 'restore'), 'POST', {});
}

/** `form` carries the cropped picture as `photo`. */
export async function uploadAdImage(form: FormData) {
  return change<{ key: string; url: string }>(path('images'), 'POST', form);
}

export async function listAdExclusions(opts: { cursor?: string; limit?: number } = {}): Promise<Page<AdExclusionView>> {
  return fetchAdmin<Page<AdExclusionView>>(`${path('exclusions')}${query({ cursor: opts.cursor, limit: opts.limit ?? LIST_MAX })}`);
}

export async function addAdExclusion(input: { type: AdExclusionType; target: string; reason: string }) {
  return change<{ exclusion: AdExclusionView }>(path('exclusions'), 'POST', input);
}

export async function removeAdExclusion(type: AdExclusionType, id: string) {
  return change<{ type: AdExclusionType; id: string }>(path('exclusions', type, id), 'DELETE');
}

export async function getAdsHistory(opts: { id?: string; limit?: number } = {}): Promise<{ entries: ContentAuditEntry[]; names: Record<string, string> }> {
  return fetchAdmin<{ entries: ContentAuditEntry[]; names: Record<string, string> }>(`${path('history')}${query({ id: opts.id, limit: opts.limit ?? 25 })}`);
}
