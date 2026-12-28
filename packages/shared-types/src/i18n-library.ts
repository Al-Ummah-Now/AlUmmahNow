/**
 * Translation shapes for the Library (Story 29.6) and notification center
 * (Story 29.10), with their en/ar values (shared by the web static fallback and
 * the api-videos translation seed).
 */

import type { WarningReason } from './moderation';

export interface LibraryTranslations {
  title: string;
  description: string;
  signInPrompt: string;
  signInPromptWatchLater: string;
  signInPromptLiked: string;
  signInPromptSavedPosts: string;
  signIn: string;
  history: string;
  watchLater: string;
  likedVideos: string;
  playlists: string;
  savedPosts: string;
  seeAll: string;
  emptyHistory: string;
  /** Home shelf of started, unfinished videos (#242) */
  continueWatching: string;
  /** Heading of the home page's library row (Continue watching, Watch later, Liked videos) */
  homeRow: string;
  /** Accessible name of a library card's Play all link: "Play all in {list}" */
  playAllIn: string;
  /** A wide library card's list of the videos after its cover's one */
  upNext: string;
  /** Accessible label of a tile's watched-progress bar */
  watchedPercent: string;
  emptyWatchLater: string;
  emptyLiked: string;
  emptyPlaylists: string;
  emptySavedPosts: string;
  videosCount: string;
  loadMore: string;
  loadError: string;
  retry: string;
  saveToWatchLater: string;
  removeFromWatchLater: string;
  savedToWatchLater: string;
  removedFromWatchLater: string;
  watchLaterFull: string;
  actionFailed: string;
  moreActions: string;
  /** Share buttons (card menu, playlist, channel): copy the short link (wiki AUN-SHORT-LINKS) */
  copyLink: string;
  linkCopied: string;
  share: string;
  copyFailed: string;
  moveUp: string;
  moveDown: string;
  remove: string;
  savePost: string;
  unsavePost: string;
  postSaved: string;
  likedOn: string;
  /** Manage link of the personal playlists (no channel) */
  managePlaylists: string;
}

/** CLDR plural forms (Intl.PluralRules): English uses one/other, Arabic all six. */
export interface PluralTexts {
  zero?: string;
  one?: string;
  two?: string;
  few?: string;
  many?: string;
  other: string;
}

export interface NotificationToastTranslations {
  /** Label of the toast region (a landmark screen readers can jump to) */
  region: string;
  dismiss: string;
  view: string;
  viewAll: string;
  /** "+3 more" collapse; links to the notifications page */
  more: PluralTexts;
  /** One toast for several notifications of the same kind that arrived together */
  grouped: {
    uploadReady: PluralTexts;
    uploadFailed: PluralTexts;
    newComment: PluralTexts;
    postCommentHeld: PluralTexts;
    videoCommentHeld: PluralTexts;
    commentEditHeld: PluralTexts;
    newSubscriber: PluralTexts;
    newVideo: PluralTexts;
    liveStarted: PluralTexts;
    newPost: PluralTexts;
    commentReply: PluralTexts;
    other: PluralTexts;
  };
}

