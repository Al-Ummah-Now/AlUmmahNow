/**
 * Words of the tag field (docs/features/25-tag-suggestions.md), used by every website form that
 * takes tags. English and Arabic; numbers through `fillTemplate`.
 */
import { fillTemplate, isArabicLocale, type FormatLocale } from './locale-format';
import { MAX_TAG_LENGTH, MAX_TAGS, type TagLanguage } from './tags';
import type { VideoTagSource } from './video-suggestions';

export interface TagFieldTranslations {
  label: string;
  placeholder: string;
  hint: string;
  /** Accessible names; {tag} is the tag */
  remove: string;
  add: string;
  dismiss: string;
  tooLong: string;
  tooMany: string;
  /** On the form's Save, when text in the box could not become a tag */
  notAdded: string;
  channelTags: string;
  islamicTerms: string;
  otherLanguage: string;
  /** Tags of the chosen videos, to pick the ones to remove */
  choices: string;
  choose: string;
  addAll: string;
  languages: Record<TagLanguage, string>;
  fromVideo: string;
  /** The same on a live stream's form */
  fromStream: string;
  /** Quietly, while more is being looked for */
  looking: string;
  /** Opens the other groups and lines of suggestions */
  showMore: string;
  /** In the suggestions' place while there are none */
  later: string;
  /** Where in the video a tag was found */
  sources: Record<VideoTagSource, string>;
}

const en: TagFieldTranslations = {
  label: 'Tags',
  placeholder: 'Add a tag',
  hint: 'Press Enter or type a comma after each tag. You can paste a whole list, with or without hashtags.',
  remove: 'Remove tag {tag}',
  add: 'Add tag {tag}',
  dismiss: 'Dismiss {tag}',
  tooLong: 'This is too long for a tag: {max, plural, one {# character} other {# characters}} at most. Shorten it to add it.',
  tooMany: 'You can add {max, plural, one {# tag} other {# tags}} at most. Remove one to add another.',
  notAdded: 'Some of the text under Tags could not be added. Correct it or clear it, then save again.',
  channelTags: 'Your channel’s tags',
  islamicTerms: 'Islamic terms',
  otherLanguage: 'In the other language',
  choices: 'On these videos',
  choose: 'Choose tag {tag}',
  addAll: 'Add all',
  languages: { ar: 'Arabic', en: 'English' },
  fromVideo: 'From this video',
  fromStream: 'From the title and description',
  looking: 'Looking for more…',
  showMore: 'Show more',
  later: 'Suggestions appear here as you type.',
  sources: { title: 'From the title', description: 'From the description', transcript: 'From the transcript', translation: 'From the translation' },
};

const ar: TagFieldTranslations = {
  label: 'الوسوم',
  placeholder: 'أضف وسمًا',
  hint: 'اضغط «إدخال» أو اكتب فاصلة بعد كل وسم. يمكنك لصق قائمة كاملة، بعلامة # أو بدونها.',
  remove: 'إزالة الوسم {tag}',
  add: 'إضافة الوسم {tag}',
  dismiss: 'تجاهل {tag}',
  tooLong: 'هذا أطول من أن يكون وسمًا: {max, plural, one {حرف واحد} two {حرفان} few {# أحرف} many {# حرفًا} other {# حرف}} على الأكثر. اختصره لإضافته.',
  tooMany: 'يمكنك إضافة {max, plural, one {وسم واحد} two {وسمين} few {# وسوم} many {# وسمًا} other {# وسم}} على الأكثر. أزل وسمًا لتضيف غيره.',
  notAdded: 'تعذّرت إضافة بعض ما في حقل الوسوم. صحّحه أو امسحه ثم احفظ مرة أخرى.',
  channelTags: 'وسوم قناتك',
  islamicTerms: 'مصطلحات إسلامية',
  otherLanguage: 'باللغة الأخرى',
  choices: 'على هذه المرئيات',
  choose: 'اختيار الوسم {tag}',
  addAll: 'إضافة الكل',
  languages: { ar: 'العربية', en: 'الإنجليزية' },
  fromVideo: 'من هذا المرئي',
  fromStream: 'من العنوان والوصف',
  looking: 'جارٍ البحث عن المزيد…',
  showMore: 'عرض المزيد',
  later: 'تظهر الاقتراحات هنا أثناء الكتابة.',
  sources: { title: 'من العنوان', description: 'من الوصف', transcript: 'من النص المفرّغ', translation: 'من الترجمة' },
};

export function tagFieldTranslations(locale: FormatLocale): TagFieldTranslations {
  return isArabicLocale(locale) ? ar : en;
}

export function tagProblemText(locale: FormatLocale, problem: 'too_long' | 'too_many'): string {
  const t = tagFieldTranslations(locale);
  return problem === 'too_long' ? fillTemplate(locale, t.tooLong, { max: MAX_TAG_LENGTH }) : fillTemplate(locale, t.tooMany, { max: MAX_TAGS });
}
