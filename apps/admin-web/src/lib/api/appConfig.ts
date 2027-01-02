'use server';

/**
 * Remote config and feature flags for the native apps (issue #413): admin-api /api/app-config,
 * which reads and writes api-videos' APP_CONFIG documents with the service key (it never reaches
 * the browser), checks settings:manage and audits every change.
 */
import type { AppConfigContext, AppConfigDocumentKey, AppConfigResult } from '@al-ummah/shared-types';
import { AdminApiError, type ActionResult } from './errors';
import { fetchAdmin, navigateForPasskey } from './request';

export interface AppConfigHistoryEntry {
  id: string;
  actorId: string;
  actorName: string | null;
  createdAt: string;
  failed?: true;
}

async function action<T>(run: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await run() };
  } catch (error) {
    await navigateForPasskey(error);
    if (error instanceof AdminApiError) {
      return { ok: false, status: error.status, error: error.message, ...(error.code ? { code: error.code } : {}), ...(error.problems ? { problems: error.problems } : {}) };
    }
    return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/** The stored document (null when it has never been set). */
export async function getAppConfigDocument(key: AppConfigDocumentKey): Promise<unknown> {
  const { value } = await fetchAdmin<{ key: string; value: unknown }>(`/api/app-config/${key}`);
  return value;
}

export async function getAppConfigHistory(key: AppConfigDocumentKey): Promise<AppConfigHistoryEntry[]> {
  const { entries } = await fetchAdmin<{ entries: AppConfigHistoryEntry[] }>(`/api/app-config/${key}/history?limit=5`);
  return entries;
}

/** Replaces a document. `expected` is what the editor started from: a newer stored one answers 409 (code conflict). */
export async function saveAppConfigDocument(key: AppConfigDocumentKey, value: unknown, expected: unknown): Promise<ActionResult<{ key: string; value: unknown }>> {
  return action(() => fetchAdmin(`/api/app-config/${key}`, { method: 'PUT', body: JSON.stringify({ value, expected }) }));
}

/** Dry run: what a build would get from the drafts (documents left out are the stored ones). Nothing is written. */
export async function evaluateAppConfig(context: AppConfigContext, documents: Partial<Record<AppConfigDocumentKey, unknown>>): Promise<ActionResult<AppConfigResult>> {
  return action(() => fetchAdmin<AppConfigResult>('/api/app-config/evaluate', { method: 'POST', body: JSON.stringify({ context, documents }) }));
}

// ---------------------------------------------------------------------------
// App releases (wiki AUN-APP-UPDATES §4.2)
// ---------------------------------------------------------------------------

export interface AppReleaseNotes {
  en: string;
  ar: string;
}

export interface AppReleaseEntry {
  app: string;
  platform: string;
  channel: 'stable' | 'beta';
  prerelease?: boolean;
  repo: string;
  version: string;
  tag: string;
  publishedAt: string;
  notes: AppReleaseNotes;
  signed: boolean;
  private: boolean;
  url: string | null;
  stores: string[];
  /** This pair's files; empty for a store-only release */
  artifacts: unknown[];
}

export interface AppReleasesView {
  updatedAt: string;
  entries: Record<string, AppReleaseEntry>;
  appStore: Record<string, { version: string; url: string; checkedAt: string }>;
  keys: Record<string, { serial: number; acceptedAt: string }>;
  quarantined: { source: string; repo: string; tag: string; reason: string; at: string }[];
  availability?: Record<string, string>;
  downloadsVisibility?: Record<string, boolean>;
  /** When each GitHub repo was last read in full (api-videos releases.ts ReleasesHealth); null before the first run */
  health?: AppReleasesHealth | null;
  staleness?: AppReleasesStaleness;
}

/** One channel's last reads of a GitHub repo (api-videos releases.ts ChannelHealth) */
export interface AppReleasesChannelHealth {
  okAt?: string;
  failedAt?: string;
  reason?: string;
  /** Which tag and why, for a quarantined or waiting newer release */
  detail?: string;
  failingSince?: string;
}

export interface AppReleasesHealth {
  runAt: string;
  /** `beta`: only while the beta channel alone is behind */
  sources: Record<string, AppReleasesChannelHealth & { via?: 'feed' | 'latest'; beta?: AppReleasesChannelHealth }>;
}

export interface AppReleasesStaleness {
  stale: boolean;
  /** `detail`: which tag and why, for a quarantined or waiting newer release */
  /** `channel`: `beta` when only the beta channel is behind */
  repos: { repo: string; channel?: 'beta' | 'stable' | null; since: string | null; reason: string | null; detail?: string | null }[];
  lastOkAt: string | null;
  afterHours: number;
}

/** The release index (admins read it; null when api-videos has none yet). */
export async function getAppReleases(): Promise<AppReleasesView | null> {
  return (await fetchAdmin<AppReleasesView | null>('/api/app-config/releases')) ?? null;
}

/** Runs the release index now (429 while one is running). */
export async function refreshAppReleases(): Promise<ActionResult<{ releases: AppReleasesView }>> {
  return action(() => fetchAdmin<{ releases: AppReleasesView }>('/api/app-config/releases/refresh', { method: 'POST', body: '{}' }));
}

/** Marks (or, with null, unmarks) a TestFlight or Amazon upload available. Super admins; audited. */
export async function markStoreAvailable(app: string, platform: string, source: 'testflight' | 'amazon', version: string | null): Promise<ActionResult<Record<string, string>>> {
  return action(() => fetchAdmin<Record<string, string>>('/api/app-config/releases/available', { method: 'PUT', body: JSON.stringify({ app, platform, source, version }) }));
}

/** Saves per-app, per-platform public visibility for the Apps download pages. */
export async function saveDownloadsVisibility(value: Record<string, boolean>, expected?: Record<string, boolean>): Promise<ActionResult<Record<string, boolean>>> {
  return action(() => fetchAdmin<Record<string, boolean>>('/api/app-config/downloads-visibility', { method: 'PUT', body: JSON.stringify({ value, expected }) }));
}
