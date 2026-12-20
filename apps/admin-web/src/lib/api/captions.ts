'use server';

/**
 * Captions & translation settings (admin-api /api/content/captions/*, AUN-CAPTIONS §10, O2, O4–O7).
 * Videos-side settings: admin-api checks creators:manage and audits every change.
 */
import type { AdminAuditEntry, CaptionBudgetResumeRun, CaptionSettings, CaptionSettingPath, CaptionSettingSource, DeeplKeyView, DeeplUsageResult } from '@al-ummah/shared-types';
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
  /** A DeepL key is usable now (the admin's or a bound deployment secret) */
  deeplKeyBound: boolean;
  deeplKeySource?: 'admin' | 'binding' | null;
  /** The DeepL key set on this page (never the key itself); null when its state could not be read */
  deeplKey?: DeeplKeyView | null;
  /** Read-only values from the environment */
  environment?: { deeplKey: 'bound' | 'missing'; environment: string };
  /** Caption jobs waiting for the caption budget */
  waitingBudget?: { total: number; translate: number; oldest: string | null };
  /** Failed caption jobs (Retry in Operations › Captions jobs) */
  failedJobs?: { total: number };
  /** The code defaults for this environment (what a value is while no admin has set it) */
  defaults?: CaptionSettings;
  /** What the caption and inline budgets spent today and this month (UTC); null when unreadable */
  spend?: { day: string; month: string; captions: { todayUsd: number; monthUsd: number }; inline: { todayUsd: number; monthUsd: number } } | null;
  editions: QuranEdition[];
  translations30d: Array<{ kind: 'inline' | 'caption' | 'viewer'; requests: number; items: number; cached: number }>;
  audit: AdminAuditEntry[];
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

/**
 * What the save did about jobs waiting for the caption budget (api-videos saveCaptionSettingsAndResume):
 * the wake's id, whose counts getCaptionResumeRun reads once its first round ran.
 */
export interface CaptionResumeResult { id: string | null; waiting: number; queued: boolean }

/** A save's wake of the waiting caption jobs: how many it started and how many still wait. */
export async function getCaptionResumeRun(id: string): Promise<ActionResult<CaptionBudgetResumeRun>> {
  return mutate(`/api/content/captions/settings/resume/${encodeURIComponent(id)}`, 'GET');
}

export async function saveCaptionSettings(patch: Partial<CaptionSettings>): Promise<MutateResult<{ settings: CaptionSettings; resume?: CaptionResumeResult }> & { fields?: Record<string, string> }> {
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

/**
 * The DeepL API key (super admins; AUN-CAPTIONS DEEPL-KEY). The key passes through here once, to
 * admin-api, which seals and tests it: it is never logged, returned or kept.
 */
export interface DeeplKeyResult {
  deeplKey: DeeplKeyView;
  test?: DeeplUsageResult;
}

export async function saveDeeplKey(value: string): Promise<ActionResult<DeeplKeyResult>> {
  return mutate('/api/content/captions/deepl-key', 'PUT', { value });
}

export async function testDeeplKey(): Promise<ActionResult<DeeplKeyResult>> {
  return mutate('/api/content/captions/deepl-key/test', 'POST');
}

export async function removeDeeplKey(): Promise<ActionResult<DeeplKeyResult>> {
  return mutate('/api/content/captions/deepl-key', 'DELETE');
}
