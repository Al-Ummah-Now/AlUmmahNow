/**
 * The page's brand (packages/tenancy page.ts) and the shared copy that names it, filled with it. Shared text
 * that says `{brand}` is read through here, never straight from @al-ummah/shared-types.
 */
import {
  apiErrorMessage as sharedApiErrorMessage,
  errorPageTitle as sharedErrorPageTitle,
  errorScreenStrings as sharedErrorScreenStrings,
  publicProfileTranslations as sharedPublicProfileTranslations,
  viewerBlocksTranslations as sharedViewerBlocksTranslations,
  type ErrorScreenStrings,
  type PublicProfileTranslations,
  type ViewerBlocksTranslations,
} from '@al-ummah/shared-types';
import { pageCopy, pageText } from '@al-ummah/tenancy';

export { brandScript, pageBrand, pageCopy, pageText } from '@al-ummah/tenancy';

const lang = (locale: string | null | undefined): string => (locale === 'ar' ? 'ar' : 'en');

export const errorScreenStrings = (locale: string | undefined): ErrorScreenStrings => pageCopy(sharedErrorScreenStrings(locale), lang(locale));

export const errorPageTitle = (locale: string | undefined, title: string): string => pageText(sharedErrorPageTitle(locale, title), lang(locale));

export const publicProfileTranslations = (locale: string): PublicProfileTranslations => pageCopy(sharedPublicProfileTranslations(locale), lang(locale));

export const viewerBlocksTranslations = (locale: string | null | undefined): ViewerBlocksTranslations => pageCopy(sharedViewerBlocksTranslations(locale), lang(locale));

export const apiErrorMessage = (...args: Parameters<typeof sharedApiErrorMessage>): string => pageText(sharedApiErrorMessage(...args), args[2]);
