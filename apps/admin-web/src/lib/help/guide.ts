/**
 * The admin guide's synced copy, read on the server (wiki AUN-ADMIN-HELP "The full admin guide"). admin-api
 * serves the copy this environment's Help sync job last switched to: GET /api/help/copy names it (the wiki
 * commit and each language's SHA-256), GET /api/help/bundle/<locale> is the bundle itself.
 *
 * A bundle is a few hundred KB and changes only when a sync switches, so each server instance keeps the
 * indexed bundles it has read, by SHA-256: a page view costs one small /copy call. Before the first sync
 * (or when admin-api cannot answer) the guide shows the help built into this admin (lib/help/content.ts).
 */
import { cache } from 'react';
import type { AdminHelpBundle, AdminHelpCheckStatus, AdminHelpLocale } from '@al-ummah/shared-types';
import { fetchAdmin, requestAdmin } from '@/lib/api/request';
import { logger } from '@/lib/logger';
import { indexGuide, type HelpGuide } from './guide-model';

/** GET /api/help/copy (admin-api routers/help.router.ts copyView) */
export interface HelpCopy {
  commit: string;
  commitDate: string;
  syncedAt: string;
  pages: number;
  jobId: string | null;
  previous: { commit: string; syncedAt: string } | null;
  bundles: Record<AdminHelpLocale, { sha256: string; bytes: number }>;
}

export type GuideState =
  | { state: 'ready'; copy: HelpCopy; guide: HelpGuide }
  /** Nothing synced from the wiki yet */
  | { state: 'none' }
  /** admin-api or the copy could not be read: the built-in help shows, with a note */
  | { state: 'error' };

const MAX_KEPT = 4;
const kept = new Map<string, HelpGuide>();

function keep(key: string, guide: HelpGuide) {
  kept.delete(key);
  kept.set(key, guide);
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
}

function isBundle(value: unknown, locale: AdminHelpLocale): value is AdminHelpBundle {
  const b = value as Partial<AdminHelpBundle> | null;
  return !!b && typeof b === 'object' && b.locale === locale && typeof b.commit === 'string' && Array.isArray(b.pages) && Array.isArray(b.areas);
}

async function load(locale: AdminHelpLocale): Promise<GuideState> {
  let copy: HelpCopy | null;
  try {
    copy = await fetchAdmin<HelpCopy | null>('/api/help/copy');
  } catch (error) {
    logger.warn('[Help] The guide copy could not be read', { error: error instanceof Error ? error.message : String(error) });
    return { state: 'error' };
  }
  if (!copy) return { state: 'none' };
  const key = `${locale}:${copy.bundles[locale]?.sha256 ?? copy.commit}`;
  const hit = kept.get(key);
  if (hit) return { state: 'ready', copy, guide: hit };
  try {
    const bundle: unknown = await requestAdmin(`/api/help/bundle/${locale}`);
    if (!isBundle(bundle, locale)) {
      logger.error('[Help] The guide bundle is not a bundle', { locale, commit: copy.commit });
      return { state: 'error' };
    }
    const guide = indexGuide(bundle);
    keep(key, guide);
    return { state: 'ready', copy, guide };
  } catch (error) {
    logger.warn('[Help] The guide bundle could not be read', { locale, error: error instanceof Error ? error.message : String(error) });
    return { state: 'error' };
  }
}

/** The guide in the admin's language, once per request. */
export const loadGuide = cache(load);

/** The last scheduled check of the wiki (Help status), for the guide home's "Needs attention"; null when unknown. */
export async function loadHelpCheck(): Promise<AdminHelpCheckStatus | null> {
  try {
    const status = await fetchAdmin<{ check: AdminHelpCheckStatus | null }>('/api/help/sync');
    return status?.check ?? null;
  } catch {
    return null;
  }
}
