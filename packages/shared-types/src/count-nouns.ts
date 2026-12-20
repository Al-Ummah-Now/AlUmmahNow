/**
 * A count with its noun: "1 view", "12 comments", «٣ تعليقات», «١٤ إعجابًا», «مرئيان».
 *
 * One place for every app (web, admin) so Arabic number agreement is written once. Arabic
 * follows the CLDR plural category of the real count: one and two are words of their own
 * («مشاهدة واحدة», «مشاهدتان»), 3–10 take the plural, 11–99 the accusative singular, 100+ the
 * genitive singular. A compact count of 1,000 or more takes the singular noun after its scale
 * word, and exactly one or two has no digit: «ألف مشاهدة», «ألفا مشاهدة», «٣ آلاف مشاهدة»,
 * «١٫٣ ألف مشاهدة», «١٫٢ م مشاهدة» (owner's rule 2026-11-20, millions as «م» 2026-11-21; see formatCompact). Zero is a phrase («لا توجد تعليقات»), never «٠ تعليق».
 * Every noun has its dual («تعليقان», «مساران صوتيان»). apps/web's videoMeta and admin-web's
 * formatCount both call this; add a noun here rather than writing another helper.
 */
import { formatCompact, formatInteger, formatNumber, pluralCategory, type FormatLocale } from './locale-format';

export type CountNoun = 'view' | 'subscriber' | 'newSubscriber' | 'video' | 'title' | 'description' | 'like' | 'comment' | 'message' | 'audioTrack' | 'user' | 'viewer' | 'character' | 'image' | 'day' | 'hour' | 'minute' | 'reply' | 'section' | 'liveStream';

/** `two` is the nominative dual («يومان»); `twoOblique` the genitive/accusative («بعد يومين»), `oneAccusative` «يومًا واحدًا» (default `one`). */
type ArabicForms = { zero: string; one: string; two: string; twoOblique: string; oneAccusative?: string; few: string; many: string; other: string };

