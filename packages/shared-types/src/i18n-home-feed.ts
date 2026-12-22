/**
 * The home page's category chips and the "Not interested" feedback (Epic 29.11, #372), en/ar.
 *
 * Tone (wiki "Copy Tone Guide"): Arabic says «مرئي / مرئيات», never «فيديو», with the Arabic comma «،» and no
 * Latin letters or ASCII digits outside placeholders.
 */
export interface HomeFeedTranslations {
  /** Accessible name of the chips row */
  chipsLabel: string;
  /** The first chip: every category */
  all: string;
  /** A category with nothing to show; {category} */
  emptyTitle: string;
  emptyBody: string;
  emptyAction: string;
  /** Video card menu item */
  notInterested: string;
  /** Toast after it, with Undo */
  hidden: string;
  hideFailed: string;
  undo: string;
  undoing: string;
  undoFailed: string;
  dismiss: string;
  /** Settings card and page */
  settingsTitle: string;
  settingsDescription: string;
  settingsEmpty: string;
  settingsLoadFailed: string;
  signedOutNote: string;
  /** Takes a video off the list */
  showAgain: string;
  /** Accessible name of that button; {title} */
  showAgainLabel: string;
  /** Toast after it */
  shownAgain: string;
  /** A video that is no longer public */
  unavailable: string;
}

export const HOME_FEED_EN: HomeFeedTranslations = {
  chipsLabel: 'Categories',
  all: 'All',
  emptyTitle: 'No videos to show in {category}',
  emptyBody: 'New videos in this category will appear here.',
  emptyAction: 'Show all videos',
  notInterested: 'Not interested',
  hidden: 'We won’t suggest this video to you again',
  hideFailed: 'Couldn’t save your choice. Try again.',
  undo: 'Undo',
  undoing: 'Undoing…',
  undoFailed: 'Couldn’t undo. Try again.',
  dismiss: 'Dismiss',
  settingsTitle: 'Not interested',
  settingsDescription: 'Videos you asked not to be suggested. You can still find them in search and on their channels.',
  settingsEmpty: 'You haven’t marked any videos as “Not interested”.',
  settingsLoadFailed: 'Couldn’t load your list.',
  signedOutNote: 'This list is saved on this device. Sign in to keep it on all your devices.',
  showAgain: 'Suggest again',
  showAgainLabel: 'Suggest {title} again',
  shownAgain: 'This video can be suggested to you again',
  unavailable: 'Unavailable video',
};

export const HOME_FEED_AR: HomeFeedTranslations = {
  chipsLabel: 'التصنيفات',
  all: 'الكل',
  emptyTitle: 'لا توجد مرئيات لعرضها في «{category}»',
  emptyBody: 'ستظهر هنا المرئيات الجديدة في هذا التصنيف.',
  emptyAction: 'عرض كل المرئيات',
  notInterested: 'لا يهمني',
  hidden: 'لن نقترح عليك هذا المرئي مرة أخرى',
  hideFailed: 'تعذّر حفظ اختيارك، حاول مرة أخرى.',
  undo: 'تراجع',
  undoing: 'جارٍ التراجع…',
  undoFailed: 'تعذّر التراجع، حاول مرة أخرى.',
  dismiss: 'إغلاق',
  settingsTitle: 'مرئيات لا تهمني',
  settingsDescription: 'مرئيات طلبت ألا تُقترح عليك، ويمكنك العثور عليها في البحث وفي قنواتها.',
  settingsEmpty: 'لم تختر «لا يهمني» لأي مرئي بعد.',
  settingsLoadFailed: 'تعذّر تحميل قائمتك.',
  signedOutNote: 'هذه القائمة محفوظة على هذا الجهاز، سجّل الدخول لتبقى على جميع أجهزتك.',
  showAgain: 'اقتراحه مجددًا',
  showAgainLabel: 'اقتراح {title} مجددًا',
  shownAgain: 'يمكن أن نقترح عليك هذا المرئي مجددًا',
  unavailable: 'مرئي غير متاح',
};

export function homeFeedTranslations(lang: string | null | undefined): HomeFeedTranslations {
  return lang === 'ar' ? HOME_FEED_AR : HOME_FEED_EN;
}
