/**
 * Every feature an admin can switch on or off (wiki AUN-FEATURES §2, decision O39; owner request
 * 2026-11-22: "enable and disable features, from videos admin on one page for all features with
 * help text, enforced on web and native apps").
 *
 * One list, read by the videos admin's Features page, admin-api (writes, permissions, audit),
 * api-videos and the processor (enforcement, jobs) and the web. Native apps get what they need in
 * API answers (`GET /api/me/features`, the error envelope) and never copy this list.
 *
 * A switch is an admin master switch. It sits in front of everything else that decides a feature
 * (configuration, tier, channel role): a feature is on for someone only while its switch is on
 * AND the rest says yes. Defaults equal what the platform did before the switches existed, so the
 * first deploy changes nothing (viewerCaptionDownload was already off).
 *
 * Keys are stable: add, never rename (clients and stored rows use them).
 */
import type { UserFeatureKey } from './features';

/** The Features page's groups, in the order it shows them; FEATURE_GROUP_TEXT names them */
export const FEATURE_GROUPS = ['uploads', 'organize', 'channels', 'live', 'shorts', 'captions', 'sharing', 'watching', 'islamic', 'accounts', 'admin'] as const;
export type FeatureGroup = (typeof FEATURE_GROUPS)[number];

export interface FeatureText {
  en: string;
  ar: string;
}

/** Each group's name and a short line on what it covers (the overview cards) */
export const FEATURE_GROUP_TEXT: Readonly<Record<FeatureGroup, { name: FeatureText; covers: FeatureText }>> = Object.freeze({
  uploads: {
    name: { en: 'Uploads and import', ar: 'الرفع والاستيراد' },
    covers: { en: 'New videos, moving from YouTube and audio tracks', ar: 'المرئيات الجديدة والنقل من يوتيوب والمسارات الصوتية' },
  },
  organize: {
    name: { en: 'Organizing videos', ar: 'تنظيم المرئيات' },
    covers: { en: 'Scheduling, duplicates, playlists and categories', ar: 'الجدولة والتكرارات وقوائم التشغيل والتصنيفات' },
  },
  channels: {
    name: { en: 'Channels and creators', ar: 'القنوات وصنّاع المحتوى' },
    covers: { en: 'Creating and moving channels, terms, tiers, domains and agents', ar: 'إنشاء القنوات ونقلها والشروط والفئات والنطاقات والوكلاء' },
  },
  live: {
    name: { en: 'Live streaming', ar: 'البث المباشر' },
    covers: { en: 'Streams, chat, premieres, reminders and events', ar: 'البث والمحادثة والعروض الأولى والتذكيرات والفعاليات' },
  },
  shorts: {
    name: { en: 'Shorts', ar: 'المقاطع القصيرة' },
    covers: { en: 'Making Shorts from videos and suggesting them', ar: 'صنع المقاطع القصيرة من المرئيات واقتراحها' },
  },
  captions: {
    name: { en: 'Captions and translation', ar: 'الترجمة النصية والترجمة' },
    covers: { en: 'Transcription, translated captions and titles, Quran editions', ar: 'التفريغ وترجمة النصوص والعناوين وترجمات معاني القرآن' },
  },
  sharing: {
    name: { en: 'Sharing and money', ar: 'المشاركة والمال' },
    covers: { en: 'Social posts, newsletter, support and donations', ar: 'النشر على مواقع التواصل والنشرة البريدية والدعم والتبرعات' },
  },
  watching: {
    name: { en: 'Watching and apps', ar: 'المشاهدة والتطبيقات' },
    covers: { en: 'The player, listening, downloads and the apps', ar: 'المشغّل والاستماع والتنزيل والتطبيقات' },
  },
  islamic: {
    name: { en: 'Islamic features', ar: 'الميزات الإسلامية' },
    covers: { en: 'Prayer times, Qibla, Hijri date, Ramadan and recitation', ar: 'مواقيت الصلاة والقبلة والتاريخ الهجري ورمضان والتلاوة' },
  },
  accounts: {
    name: { en: 'Accounts and family', ar: 'الحسابات والأسرة' },
    covers: { en: 'Quiet hours, age rules, account events and the parents’ guide', ar: 'ساعات الهدوء وقواعد العمر وأحداث الحسابات ودليل الوالدين' },
  },
  admin: {
    name: { en: 'Admin tools', ar: 'أدوات الإدارة' },
    covers: { en: 'The live jobs dashboard and its actions', ar: 'لوحة المهام المباشرة وإجراءاتها' },
  },
});

/**
 * Where a switch lived before the Features page. While a key has no `feature_switches` row, the
 * server reads this place with that feature's existing reader (api-videos `lib/features/switches`),
 * so the first deploy keeps every value an admin already set. The first write creates the row.
 */
export type LegacySwitchSource =
  | 'captions.translation.enabled'
  | 'captions.inline.enabled'
  | 'captions.viewerTitles.enabled'
  | 'captions.viewerDownload.enabled'
  | 'youtubeImport.enabled'
  | 'social.platform.enabled'
  | 'categorize.visibility.enabled'
  | 'creatorTierSettings.tier_requests_enabled';

/** Background work that respects a switch (§5.4): parked while off, resumed when on. */
export type FeatureJob = 'caption_transcribe' | 'caption_translate' | 'youtube_import' | 'social_post' | 'newsletter_issue' | 'categorize' | 'video_pull_ingest';

export interface FeatureDefinition {
  key: FeatureKey;
  group: FeatureGroup;
  name: FeatureText;
  /** What the feature does, in one short line with no full stop (the Features page's row) */
  line: FeatureText;
  /** What people lose while it is off, in whole sentences */
  help: FeatureText;
  /** The `feature_off` message (wiki §5.2); without one: "{name} isn’t available right now." */
  offMessage?: FeatureText;
  /** The value before anyone changes it */
  default: boolean;
  /** Who may change it: admins and super admins, or super admins only */
  toggle: 'admin' | 'superAdmin';
  /** When the Features page asks first */
  confirm: 'never' | 'off' | 'on' | 'both';
  /** On only while every one of these is on (wiki §2.2) */
  requires: readonly FeatureKey[];
  /** `GET /api/me/features` keys this switch turns off */
  userFeatureKeys: readonly UserFeatureKey[];
  /** `GET /public/features` (www) keys this switch turns off */
  publicFeatureKeys?: readonly ('newsletter' | 'appDownloads')[];
  /**
   * The admin page and #section with this feature's own settings ("Open settings"). Only a real
   * settings section, registered and related to the feature in admin-web `lib/settings-relations`.
   */
  settingsHref?: string;
  /** Where an admin fixes what FEATURE_SETUP_NOTES says is missing ("Set it up"); none when only operations can */
  setupHref?: string;
  legacy?: LegacySwitchSource;
  jobs?: readonly FeatureJob[];
  /** What a client does while it can't read the answer (wiki §6.2) */
  offline: 'lastKnownElseHidden';
}