const AR: Record<CountNoun, ArabicForms> = {
  view: { zero: 'لا توجد مشاهدات', one: 'مشاهدة واحدة', two: 'مشاهدتان', twoOblique: 'مشاهدتين', few: 'مشاهدات', many: 'مشاهدة', other: 'مشاهدة' },
  subscriber: { zero: 'لا يوجد مشتركون', one: 'مشترك واحد', two: 'مشتركان', twoOblique: 'مشتركين', oneAccusative: 'مشتركًا واحدًا', few: 'مشتركين', many: 'مشتركًا', other: 'مشترك' },
  newSubscriber: { zero: 'لا يوجد مشتركون جدد', one: 'مشترك جديد واحد', two: 'مشتركان جديدان', twoOblique: 'مشتركين جديدين', oneAccusative: 'مشتركًا جديدًا واحدًا', few: 'مشتركين جدد', many: 'مشتركًا جديدًا', other: 'مشترك جديد' },
  video: { zero: 'لا توجد مرئيات', one: 'مرئي واحد', two: 'مرئيان', twoOblique: 'مرئيين', oneAccusative: 'مرئيًا واحدًا', few: 'مرئيات', many: 'مرئيًا', other: 'مرئي' },
  title: { zero: 'لا توجد عناوين', one: 'عنوان واحد', two: 'عنوانان', twoOblique: 'عنوانين', oneAccusative: 'عنوانًا واحدًا', few: 'عناوين', many: 'عنوانًا', other: 'عنوان' },
  description: { zero: 'لا توجد أوصاف', one: 'وصف واحد', two: 'وصفان', twoOblique: 'وصفين', oneAccusative: 'وصفًا واحدًا', few: 'أوصاف', many: 'وصفًا', other: 'وصف' },
  like: { zero: 'لا توجد إعجابات', one: 'إعجاب واحد', two: 'إعجابان', twoOblique: 'إعجابين', oneAccusative: 'إعجابًا واحدًا', few: 'إعجابات', many: 'إعجابًا', other: 'إعجاب' },
  comment: { zero: 'لا توجد تعليقات', one: 'تعليق واحد', two: 'تعليقان', twoOblique: 'تعليقين', oneAccusative: 'تعليقًا واحدًا', few: 'تعليقات', many: 'تعليقًا', other: 'تعليق' },
  message: { zero: 'لا توجد رسائل', one: 'رسالة واحدة', two: 'رسالتان', twoOblique: 'رسالتين', few: 'رسائل', many: 'رسالة', other: 'رسالة' },
  audioTrack: { zero: 'لا توجد مسارات صوتية', one: 'مسار صوتي واحد', two: 'مساران صوتيان', twoOblique: 'مسارين صوتيين', oneAccusative: 'مسارًا صوتيًا واحدًا', few: 'مسارات صوتية', many: 'مسارًا صوتيًا', other: 'مسار صوتي' },
  user: { zero: 'لا مستخدمين', one: 'مستخدم واحد', two: 'مستخدمان', twoOblique: 'مستخدمين', oneAccusative: 'مستخدمًا واحدًا', few: 'مستخدمين', many: 'مستخدمًا', other: 'مستخدم' },
  viewer: { zero: 'لا يوجد مشاهدون', one: 'مشاهد واحد', two: 'مشاهدان', twoOblique: 'مشاهدين', oneAccusative: 'مشاهدًا واحدًا', few: 'مشاهدين', many: 'مشاهدًا', other: 'مشاهد' },
  character: { zero: 'لا أحرف', one: 'حرف واحد', two: 'حرفان', twoOblique: 'حرفين', oneAccusative: 'حرفًا واحدًا', few: 'أحرف', many: 'حرفًا', other: 'حرف' },
  image: { zero: 'لا توجد صور', one: 'صورة واحدة', two: 'صورتان', twoOblique: 'صورتين', few: 'صور', many: 'صورة', other: 'صورة' },
  day: { zero: 'لا أيام', one: 'يوم واحد', two: 'يومان', twoOblique: 'يومين', oneAccusative: 'يومًا واحدًا', few: 'أيام', many: 'يومًا', other: 'يوم' },
  hour: { zero: 'لا ساعات', one: 'ساعة واحدة', two: 'ساعتان', twoOblique: 'ساعتين', few: 'ساعات', many: 'ساعة', other: 'ساعة' },
  minute: { zero: 'لا دقائق', one: 'دقيقة واحدة', two: 'دقيقتان', twoOblique: 'دقيقتين', few: 'دقائق', many: 'دقيقة', other: 'دقيقة' },
  reply: { zero: 'لا توجد ردود', one: 'رد واحد', two: 'ردّان', twoOblique: 'ردّين', oneAccusative: 'ردًا واحدًا', few: 'ردود', many: 'ردًا', other: 'رد' },
  liveStream: { zero: 'لا توجد بثوث', one: 'بث مباشر واحد', two: 'بثان مباشران', twoOblique: 'بثين مباشرين', oneAccusative: 'بثًا مباشرًا واحدًا', few: 'بثوث مباشرة', many: 'بثًا مباشرًا', other: 'بث مباشر' },
  section: { zero: 'لا توجد أقسام', one: 'قسم واحد', two: 'قسمان', twoOblique: 'قسمين', oneAccusative: 'قسمًا واحدًا', few: 'أقسام', many: 'قسمًا', other: 'قسم' },
};

