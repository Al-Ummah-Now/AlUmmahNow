export function captionTitleText(locale: string) {
  return locale === 'ar' ? {
    ready: 'عنوان مقترح جاهز',
    waiting: 'يمكن اقتراح عنوان بعد تجهيز الترجمات النصية.',
    suggest: 'اقتراح عنوان من الترجمات النصية',
    loading: 'جارٍ اقتراح عنوان…',
    accept: 'قبول العنوان',
    failure: 'تعذّر حفظ العنوان. أعد المحاولة.',
    failed: 'تعذّر اقتراح عنوان. أعد المحاولة.',
    noSpeech: 'لا تتضمن الترجمات النصية كلامًا كافيًا لاقتراح عنوان.',
    limit: 'بلغت الحد اليومي لاقتراح العناوين.',
    changed: 'تغيّر عنوان المرئي. حدّث الصفحة لرؤية العنوان الحالي.',
    ar: 'العنوان بالعربية',
    en: 'العنوان بالإنجليزية',
  } : {
    ready: 'Suggested title ready',
    waiting: 'You can get a title suggestion after captions are ready.',
    suggest: 'Suggest a title from the captions',
    loading: 'Suggesting a title…',
    accept: 'Accept title',
    failure: 'Could not save the title. Try again.',
    failed: 'Could not suggest a title. Try again.',
    noSpeech: 'The captions do not contain enough speech to suggest a title.',
    limit: 'You’ve reached the daily limit for title suggestions.',
    changed: 'The video title changed. Refresh to see the current title.',
    ar: 'Arabic title',
    en: 'English title',
  };
}