export interface NotificationCenterTranslations {
  title: string;
  bellLabel: string;
  bellLabelUnread: string;
  /** Bell name when the badge shows notifications new since the menu was last opened. */
  bellLabelNew: string;
  latest: string;
  markAllRead: string;
  markRead: string;
  markUnread: string;
  delete: string;
  seeAll: string;
  settings: string;
  empty: string;
  emptyUnread: string;
  all: string;
  unread: string;
  loadMore: string;
  loadError: string;
  unreadDot: string;
  signInPrompt: string;
  settingsTitle: string;
  settingsDescription: string;
  settingsSaved: string;
  settingsError: string;
  categories: {
    new_videos: string;
    live: string;
    posts: string;
    replies: string;
    comments: string;
    subscribers: string;
    uploads: string;
    collaborations: string;
  };
  categoryDescriptions: {
    new_videos: string;
    live: string;
    posts: string;
    replies: string;
    comments: string;
    subscribers: string;
    uploads: string;
    collaborations: string;
  };
  channelBell: {
    label: string;
    all: string;
    allDescription: string;
    highlights: string;
    highlightsDescription: string;
    none: string;
    noneDescription: string;
    saved: string;
    error: string;
  };
  /**
   * Account warning from the moderators (notification key accountWarning).
   * `{reason}` is filled from `reasons`, `{count}` is the account's warning count.
   */
  accountWarning: {
    title: string;
    message: string;
    reasons: Record<WarningReason, string>;
  };
  /** Settings: email about the account (warnings and other account notices). */
  emailSettings: {
    title: string;
    description: string;
    account: string;
    accountDescription: string;
    language: string;
    languageDescription: string;
    languages: { en: string; ar: string };
    alwaysInApp: string;
  };
  /** Settings: Web Push on this browser (#1287). */
  browserSettings: {
    title: string;
    description: string;
    toggle: string;
    toggleDescription: string;
    denied: string;
    unsupported: string;
    iosHint: string;
    enableError: string;
    disableError: string;
  };
  /** Settings: daily quiet hours & prayer-time quiet windows (Epic 22, E22-D6). */
  quietHours: {
    title: string;
    description: string;
    dailyToggle: string;
    dailyDescription: string;
    startTime: string;
    endTime: string;
    timezone: string;
    timezoneDescription: string;
    prayerToggle: string;
    prayerDescription: string;
    alwaysAccountNote: string;
  };
  justNow: string;
  /** Relative times are CLDR plural tables (Arabic needs all six forms); `{count}` is the localized number. */
  minutesAgo: PluralTexts;
  hoursAgo: PluralTexts;
  daysAgo: PluralTexts;
  /** Real-time toasts (bottom corner). Grouped texts are CLDR plural tables; `{count}` is the localized number. */
  toasts: NotificationToastTranslations;
}

export const LIBRARY_EN: LibraryTranslations = {
  title: 'You',
  description: 'Your history, saved videos, likes, playlists and saved posts',
  signInPrompt: 'Sign in to see your history, playlists and saved videos.',
  signInPromptWatchLater: 'Sign in to see the videos you saved for later.',
  signInPromptLiked: 'Sign in to see the videos you’ve liked.',
  signInPromptSavedPosts: 'Sign in to see the posts you’ve saved.',
  signIn: 'Sign in',
  history: 'History',
  watchLater: 'Watch later',
  likedVideos: 'Liked videos',
  playlists: 'Playlists',
  savedPosts: 'Saved posts',
  seeAll: 'See all',
  emptyHistory: 'Videos you watch will appear here',
  continueWatching: 'Continue watching',
  homeRow: 'Your library',
  playAllIn: 'Play all in {list}',
  upNext: 'Up next',
  watchedPercent: '{percent}% watched',
  emptyWatchLater: 'Save videos to watch later and they will appear here',
  emptyLiked: 'Videos you like will appear here',
  emptyPlaylists: 'Playlists you create will appear here',
  emptySavedPosts: 'Community posts you save will appear here',
  videosCount: '{count} videos',
  loadMore: 'Load more',
  loadError: 'Could not load this section',
  retry: 'Try again',
  saveToWatchLater: 'Save to Watch later',
  removeFromWatchLater: 'Remove from Watch later',
  savedToWatchLater: 'Saved to Watch later',
  removedFromWatchLater: 'Removed from Watch later',
  watchLaterFull: 'Watch later is full. Remove some videos first.',
  actionFailed: 'Something went wrong. Please try again.',
  moreActions: 'More actions for {title}',
  copyLink: 'Copy link',
  linkCopied: 'Link copied',
  share: 'Share',
  copyFailed: 'Could not copy the link',
  moveUp: 'Move up',
  moveDown: 'Move down',
  remove: 'Remove',
  savePost: 'Save post',
  unsavePost: 'Remove from saved posts',
  postSaved: 'Saved',
  likedOn: 'Liked {date}',
  managePlaylists: 'Manage playlists',
};