const EN: Record<CountNoun, { zero: string; one: string; other: string }> = {
  view: { zero: 'No views', one: 'view', other: 'views' },
  subscriber: { zero: 'No subscribers', one: 'subscriber', other: 'subscribers' },
  newSubscriber: { zero: 'No new subscribers', one: 'new subscriber', other: 'new subscribers' },
  video: { zero: 'No videos', one: 'video', other: 'videos' },
  title: { zero: 'No titles', one: 'title', other: 'titles' },
  description: { zero: 'No descriptions', one: 'description', other: 'descriptions' },
  like: { zero: 'No likes', one: 'like', other: 'likes' },
  comment: { zero: 'No comments', one: 'comment', other: 'comments' },
  message: { zero: 'No messages', one: 'message', other: 'messages' },
  audioTrack: { zero: 'No audio tracks', one: 'audio track', other: 'audio tracks' },
  user: { zero: 'No users', one: 'user', other: 'users' },
  viewer: { zero: 'No viewers', one: 'viewer', other: 'viewers' },
  character: { zero: 'No characters', one: 'character', other: 'characters' },
  image: { zero: 'No images', one: 'image', other: 'images' },
  day: { zero: 'No days', one: 'day', other: 'days' },
  hour: { zero: 'No hours', one: 'hour', other: 'hours' },
  minute: { zero: 'No minutes', one: 'minute', other: 'minutes' },
  reply: { zero: 'No replies', one: 'reply', other: 'replies' },
  section: { zero: 'No sections', one: 'section', other: 'sections' },
  liveStream: { zero: 'No live streams', one: 'live stream', other: 'live streams' },
};

/** True when a compact number carries a scale word («٤٨٫٢ ألف», «١٫٢ م»): any character that is not a digit, a separator or a direction mark. */
export function hasScaleWord(shown: string): boolean {
  return /[^\d٠-٩٫٬.,\s‏؜]/.test(shown);
}

export interface CountNounOptions {
  /** "1.2K" / «١٫٢ ألف» instead of the exact, grouped number */
  compact?: boolean;
  /** Between the number and the noun; a no-break space keeps them on one line. Default a space. */
  joiner?: string;
  /** Zero as a number with the noun («٠ ساعة», "0 hours") instead of the zero phrase. */
  zeroAsNumber?: boolean;
  /**
   * The Arabic case the count stands in; only one and two change with it. Nominative (default) as
   * a subject or alone («يومان»), genitive after a preposition or «آخر/خلال/حتى» («خلال يومين»),
   * accusative as an object («اكتب حرفًا واحدًا»، «اكتب حرفين»). 3+ read the same in every case.
   */
  grammaticalCase?: 'nominative' | 'genitive' | 'accusative';
}

/** A count with its noun in the locale's language and digits; see the module note. */
export function formatCountNoun(locale: FormatLocale, count: number | string | null | undefined, noun: CountNoun, options: CountNounOptions = {}): string {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const join = options.joiner ?? ' ';
  // Arabic numbers are never grouped (owner 2026-11-21: «١٢٣٤», not «١٬٢٣٤»); English keeps "1,234"
  const shown = options.compact ? formatCompact(locale, n) : String(locale).toLowerCase().startsWith('ar') ? formatNumber(locale, n, { useGrouping: false }) : formatInteger(locale, n);
  if (String(locale).toLowerCase().startsWith('ar')) {
    const forms = AR[noun];
    if (n === 0) return options.zeroAsNumber ? `${shown}${join}${forms.other}` : forms.zero;
    // 1,000+: the scale word (construct form for two) then the singular noun.
    if (options.compact && n >= 1000) return `${formatCompact(locale, n, 1, { beforeNoun: true })}${join}${forms.other}`;
    const category = pluralCategory(locale, n);
    const grammaticalCase = options.grammaticalCase ?? 'nominative';
    if (category === 'one') return grammaticalCase === 'accusative' ? forms.oneAccusative ?? forms.one : forms.one;
    if (category === 'two') return grammaticalCase === 'nominative' ? forms.two : forms.twoOblique;
    return `${shown}${join}${category === 'few' ? forms.few : category === 'many' ? forms.many : forms.other}`;
  }
  const forms = EN[noun];
  if (n === 0) return options.zeroAsNumber ? `${shown}${join}${forms.other}` : forms.zero;
  return n === 1 ? `${formatNumber(locale, 1)}${join}${forms.one}` : `${shown}${join}${forms.other}`;
}
