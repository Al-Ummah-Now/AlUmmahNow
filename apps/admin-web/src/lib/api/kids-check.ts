'use server';

/** The kids check (admin-api /api/review/kids): videos for kids, whether each suits young children, and what a person decides. */
import { fetchAdmin, toResult } from './request';
import type { ActionResult } from './errors';
import type { KidsCheckDetailView, KidsCheckListResult, KidsCheckListView, KidsCheckSettingsView } from './kids-check-types';

const BASE = '/api/review/kids';
const item = (id: string) => `${BASE}/${encodeURIComponent(id)}`;
const post = (path: string, body: unknown = {}) => toResult(() => fetchAdmin<KidsCheckDetailView | null>(path, { method: 'POST', body: JSON.stringify(body) }));

export async function listKidsChecks(query: { view: KidsCheckListView; category?: string; limit: number; offset: number }): Promise<KidsCheckListResult> {
  const q = new URLSearchParams({ view: query.view, limit: String(query.limit), offset: String(query.offset), ...(query.category ? { category: query.category } : {}) });
  return fetchAdmin(`${BASE}?${q}`);
}

export async function getKidsCheck(id: string): Promise<KidsCheckDetailView> {
  return fetchAdmin(item(id));
}

/** `contentKey`: the content the person looked at; an edit since then is refused (`kids_changed_since`). */
export async function decideKidsCheck(id: string, suitable: boolean, contentKey: string): Promise<ActionResult<KidsCheckDetailView | null>> {
  return post(`${item(id)}/decision`, { suitable, contentKey });
}

export async function moveOutOfKids(id: string, category: string): Promise<ActionResult<KidsCheckDetailView | null>> {
  return post(`${item(id)}/move`, { category });
}

export async function removeKidsMark(id: string): Promise<ActionResult<KidsCheckDetailView | null>> {
  return post(`${item(id)}/unmark`);
}

export async function recheckKids(id: string): Promise<ActionResult<KidsCheckDetailView | null>> {
  return post(`${item(id)}/recheck`);
}

export async function getKidsCheckSettings(): Promise<KidsCheckSettingsView> {
  return fetchAdmin(`${BASE}/settings`);
}

export async function updateKidsCheckSettings(patch: { enabled?: boolean; dailyNeuronCap?: number }): Promise<ActionResult<{ woken: number }>> {
  return toResult(() => fetchAdmin<{ woken: number }>(`${BASE}/settings`, { method: 'PUT', body: JSON.stringify(patch) }));
}