export const FEATURE_KEYS = [
  'upload',
  'createChannel',
  'creatorTerms',
  'youtubeImport',
  'bulkSchedule',
  'audioTracks',
  'shortsExtract',
  'duplicates',
  'playlistSuggestions',
  'shortsSuggest',
  'shortsSuggestAuto',
  'live',
  'liveChat',
  'livePremieres',
  'liveReminders',
  'liveEvents',
  'captionsTranscribe',
  'captionsTranslate',
  'inlineTranslate',
  'viewerTranslatedTitles',
  'quranEditions',
  'viewerCaptionDownload',
  'socialAutopost',
  'aiCategorySuggest',
  'videoCategories',
  'siteDomains',
  'creatorSupport',
  'charityDonations',
  'supportDormantTransfer',
  'playerCredits',
  'prayerTimes',
  'qibla',
  'hijriCalendar',
  'ramadanMode',
  'recitationTools',
  'intentionalViewing',
  'studyNotes',
  'tierRequests',
  'eventCalendar',
  'quietHours',
  'newsletter',
  'listenMode',
  'offlineDownloads',
  'appUpdates',
  'appDownloads',
  'ageRules',
  'accountEvents',
  'parentsGuide',
  'channelMove',
  'collaborations',
  'agentAccess',
  'jobsDashboard',
  'jobsDashboardActions',
  'blurWomen',
  'ads',
] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

/** `/api/me/features` keys that follow something other than a switch, and why (registry test). */
export const AUTOMATIC_FEATURE_KEYS: Readonly<Partial<Record<UserFeatureKey, string>>> = Object.freeze({
  billing: 'On while a payment provider is on, or the account has subscriptions or payments (O37).',
});

