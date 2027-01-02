/**
 * What the report page says about each outcome (kept apart from React so it is unit tested,
 * test/report-outcomes.test.ts): what it does to this kind of item, why one is not offered, and what
 * a refused decision means.
 */
import { AD_REPORT_REASON_LABELS, AD_SURFACE_LABELS, readAdReport, type AdLanguage, type ModerationAction, type Report, type ReportableEntityType, type ReportedAdView, type ReportOutcomeReason } from '@al-ummah/shared-types';
import type { MessageKey } from '@/i18n/translate';

/** The reporter id of reports sent without signing in (admin-api lib/moderation/childSafety.ts). */
export const GUEST_REPORTER_ID = 'guest';

/** What the outcomes of an ad need to know of it. */
export type DecidableAd = Pick<ReportedAdView, 'revision' | 'showing' | 'waiting' | 'own'>;

/** A stop is about the campaign, so about the version that shows now: not always the one that was reported. */
function stopDescription(ad: DecidableAd | null | undefined): MessageKey {
  if (!ad || ad.showing === ad.revision) return 'actions.adStopDescription';
  if (ad.showing !== null) return 'actions.adStopOtherDescription';
  return ad.waiting !== null ? 'actions.adStopWaitingDescription' : 'actions.adStopNothingDescription';
}

/** A type whose outcome does something other than the general description says. Its numbers are the ad's. */
export function actionDescription(type: ReportableEntityType, action: ModerationAction, ad?: DecidableAd | null): MessageKey | null {
  if (type === 'ad' && action === 'removed') return stopDescription(ad);
  if (type === 'ad' && action === 'dismissed') return ad?.own ? 'actions.adDismissOwnDescription' : null;
  if (type === 'ad' && action === 'banned') return 'actions.sponsorRefuseDescription';
  if (type === 'comment' && action === 'removed') return 'actions.commentRemovedDescription';
  if ((type === 'comment' || type === 'post') && action === 'deleted') return 'actions.softDeletedDescription';
  if (type === 'live_chat' && (action === 'removed' || action === 'deleted')) return 'actions.chatRemovedDescription';
  return null;
}

/** An outcome whose general name would not say what it is for this type. */
export function actionLabel(type: ReportableEntityType, action: ModerationAction): MessageKey | null {
  if (type !== 'ad') return null;
  return action === 'removed' ? 'actions.adStopLabel' : action === 'banned' ? 'actions.sponsorRefuseLabel' : null;
}

/** What the reporter said: of an ad, what was chosen and where the ad was, then the note. */
export function reportText(report: Pick<Report, 'entity_type' | 'description'>, locale: AdLanguage): string | null {
  const ad = report.entity_type === 'ad' ? readAdReport(report.description) : null;
  if (!ad) return report.description ?? null;
  const chosen = AD_REPORT_REASON_LABELS[ad.reason][locale];
  return [ad.surface ? `${chosen} (${AD_SURFACE_LABELS[ad.surface][locale]})` : chosen, ad.note].filter(Boolean).join('\n');
}

export function outcomeReasonKey(reason: ReportOutcomeReason): MessageKey {
  const keys: Record<ReportOutcomeReason, MessageKey> = {
    not_for_type: 'actions.reasonNotForType',
    not_for_post_comment: 'actions.reasonNotForPostComment',
    item_gone: 'actions.reasonItemGone',
    permission: 'actions.reasonPermission',
    taken_down: 'actions.reasonTakenDown',
    own_ad: 'actions.reasonOwnAd',
    own_item: 'actions.reasonOwnItem',
  };
  return keys[reason];
}

export function actionErrorKey(status: number, code?: string): MessageKey {
  if (code === 'item_gone') return 'actions.reasonItemGone';
  if (code === 'outcome_not_available') return 'actions.reasonNotForType';
  if (code === 'own_ad') return 'actions.reasonOwnAd';
  if (code === 'own_item') return 'actions.reasonOwnItem';
  if (code === 'note_too_long') return 'actions.noteTooLong';
  if (status === 403) return 'actions.reasonPermission';
  if (status === 409) return 'actions.alreadyClosed';
  return status === 401 ? 'errors.notAuthenticated' : 'actions.failed';
}
