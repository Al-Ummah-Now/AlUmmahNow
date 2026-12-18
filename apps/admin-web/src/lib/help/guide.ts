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
import type { AdminHelpCheckStatus, AdminHelpLocale } from '@al-ummah/shared-types';
import { fetchAdmin, requestAdmin } from '@/lib/api/request';
import { readGuide, type HelpCopy } from './guide-cache';

export type { GuideState, HelpCopy } from './guide-cache';

/** The guide in the admin's language, once per request. */
export const loadGuide = cache((locale: AdminHelpLocale) => readGuide(
  locale,
  (signal) => fetchAdmin<HelpCopy | null>('/api/help/copy', { signal }),
  (signal) => requestAdmin(`/api/help/bundle/${locale}`, { signal }),
));

/** The last scheduled check of the wiki (Help status), for the guide home's "Needs attention"; null when unknown. */
export async function loadHelpCheck(): Promise<AdminHelpCheckStatus | null> {
  try {
    const status = await fetchAdmin<{ check: AdminHelpCheckStatus | null }>('/api/help/sync');
    return status?.check ?? null;
  } catch {
    return null;
  }
}