/** Every switch. The page shows a group's switches in this order (`group`, not the position, decides the group). */
export const FEATURE_REGISTRY: readonly FeatureDefinition[] = Object.freeze([
  {
    key: 'upload',
    group: 'uploads',
    name: { en: 'Uploads', ar: 'الرفع' },
    line: { en: 'Upload new videos on the web and in the apps', ar: 'رفع مرئيات جديدة من الويب والتطبيقات' },
    help: {
      en: 'Nobody can upload new videos: uploads pause in Studio on the web and in the apps, and imports pause in Tools. Videos already uploaded keep processing and stay published.',
      ar: 'لا يستطيع أحد رفع مرئيات جديدة: يتوقف الرفع في الاستوديو على الويب والتطبيقات، وتتوقف عمليات الاستيراد في الأدوات. تكمل المرئيات المرفوعة معالجتها وتبقى منشورة.',
    },
    offMessage: { en: 'Uploading isn’t available right now.', ar: 'الرفع غير متاح الآن.' },
    default: true,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['upload'],
    settingsHref: '/media/providers#media-providers',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'createChannel',
    group: 'channels',
    name: { en: 'Creating channels', ar: 'إنشاء القنوات' },
    line: { en: 'Let people create new channels', ar: 'إنشاء قنوات جديدة' },
    help: {
      en: 'Nobody can create a new channel. Existing channels and their teams keep working.',
      ar: 'لا يستطيع أحد إنشاء قناة جديدة. تبقى القنوات الحالية وفرقها تعمل.',
    },
    offMessage: { en: 'Creating a channel isn’t available right now.', ar: 'إنشاء قناة غير متاح الآن.' },
    default: true,
    toggle: 'superAdmin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['createChannel'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'creatorTerms',
    group: 'channels',
    name: { en: 'Creator Terms acceptance', ar: 'الموافقة على شروط الاستخدام للمنشئين' },
    line: { en: 'Ask creators to accept the terms before they publish', ar: 'طلب الموافقة على الشروط قبل النشر' },
    help: {
      en: 'Creators aren’t asked to accept the Terms of Service and Community Guidelines before they upload, publish, go live or create a channel. When it’s on, each account accepts them once.',
      ar: 'لا يُطلب من صنّاع المحتوى الموافقة على شروط الاستخدام وإرشادات المجتمع قبل الرفع أو النشر أو البث المباشر أو إنشاء قناة. وعند تشغيلها يوافق كل حساب عليها مرة واحدة.',
    },
    offMessage: { en: 'Creator Terms acceptance isn’t active right now.', ar: 'الموافقة على شروط الاستخدام للمنشئين غير مفعّلة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: [],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'youtubeImport',
    group: 'uploads',
    name: { en: 'Move from YouTube', ar: 'النقل من يوتيوب' },
    line: { en: 'Move a whole channel over from YouTube', ar: 'نقل قناة كاملة من يوتيوب' },
    help: {
      en: 'Creators can’t start moving a channel from YouTube. Moves already running pause and continue when it’s back on.',
      ar: 'لا يستطيع صنّاع المحتوى بدء نقل قناة من يوتيوب. تتوقف عمليات النقل الجارية مؤقتًا وتكمل عند إعادة التشغيل.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: ['upload'],
    userFeatureKeys: ['youtubeImport'],
    settingsHref: '/platform-settings/integrations#youtube-import',
    setupHref: '/platform-settings/integrations#youtube-import',
    legacy: 'youtubeImport.enabled',
    jobs: ['youtube_import'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'bulkSchedule',
    group: 'organize',
    name: { en: 'Bulk scheduling', ar: 'الجدولة الجماعية' },
    line: { en: 'Schedule many videos at once in Studio', ar: 'جدولة مرئيات كثيرة دفعة واحدة من الاستوديو' },
    help: {
      en: 'Studio loses “Schedule selected”. Videos already scheduled still publish on time.',
      ar: 'يختفي «جدولة المحدد» من الاستوديو. تُنشر المرئيات المجدولة مسبقًا في موعدها.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['bulkSchedule'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'audioTracks',
    group: 'uploads',
    name: { en: 'Extra audio tracks', ar: 'المسارات الصوتية الإضافية' },
    line: { en: 'Add more audio languages to a video', ar: 'إضافة لغات صوتية أخرى إلى المرئي' },
    help: {
      en: 'Creators can’t add audio tracks. Tracks already added keep playing and can still be removed.',
      ar: 'لا يستطيع صنّاع المحتوى إضافة مسارات صوتية. تبقى المسارات المضافة تعمل ويمكن حذفها.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: ['upload'],
    userFeatureKeys: ['audioTracks'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'shortsExtract',
    group: 'shorts',
    name: { en: 'Make Shorts from videos', ar: 'صنع مقاطع قصيرة من المرئيات' },
    line: { en: 'Cut Shorts out of longer videos', ar: 'اقتطاع مقاطع قصيرة من مرئيات أطول' },
    help: {
      en: 'Creators can’t make new Shorts from their videos. Shorts already made stay, and ones being made finish.',
      ar: 'لا يستطيع صنّاع المحتوى صنع مقاطع قصيرة جديدة من مرئياتهم. تبقى المقاطع المصنوعة، وتكتمل الجارية.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: ['upload'],
    userFeatureKeys: ['shortsExtract'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'duplicates',
    group: 'organize',
    name: { en: 'Duplicate management', ar: 'إدارة التكرارات' },
    line: { en: 'Find repeated videos and clean up playlists', ar: 'العثور على المرئيات المكرّرة وتنظيف قوائم التشغيل' },
    help: {
      en: 'Creators can’t look for repeated videos, and people can’t clean up repeated playlist entries.',
      ar: 'لا يستطيع صنّاع المحتوى البحث عن المرئيات المكرّرة، ولا يستطيع المشاهدون إزالة التكرارات من قوائم التشغيل.',
    },
    offMessage: {
      en: 'Finding duplicates is unavailable right now.',
      ar: 'البحث عن التكرارات غير متاح الآن.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['duplicates', 'studioDuplicates'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'playlistSuggestions',
    group: 'organize',
    name: { en: 'Suggested playlists', ar: 'قوائم التشغيل المقترحة' },
    line: { en: 'Suggest playlists from a channel’s videos', ar: 'اقتراح قوائم تشغيل من مرئيات القناة' },
    help: {
      en: 'Studio stops suggesting playlists from numbered series and shared topics in a channel’s videos, and stops suggesting videos while a playlist is edited.',
      ar: 'يتوقف الاستوديو عن اقتراح قوائم تشغيل من السلاسل المرقّمة والمواضيع المشتركة في مرئيات القناة، وعن اقتراح مرئيات عند تعديل قائمة تشغيل.',
    },
    offMessage: {
      en: 'Playlist suggestions are unavailable right now.',
      ar: 'اقتراحات قوائم التشغيل غير متاحة الآن.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['playlistSuggestions'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'shortsSuggest',
    group: 'shorts',
    name: { en: 'Short suggestions', ar: 'اقتراح المقاطع القصيرة' },
    line: { en: 'Suggest the best moments of a video as Shorts', ar: 'اقتراح أفضل لحظات المرئي كمقاطع قصيرة' },
    help: {
      en: 'Creators can’t ask for suggested Shorts on a video. Suggestions already made stay, and Shorts can still be made by hand.',
      ar: 'لا يستطيع صنّاع المحتوى طلب مقاطع قصيرة مقترحة من مرئي. تبقى الاقتراحات السابقة، ويمكن صنع المقاطع القصيرة يدويًا.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: ['shortsExtract'],
    userFeatureKeys: ['shortsSuggest'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'shortsSuggestAuto',
    group: 'shorts',
    name: { en: 'Automatic Short suggestions', ar: 'الاقتراح التلقائي للمقاطع القصيرة' },
    line: { en: 'Look for Shorts in every new video', ar: 'البحث عن مقاطع قصيرة في كل مرئي جديد' },
    help: {
      en: 'New videos are no longer looked at for Shorts on their own. Creators can still ask on a video while Short suggestions are on.',
      ar: 'لم تعد المرئيات الجديدة تُفحص تلقائيًا لاقتراح مقاطع قصيرة. يستطيع صنّاع المحتوى طلب الاقتراح على مرئي ما دام اقتراح المقاطع القصيرة مفعّلًا.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: ['shortsSuggest'],
    userFeatureKeys: ['shortsSuggestAuto'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'live',
    group: 'live',
    name: { en: 'Live streaming', ar: 'البث المباشر' },
    line: { en: 'Start live streams from Studio', ar: 'بدء بث مباشر من الاستوديو' },
    help: {
      en: 'Nobody can start a new live stream. Streams already on air continue to their end.',
      ar: 'لا يستطيع أحد بدء بث مباشر جديد. يستمر البث الجاري حتى نهايته.',
    },
    offMessage: { en: 'Live streaming isn’t available right now.', ar: 'البث المباشر غير متاح الآن.' },
    default: true,
    toggle: 'superAdmin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['live'],
    settingsHref: '/live-streaming#live-routing',
    setupHref: '/live-streaming#live-routing',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'liveChat',
    group: 'live',
    name: { en: 'Live chat', ar: 'محادثة البث المباشر' },
    line: { en: 'Chat during live streams and premieres', ar: 'المحادثة أثناء البث المباشر والعروض الأولى' },
    help: {
      en: 'Viewers can’t send or read live chat messages on live streams and premieres, and recordings don’t show chat replay.',
      ar: 'لا يستطيع المشاهدون إرسال رسائل المحادثة المباشرة أو قراءتها في البث المباشر والعروض الأولى، ولا تعرض التسجيلات إعادة المحادثة.',
    },
    offMessage: { en: 'Live chat isn’t available right now.', ar: 'محادثة البث المباشر غير متاحة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['liveChat'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'livePremieres',
    group: 'live',
    name: { en: 'Video premieres', ar: 'العروض الأولى للمرئيات' },
    line: { en: 'Show an uploaded video as a premiere with a countdown', ar: 'عرض مرئي مرفوع كعرض أول مع عدّ تنازلي' },
    help: {
      en: 'Creators can’t schedule an uploaded video as a live premiere with a countdown.',
      ar: 'لا يستطيع صنّاع المحتوى جدولة مرئي مرفوع كعرض أول مباشر مع عدّ تنازلي.',
    },
    offMessage: { en: 'Video premieres aren’t available right now.', ar: 'العروض الأولى للمرئيات غير متاحة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['livePremieres'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'liveReminders',
    group: 'live',
    name: { en: 'Live reminders', ar: 'تذكيرات البث المباشر' },
    line: { en: 'Remind viewers before a stream or premiere starts', ar: 'تذكير المشاهدين قبل بدء البث أو العرض الأول' },
    help: {
      en: 'Viewers can’t set reminders or download calendar alerts for upcoming live streams and premieres.',
      ar: 'لا يستطيع المشاهدون ضبط تذكيرات أو تنزيل تنبيهات التقويم للبث المباشر والعروض الأولى القادمة.',
    },
    offMessage: { en: 'Live reminders aren’t available right now.', ar: 'تذكيرات البث المباشر غير متاحة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['liveReminders'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'liveEvents',
    group: 'live',
    name: { en: 'Live events', ar: 'فعاليات البث المباشر' },
    line: { en: 'Tag streams as Jumu’ah, Taraweeh and other events', ar: 'وسم البث كصلاة جمعة أو تراويح أو فعالية أخرى' },
    help: {
      en: 'Creators can’t tag streams as community events such as Jumu’ah, Taraweeh, conferences or lectures, and the events filter disappears.',
      ar: 'لا يستطيع صنّاع المحتوى وسم البث كفعالية مجتمعية مثل الجمعة أو التراويح أو المؤتمرات أو حلقات العلم، ويختفي مرشّح الفعاليات.',
    },
    offMessage: { en: 'Live events aren’t available right now.', ar: 'فعاليات البث المباشر غير متاحة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['liveEvents'],
    settingsHref: '/tiers#tiers-limits',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'captionsTranscribe',
    group: 'captions',
    name: { en: 'Transcription', ar: 'التفريغ النصي' },
    line: { en: 'Make captions from a video’s speech', ar: 'إنشاء ترجمة نصية من كلام المرئي' },
    help: {
      en: 'Creators can’t make captions from a video’s speech. Queued transcriptions wait and run when it’s back on. Captions already made stay. The kids check gets no new transcripts, so a person decides on those videos.',
      ar: 'لا يستطيع صنّاع المحتوى إنشاء ترجمة نصية من كلام المرئي. تنتظر عمليات التفريغ في الطابور وتعمل عند إعادة التشغيل. تبقى الترجمات الموجودة. ولا يحصل فحص محتوى الأطفال على تفريغ جديد، فيقرّر شخص بشأن تلك المرئيات.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['captionsTranscribe'],
    settingsHref: '/captions-settings/transcription#caption-transcription',
    setupHref: '/captions-settings#caption-budget',
    jobs: ['caption_transcribe'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'captionsTranslate',
    group: 'captions',
    name: { en: 'Caption translation', ar: 'ترجمة الترجمات النصية' },
    line: { en: 'Translate captions into other languages', ar: 'ترجمة الترجمات النصية إلى لغات أخرى' },
    help: {
      en: 'Creators can’t translate captions into other languages. Queued translations wait. Translations already made stay.',
      ar: 'لا يستطيع صنّاع المحتوى ترجمة الترجمات النصية إلى لغات أخرى. تنتظر الترجمات في الطابور. تبقى الترجمات الموجودة.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['captionsTranslate'],
    settingsHref: '/captions-settings/translation#caption-translation',
    setupHref: '/captions-settings#caption-budget',
    legacy: 'captions.translation.enabled',
    jobs: ['caption_translate'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'inlineTranslate',
    group: 'captions',
    name: { en: 'Translate button', ar: 'زر الترجمة' },
    line: { en: 'Translate titles and descriptions in Studio', ar: 'ترجمة العناوين والأوصاف في الاستوديو' },
    help: {
      en: 'The Translate button beside titles and descriptions disappears from Studio.',
      ar: 'يختفي زر الترجمة بجانب العناوين والأوصاف من الاستوديو.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['inlineTranslate'],
    settingsHref: '/captions-settings/titles#caption-inline',
    setupHref: '/captions-settings/titles#caption-inline',
    legacy: 'captions.inline.enabled',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'viewerTranslatedTitles',
    group: 'captions',
    name: { en: 'Translated titles for viewers', ar: 'العناوين المترجمة للمشاهدين' },
    line: { en: 'Show titles in the viewer’s own language', ar: 'عرض العناوين بلغة المشاهد' },
    help: {
      en: 'Viewers see titles only in the language they were written in.',
      ar: 'يرى المشاهدون العناوين بلغتها الأصلية فقط.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['viewerTranslatedTitles'],
    settingsHref: '/captions-settings/titles#caption-inline',
    setupHref: '/captions-settings/titles#caption-inline',
    legacy: 'captions.viewerTitles.enabled',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'quranEditions',
    group: 'captions',
    name: { en: 'Quran translation editions', ar: 'ترجمات معاني القرآن' },
    line: { en: 'Use published Quran translations in captions', ar: 'استخدام ترجمات منشورة لمعاني القرآن في الترجمة النصية' },
    help: {
      en: 'Quran passages in captions show without a translation edition.',
      ar: 'تظهر الآيات في الترجمة النصية دون ترجمة لمعانيها.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['quranEditions'],
    settingsHref: '/captions-settings/quran#quran',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'viewerCaptionDownload',
    group: 'captions',
    name: { en: 'Caption download for viewers', ar: 'تنزيل الترجمة للمشاهدين' },
    line: { en: 'Let viewers download a video’s caption file', ar: 'تنزيل المشاهدين ملف الترجمة النصية' },
    help: {
      en: 'Viewers can’t download a video’s caption file from the player. Channel owners and editors still download their own captions in Studio.',
      ar: 'لا يستطيع المشاهدون تنزيل ملف الترجمة النصية من المشغّل. يبقى أصحاب القنوات ومحرروها قادرين على تنزيل ترجماتهم من الاستوديو.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'on',
    requires: [],
    userFeatureKeys: ['viewerCaptionDownload'],
    legacy: 'captions.viewerDownload.enabled',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'socialAutopost',
    group: 'sharing',
    name: { en: 'Social auto-post', ar: 'النشر التلقائي على مواقع التواصل' },
    line: { en: 'Post new videos to a channel’s social accounts', ar: 'نشر المرئيات الجديدة على حسابات القناة في مواقع التواصل' },
    help: {
      en: 'New videos aren’t posted to channels’ social accounts. Posts waiting to go out pause and are sent when it’s back on.',
      ar: 'لا تُنشر المرئيات الجديدة على حسابات القنوات في مواقع التواصل. تتوقف المنشورات المنتظرة مؤقتًا وتُرسل عند إعادة التشغيل.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['socialAutopost'],
    settingsHref: '/social#social-switches',
    setupHref: '/social/credentials#social-credentials',
    legacy: 'social.platform.enabled',
    jobs: ['social_post'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'aiCategorySuggest',
    group: 'organize',
    name: { en: 'AI category suggestions', ar: 'اقتراحات التصنيف الآلية' },
    line: { en: 'Suggest categories and tags while uploading and editing', ar: 'اقتراح التصنيفات والوسوم عند الرفع والتعديل' },
    help: {
      en: 'The upload and edit forms stop suggesting categories, and suggest tags by word matching only. Creators still pick categories themselves.',
      ar: 'تتوقف نماذج الرفع والتعديل عن اقتراح التصنيفات، وتقترح الوسوم بمطابقة الكلمات فقط. يختار صنّاع المحتوى التصنيفات بأنفسهم.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['aiCategorySuggest'],
    settingsHref: '/category-suggestions#categorize-settings',
    legacy: 'categorize.visibility.enabled',
    jobs: ['categorize'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'videoCategories',
    group: 'organize',
    name: { en: 'Video categories', ar: 'تصنيفات المرئيات' },
    line: { en: 'Let viewers browse and filter videos by category', ar: 'تصفّح المشاهدين للمرئيات وتصفيتها حسب التصنيف' },
    help: {
      en: 'Viewers don’t see categories on Home, in Explore or in search, on the web and in the apps. Videos keep their categories, and creators still choose them. Everything comes back when it’s on again.',
      ar: 'لا يرى المشاهدون التصنيفات في الصفحة الرئيسية ولا في الاستكشاف ولا في البحث، على الويب وفي التطبيقات. تحتفظ المرئيات بتصنيفاتها، ويستمر صنّاع المحتوى في اختيارها. ويعود كل شيء عند التشغيل من جديد.',
    },
    offMessage: { en: 'Categories aren’t available right now.', ar: 'التصنيفات غير متاحة الآن.' },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: [],
    settingsHref: '/categories#categories-list',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'siteDomains',
    group: 'channels',
    name: { en: 'Own domains', ar: 'النطاقات الخاصة' },
    line: { en: 'Let scholar sites use their own domain', ar: 'استخدام مواقع العلماء نطاقاتها الخاصة' },
    help: {
      en: 'Scholar sites can’t add their own domain. Domains already added keep working and can still be removed.',
      ar: 'لا تستطيع مواقع العلماء إضافة نطاق خاص. تبقى النطاقات المضافة تعمل ويمكن حذفها.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['siteDomains'],
    settingsHref: '/sites#scholar-sites',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'creatorSupport',
    group: 'sharing',
    name: { en: 'Creator support', ar: 'دعم صنّاع المحتوى' },
    line: { en: 'Let viewers support creators with money', ar: 'دعم المشاهدين صنّاع المحتوى بالمال' },
    help: {
      en: 'Viewers can’t send creators one-time or monthly support, and creators can’t receive it. The platform takes nothing from support. Turning it on needs the organization formed and a finance approver.',
      ar: 'لا يستطيع المشاهدون إرسال دعم لمرة واحدة أو شهري لصنّاع المحتوى، ولا يستقبل صنّاع المحتوى أي دعم. لا تأخذ المنصة شيئًا من الدعم. يتطلب التشغيل تأسيس المنظمة وتعيين معتمِد مالي.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['support', 'supportReceive'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'charityDonations',
    group: 'sharing',
    name: { en: 'Charity donations', ar: 'التبرعات الخيرية' },
    line: { en: 'Donate to the charities a creator chooses', ar: 'التبرع للجهات الخيرية التي يختارها صانع المحتوى' },
    help: {
      en: 'Viewers can’t donate to the charities a creator chooses.',
      ar: 'لا يستطيع المشاهدون التبرع للجهات الخيرية التي يختارها صانع المحتوى.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: ['creatorSupport'],
    userFeatureKeys: [],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'supportDormantTransfer',
    group: 'sharing',
    name: { en: 'Unclaimed balances to the Waqf', ar: 'تحويل الأرصدة غير المطالَب بها إلى الوقف' },
    line: { en: 'Move balances nobody claims to the Waqf', ar: 'تحويل الأرصدة التي لم يطالب بها أحد إلى الوقف' },
    help: {
      en: 'Creator balances left unclaimed after the reminders stay with the creator and are never moved to the Waqf. Turn on only after counsel confirms unclaimed-property law allows it.',
      ar: 'تبقى أرصدة صنّاع المحتوى غير المطالَب بها بعد التذكيرات لهم، ولا تُحوَّل إلى الوقف. لا يُفعَّل إلا بعد أن يؤكد المستشار القانوني أن قوانين الأموال غير المطالَب بها تسمح بذلك.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: ['creatorSupport'],
    userFeatureKeys: [],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'playerCredits',
    group: 'watching',
    name: { en: 'Source credits in the player', ar: 'ذكر المصادر في المشغّل' },
    line: { en: 'Credit sources, such as Quran Foundation, in the player', ar: 'ذكر المصادر في المشغّل، مثل مؤسسة القرآن' },
    help: {
      en: "The player stops showing source credits, such as Quran Foundation’s. Quran text in captions is switched off with it, because its source must be credited.",
      ar: 'يتوقف المشغّل عن عرض ذكر المصادر، مثل مؤسسة القرآن. ويتوقف معه نص القرآن في الترجمة النصية، لأن ذكر مصدره شرط لعرضه.',
    },
    default: true,
    toggle: 'superAdmin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['playerCredits', 'quranText'],
    offline: 'lastKnownElseHidden',
  },
  // Islamic experience (E21; all off until the owner enables them)
  {
    key: 'prayerTimes',
    group: 'islamic',
    name: { en: 'Prayer times', ar: 'مواقيت الصلاة' },
    line: { en: 'Prayer times, reminders and pausing at prayer time', ar: 'مواقيت الصلاة والتذكير بها والإيقاف المؤقت عند دخول الوقت' },
    help: {
      en: 'Prayer times, reminders and pausing at prayer time disappear for everyone, including people who turned them on in Settings. Their choices are kept.',
      ar: 'تختفي مواقيت الصلاة والتذكير بها والإيقاف المؤقت عند دخول الوقت لدى الجميع، ومنهم من شغّلها في الإعدادات. وتبقى اختياراتهم محفوظة.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['prayerTimes'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'qibla',
    group: 'islamic',
    name: { en: 'Qibla', ar: 'القبلة' },
    line: { en: 'Show the direction of the Qibla with a compass', ar: 'عرض اتجاه القبلة مع بوصلة' },
    help: {
      en: 'The Qibla direction and its compass disappear for everyone.',
      ar: 'يختفي اتجاه القبلة وبوصلتها لدى الجميع.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['qibla'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'hijriCalendar',
    group: 'islamic',
    name: { en: 'Hijri date', ar: 'التاريخ الهجري' },
    line: { en: 'Show Hijri dates', ar: 'عرض التواريخ الهجرية' },
    help: {
      en: 'Hijri dates disappear for everyone, including people who turned them on in Settings.',
      ar: 'تختفي التواريخ الهجرية لدى الجميع، ومنهم من شغّلها في الإعدادات.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['hijriCalendar'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'ramadanMode',
    group: 'islamic',
    name: { en: 'Ramadan mode', ar: 'وضع رمضان' },
    line: { en: 'Suhoor and iftar times and a Ramadan row on Home', ar: 'وقتا السحور والإفطار وصف رمضان في الصفحة الرئيسية' },
    help: {
      en: 'In Ramadan, the suhoor and iftar times and the Ramadan row on Home don’t show.',
      ar: 'لا يظهر في رمضان وقتا السحور والإفطار ولا صف رمضان في الصفحة الرئيسية.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: ['hijriCalendar', 'prayerTimes'],
    userFeatureKeys: ['ramadanMode'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'recitationTools',
    group: 'islamic',
    name: { en: 'Recitation tools', ar: 'أدوات التلاوة' },
    line: { en: 'Reciter details and links to surahs and ayahs', ar: 'بيانات القارئ وروابط السور والآيات' },
    help: {
      en: 'Recitation references, reciter details, and surah and ayah links disappear. Existing captions are unchanged.',
      ar: 'تختفي مراجع التلاوة وبيانات القارئ وروابط السور والآيات. تبقى الترجمات النصية الحالية دون تغيير.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['recitationTools', 'recitationMetadata'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'intentionalViewing',
    group: 'islamic',
    name: { en: 'Intentional viewing', ar: 'المشاهدة الهادفة' },
    line: { en: 'Viewing sessions that end, and daily-time reminders', ar: 'جلسات مشاهدة محدودة وتذكيرات الوقت اليومي' },
    help: {
      en: 'Finite sessions, daily-time reminders, and finite Lamahat disappear.',
      ar: 'تختفي الجلسات المحدودة وتذكيرات الوقت اليومي واللمحات المحدودة.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['intentionalViewing'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'studyNotes',
    group: 'islamic',
    name: { en: 'Private notes', ar: 'الملاحظات الخاصة' },
    line: { en: 'Private notes at a moment in a video', ar: 'ملاحظات خاصة عند لحظة من المرئي' },
    help: {
      en: 'Time-stamped notes on videos, their list, and Markdown export disappear. Existing notes are kept and stay private.',
      ar: 'تختفي الملاحظات المرتبطة بوقت في المرئي وقائمتها وتصديرها. تبقى الملاحظات الحالية محفوظة وخاصة.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['studyNotes'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'tierRequests',
    group: 'channels',
    name: { en: 'Tier requests', ar: 'طلبات الفئات' },
    line: { en: 'Let creators ask for a higher tier', ar: 'طلب صنّاع المحتوى فئة أعلى' },
    help: {
      en: 'While no payment provider is on, the Upgrade page and every link to it disappear, and nobody can ask for a tier. Requests already sent stay in the admin queue.',
      ar: 'ما دام لا يوجد مزوّد دفع مفعّل، تختفي صفحة الترقية وكل الروابط إليها، ولا يستطيع أحد طلب فئة. تبقى الطلبات المرسلة في قائمة الإدارة.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: [],
    settingsHref: '/tier-requests#tier-requests-mode',
    legacy: 'creatorTierSettings.tier_requests_enabled',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'eventCalendar',
    group: 'live',
    name: { en: 'Event calendar', ar: 'تقويم الفعاليات' },
    line: { en: 'A calendar of upcoming streams and premieres', ar: 'تقويم للبث المباشر والعروض الأولى القادمة' },
    help: {
      en: 'The upcoming events calendar and calendar feed downloads disappear. Scheduled live streams and premieres still run on time.',
      ar: 'يختفي تقويم الفعاليات القادمة وتنزيل خلاصات المواعيد. يستمر البث المباشر والعروض الأولى المجدولة في موعدها.',
    },
    offMessage: { en: 'The event calendar isn’t available right now.', ar: 'تقويم الفعاليات غير متاح الآن.' },
    default: false,
    toggle: 'admin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['eventCalendar'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'quietHours',
    group: 'accounts',
    name: { en: 'Notification quiet hours', ar: 'ساعات الهدوء للإشعارات' },
    line: { en: 'Hold push notifications at chosen or prayer times', ar: 'تأجيل الإشعارات في أوقات مختارة أو أوقات الصلاة' },
    help: {
      en: 'Viewers and creators can’t set daily or prayer-time quiet windows, and push notifications aren’t held during stored quiet hours. Account and safety notices always come through.',
      ar: 'لا يستطيع المشاهدون وصنّاع المحتوى ضبط فترات الهدوء اليومية أو مواقيت الصلاة، ولا تُؤجَّل إشعارات الدفع خلال ساعات الهدوء المحفوظة. تصل إشعارات الحساب والأمان دائمًا.',
    },
    offMessage: { en: 'Quiet hours aren’t available right now.', ar: 'ساعات الهدوء غير متاحة الآن.' },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['quietHours'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'newsletter',
    group: 'sharing',
    name: { en: 'Newsletter sign-up', ar: 'الاشتراك في النشرة البريدية' },
    line: { en: 'Sign up for the newsletter on the main site', ar: 'الاشتراك في النشرة البريدية من الموقع الرئيسي' },
    help: {
      en: 'The sign-up form leaves the www footer and the newsletter page answers “not found”. People already subscribed can still unsubscribe. Issues waiting to go out pause.',
      ar: 'يختفي نموذج الاشتراك من تذييل الموقع، ولا تُعرض صفحة النشرة. يبقى بإمكان المشتركين إلغاء الاشتراك. تتوقف الأعداد المنتظرة مؤقتًا.',
    },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: [],
    settingsHref: '/newsletter#newsletter-issues',
    publicFeatureKeys: ['newsletter'],
    jobs: ['newsletter_issue'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'listenMode',
    group: 'watching',
    name: { en: 'Listen mode', ar: 'وضع الاستماع' },
    line: { en: 'Listen to a video with the screen off', ar: 'الاستماع إلى المرئي والشاشة مغلقة' },
    help: {
      en: 'The audio-first Listen button, mini audio bar, sleep timer and background audio controls disappear across web and native apps.',
      ar: 'يختفي زر الاستماع الصوتي وشريط الصوت المصغّر ومؤقّت النوم وعناصر التحكم بالصوت في الخلفية من الويب والتطبيقات.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['listenMode'],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'offlineDownloads',
    group: 'watching',
    name: { en: 'Offline downloads', ar: 'التنزيل دون اتصال' },
    line: { en: 'Download videos to watch offline', ar: 'تنزيل المرئيات لمشاهدتها دون اتصال' },
    help: {
      en: 'Viewers can’t start new downloads, and the download toggle disappears from Studio. Removing existing downloads still works.',
      ar: 'لا يستطيع المشاهدون بدء تنزيلات جديدة، ويختفي خيار السماح بالتنزيل من الاستوديو. يبقى حذف التنزيلات الموجودة متاحًا.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['offlineDownloads'],
    settingsHref: '/platform-settings#download-rate-limit',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'appUpdates',
    group: 'watching',
    name: { en: 'App update notices', ar: 'تنبيهات تحديث التطبيقات' },
    line: { en: 'Tell people about new app versions', ar: 'إخبار الناس بالإصدارات الجديدة من التطبيقات' },
    help: {
      en: 'The phone, TV and desktop apps stop telling people about new versions and stop installing updates themselves. The minimum version on the App config page stops applying, so builds below it keep working.',
      ar: 'تتوقف تطبيقات الهاتف والتلفاز وسطح المكتب عن إخبار الناس بالإصدارات الجديدة وعن تثبيت التحديثات بنفسها. ويتوقف تطبيق الحد الأدنى للإصدار في صفحة إعدادات التطبيقات، فتبقى الإصدارات الأقدم منه تعمل.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: [],
    settingsHref: '/app-config#app-config-docs',
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'appDownloads',
    group: 'watching',
    name: { en: 'App downloads', ar: 'تنزيل التطبيقات' },
    line: { en: 'Offer the apps as files to download', ar: 'عرض ملفات التطبيقات للتنزيل' },
    help: {
      en: 'The Apps pages on the main site and the videos site offer no files to download, and Studio does not mention them. Apps published in a public store stay there with a link to their store page. With no such app the pages and the links to them are hidden. Turn this on when at least one app is ready to download.',
      ar: 'لا تعرض صفحات التطبيقات في الموقع الرئيسي وموقع المرئيات ملفات للتنزيل، ولا يذكرها الاستوديو. وتبقى فيها التطبيقات المنشورة في متجر عام مع رابط صفحتها في المتجر. فإن لم يوجد تطبيق كهذا فالصفحات وروابطها مخفية. شغّل هذا الخيار عندما يصبح تطبيق واحد على الأقل جاهزًا للتنزيل.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['appDownloads'],
    settingsHref: '/app-config#app-config-docs',
    publicFeatureKeys: ['appDownloads'],
    offline: 'lastKnownElseHidden',
  },
  // Age rules (wiki E20, O45)
  {
    key: 'ageRules',
    group: 'accounts',
    name: { en: 'Age rules', ar: 'قواعد العمر' },
    line: { en: 'Ask for a date of birth and apply age limits', ar: 'طلب تاريخ الميلاد وتطبيق حدود العمر' },
    help: {
      en: 'Nobody is asked for a date of birth, and age-restricted and made-for-kids videos behave like any other video. Dates of birth already entered are kept.',
      ar: 'لا يُطلب من أحد تاريخ ميلاده، وتُعامل المرئيات المقيّدة بالعمر والمخصصة للأطفال كغيرها من المرئيات. تبقى تواريخ الميلاد المُدخلة محفوظة.',
    },
    offMessage: { en: 'Age settings aren’t available right now.', ar: 'إعدادات العمر غير متاحة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: [],
    settingsHref: '/age-rules#age-rules-form',
    offline: 'lastKnownElseHidden',
  },
  // Account events from Auth (AlUmmahNowAuth#507)
  {
    key: 'accountEvents',
    group: 'accounts',
    name: { en: 'Account events', ar: 'أحداث الحسابات' },
    line: { en: 'Follow accounts that are disabled, restored or erased', ar: 'متابعة الحسابات التي تُعطَّل أو تُستعاد أو تُمحى' },
    help: {
      en: 'Videos isn’t told when an account is disabled, restored or erased, so its content stays as it is. Events already received are still finished. Age rules need this on.',
      ar: 'لا تُبلَّغ المرئيات بتعطيل الحسابات أو استعادتها أو محوها، فيبقى محتواها كما هو. تكتمل الأحداث التي وصلت من قبل. تحتاج قواعد العمر إلى تشغيلها.',
    },
    offMessage: { en: 'Account events aren’t available right now.', ar: 'أحداث الحسابات غير متاحة الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: [],
    offline: 'lastKnownElseHidden',
  },
  // Parents' guide (wiki E20)
  {
    key: 'parentsGuide',
    group: 'accounts',
    name: { en: 'Parents’ guide', ar: 'دليل الوالدين' },
    line: { en: 'A guide for parents in Help', ar: 'دليل للوالدين في المساعدة' },
    help: {
      en: 'Help has no guide for parents, and its address shows “not found”. Turn it on before its address goes into the App Store.',
      ar: 'لا يوجد دليل للوالدين في المساعدة، ويظهر عند عنوانه «غير موجود». فعّله قبل وضع عنوانه في متجر آبل.',
    },
    offMessage: { en: 'This guide isn’t available right now.', ar: 'هذا الدليل غير متاح الآن.' },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: ['parentsGuide'],
    offline: 'lastKnownElseHidden',
  },
  {
    // Wiki AUN-CHANNEL-CLAIM §5: an owner hands their channel to one of its channel admins, who accepts
    key: 'channelMove',
    group: 'channels',
    name: { en: 'Channel moves by owners', ar: 'نقل القنوات من مالكيها' },
    line: { en: 'Let owners hand their channel to one of its admins', ar: 'تسليم المالك قناته لأحد مشرفيها' },
    help: {
      en: 'Channel owners can’t hand their channel to one of its admins, and the Move channel option disappears. Admin moves still work.',
      ar: 'لا يستطيع مالكو القنوات تسليم قناتهم لأحد مشرفيها، ويختفي خيار نقل القناة. يبقى نقل المشرفين للقنوات متاحًا.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['channelMove'],
    offline: 'lastKnownElseHidden',
  },
  {
    // AUN-958 (docs/features/collaborations.md): other channels credited on a video, with their agreement
    key: 'collaborations',
    group: 'channels',
    name: { en: 'Collaborations', ar: 'التعاون بين القنوات' },
    line: { en: 'Let channels credit other channels on a video', ar: 'إضافة قنوات أخرى متعاونة على المرئي' },
    help: {
      en: 'Videos show only the channel that uploaded them, they leave the pages of the other channels, and nobody can invite a channel or answer an invitation. Collaborations already made are kept and come back when it’s on again.',
      ar: 'تعرض المرئيات القناة التي رفعتها فقط، وتختفي من صفحات القنوات الأخرى، ولا يستطيع أحد دعوة قناة أو الرد على دعوة. تبقى حالات التعاون السابقة محفوظة وتعود عند التشغيل من جديد.',
    },
    offMessage: { en: 'Collaborations aren’t available right now.', ar: 'التعاون بين القنوات غير متاح الآن.' },
    default: true,
    toggle: 'admin',
    confirm: 'off',
    requires: [],
    userFeatureKeys: ['collaborations'],
    offline: 'lastKnownElseHidden',
  },
  {
    // Wiki AUN-AGENTS §7.1: AI assistants (MCP) and the `aun` CLI acting for a creator. On for a
    // person only while their own tier (or an admin override) allows agents too
    key: 'agentAccess',
    group: 'channels',
    name: { en: 'Agent access (MCP and CLI)', ar: 'وصول الوكلاء (المساعدات وسطر الأوامر)' },
    line: { en: 'Let AI assistants and the command line act for a creator', ar: 'عمل المساعدات الذكية وسطر الأوامر نيابة عن صانع المحتوى' },
    help: {
      en: 'Creators whose tier includes agent access can’t connect assistants through MCP or use the command line. Studio and uploads in the browser and the apps keep working.',
      ar: 'لا يستطيع المنشئون الذين تشمل باقتهم وصول الوكلاء ربط المساعدات الذكية أو استخدام سطر الأوامر. يبقى الاستوديو والرفع عبر المتصفح والتطبيقات يعملان.',
    },
    offMessage: { en: 'Agent access isn’t available right now.', ar: 'وصول الوكلاء غير متاح الآن.' },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['agentAccess'],
    settingsHref: '/tiers#tiers-limits',
    jobs: ['video_pull_ingest'],
    offline: 'lastKnownElseHidden',
  },
  {
    // docs/admin/JOBS-DASHBOARD.md. The projection behind it is kept up to date either way, so it can be
    // compared with the old page before it is turned on
    key: 'jobsDashboard',
    group: 'admin',
    name: { en: 'Live jobs dashboard', ar: 'لوحة المهام المباشرة' },
    line: { en: 'See every background job live in Operations', ar: 'رؤية كل مهام الخلفية مباشرةً في قسم التشغيل' },
    help: {
      en: 'Operations → Jobs shows the earlier list of admin jobs instead of every background job on the platform, live. Jobs themselves keep running either way.',
      ar: 'تعرض صفحة المهام في قسم التشغيل قائمة مهام الإدارة السابقة بدلًا من كل مهام المنصة في الخلفية مباشرةً. تستمر المهام نفسها في العمل في الحالتين.',
    },
    default: false,
    toggle: 'admin',
    confirm: 'never',
    requires: [],
    userFeatureKeys: [],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'jobsDashboardActions',
    group: 'admin',
    name: { en: 'Retry and Cancel on the jobs dashboard', ar: 'إعادة المحاولة والإلغاء في لوحة المهام' },
    line: { en: 'Retry or cancel jobs from the live jobs dashboard', ar: 'إعادة محاولة المهام أو إلغاؤها من لوحة المهام المباشرة' },
    help: {
      en: 'The live jobs dashboard only shows jobs. Retry and Cancel stay on the Errors page and on each job’s own page. When this is on, a super admin chooses on the jobs page which pipelines get them.',
      ar: 'تكتفي لوحة المهام المباشرة بعرض المهام، وتبقى إعادة المحاولة والإلغاء في صفحة الأخطاء وفي صفحة كل مهمة. عند التشغيل، يختار مشرف أعلى في صفحة المهام مسارات العمل التي تتاح فيها.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'on',
    requires: ['jobsDashboard'],
    userFeatureKeys: [],
    settingsHref: '/operations/jobs#jobs-action-settings',
    offline: 'lastKnownElseHidden',
  },
  // Women blurred in videos (wiki AUN-BLUR-WOMEN, docs/features/blur-women.md)
  {
    key: 'blurWomen',
    group: 'watching',
    name: { en: 'Blur women in videos', ar: 'تمويه النساء في المرئيات' },
    line: { en: 'Blur women in videos, with a switch on the video to show them', ar: 'تمويه النساء في المرئيات، مع زر على المرئي لإظهارهن' },
    help: {
      en: 'Videos play as they were uploaded, and the player has no switch for it. Blurred versions already made are kept.',
      ar: 'تُعرض المرئيات كما رُفعت، ولا يظهر الزر في المشغّل. تبقى النسخ المموّهة المُعدّة من قبل محفوظة.',
    },
    default: false,
    toggle: 'superAdmin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: [],
    offline: 'lastKnownElseHidden',
  },
  {
    key: 'ads',
    group: 'sharing',
    name: { en: 'Ads', ar: 'الإعلانات' },
    line: { en: 'Ads on Home and the video page, placed by our team, one per page', ar: 'إعلانات يضعها فريقنا في الرئيسية وصفحة المرئي، إعلان واحد في الصفحة' },
    help: {
      en: 'No ads show on the website or in the apps. The ads and their counts are kept. A page that is already open keeps its ad until it is reloaded.',
      ar: 'لا تظهر إعلانات في الموقع ولا في التطبيقات. تبقى الإعلانات وأعدادها محفوظة. تُبقي الصفحة المفتوحة إعلانها حتى يُعاد تحميلها.',
    },
    offMessage: { en: 'Ads are off right now.', ar: 'الإعلانات متوقفة الآن.' },
    default: false,
    toggle: 'admin',
    confirm: 'both',
    requires: [],
    userFeatureKeys: ['ads'],
    offline: 'lastKnownElseHidden',
  },
] satisfies FeatureDefinition[]);

const BY_KEY: ReadonlyMap<string, FeatureDefinition> = new Map(FEATURE_REGISTRY.map((d) => [d.key, d]));

export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === 'string' && BY_KEY.has(value);
}

export function featureDefinition(key: FeatureKey): FeatureDefinition {
  const def = BY_KEY.get(key);
  if (!def) throw new Error(`Unknown feature key: ${key}`);
  return def;
}

export type FeatureSwitches = Record<FeatureKey, boolean>;

/** Every switch at its default: what the platform does before anyone changes anything. */
export const DEFAULT_FEATURE_SWITCHES: FeatureSwitches = Object.freeze(
  Object.fromEntries(FEATURE_REGISTRY.map((d) => [d.key, d.default])) as FeatureSwitches,
) as FeatureSwitches;

/** Stored values over the defaults; anything but a boolean for a known key is ignored. */
export function withDefaults(stored: Partial<Record<string, unknown>> | null | undefined): FeatureSwitches {
  const out = { ...DEFAULT_FEATURE_SWITCHES };
  for (const def of FEATURE_REGISTRY) {
    const value = stored?.[def.key];
    if (typeof value === 'boolean') out[def.key] = value;
  }
  return out;
}

/** Required features that are off (directly or through their own requirements), in registry order. */
export function blockedBy(key: FeatureKey, stored: FeatureSwitches): FeatureKey[] {
  const out: FeatureKey[] = [];
  const seen = new Set<FeatureKey>();
  const walk = (k: FeatureKey) => {
    for (const req of featureDefinition(k).requires) {
      if (seen.has(req)) continue;
      seen.add(req);
      if (!stored[req]) out.push(req);
      walk(req);
    }
  };
  walk(key);
  return FEATURE_KEYS.filter((k) => out.includes(k));
}

/** On only while its own switch and every requirement are on (wiki §2.2). */
export function effectiveSwitches(stored: FeatureSwitches): FeatureSwitches {
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, stored[k] && blockedBy(k, stored).length === 0])) as FeatureSwitches;
}

/** Features that go dark with `key` (they require it, directly or not). */
export function dependantsOf(key: FeatureKey): FeatureKey[] {
  return FEATURE_KEYS.filter((k) => k !== key && blockedBy(k, { ...DEFAULT_FEATURE_SWITCHES, ...allOn(), [key]: false }).includes(key));
}

function allOn(): FeatureSwitches {
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) as FeatureSwitches;
}

/**
 * Turns `/api/me/features` keys off where their switch is off. Keys no switch covers pass through,
 * so configuration, tier and role still decide them.
 */
export function applySwitchesToUserFeatures<T extends Partial<Record<UserFeatureKey, boolean>>>(features: T, effective: FeatureSwitches): T {
  const out = { ...features };
  for (const def of FEATURE_REGISTRY) {
    if (effective[def.key]) continue;
    for (const k of def.userFeatureKeys) if (k in out) (out as Record<string, boolean>)[k] = false;
  }
  return out;
}

/** The switch that covers a `/api/me/features` key, if any. */
export function switchForUserFeature(key: UserFeatureKey): FeatureKey | null {
  return FEATURE_REGISTRY.find((d) => d.userFeatureKeys.includes(key))?.key ?? null;
}

/** "{name} isn’t available right now." in the given language, or the entry's own message. */
export function featureOffMessage(key: FeatureKey | null | undefined, lang: 'en' | 'ar'): string {
  if (!key || !isFeatureKey(key)) return lang === 'ar' ? 'هذه الميزة غير متاحة الآن.' : 'This feature isn’t available right now.';
  const def = featureDefinition(key);
  if (def.offMessage) return def.offMessage[lang];
  return lang === 'ar' ? `ميزة «${def.name.ar}» غير متاحة الآن.` : `${def.name.en} isn’t available right now.`;
}

/** Of `keys` (USER_FEATURE_KEYS), those neither switched nor automatic (registry test: none). */
export function uncoveredUserFeatureKeys(keys: readonly UserFeatureKey[]): UserFeatureKey[] {
  const covered = new Set<string>(FEATURE_REGISTRY.flatMap((d) => d.userFeatureKeys));
  return keys.filter((k) => !covered.has(k) && !(k in AUTOMATIC_FEATURE_KEYS));
}

/**
 * What a switch that is on still needs before it works (the Features page's "Needs setup" line;
 * api-videos and admin-api decide `ready`, wiki AUN-FEATURES §3).
 */
export const FEATURE_SETUP_NOTES: Readonly<Partial<Record<FeatureKey, FeatureText>>> = Object.freeze({
  youtubeImport: { en: 'Needs the Google client ID and secret.', ar: 'يحتاج إلى معرّف عميل جوجل وكلمته السرية.' },
  audioTracks: { en: 'Needs the media transcoder.', ar: 'يحتاج إلى خدمة تحويل الوسائط.' },
  shortsExtract: { en: 'Needs the private media bucket and the transcode queue.', ar: 'يحتاج إلى حاوية الوسائط الخاصة وطابور التحويل.' },
  shortsSuggest: { en: 'Needs Shorts from videos set up and the processing queue.', ar: 'يحتاج إلى إعداد صنع المقاطع القصيرة وطابور المعالجة.' },
  shortsSuggestAuto: { en: 'Needs Shorts from videos set up and the processing queue.', ar: 'يحتاج إلى إعداد صنع المقاطع القصيرة وطابور المعالجة.' },
  live: { en: 'Needs a live provider that can take streams.', ar: 'يحتاج إلى مزوّد بث مباشر يستقبل البث.' },
  captionsTranscribe: { en: 'Needs a monthly caption budget.', ar: 'يحتاج إلى ميزانية شهرية للترجمة النصية.' },
  captionsTranslate: { en: 'Needs a monthly caption budget.', ar: 'يحتاج إلى ميزانية شهرية للترجمة النصية.' },
  inlineTranslate: { en: 'Needs a daily allowance and a monthly budget.', ar: 'يحتاج إلى حصة يومية وميزانية شهرية.' },
  viewerTranslatedTitles: { en: 'Needs a monthly translation budget.', ar: 'يحتاج إلى ميزانية شهرية للترجمة.' },
  quranEditions: { en: 'Needs the Quran Foundation credentials.', ar: 'يحتاج إلى بيانات اعتماد مؤسسة القرآن.' },
  recitationTools: { en: 'Needs a fresh Quran Foundation copy.', ar: 'يحتاج إلى نسخة حديثة من مؤسسة القرآن.' },
  socialAutopost: { en: 'Needs at least one network connected and on.', ar: 'يحتاج إلى شبكة واحدة على الأقل مربوطة ومفعّلة.' },
  aiCategorySuggest: { en: 'Needs the category suggestion queue.', ar: 'يحتاج إلى طابور اقتراح التصنيفات.' },
  siteDomains: { en: 'Needs own-domain hosting set up.', ar: 'يحتاج إلى إعداد استضافة النطاقات الخاصة.' },
  newsletter: { en: 'Needs an email sending key.', ar: 'يحتاج إلى مفتاح لإرسال البريد.' },
});

/** What api-videos reports per switch for the Features page (GET /internal/admin/features/state). */
export interface FeatureStateReport {
  /** The old setting's value for switches that have one (used while a switch has no row) */
  legacy: Partial<Record<FeatureKey, boolean>>;
  /** Set up enough to work when on; null: decided elsewhere (newsletter: admin-api) */
  ready: Partial<Record<FeatureKey, boolean | null>>;
}
