import { apiErrorMessage } from '@al-ummah/shared-types';

export function captionTitleText(locale: string) {
  return locale === 'ar' ? {
    ready: 'عنوان مقترح جاهز',
    waiting: 'يمكن اقتراح عنوان بعد تجهيز الترجمات النصية.',
    suggest: 'اقتراح عنوان من الترجمات النصية',
    loading: 'جارٍ اقتراح عنوان…',
    accept: 'قبول العنوان',
    dismiss: 'تجاهل الاقتراح',
    dismissFailed: 'تعذّر تجاهل الاقتراح. أعد المحاولة.',
    suggested: 'العنوان المقترح',
    failure: 'تعذّر حفظ العنوان. أعد المحاولة.',
    failed: 'تعذّر اقتراح عنوان. أعد المحاولة.',
    limit: 'بلغت الحد اليومي لاقتراح العناوين.',
    budget: 'نفدت ميزانية اقتراح العناوين اليوم. يمكنك إدخال عنوان يدويًا.',
    paused: 'اقتراح العناوين متوقف حاليًا. يمكنك إدخال عنوان يدويًا.',
    changed: 'تغيّر عنوان المرئي. حدّث الصفحة لرؤية العنوان الحالي.',
    ar: 'العنوان بالعربية',
    en: 'العنوان بالإنجليزية',
  } : {
    ready: 'Suggested title ready',
    waiting: 'You can get a title suggestion after captions are ready.',
    suggest: 'Suggest a title from the captions',
    loading: 'Suggesting a title…',
    accept: 'Accept title',
    dismiss: 'Dismiss suggestion',
    dismissFailed: 'Could not dismiss the suggestion. Try again.',
    suggested: 'Suggested title',
    failure: 'Could not save the title. Try again.',
    failed: 'Could not suggest a title. Try again.',
    limit: 'You’ve reached the daily limit for title suggestions.',
    budget: 'Today’s title suggestion budget has been used. You can enter a title manually.',
    paused: 'Title suggestions are currently paused. You can enter a title manually.',
    changed: 'The video title changed. Refresh to see the current title.',
    ar: 'Arabic title',
    en: 'English title',
  };
}

export function captionTitleErrorText(locale: string, error: string, status: number): string {
  const copy = captionTitleText(locale);
  const language = locale === 'ar' ? 'ar' : 'en';
  switch (error) {
    case 'captions_unavailable':
    case 'captions_no_speech':
    case 'title_suggestion_unusable':
    case 'invalid_excerpt':
      return apiErrorMessage(error, status, language);
    case 'title_changed': return copy.changed;
    case 'budget_spent': return copy.budget;
    case 'translation_paused':
    case 'feature_off': return copy.paused;
    case 'daily_limit': return copy.limit;
    default:
      return status >= 400 && status < 500 && status !== 408
        ? apiErrorMessage(error, status, language)
        : copy.failed;
  }
}
