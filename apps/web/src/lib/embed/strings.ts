/**
 * UI strings for embed frames and the share dialog (en / ar).
 * Kept here, not in the API-synced translation bundle, so the embed shell
 * renders without the translations fetch.
 */

import { fillTemplate } from '@al-ummah/shared-types';
import type { EmbedLang } from './params';
import { pageCopy } from '@/lib/brand';

export interface EmbedStrings {
  brand: string;
  play: string;
  playVideo: string;
  watchOn: string;
  /** The control shown while autoplay runs muted */
  tapToUnmute: string;
  unavailableTitle: string;
  unavailableBody: string;
  goToSite: string;
  playlist: string;
  playlistCount: string;
  nowPlaying: string;
  comments: string;
  noComments: string;
  loadMore: string;
  joinDiscussion: string;
  replies: string;
  pinned: string;
  playerFrameTitle: string;
  share: string;
  shareTitle: string;
  copyLink: string;
  copied: string;
  startAt: string;
  embed: string;
  copyEmbed: string;
  size: string;
  responsive: string;
  shareVia: string;
  moreOptions: string;
  close: string;
  whatsapp: string;
  telegram: string;
  x: string;
  facebook: string;
  email: string;
}

const en: EmbedStrings = {
  brand: '{brand}',
  play: 'Play',
  playVideo: 'Play video: {title}',
  watchOn: 'Watch on {brand}',
  tapToUnmute: 'Tap to unmute',
  unavailableTitle: 'This video is unavailable',
  unavailableBody: 'It may be private, removed, or not published yet.',
  goToSite: 'Go to {brand}',
  playlist: 'Playlist',
  playlistCount: '{count, plural, one {# video} other {# videos}}',
  nowPlaying: 'Now playing',
  comments: 'Comments',
  noComments: 'No comments yet.',
  loadMore: 'Load more',
  joinDiscussion: 'Join the discussion on {brand}',
  replies: '{count, plural, one {# reply} other {# replies}}',
  pinned: 'Pinned',
  playerFrameTitle: '{brand} video player',
  share: 'Share',
  shareTitle: 'Share this video',
  copyLink: 'Copy link',
  copied: 'Copied',
  startAt: 'Start at {time}',
  embed: 'Embed',
  copyEmbed: 'Copy embed code',
  size: 'Size',
  responsive: 'Responsive',
  shareVia: 'Share via',
  moreOptions: 'More options',
  close: 'Close',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  x: 'X',
  facebook: 'Facebook',
  email: 'Email',
};

const ar: EmbedStrings = {
  brand: '{brand}',
  play: 'تشغيل',
  playVideo: 'تشغيل المرئي: {title}',
  watchOn: 'شاهد على {brand}',
  tapToUnmute: 'اضغط لتشغيل الصوت',
  unavailableTitle: 'هذا المرئي غير متاح',
  unavailableBody: 'قد يكون خاصًا أو محذوفًا أو لم يُنشر بعد.',
  goToSite: 'الذهاب إلى {brand}',
  playlist: 'قائمة التشغيل',
  playlistCount: '{count, plural, one {مرئي واحد} two {مرئيان} few {# مرئيات} many {# مرئيًا} other {# مرئي}}',
  nowPlaying: 'قيد التشغيل',
  comments: 'التعليقات',
  noComments: 'لا توجد تعليقات بعد.',
  loadMore: 'عرض المزيد',
  joinDiscussion: 'شارك في النقاش على {brand}',
  replies: '{count, plural, one {رد واحد} two {ردّان} few {# ردود} many {# ردًا} other {# رد}}',
  pinned: 'مثبّت',
  playerFrameTitle: 'مشغّل مرئيات {brand}',
  share: 'مشاركة',
  shareTitle: 'مشاركة هذا المرئي',
  copyLink: 'نسخ الرابط',
  copied: 'تم النسخ',
  startAt: 'البدء عند {time}',
  embed: 'تضمين',
  copyEmbed: 'نسخ رمز التضمين',
  size: 'الحجم',
  responsive: 'متجاوب',
  shareVia: 'مشاركة عبر',
  moreOptions: 'خيارات أخرى',
  close: 'إغلاق',
  whatsapp: 'واتساب',
  telegram: 'تيليجرام',
  x: 'إكس',
  facebook: 'فيسبوك',
  email: 'البريد الإلكتروني',
};

export function embedStrings(lang: EmbedLang | string): EmbedStrings {
  return lang === 'ar' ? pageCopy(ar, 'ar') : pageCopy(en, 'en');
}

/** `{name}` placeholders; numbers in the language's digits (Arabic ٠–٩). */
export function fill(template: string, values: Record<string, string | number>, lang = 'en'): string {
  return fillTemplate(lang, template, values);
}
