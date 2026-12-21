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
import { toTranslatorDefaults, type WindowsInForce } from '@/lib/retention-defaults';
import { perTenant } from '@al-ummah/shared-types/per-tenant';

export { toTranslatorDefaults };

const TTL_MS = 30_000;
const cached = perTenant<{ at: number; value: TranslatorDefaults } | null>(() => null);

/** After a save in this isolate: the next page shows the new values at once. */
export function rememberRetention(view: WindowsInForce, now = Date.now()): void {
  cached.value = { at: now, value: toTranslatorDefaults(view) };
}

export const retentionParams = cache(async (): Promise<TranslatorDefaults> => {
  const now = Date.now();
  if (cached.value && now - cached.value.at < TTL_MS) return cached.value.value;
  if (!(await getAdminSession())) return { ...TRANSLATOR_DEFAULTS };
  try {
    rememberRetention(await fetchAdmin<RetentionView>('/api/retention'), now);
    return cached.value!.value;
  } catch (error) {
    logger.warn('[Retention] Using the default windows', { error: error instanceof Error ? error.message : String(error) });
    return cached.value?.value ?? { ...TRANSLATOR_DEFAULTS };
  }
});

/** getI18n() whose translator fills `{restoreDays}` / `{errorDays}` with the admin's values. */
export async function getI18nWithRetention(): Promise<ServerI18n> {
  const i18n = await getI18n();
  return { ...i18n, t: createTranslator(i18n.locale, await retentionParams()) };
}
