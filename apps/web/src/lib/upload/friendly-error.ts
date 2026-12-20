/**
 * The words a user sees when an upload or a channel create is refused: never
 * the server's raw text. Creator tiers answer with a `code` (and `retryAfter`
 * for a limit); everything else falls back to the caller's generic message.
 */
import { CREATOR_ERROR_CODES, VIDEO_TITLE_TOO_LONG, VIDEOS_ACCOUNT_PENDING_DELETION_CODE, apiErrorMessage, formatNumber, fillTemplate } from '@al-ummah/shared-types';
import type { AppTranslations } from '@al-ummah/shared-types';

export interface RefusedCall {
  code?: string;
  retryAfter?: number;
  maxChannels?: number;
}

/** "23 minutes", "1 hour", "2 hours" (rounded up to whole minutes, then hours from 90 minutes). */
export function formatWait(t: Pick<AppTranslations, 'creator'>, seconds: number, lang = 'en'): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 90) return minutes === 1 ? t.creator.minute : fillTemplate(lang, t.creator.minutes, { count: minutes });
  const hours = Math.ceil(minutes / 60);
  return hours === 1 ? t.creator.hour : fillTemplate(lang, t.creator.hours, { count: hours });
}

/** The friendly message for a refused call, or null when it is not a creator-tier refusal. */
export function creatorRefusalMessage(t: Pick<AppTranslations, 'creator'>, call: RefusedCall | null | undefined, lang = 'en'): string | null {
  switch (call?.code) {
    case CREATOR_ERROR_CODES.uploadsByInvitation:
      return t.creator.uploadsOff;
    case CREATOR_ERROR_CODES.termsRequired:
      return t.creator.termsRequired;
    case CREATOR_ERROR_CODES.uploadLimit:
      return call.retryAfter && call.retryAfter > 0
        ? t.creator.limitReached.replace('{time}', formatWait(t, call.retryAfter, lang))
        : t.creator.limitReachedSoon;
    case CREATOR_ERROR_CODES.channelLimit:
      return t.creator.channelLimit.replace('{max}', call.maxChannels === undefined ? '' : formatNumber(lang, call.maxChannels));
    case CREATOR_ERROR_CODES.uploadTooLarge:
      return t.creator.uploadTooLarge;
    case VIDEOS_ACCOUNT_PENDING_DELETION_CODE:
      return t.creator.accountPendingDeletion;
    case 'upload_limits_unavailable':
    case 'creator_access_unavailable':
      return t.creator.unavailable;
    case VIDEO_TITLE_TOO_LONG:
      return apiErrorMessage(VIDEO_TITLE_TOO_LONG, 400, lang === 'ar' ? 'ar' : 'en');
    default:
      return null;
  }
}
