'use server';

/**
 * Captions & translation settings (admin-api /api/content/captions/*, AUN-CAPTIONS §10, O2, O4–O7).
 * Videos-side settings: admin-api checks creators:manage and audits every change.
 */
import type { AdminAuditEntry, CaptionSettings, CaptionSettingPath, CaptionSettingSource } from '@al-ummah/shared-types';
import { AdminApiError, type ActionResult } from './errors';
import { requestAdmin, navigateForPasskey } from './request';

export type { CaptionSettings, CaptionSettingSource, CaptionSettingPath, CaptionTargetLanguage } from '@al-ummah/shared-types';

export interface QuranEdition {
  language: string;
  id: number;
  name: string;
  source: 'platform' | 'default';
}

export interface CaptionSettingsView {
  settings: CaptionSettings;
  /** Where each value comes from: default, an admin (who, when), the old settings file, the Features page */
  sources: Record<CaptionSettingPath, CaptionSettingSource>;
  deeplKeyBound: boolean;
  /** Read-only values from the environment */
  environment?: { deeplKey: 'bound' | 'missing'; environment: string };
  /** Caption jobs waiting for the caption budget */
  waitingBudget?: { total: number; translate: number; oldest: string | null };
  /** What the caption and inline budgets spent today and this month (UTC); null when unreadable */
  spend?: { day: string; month: string; captions: { todayUsd: number; monthUsd: number }; inline: { todayUsd: number; monthUsd: number } } | null;
  editions: QuranEdition[];
  translations30d: Array<{ kind: 'inline' | 'caption' | 'viewer'; requests: number; items: number; cached: number }>;
  audit: AdminAuditEntry[];
}

export interface CaptionJobRow {
  id: string;
  videoId: string;
  channelId: string | null;
  requestedBy: string;
  automatic: boolean;
  kind: 'transcribe' | 'translate';
  language: string;
  sourceLanguage: string | null;
  status: string;
  waived: boolean;
  createdAt: string;
  updatedAt: string;
}

async function fetchAdmin<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  return (await requestAdmin(endpoint, options)).result as T;
}

type MutateResult<T> = ActionResult<T> | { ok: false; status: number; error: string; code?: string; fields?: Record<string, string> };

async function mutate<T>(endpoint: string, method: string, body?: unknown): Promise<MutateResult<T> & { fields?: Record<string, string> }> {
  try {
    return { ok: true, data: await fetchAdmin<T>(endpoint, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) };
  } catch (error) {
    await navigateForPasskey(error);
    // The field and why, when admin-api refused a value (the page shows it next to the field)
    if (error instanceof AdminApiError) return { ok: false, status: error.status, error: error.message, code: error.code, fields: error.fields };
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

export async function getCaptionSettings(): Promise<CaptionSettingsView> {
  return fetchAdmin<CaptionSettingsView>('/api/content/captions/settings');
}

export async function saveCaptionSettings(patch: Partial<CaptionSettings>): Promise<MutateResult<{ settings: CaptionSettings }> & { fields?: Record<string, string> }> {
  return mutate('/api/content/captions/settings', 'PUT', patch);
}

export async function listQuranEditions(language: string): Promise<ActionResult<{ editions: Array<{ id: number; name: string; author?: string }> }>> {
  return mutate(`/api/content/captions/quran-translations/editions?language=${encodeURIComponent(language)}`, 'GET');
}

export async function setQuranEdition(language: string, id: number): Promise<ActionResult<{ editions: QuranEdition[] }>> {
  return mutate(`/api/content/captions/quran-translations/${encodeURIComponent(language)}`, 'PUT', { id });
}

export async function resetQuranEdition(language: string): Promise<ActionResult<{ editions: QuranEdition[] }>> {
  return mutate(`/api/content/captions/quran-translations/${encodeURIComponent(language)}`, 'DELETE');
}

export async function listCaptionJobs(status?: string): Promise<{ items: CaptionJobRow[] }> {
  return fetchAdmin<{ items: CaptionJobRow[] }>(`/api/content/captions/settings/jobs?limit=200${status ? `&status=${encodeURIComponent(status)}` : ''}`);
}
