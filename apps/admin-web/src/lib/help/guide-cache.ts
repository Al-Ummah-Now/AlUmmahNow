import type { AdminHelpBundle, AdminHelpLocale } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger';
import { indexGuide, type HelpGuide } from './guide-model';
import { tenantMap } from '@al-ummah/shared-types/per-tenant';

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
const kept = tenantMap<string, HelpGuide>();

function keep(key: string, guide: HelpGuide) {
  kept.delete(key);
  kept.set(key, guide);
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
}

function isBundle(value: unknown, locale: AdminHelpLocale): value is AdminHelpBundle {
  const b = value as Partial<AdminHelpBundle> | null;
  return !!b && typeof b === 'object' && b.locale === locale && typeof b.commit === 'string' && Array.isArray(b.pages) && Array.isArray(b.areas);
}

export async function readGuide(
  locale: AdminHelpLocale,
  readCopy: (signal?: AbortSignal) => Promise<HelpCopy | null>,
  readBundle: (signal?: AbortSignal) => Promise<unknown>,
): Promise<GuideState> {
  try {
    // The sync can switch the active pointer between these two requests.
    for (let attempt = 0; attempt < 2; attempt++) {
      // Next memoizes GETs during a render. A fresh signal makes the retry read the active copy again.
      const signal = attempt === 0 ? undefined : new AbortController().signal;
      const copy = await readCopy(signal);
      if (!copy) return { state: 'none' };
      const key = `${locale}:${copy.bundles[locale]?.sha256 ?? copy.commit}`;
      const hit = kept.get(key);
      if (hit?.commit === copy.commit) return { state: 'ready', copy, guide: hit };
      const bundle = await readBundle(signal);
      if (!isBundle(bundle, locale)) throw new Error('Invalid guide bundle');
      if (bundle.commit !== copy.commit) continue;
      const guide = indexGuide(bundle);
      keep(key, guide);
      return { state: 'ready', copy, guide };
    }
    logger.warn('[Help] The guide changed during both read attempts', { locale });
  } catch (error) {
    logger.warn('[Help] The guide could not be read', { locale, error: error instanceof Error ? error.message : String(error) });
  }
  return { state: 'error' };
}
