/**
 * Utility Functions Export
 *
 * Central export point for the i18n utilities that need no texts. `getTranslations` is not one of them: it
 * brings every text of both languages, and the root layout, the sign-in actions and the middleware import
 * this file for a locale check, so every page's server code carried them. Import it from
 * '@/lib/i18n/utils/getTranslations', or from '@/lib/i18n' in client components.
 */

export { isRTL, getDirection } from './isRTL';

export {
  getLocaleConfig,
  getSupportedLocales,
  getSupportedLocaleCodes,
  isLocaleSupported,
  getValidLocale,
  getTextDirection,
  getRTLLocales,
  getLTRLocales,
  // Migration-specific helpers
  getLocaleComponent,
  getLocalizedPath,
  getDirectionalClasses,
  getDirectionalStyles,
  swapDirectional,
  getStartEnd,
  parseLocaleFromPath,
  toDynamicRoute,
  getFallbackLocale,
  // Language preference persistence
  LANGUAGE_PREFERENCE_COOKIE,
  LANGUAGE_PREFERENCE_KEY,
  saveLanguagePreference,
  getLanguagePreference,
  clearLanguagePreference,
} from './localeHelpers';
