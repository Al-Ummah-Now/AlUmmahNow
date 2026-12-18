/**
 * The retention windows the admin copy fills in (`{restoreDays}`, `{errorDays}`; #1432). Pure, so tests
 * load it without lib/retention-params.ts and the auth client behind it.
 */
import type { RetentionView } from '@al-ummah/shared-types';
import type { TranslatorDefaults } from '@/i18n/translate';

export type WindowsInForce = Pick<RetentionView, 'softDeleteDays' | 'effectiveErrorDays'>;

/**
 * The copy's windows: what an item deleted now is promised (the configured restore window; one deleted
 * before a shortening keeps its own, shown per item), and the Errors page's window in force.
 */
export function toTranslatorDefaults(view: WindowsInForce): TranslatorDefaults {
  return { restoreDays: view.softDeleteDays, errorDays: view.effectiveErrorDays };
}