export const LIBRARY_AR: LibraryTranslations = {
  title: 'أنت',
  description: 'سجل المشاهدة والمرئيات المحفوظة والإعجابات وقوائم التشغيل والمنشورات المحفوظة',
  signInPrompt: 'سجّل الدخول لعرض سجلّك وقوائم التشغيل والمرئيات المحفوظة.',
  signInPromptWatchLater: 'سجّل الدخول لعرض المرئيات التي حفظتها لمشاهدتها لاحقًا.',
  signInPromptLiked: 'سجّل الدخول لعرض المرئيات التي أعجبتك.',
  signInPromptSavedPosts: 'سجّل الدخول لعرض المنشورات التي حفظتها.',
  signIn: 'تسجيل الدخول',
  history: 'سجل المشاهدة',
  watchLater: 'المشاهدة لاحقًا',
  likedVideos: 'المرئيات التي أعجبتك',
  playlists: 'قوائم التشغيل',
  savedPosts: 'المنشورات المحفوظة',
  seeAll: 'عرض الكل',
  emptyHistory: 'ستظهر هنا المرئيات التي تشاهدها',
  continueWatching: 'متابعة المشاهدة',
  homeRow: 'مكتبتك',
  playAllIn: 'تشغيل الكل في {list}',
  upNext: 'التالي',
  watchedPercent: 'تمت مشاهدة {percent}٪',
  emptyWatchLater: 'احفظ المرئيات لمشاهدتها لاحقًا وستظهر هنا',
  emptyLiked: 'ستظهر هنا المرئيات التي تعجبك',
  emptyPlaylists: 'ستظهر هنا قوائم التشغيل التي تنشئها',
  emptySavedPosts: 'ستظهر هنا منشورات المجتمع التي تحفظها',
  videosCount: '{count, plural, one {مرئي واحد} two {مرئيان} few {# مرئيات} many {# مرئيًا} other {# مرئي}}',
  loadMore: 'تحميل المزيد',
  loadError: 'تعذّر تحميل هذا القسم',
  retry: 'إعادة المحاولة',
  saveToWatchLater: 'حفظ للمشاهدة لاحقًا',
  removeFromWatchLater: 'إزالة من المشاهدة لاحقًا',
  savedToWatchLater: 'تم الحفظ للمشاهدة لاحقًا',
  removedFromWatchLater: 'تمت الإزالة من المشاهدة لاحقًا',
  watchLaterFull: 'قائمة المشاهدة لاحقًا ممتلئة. أزل بعض المرئيات أولًا.',
  actionFailed: 'حدث خطأ ما. يُرجى المحاولة مرة أخرى.',
  moreActions: 'مزيد من الإجراءات لـ {title}',
  copyLink: 'نسخ الرابط',
  linkCopied: 'تم نسخ الرابط',
  share: 'مشاركة',
  copyFailed: 'تعذّر نسخ الرابط',
  moveUp: 'نقل لأعلى',
  moveDown: 'نقل لأسفل',
  remove: 'إزالة',
  savePost: 'حفظ المنشور',
  unsavePost: 'إزالة من المنشورات المحفوظة',
  postSaved: 'محفوظ',
  likedOn: 'أعجبك في {date}',
  managePlaylists: 'إدارة قوائم التشغيل',
};

