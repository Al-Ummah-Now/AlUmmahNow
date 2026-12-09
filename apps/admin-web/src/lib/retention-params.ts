/**
 * The admin's retention windows (Platform settings → Retention, #1432) for the copy: `{restoreDays}`
 * and `{errorDays}` in the messages. Server only. Read from admin-api at most every 30 s per isolate;
 * signed out, or when admin-api can't answer, the code defaults (30 and 30 days).
 */
import { cache } from 'react';
import type { RetentionView } from '@al-ummah/shared-types';
import { getAdminSession } from '@/lib/auth';
import { fetchAdmin } from '@/lib/api/request';
import { createTranslator, TRANSLATOR_DEFAULTS, type TranslatorDefaults } from '@/i18n/translate';
import { getI18n, type ServerI18n } from '@/i18n/server';
import { logger } from '@/lib/logger';

const TTL_MS = 30_000;
let cached: { at: number; value: TranslatorDefaults } | null = null;

type WindowsInForce = Pick<RetentionView, 'softDeleteDays' | 'effectiveErrorDays'>;

/**
 * The copy's windows: what an item deleted now is promised (the configured restore window; one deleted
 * before a shortening keeps its own, shown per item), and the Errors page's window in force.
 */
export function toTranslatorDefaults(view: WindowsInForce): TranslatorDefaults {
  return { restoreDays: view.softDeleteDays, errorDays: view.effectiveErrorDays };
}

/** After a save in this isolate: the next page shows the new values at once. */
export function rememberRetention(view: WindowsInForce, now = Date.now()): void {
  cached = { at: now, value: toTranslatorDefaults(view) };
}

export const retentionParams = cache(async (): Promise<TranslatorDefaults> => {
  const now = Date.now();
  if (cached && now - cached.at < TTL_MS) return cached.value;
  if (!(await getAdminSession())) return { ...TRANSLATOR_DEFAULTS };
  try {
    rememberRetention(await fetchAdmin<RetentionView>('/api/retention'), now);
    return cached!.value;
  } catch (error) {
    logger.warn('[Retention] Using the default windows', { error: error instanceof Error ? error.message : String(error) });
    return cached?.value ?? { ...TRANSLATOR_DEFAULTS };
  }
});

/** getI18n() whose translator fills `{restoreDays}` / `{errorDays}` with the admin's values. */
export async function getI18nWithRetention(): Promise<ServerI18n> {
  const i18n = await getI18n();
  return { ...i18n, t: createTranslator(i18n.locale, await retentionParams()) };
}
