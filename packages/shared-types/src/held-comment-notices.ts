/**
 * The words of the notices that a comment waits for the channel's approval, and that an unfinished upload is
 * removed soon. One source for the web's texts and for the pushes of these keys, which go out as finished text:
 * apps released before a key was added have no text of their own for it (processor push/senders).
 */
import { COLLABORATION_NOTICES } from './collaboration-notices';
import type { NotificationKey, NotificationParams } from './notifications';

export const HELD_COMMENT_NOTICES = {
  en: {
    postCommentHeldTitle: 'Comment waiting for approval',
    postCommentHeldMessage: 'A comment on a post by {channel} is waiting for your approval',
    videoCommentHeldTitle: 'Comment waiting for approval',
    videoCommentHeldMessage: 'A comment on your video “{videoTitle}” is waiting for your approval',
    commentEditHeldTitle: 'Changed comment waiting for approval',
    commentEditHeldMessage: 'A comment on {channel} was changed. The new text is waiting for your approval',
  },
  ar: {
    postCommentHeldTitle: 'تعليق بانتظار موافقتك',
    postCommentHeldMessage: 'تعليق على منشور من {channel} بانتظار موافقتك',
    videoCommentHeldTitle: 'تعليق بانتظار موافقتك',
    videoCommentHeldMessage: 'تعليق على مرئيك «{videoTitle}» بانتظار موافقتك',
    commentEditHeldTitle: 'تعليق معدّل بانتظار موافقتك',
    commentEditHeldMessage: 'عُدّل تعليق لدى {channel}، والنص الجديد بانتظار موافقتك',
  },
} as const;

export const UPLOAD_EXPIRING_NOTICE = {
  en: {
    uploadExpiringTitle: 'Finish your upload by {date}',
    uploadExpiringMessage: '“{videoTitle}” is {percent} uploaded. Open Studio to go on, or it is removed.',
  },
  ar: {
    uploadExpiringTitle: 'أكمل الرفع قبل نهاية {date}',
    uploadExpiringMessage: 'رُفع {percent} من «{videoTitle}». افتح الاستوديو للمتابعة، وإلا أُزيل.',
  },
} as const;

/** The finished text of a push the released apps cannot word themselves; null for every other key. `brand`: the site's name, for {brand}. */
export function pushTextOf(key: NotificationKey, params: NotificationParams, locale: string | null | undefined, brand?: Record<'en' | 'ar', string>): { title: string; body: string } | null {
  const language = /^ar\b/i.test(locale ?? '') ? 'ar' : 'en';
  const texts: Record<string, string> = { ...HELD_COMMENT_NOTICES[language], ...UPLOAD_EXPIRING_NOTICE[language], ...COLLABORATION_NOTICES[language] };
  const title = texts[`${key}Title`];
  const message = texts[`${key}Message`];
  if (!title || !message) return null;
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => name === 'brand' ? brand?.[language] ?? '' : String(params[`${name}_${language}`] ?? params[name] ?? ''));
  return { title: fill(title), body: fill(message) };
}