export const NOTIFICATION_CENTER_EN: NotificationCenterTranslations = {
  title: 'Notifications',
  bellLabel: 'Notifications',
  bellLabelUnread: 'Notifications, {count} unread',
  bellLabelNew: 'Notifications, {count} new',
  latest: 'Latest notifications',
  markAllRead: 'Mark all as read',
  markRead: 'Mark as read',
  markUnread: 'Mark as unread',
  delete: 'Delete notification',
  seeAll: 'See all notifications',
  settings: 'Notification settings',
  empty: "You’re all caught up",
  emptyUnread: 'No unread notifications',
  all: 'All',
  unread: 'Unread',
  loadMore: 'Load more',
  loadError: 'Could not load notifications',
  unreadDot: 'Unread',
  signInPrompt: 'Sign in to see your notifications',
  settingsTitle: 'Notifications',
  settingsDescription: 'Choose what you want to be notified about',
  settingsSaved: 'Notification settings saved',
  settingsError: 'Could not save notification settings',
  categories: {
    new_videos: 'New videos',
    live: 'Live streams',
    posts: 'Posts',
    replies: 'Replies',
    comments: 'Comments on my videos',
    subscribers: 'New subscribers',
    uploads: 'Upload processing',
    collaborations: 'Collaborations',
  },
  categoryDescriptions: {
    new_videos: 'New uploads from channels you subscribe to (per-channel bell applies)',
    live: 'When a channel you subscribe to goes live',
    posts: 'New posts from channels you subscribe to (per-channel bell applies)',
    replies: 'Replies to your comments',
    comments: 'Comments on videos you uploaded',
    subscribers: 'Someone subscribes to your channel',
    uploads: 'Your video finished processing or failed',
    collaborations: 'Invitations to collaborate on videos, their answers, and changes to videos your channel collaborates on',
  },
  channelBell: {
    label: 'Notification settings for this channel',
    all: 'All',
    allDescription: 'Every upload, live stream and post',
    highlights: 'Highlights',
    highlightsDescription: 'Long videos, live streams and posts, no Lamahat',
    none: 'None',
    noneDescription: 'No notifications from this channel',
    saved: 'Channel notifications updated',
    error: 'Could not update channel notifications',
  },
  accountWarning: {
    title: 'Your account received a warning',
    message: 'Reason: {reason}. Warnings on your account: {count}. Please read the community guidelines to keep your account in good standing.',
    reasons: {
      inappropriate: 'inappropriate content',
      spam: 'spam or misleading content',
      harassment: 'harassment or bullying',
      copyright: 'copyright infringement',
      misinformation: 'false or misleading information',
      other: 'breaking the community guidelines',
    },
  },
  emailSettings: {
    title: 'Email',
    description: 'Emails about your account',
    account: 'Email me about my account',
    accountDescription: 'Warnings and other notices about your account. They always arrive here in your notifications too.',
    language: 'Email language',
    languageDescription: 'The language of emails we send you',
    languages: { en: 'English', ar: 'العربية' },
    alwaysInApp: 'Account notices always appear in your notifications.',
  },
  browserSettings: {
    title: 'Browser notifications',
    description: 'Get notifications on this device, even when {brand} isn’t open.',
    toggle: 'Notifications in this browser',
    toggleDescription: 'Follows the categories you turned on above.',
    denied: 'Notifications are blocked for this site. Allow them in your browser’s site settings, then turn them on here.',
    unsupported: 'This browser can’t receive notifications.',
    iosHint: 'On iPhone and iPad, add {brand} to your Home Screen, then open it from there to turn notifications on.',
    enableError: 'Couldn’t turn on browser notifications. Try again.',
    disableError: 'Couldn’t turn off browser notifications. Try again.',
  },
  quietHours: {
    title: 'Quiet hours',
    description: 'Pause push notifications overnight or during prayer times; optional notifications wait quietly in your inbox.',
    dailyToggle: 'Daily quiet window',
    dailyDescription: 'Hold optional push alerts between your start and end times each day',
    startTime: 'From',
    endTime: 'Until',
    timezone: 'Time zone',
    timezoneDescription: 'Quiet hours follow local time in this zone',
    prayerToggle: 'Quiet during prayer times',
    prayerDescription: 'Pause optional push alerts during the five daily prayers calculated on this device without sharing your location',
    alwaysAccountNote: 'Account and security notices always come through, with no summary push afterwards.',
  },
  justNow: 'Just now',
  minutesAgo: { other: '{count} min ago' },
  hoursAgo: { other: '{count} h ago' },
  daysAgo: { other: '{count} d ago' },
  toasts: {
    region: 'Notifications',
    dismiss: 'Dismiss notification',
    view: 'View',
    viewAll: 'View all',
    more: { other: '+{count} more' },
    grouped: {
      uploadReady: { one: '{count} video finished processing', other: '{count} videos finished processing' },
      uploadFailed: { one: '{count} video could not be processed', other: '{count} videos could not be processed' },
      newComment: { one: '{count} new comment on your videos', other: '{count} new comments on your videos' },
      postCommentHeld: { one: '{count} comment on your posts is waiting for approval', other: '{count} comments on your posts are waiting for approval' },
      videoCommentHeld: { one: '{count} comment on your videos is waiting for approval', other: '{count} comments on your videos are waiting for approval' },
      commentEditHeld: { one: '{count} changed comment is waiting for approval', other: '{count} changed comments are waiting for approval' },
      newSubscriber: { one: '{count} new subscriber', other: '{count} new subscribers' },
      newVideo: { one: '{count} new video from your subscriptions', other: '{count} new videos from your subscriptions' },
      liveStarted: { one: '{count} channel went live', other: '{count} channels went live' },
      newPost: { one: '{count} new post from your subscriptions', other: '{count} new posts from your subscriptions' },
      commentReply: { one: '{count} new reply to your comments', other: '{count} new replies to your comments' },
      other: { one: '{count} new notification', other: '{count} new notifications' },
    },
  },
};

