/**
 * Rendering helpers for stored notifications (Story 29.10). Notifications
 * carry a translation key + params; text is produced here in the viewer's
 * language, never on the server.
 */

import { formatDate, quotedVideoTitle } from '@al-ummah/shared-types';
import type { NotificationItem } from '@al-ummah/shared-types';
import type { AppTranslations } from '@/lib/i18n/types';
import type { NotificationEvent, RealtimeNotificationKey } from '@/interfaces/websocket';
import { resolveNotificationText } from '@/lib/websocket/notification-text';
import { pluralText } from './toast-queue';

export const NOTIFICATION_CENTER_KEYS: readonly RealtimeNotificationKey[] = [
  'newVideo',
  'liveStarted',
  'liveSoon',
  'premiereCancelled',
  'newPost',
  'commentReply',
  'newComment',
  'postCommentHeld',
  'videoCommentHeld',
  'commentEditHeld',
  'newSubscriber',
  'uploadReady',
  'uploadFailed',
  'uploadExpiring',
  'accountWarning',
  'reviewApproved',
  'reviewRejected',
  'reviewNeeded',
  'channelInviteReceived',
  'channelInviteAccepted',
  'channelRoleChanged',
  'channelMemberRemoved',
  'channelMemberLeft',
  'tierRequestApproved',
  'tierRequestDeclined',
  'tierRequestReceived',
  'tierChanged',
  'channelMovedIn',
  'channelMovedOutByTeam',
  'channelMovedOutByTeamWithReason',
  'channelHandleChangedByTeam',
  'channelDesignResetByTeam',
  'channelMoveOffered',
  'channelMoveAccepted',
  'channelMoveDeclined',
  'channelMoveCancelled',
  'channelMoveStopped',
  'collaborationInvited',
  'collaborationAccepted',
  'collaborationDeclined',
  'collaborationWithdrawn',
  'collaborationRemoved',
  'collaborationRemovedByTeam',
  'collaborationCancelledByTeam',
  'collaborationFileReplaced',
  'collaborationAudienceChanged',
  'collaborationTakenDown',
  'blurPictureShown',
  'blurPictureKept',
  'blurPictureBlurred',
  'blurPictureBlurredAsk',
  'blurVideoShown',
  'blurVideoPartly',
  'blurVideoKept',
  'blurVideoBlurred',
  'youtubeImportFinished',
];

export function isCenterKey(key: unknown): key is RealtimeNotificationKey {
  return typeof key === 'string' && (NOTIFICATION_CENTER_KEYS as readonly string[]).includes(key);
}

export function renderNotification(item: Pick<NotificationItem, 'notificationKey' | 'notificationType' | 'params'>, t: AppTranslations, lang?: string) {
  const event: NotificationEvent = {
    type: 'notification',
    notificationId: '',
    userId: '',
    notificationKey: item.notificationKey as RealtimeNotificationKey,
    notificationType: item.notificationType,
    params: item.params,
  };
  return resolveNotificationText(event, t, lang);
}

const TITLE_PARAM = /title(_[a-z]{2})?$/i;

/** Whether the line quotes a title: the bell shortens the title itself, so the line needs no clamp. */
export const quotesTitle = (item: Pick<NotificationItem, 'params'>): boolean => Object.keys(item.params ?? {}).some((key) => TITLE_PARAM.test(key));

/**
 * The item with long titles shortened, for the bell's narrow list: the line reads in the page's language,
 * so clamping it would cut an English title in an Arabic line at the wrong end. The title ends with its
 * ellipsis itself, isolated in its own direction.
 */
export function withShortTitles<T extends Pick<NotificationItem, 'params'>>(item: T): T {
  if (!item.params) return item;
  const params = Object.fromEntries(Object.entries(item.params).map(([key, value]) => {
    if (typeof value !== 'string' || !TITLE_PARAM.test(key)) return [key, value];
    return [key, quotedVideoTitle(value)];
  }));
  return { ...item, params };
}

/** Short relative time ("5 min ago") in the viewer's language. */
export function relativeTime(iso: string, t: AppTranslations, locale: string, now = Date.now()): string {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return '';
  const minutes = Math.floor((now - time) / 60000);
  const texts = t.notificationCenter;
  if (minutes < 1) return texts.justNow;
  if (minutes < 60) return pluralText(texts.minutesAgo, minutes, locale);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return pluralText(texts.hoursAgo, hours, locale);
  const days = Math.floor(hours / 24);
  if (days < 30) return pluralText(texts.daysAgo, days, locale);
  return formatDate(locale, time, {});
}

/** Server action URLs are locale-less ("/video/123"); prefix the viewer's locale. */
export function localizeActionUrl(url: string | null | undefined, lang: string): string | null {
  if (!url || !url.startsWith('/') || url.startsWith('//') || url.includes('\\') || /[\u0000-\u001F\u007F]/.test(url)) return null;
  const safeLang = lang === 'ar' ? 'ar' : 'en';
  if (/^\/(en|ar)(\/|$|\?)/.test(url)) return url;
  return `/${safeLang}${url}`;
}

/** Same-tab signal so the header badge follows changes made on the notifications page. */
export const UNREAD_EVENT = 'aun:notifications-unread';

/** `unseen` (the badge) is passed when the server returned it. */
export function publishUnreadCount(count: number, unseen?: number): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(UNREAD_EVENT, { detail: { count, unseen } }));
}
