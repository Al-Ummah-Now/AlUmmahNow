/**
 * The page's brand (packages/tenancy page.ts) and the shared copy that names it, filled with it. Shared text
 * that says `{brand}` is read through here, never straight from @al-ummah/shared-types.
 */
import {
  apiErrorMessage as sharedApiErrorMessage,
  errorPageTitle as sharedErrorPageTitle,
  errorScreenStrings as sharedErrorScreenStrings,
  islamicTranslations as sharedIslamicTranslations,
  publicProfileTranslations as sharedPublicProfileTranslations,
  viewerBlocksTranslations as sharedViewerBlocksTranslations,
  type ErrorScreenStrings,
  type FormatLocale,
  type IslamicTranslations,
  type PublicProfileTranslations,
  type ViewerBlocksTranslations,
} from '@al-ummah/shared-types';
import { pageCopy, pageText } from '@al-ummah/tenancy';

export { brandScript, pageBrand, pageCopy, pageText } from '@al-ummah/tenancy';

const lang = (locale: string | null | undefined): string => (locale === 'ar' ? 'ar' : 'en');

export const errorScreenStrings = (locale: string | undefined): ErrorScreenStrings => pageCopy(sharedErrorScreenStrings(locale), lang(locale));

export const errorPageTitle = (locale: string | undefined, title: string): string => pageText(sharedErrorPageTitle(locale, title), lang(locale));

export const islamicTranslations = (locale: FormatLocale): IslamicTranslations => pageCopy(sharedIslamicTranslations(locale), lang(locale));

export const publicProfileTranslations = (locale: string): PublicProfileTranslations => pageCopy(sharedPublicProfileTranslations(locale), lang(locale));

export const viewerBlocksTranslations = (locale: string | null | undefined): ViewerBlocksTranslations => pageCopy(sharedViewerBlocksTranslations(locale), lang(locale));

export const apiErrorMessage = (...args: Parameters<typeof sharedApiErrorMessage>): string => pageText(sharedApiErrorMessage(...args), args[2]);

/**
 * A copy table by language whose `en` and `ar` are read filled with the page's brand. Callers keep reading
 * `TABLE[locale]`; the table itself says `{brand}`.
 */
export function brandedCopy<T extends { en: object; ar: object }>(table: T): T {
  return {
    get en() {
      return pageCopy(table.en, 'en');
    },
    get ar() {
      return pageCopy(table.ar, 'ar');
    },
  } as T;
}