export const NOTIFICATION_CENTER_AR: NotificationCenterTranslations = {
  title: 'الإشعارات',
  bellLabel: 'الإشعارات',
  bellLabelUnread: 'الإشعارات، {count} غير مقروءة',
  bellLabelNew: 'الإشعارات، {count} جديدة',
  latest: 'أحدث الإشعارات',
  markAllRead: 'تحديد الكل كمقروء',
  markRead: 'تحديد كمقروء',
  markUnread: 'تحديد كغير مقروء',
  delete: 'حذف الإشعار',
  seeAll: 'عرض كل الإشعارات',
  settings: 'إعدادات الإشعارات',
  empty: 'لا توجد إشعارات جديدة',
  emptyUnread: 'لا توجد إشعارات غير مقروءة',
  all: 'الكل',
  unread: 'غير المقروءة',
  loadMore: 'تحميل المزيد',
  loadError: 'تعذّر تحميل الإشعارات',
  unreadDot: 'غير مقروء',
  signInPrompt: 'سجّل الدخول لعرض إشعاراتك',
  settingsTitle: 'الإشعارات',
  settingsDescription: 'اختر ما تريد أن تُشعَر به',
  settingsSaved: 'تم حفظ إعدادات الإشعارات',
  settingsError: 'تعذّر حفظ إعدادات الإشعارات',
  categories: {
    new_videos: 'مرئيات جديدة',
    live: 'البث المباشر',
    posts: 'المنشورات',
    replies: 'الردود',
    comments: 'التعليقات على مرئياتي',
    subscribers: 'مشتركون جدد',
    uploads: 'معالجة الرفع',
    collaborations: 'التعاون بين القنوات',
  },
  categoryDescriptions: {
    new_videos: 'المرئيات الجديدة من القنوات التي تشترك فيها (حسب جرس كل قناة)',
    live: 'عندما تبدأ قناة تشترك فيها بثًا مباشرًا',
    posts: 'المنشورات الجديدة من القنوات التي تشترك فيها (حسب جرس كل قناة)',
    replies: 'الردود على تعليقاتك',
    comments: 'التعليقات على المرئيات التي رفعتها',
    subscribers: 'عندما يشترك أحد في قناتك',
    uploads: 'اكتملت معالجة مرئيك أو فشلت',
    collaborations: 'دعوات التعاون على المرئيات والردود عليها، وما يتغيّر في مرئيات تتعاون عليها قناتك',
  },
  channelBell: {
    label: 'إعدادات إشعارات هذه القناة',
    all: 'الكل',
    allDescription: 'كل مرئي جديد وكل بث مباشر وكل منشور',
    highlights: 'الأبرز',
    highlightsDescription: 'المرئيات الطويلة والبث المباشر والمنشورات دون اللمحات',
    none: 'بدون',
    noneDescription: 'لا إشعارات من هذه القناة',
    saved: 'تم تحديث إشعارات القناة',
    error: 'تعذّر تحديث إشعارات القناة',
  },
  accountWarning: {
    title: 'تلقّى حسابك تحذيرًا',
    message: 'السبب: {reason}. عدد التحذيرات على حسابك: {count}. يُرجى قراءة إرشادات المجتمع للحفاظ على حسابك في وضع جيد.',
    reasons: {
      inappropriate: 'محتوى غير لائق',
      spam: 'محتوى مزعج أو مضلِّل',
      harassment: 'التحرش أو التنمر',
      copyright: 'انتهاك حقوق النشر',
      misinformation: 'معلومات خاطئة أو مضلِّلة',
      other: 'مخالفة إرشادات المجتمع',
    },
  },
  emailSettings: {
    title: 'البريد الإلكتروني',
    description: 'رسائل البريد الإلكتروني المتعلقة بحسابك',
    account: 'راسلني بالبريد بشأن حسابي',
    accountDescription: 'التحذيرات والإشعارات الأخرى المتعلقة بحسابك. تصلك دائمًا هنا في إشعاراتك أيضًا.',
    language: 'لغة البريد الإلكتروني',
    languageDescription: 'لغة الرسائل التي نرسلها إليك',
    languages: { en: 'English', ar: 'العربية' },
    alwaysInApp: 'تظهر إشعارات الحساب دائمًا في إشعاراتك.',
  },
  browserSettings: {
    title: 'إشعارات المتصفح',
    description: 'تصلك الإشعارات على هذا الجهاز حتى حين لا يكون {brand} مفتوحًا.',
    toggle: 'الإشعارات في هذا المتصفح',
    toggleDescription: 'تتبع الفئات التي فعّلتها أعلاه.',
    denied: 'الإشعارات محظورة لهذا الموقع. اسمح بها من إعدادات الموقع في متصفحك، ثم فعّلها هنا.',
    unsupported: 'لا يستطيع هذا المتصفح استقبال الإشعارات.',
    iosHint: 'على iPhone وiPad، أضف {brand} إلى الشاشة الرئيسية، ثم افتحه منها لتفعيل الإشعارات.',
    enableError: 'تعذّر تفعيل إشعارات المتصفح. حاول مرة أخرى.',
    disableError: 'تعذّر إيقاف إشعارات المتصفح. حاول مرة أخرى.',
  },
  quietHours: {
    title: 'ساعات الهدوء',
    description: 'أوقف التنبيهات الفورية مؤقتًا خلال الليل أو مواقيت الصلاة؛ تنتظرك الإشعارات الاختيارية بهدوء في صندوقك.',
    dailyToggle: 'فترة هدوء يومية',
    dailyDescription: 'إيقاف التنبيهات الاختيارية بين وقت البدء ووقت الانتهاء كل يوم',
    startTime: 'من',
    endTime: 'إلى',
    timezone: 'المنطقة الزمنية',
    timezoneDescription: 'تُطبَّق ساعات الهدوء وفق التوقيت المحلي لهذه المنطقة',
    prayerToggle: 'هدوء أثناء مواقيت الصلاة',
    prayerDescription: 'إيقاف التنبيهات الاختيارية خلال مواقيت الصلوات الخمس المحسوبة محليًا على جهازك دون مشاركة موقعك',
    alwaysAccountNote: 'تصلك إشعارات الحساب والأمان دائمًا، ولا يُرسَل ملخّص بعد انتهاء ساعات الهدوء.',
  },
  justNow: 'الآن',
  minutesAgo: { one: 'منذ دقيقة', two: 'منذ دقيقتين', few: 'منذ {count} دقائق', many: 'منذ {count} دقيقة', other: 'منذ {count} دقيقة' },
  hoursAgo: { one: 'منذ ساعة', two: 'منذ ساعتين', few: 'منذ {count} ساعات', many: 'منذ {count} ساعة', other: 'منذ {count} ساعة' },
  daysAgo: { one: 'منذ يوم', two: 'منذ يومين', few: 'منذ {count} أيام', many: 'منذ {count} يومًا', other: 'منذ {count} يوم' },
  toasts: {
    region: 'الإشعارات',
    dismiss: 'إغلاق الإشعار',
    view: 'عرض',
    viewAll: 'عرض الكل',
    more: { one: '+ إشعار آخر', two: '+ إشعاران آخران', few: '+{count} إشعارات أخرى', many: '+{count} إشعارًا آخر', other: '+{count} إشعار آخر' },
    grouped: {
      uploadReady: {
        one: 'اكتملت معالجة مرئي واحد',
        two: 'اكتملت معالجة مرئيين',
        few: 'اكتملت معالجة {count} مرئيات',
        many: 'اكتملت معالجة {count} مرئيًا',
        other: 'اكتملت معالجة {count} مرئي',
      },
      uploadFailed: {
        one: 'تعذرت معالجة مرئي واحد',
        two: 'تعذرت معالجة مرئيين',
        few: 'تعذرت معالجة {count} مرئيات',
        many: 'تعذرت معالجة {count} مرئيًا',
        other: 'تعذرت معالجة {count} مرئي',
      },
      postCommentHeld: {
        one: 'تعليق على منشوراتك بانتظار موافقتك',
        two: 'تعليقان على منشوراتك بانتظار موافقتك',
        few: '{count} تعليقات على منشوراتك بانتظار موافقتك',
        many: '{count} تعليقًا على منشوراتك بانتظار موافقتك',
        other: '{count} تعليق على منشوراتك بانتظار موافقتك',
      },
      videoCommentHeld: {
        one: 'تعليق على مرئياتك بانتظار موافقتك',
        two: 'تعليقان على مرئياتك بانتظار موافقتك',
        few: '{count} تعليقات على مرئياتك بانتظار موافقتك',
        many: '{count} تعليقًا على مرئياتك بانتظار موافقتك',
        other: '{count} تعليق على مرئياتك بانتظار موافقتك',
      },
      commentEditHeld: {
        one: 'تعليق معدّل بانتظار موافقتك',
        two: 'تعليقان معدّلان بانتظار موافقتك',
        few: '{count} تعليقات معدّلة بانتظار موافقتك',
        many: '{count} تعليقًا معدّلًا بانتظار موافقتك',
        other: '{count} تعليق معدّل بانتظار موافقتك',
      },
      newComment: {
        one: 'تعليق جديد على مرئياتك',
        two: 'تعليقان جديدان على مرئياتك',
        few: '{count} تعليقات جديدة على مرئياتك',
        many: '{count} تعليقًا جديدًا على مرئياتك',
        other: '{count} تعليق جديد على مرئياتك',
      },
      newSubscriber: {
        one: 'مشترك جديد',
        two: 'مشتركان جديدان',
        few: '{count} مشتركين جدد',
        many: '{count} مشتركًا جديدًا',
        other: '{count} مشترك جديد',
      },
      newVideo: {
        one: 'مرئي جديد من اشتراكاتك',
        two: 'مرئيان جديدان من اشتراكاتك',
        few: '{count} مرئيات جديدة من اشتراكاتك',
        many: '{count} مرئيًا جديدًا من اشتراكاتك',
        other: '{count} مرئي جديد من اشتراكاتك',
      },
      liveStarted: {
        one: 'بدأت قناة بثًا مباشرًا',
        two: 'بدأت قناتان بثًا مباشرًا',
        few: 'بدأت {count} قنوات بثًا مباشرًا',
        many: 'بدأت {count} قناة بثًا مباشرًا',
        other: 'بدأت {count} قناة بثًا مباشرًا',
      },
      newPost: {
        one: 'منشور جديد من اشتراكاتك',
        two: 'منشوران جديدان من اشتراكاتك',
        few: '{count} منشورات جديدة من اشتراكاتك',
        many: '{count} منشورًا جديدًا من اشتراكاتك',
        other: '{count} منشور جديد من اشتراكاتك',
      },
      commentReply: {
        one: 'رد جديد على تعليقاتك',
        two: 'ردان جديدان على تعليقاتك',
        few: '{count} ردود جديدة على تعليقاتك',
        many: '{count} ردًا جديدًا على تعليقاتك',
        other: '{count} رد جديد على تعليقاتك',
      },
      other: {
        one: 'إشعار جديد',
        two: 'إشعاران جديدان',
        few: '{count} إشعارات جديدة',
        many: '{count} إشعارًا جديدًا',
        other: '{count} إشعار جديد',
      },
    },
  },
};
