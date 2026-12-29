/**
 * The words a user sees when an upload or a channel create is refused: never
 * the server's raw text. Creator tiers answer with a `code` (and `retryAfter`
 * for a limit); everything else falls back to the caller's generic message.
 */
import { CREATOR_ERROR_CODES, fillTemplate, VIDEO_TITLE_TOO_LONG, VIDEOS_ACCOUNT_PENDING_DELETION_CODE } from '@al-ummah/shared-types';
import type { AppTranslations, UploadStop } from '@al-ummah/shared-types';
import { apiErrorMessage } from '@/lib/brand';
import { TOO_LONG } from './tier-limits';

export interface RefusedCall {
  code?: string;
  /** Which limit, when a code covers several (upload_too_large) */
  problem?: string;
  retryAfter?: number;
  maxChannels?: number;
}

type Texts = Pick<AppTranslations, 'creator' | 'uploadStatus'>;

/** "23 minutes", "1 hour", "2 hours" (rounded up to whole minutes, then hours from 90 minutes). */
export function formatWait(t: Pick<AppTranslations, 'uploadStatus'>, seconds: number, lang = 'en'): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 90) return fillTemplate(lang, t.uploadStatus.line.inMinutes, { count: minutes });
  return fillTemplate(lang, t.uploadStatus.line.inHours, { count: Math.ceil(minutes / 60) });
}

/** Why a file's row stopped, for a refused initiate; null when there is no reason to tell but the general one. */
export function stopOfRefusal(call: RefusedCall | null | undefined, now = Date.now()): UploadStop | null {
  switch (call?.code) {
    case CREATOR_ERROR_CODES.uploadLimit:
      return { reason: 'plan', ...(call.retryAfter && call.retryAfter > 0 ? { retryAt: now + call.retryAfter * 1000 } : {}) };
    case CREATOR_ERROR_CODES.uploadTooLarge:
      return { reason: call.problem === TOO_LONG ? 'long' : 'large' };
    case CREATOR_ERROR_CODES.termsRequired:
      return { reason: 'terms' };
    case CREATOR_ERROR_CODES.uploadsByInvitation:
    case VIDEOS_ACCOUNT_PENDING_DELETION_CODE:
      return { reason: 'account' };
    default:
      return null;
  }
}

/** The friendly message for a refused call, or null when it is not a creator-tier refusal. It never names a limit. */
export function creatorRefusalMessage(t: Texts, call: RefusedCall | null | undefined, lang = 'en'): string | null {
  const line = t.uploadStatus.line;
  switch (call?.code) {
    case CREATOR_ERROR_CODES.uploadsByInvitation:
      return t.creator.uploadsOff;
    case CREATOR_ERROR_CODES.termsRequired:
      return t.creator.termsRequired;
    case CREATOR_ERROR_CODES.uploadLimit:
      return call.retryAfter && call.retryAfter > 0
        ? `${line.plan} ${fillTemplate(lang, line.planDo, { time: formatWait(t, call.retryAfter, lang) })}`
        : line.plan;
    case CREATOR_ERROR_CODES.channelLimit:
      return fillTemplate(lang, t.creator.channelLimit, { max: call.maxChannels ?? '' });
    case CREATOR_ERROR_CODES.uploadTooLarge:
      return call.problem === TOO_LONG ? `${line.long} ${line.longDo}` : `${line.large} ${line.largeDo}`;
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
