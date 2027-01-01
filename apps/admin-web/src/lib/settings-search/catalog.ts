/**
 * Every setting an admin can search for and jump to (AUN-960): the third level of SETTINGS_REGISTRY
 * (lib/settings-relations.ts), which knows the pages and their sections but not the switches, numbers and fields
 * in them. Page, section, anchor and access come from that registry; names and descriptions are the message keys
 * the pages themselves show, and lists (features, limits, providers) come from the lists the pages map over, so
 * nothing here repeats a text. Only the related words people type are written here.
 *
 * A setting's `name` is the end of its mark on the page: `caption-budget` + `monthlyBudget` is the element with
 * data-setting="caption-budget.monthlyBudget". test/settings-search-coverage.test.ts fails when a control has no
 * entry, an entry has no control, or a page and its entry disagree about who may open it.
 *
 * Read on the server only (build.ts); the browser gets the finished index when the search first opens.
 */
import {
  AD_PLATFORMS,
  AD_PLATFORM_LABELS,
  ALERT_RECIPIENT_KINDS,
  APP_CONFIG_PLATFORMS,
  CF_METERS,
  COMMUNITY_GUIDELINES_AR,
  COMMUNITY_GUIDELINES_EN,
  COMMUNITY_GUIDELINES_SECTIONS,
  COST_ALERT_KINDS,
  COST_RATE_KEYS,
  EDGE_RATE_LIMIT_NAMES,
  EMAIL_TEMPLATE_KEYS,
  FEATURE_KEYS,
  FEATURED_SURFACES,
  FEATURE_GROUP_TEXT,
  JOB_PIPELINES,
  PAYMENT_CREDENTIAL_FIELDS,
  PAYMENT_PROVIDERS,
  SOCIAL_NETWORKS,
  WORKFLOW_ACTIONS,
  WORKFLOW_ACTION_TYPES,
  featureDefinition,
  type PaymentProviderId,
} from '@al-ummah/shared-types';
import type { MessageKey } from '@/i18n/translate';
import { POLICY_GROUPS } from '@/app/(protected)/moderation/ai/settings/policy-groups';
import { hasCredentials, hasLiveMode } from '@/lib/payments';
import type { SettingAccessRule, SettingId } from '@/lib/settings-relations';

/** A text in both languages: a message, a message with other texts in it, several texts in one, or the texts themselves */
export type SearchText = MessageKey | { readonly parts: readonly SearchText[] } | { readonly key: MessageKey; readonly with: Readonly<Record<string, SearchText>> } | { readonly en: string; readonly ar: string };

export interface SettingEntry {
  readonly name: string;
  readonly label: SearchText;
  /** What the setting is for, when the page's own label ("Day", "Allowed") only makes sense in its place there */
  readonly of?: SearchText;
  /** The page's hint about it: searched, never shown */
  readonly help?: readonly SearchText[];
  /** Related words in English and Arabic */
  readonly words?: string;
  /** Needs more than its section does */
  readonly access?: SettingAccessRule;
  /** Query its place on the page needs, besides the section's */
  readonly query?: Readonly<Record<string, string>>;
  /** Its element's id, when it is not `<section>.<name>` */
  readonly anchor?: string;
}

export interface SettingSection {
  /** A section of SETTINGS_REGISTRY… */
  readonly section?: SettingId;
  /** …or one that has no related settings, so the registry does not hold it */
  readonly place?: { readonly route: string; readonly anchor: string; readonly query?: Readonly<Record<string, string>>; readonly page: MessageKey; readonly access: SettingAccessRule };
  /** The section's name as its page shows it; the registry's by default */
  readonly title?: SearchText;
  readonly help?: readonly SearchText[];
  readonly words?: string;
  readonly settings: readonly SettingEntry[];
  /** False: the section is not a result of its own, because its only settings are */
  readonly listed?: boolean;
}

const k = (key: string) => key as MessageKey;
const filled = (key: string, params: Readonly<Record<string, SearchText>>): SearchText => ({ key: k(key), with: params });
/** Several fields of one page whose messages are `<prefix>.<name>` */
const fields = (prefix: string, names: readonly string[], more: Readonly<Record<string, Omit<SettingEntry, 'name' | 'label'>>> = {}): SettingEntry[] =>
  names.map((name) => ({ name, label: k(`${prefix}.${name}`), ...more[name] }));

const ON_OFF = 'switch turn on off enable disable تشغيل إيقاف تفعيل تعطيل';
const MONEY = 'cost spend money cap limit dollars تكلفة إنفاق مال سقف حد دولار';

const LIVE_PROVIDERS = ['bunny', 'selfhosted'] as const;
const LIVE_RATES = ['perStreamHourUsd', 'perDeliveredGbUsd', 'perMillionRequestsUsd', 'perStoredGbMonthUsd'] as const;
const MEDIA_PROVIDERS = ['bunny', 'r2'] as const;
const DOWNLOAD_APPS = ['viewer', 'studio', 'tools'] as const;
const DOWNLOAD_PLATFORMS = APP_CONFIG_PLATFORMS.filter((p) => p === 'windows' || p === 'macos' || p === 'linux' || p === 'android');
const REVIEW_RISKS = ['autoApproveRisk', 'nsfwClear', 'nsfwScreen', 'nsfwHit', 'escalate', 'textFlag'] as const;

/** Notification kinds an admin can also get by e-mail, with who gets them (admin-api lib/admin-notifications.ts) */
const NOTIFICATION_EMAILS: Readonly<Record<string, SettingAccessRule>> = {
  releases: 'settings', costs: 'ops', errors: 'errors', contact: 'contact', reports: 'any_admin', approvals: 'any_admin', tiers: 'any_admin',
};

const rateLabel = (key: string): MessageKey => k(Object.hasOwn(CF_METERS, key) ? `costs.cloudflare.meters.${key}` : `costs.rates.keys.${key}`);

const RULE_WORDS = 'app config remote flag value إعداد عن بعد مفتاح قيمة';
const ruleFields = (kind: 'config' | 'flags'): SettingEntry[] => {
  const of = k(`appConfig.tabs.${kind}`);
  const all: SettingEntry[] = [
    { name: 'key', label: 'appConfig.key', help: ['appConfig.keyHint'] },
    ...(kind === 'flags' ? [{ name: 'enabled', label: k('appConfig.enabled'), words: ON_OFF }] : [{ name: 'value', label: k('appConfig.value') }]),
    { name: 'platforms', label: 'appConfig.platforms', words: 'ios android desktop أندرويد آيفون' },
    { name: 'apps', label: 'appConfig.apps' },
    { name: 'minVersion', label: 'appConfig.minVersion', help: ['appConfig.versionHint'] },
    { name: 'maxVersion', label: 'appConfig.maxVersion', help: ['appConfig.versionHint'] },
    { name: 'locales', label: 'appConfig.locales', help: ['appConfig.localesHint'], words: 'languages لغات' },
    { name: 'rollout', label: 'appConfig.rollout', help: ['appConfig.rolloutHint'], words: 'percent gradual release نسبة تدريجي' },
    { name: 'note', label: 'appConfig.note', help: ['appConfig.noteHint'] },
  ];
  return all.map((f) => ({ ...f, name: `${kind}.${f.name}`, of, query: { tab: kind } }));
};

const paymentFields = (id: PaymentProviderId): SettingEntry[] => {
  const spec = PAYMENT_PROVIDERS[id];
  const name = { en: spec.name, ar: id === 'fake' ? 'المزوّد التجريبي' : spec.name };
  const at = (field: string, label: SearchText, more: Omit<SettingEntry, 'name' | 'label'> = {}): SettingEntry => ({ name: `${id}.${field}`, label, of: name, ...more });
  return [
    { name: `${id}.enabled`, label: filled('payments.provider.switchLabel', { provider: name }), words: `checkout billing دفع فوترة ${ON_OFF}` },
    ...(hasLiveMode(id) ? [at('mode', 'payments.provider.mode', { help: ['payments.provider.modeHint'], words: 'test live sandbox تجريبي حقيقي' })] : []),
    ...spec.settings.map((s) => at(s.key, k(`payments.provider.settings.${s.key}`), { help: [k(`payments.provider.settingHints.${s.key}`)], words: 'account id merchant تاجر حساب' })),
    ...(hasCredentials(id)
      ? PAYMENT_CREDENTIAL_FIELDS.map((f) => at(f, k(`payments.provider.credentialFields.${f}`), { help: [f === 'webhookSecret' ? 'payments.provider.webhookHint' : 'payments.provider.credentialsHint'], words: 'key secret token password مفتاح سر رمز' }))
      : []),
  ];
};

const tier = (name: string, label: string, help?: string, more: Omit<SettingEntry, 'name' | 'label' | 'help'> = {}): SettingEntry => ({ name, label: k(`creators.${label}`), ...(help ? { help: [k(`creators.${help}`)] } : {}), ...more });
const LIVE_TIER = 'live stream broadcast بث مباشر';
const AGENT_TIER = 'ai agent assistant mcp api وكيل ذكاء اصطناعي';
const SHORTS_TIER = 'clips reels short videos مقاطع قصيرة';

export const SETTINGS_CATALOG: readonly SettingSection[] = [
  // Platform settings
  {
    section: 'platform-download-rate-limit',
    help: ['platformSettings.downloadRateLimitSubtitle'],
    words: 'downloads offline throttle تنزيل تحميل',
    settings: [
      { name: 'perDay', label: 'platformSettings.downloadRateLimitPerDay', help: ['platformSettings.downloadRateLimitPerDayHint'], words: 'daily download limit max videos حد التنزيل اليومي أقصى' },
      { name: 'burst', label: 'platformSettings.downloadRateLimitBurst', help: ['platformSettings.downloadRateLimitBurstHint'], words: 'download limit per minute speed حد التنزيل في الدقيقة' },
    ],
  },
  {
    section: 'platform-rate-limits',
    help: ['platformSettings.rateLimitsSubtitle'],
    words: 'throttle abuse spam flood per minute too many requests حدود المعدل إساءة إغراق',
    settings: EDGE_RATE_LIMIT_NAMES.map((name) => ({
      name,
      label: k(`platformSettings.rateLimitNames.${name}`),
      of: 'relatedSettings.items.platformRateLimits' as MessageKey,
      help: ['platformSettings.rateLimitHint' as MessageKey],
      words: 'rate limit per minute throttle حد في الدقيقة',
    })),
  },
  {
    section: 'platform-community-uploads',
    help: ['platformSettings.communityUploadsSubtitle'],
    words: 'upload size max file image photo picture gif post حجم الرفع أقصى حجم ملف صورة منشور',
    settings: [
      { name: 'image', label: 'platformSettings.communityUploadsImage', help: ['platformSettings.communityUploadsHint'], words: 'upload size max file photo picture mb megabytes حجم الرفع أقصى حجم الملف صورة ميغابايت' },
      { name: 'gif', label: 'platformSettings.communityUploadsGif', help: ['platformSettings.communityUploadsHint'], words: 'upload size max file animated mb megabytes حجم الرفع أقصى حجم الملف متحركة ميغابايت' },
    ],
  },
  {
    section: 'platform-collaborators',
    help: ['platformSettings.collaboratorLimitSubtitle'],
    listed: false,
    settings: [{ name: 'max', label: 'platformSettings.collaboratorLimitMax', help: ['platformSettings.collaboratorLimitSubtitle', 'platformSettings.collaboratorLimitHint'], words: 'maximum limit co-authors guests shared video شركاء حد أقصى' }],
  },
  {
    section: 'platform-notification-menu',
    listed: false,
    settings: [{ name: 'menuOpen', label: 'platformSettings.menuOpenLegend', help: ['platformSettings.menuOpenSeenHint', 'platformSettings.menuOpenReadHint'], words: 'bell notifications mark read seen badge جرس إشعارات مقروء' }],
  },
  {
    section: 'platform-alert-recipients',
    help: ['alertRecipients.subtitle'],
    words: 'email addresses who gets alerts عناوين بريد من يستلم التنبيهات',
    settings: ALERT_RECIPIENT_KINDS.map((kind) => ({
      name: kind,
      label: k(`alertRecipients.kinds.${kind}.title`),
      of: 'relatedSettings.items.platformAlertRecipients' as MessageKey,
      help: [k(`alertRecipients.kinds.${kind}.help`)],
      words: 'email address send to recipient بريد عنوان مستلم',
    })),
  },
  {
    section: 'platform-retention',
    help: ['platformSettings.retentionSubtitle'],
    words: 'deleted trash recycle bin keep days purge محذوف سلة مهملات مدة الحفظ',
    settings: [
      { name: 'restore', label: 'platformSettings.retentionRestore', help: ['platformSettings.retentionRestoreHint'], words: 'deleted trash undo recycle bin days purge محذوف سلة استعادة أيام' },
      { name: 'errors', label: 'platformSettings.retentionErrors', words: 'logs errors keep days سجل أخطاء مدة أيام' },
    ],
  },
  {
    section: 'platform-qaf',
    help: ['qafSettings.subtitle'],
    words: 'quran foundation api key quota مؤسسة القرآن مفتاح حصة',
    settings: [
      { name: 'key', label: 'qafSettings.key', help: ['qafSettings.keyHint'], words: 'quran foundation secret token credential مؤسسة القرآن سر رمز' },
      ...['userMinute', 'globalMinute', 'userWeek', 'globalWeek'].map((name) => ({
        name,
        label: k(`qafSettings.${name}`),
        of: 'relatedSettings.items.platformQaf' as MessageKey,
        ...(name.endsWith('Week') ? { help: ['qafSettings.weeklyHint' as MessageKey] } : {}),
        words: 'quran foundation rate limit quota حد حصة القرآن',
      })),
    ],
  },
  {
    section: 'platform-youtube-import',
    help: ['youtubeImport.intro'],
    words: 'google import migrate channel استيراد نقل يوتيوب جوجل',
    settings: [
      { name: 'clientId', label: 'youtubeImport.clientId', of: { en: 'YouTube import', ar: 'النقل من يوتيوب' }, help: ['youtubeImport.clientIdHint'], words: 'google oauth import جوجل استيراد' },
      { name: 'clientSecret', label: 'youtubeImport.secret', of: { en: 'YouTube import', ar: 'النقل من يوتيوب' }, words: 'google oauth import key password جوجل استيراد مفتاح سر' },
    ],
  },
  {
    section: 'platform-credentials',
    help: ['platformCredentials.intro'],
    words: 'api key token secret rotate password مفتاح رمز سر تدوير',
    settings: [
      { name: 'cloudflare-media', label: 'platformCredentials.cloudflareMediaTitle', words: 'api key token secret rotate r2 stream مفتاح رمز سر تدوير' },
      { name: 'cloudflare-token-manager', label: 'platformCredentials.tokenManagerTitle', words: 'api key secret rotate create مفتاح سر تدوير إنشاء' },
    ],
  },
  // Captions and translation
  {
    section: 'caption-budget',
    help: ['captionSettings.budgetHint'],
    words: 'subtitles whisper ai spend ترجمة تفريغ إنفاق',
    settings: [
      { name: 'monthlyBudget', label: 'captionSettings.monthlyBudget', of: 'captionSettings.budgetTitle', help: ['captionSettings.budgetHint'], words: `subtitles transcription ai ${MONEY}` },
      { name: 'dailyShare', label: 'captionSettings.dailyShare', of: 'captionSettings.budgetTitle', help: ['captionSettings.dailyShareHint'], words: `subtitles per day percent نسبة يومي ${MONEY}` },
    ],
  },
  {
    section: 'caption-transcription',
    help: ['captionSettings.transcriptionHint'],
    words: 'subtitles speech to text whisper cc نص تفريغ كلام',
    settings: [
      { name: 'model', label: 'captionSettings.asrModel', words: 'whisper ai speech to text subtitles ذكاء اصطناعي تفريغ' },
      { name: 'sourceLanguage', label: 'captionSettings.sourceLanguage', help: ['captionSettings.sourceLanguageHint'], words: 'detect spoken language subtitles لغة الكلام اكتشاف' },
      { name: 'autoTranscribe', label: 'captionSettings.autoTranscribe', help: ['captionSettings.autoTranscribeHint'], words: `automatic subtitles captions تلقائي ${ON_OFF}` },
      { name: 'anyLength', label: 'captionSettings.maxVideoMinutesNone', help: ['captionSettings.maxVideoMinutesHint'], words: 'unlimited length duration بلا حد المدة' },
      { name: 'maxVideoMinutes', label: 'captionSettings.maxVideoMinutes', help: ['captionSettings.maxVideoMinutesHint'], words: 'maximum length duration long video limit أقصى مدة طول المرئي' },
    ],
  },
  {
    section: 'caption-translation',
    help: ['captionSettings.translationHint'],
    words: 'subtitles languages translate ترجمة لغات',
    settings: [
      { name: 'languages', label: 'captionSettings.languagesTitle', help: ['captionSettings.languagesHint'], words: 'subtitles target translate into اللغات الهدف ترجمة إلى' },
      { name: 'languageCap', label: 'captionSettings.languageCap', help: ['captionSettings.languageCapHint'], words: 'maximum limit languages أقصى حد لغات' },
      { name: 'model', label: 'captionSettings.model', of: 'captionSettings.translationTitle', words: 'ai llm translate ذكاء اصطناعي' },
      { name: 'fallbackModel', label: 'captionSettings.fallbackModel', of: 'captionSettings.translationTitle', words: 'ai backup second translate احتياطي ذكاء اصطناعي' },
    ],
  },
  {
    section: 'caption-deepl',
    help: ['captionSettings.deeplHint'],
    words: 'translate engine ترجمة محرك ديب إل',
    settings: [
      { name: 'deepl', label: 'captionSettings.deepl', help: ['captionSettings.deeplHint'], words: `translate engine ديب إل ترجمة ${ON_OFF}` },
      { name: 'deeplLanguages', label: 'captionSettings.deeplLanguages', help: ['captionSettings.deeplLanguagesHint'], words: 'translate ديب إل ترجمة' },
    ],
  },
  {
    place: { route: '/captions-settings/deepl-key', anchor: 'deepl-key', page: 'nav.captionSettings', access: 'super_admin' },
    title: 'captionSettings.deeplKey.title',
    listed: false,
    settings: [{ name: 'key', label: 'captionSettings.deeplKey.title', help: ['captionSettings.deeplKey.intro'], words: 'api secret token credential translate رمز سر ترجمة ديب إل' }],
  },
  {
    section: 'caption-inline',
    help: ['captionSettings.inlineHint'],
    words: 'translate button titles descriptions زر الترجمة عناوين أوصاف',
    settings: [
      { name: 'dailyItems', label: 'captionSettings.dailyItems', of: 'captionSettings.inlineTitle', help: ['captionSettings.inlineHint'], words: 'translate button limit quota titles descriptions حد حصة ترجمة العناوين' },
      { name: 'inlineBudget', label: 'captionSettings.inlineBudget', of: 'captionSettings.inlineTitle', help: ['captionSettings.inlineHint'], words: `translate button titles ${MONEY}` },
    ],
  },
  {
    section: 'caption-quran',
    help: ['captionSettings.quranHint'],
    words: 'mushaf translation meaning ayah ترجمة معاني آيات مصحف',
    settings: [{ name: 'add', label: { en: 'Add a Quran edition for a language', ar: 'إضافة ترجمة للقرآن بلغة' }, help: ['captionSettings.quranHint'], words: 'mushaf translation meaning choose ترجمة معاني اختيار', access: 'settings' }],
  },
  {
    place: { route: '/translations', anchor: 'guidelines-sections', query: { section: 'communityGuidelines' }, page: 'nav.translations', access: 'super_admin' },
    title: 'translations.guidelines.title',
    help: ['translations.guidelines.intro'],
    words: `rules policy hide show ${ON_OFF} قواعد سياسة إخفاء إظهار`,
    settings: COMMUNITY_GUIDELINES_SECTIONS.map((name) => ({
      name,
      label: { en: COMMUNITY_GUIDELINES_EN.sections[name].heading, ar: COMMUNITY_GUIDELINES_AR.sections[name].heading },
      words: `hide show ${ON_OFF} إخفاء إظهار`,
    })),
  },
  { section: 'translations-languages', words: 'locale interface site language add english arabic لغة الواجهة إضافة لغة', settings: [] },
  // Costs
  {
    place: { route: '/costs/alerts', anchor: 'my-alerts', page: 'nav.costs', access: 'ops' },
    title: 'costs.alerts.title',
    help: ['costs.alerts.note'],
    words: 'email me notify بريد أبلغني',
    settings: [
      ...COST_ALERT_KINDS.map((kind) => ({ name: kind, label: k(`costs.alerts.kinds.${kind}`), of: 'costs.alerts.title' as MessageKey, words: 'email me cost notification subscribe بريد تكاليف إشعار اشتراك' })),
      { name: 'language', label: 'emailLanguage.legend', of: 'costs.alerts.title', words: 'english arabic عربي إنجليزي' },
    ],
  },
  {
    section: 'costs-thresholds',
    title: 'costs.thresholds.title',
    help: ['costs.thresholds.note'],
    words: `budget warning ميزانية تحذير ${MONEY}`,
    settings: [
      { name: 'budgetUsd', label: 'costs.thresholds.budgetUsd', of: 'nav.costs', help: ['costs.thresholds.budgetUsdHelp'], words: MONEY },
      { name: 'billingCycleStartDay', label: 'costs.thresholds.billingCycleStartDay', help: ['costs.thresholds.billingCycleStartDayHelp'], words: 'invoice month date فاتورة شهر تاريخ' },
      { name: 'budgetLevels', label: 'costs.thresholds.budgetLevels', help: ['costs.thresholds.budgetLevelsHelp'], words: 'percent warn thresholds نسبة تحذير' },
      { name: 'projectedAlert', label: 'costs.thresholds.projectedAlert', words: `forecast توقع ${ON_OFF}` },
      { name: 'spikeFactor', label: 'costs.thresholds.spikeFactor', of: 'costs.thresholds.spikeTitle', help: ['costs.thresholds.spikeFactorHelp'], words: 'spike sudden increase cost ارتفاع مفاجئ تكلفة' },
      { name: 'spikeBaselineDays', label: 'costs.thresholds.spikeBaselineDays', of: 'costs.thresholds.spikeTitle', help: ['costs.thresholds.spikeBaselineDaysHelp'], words: 'spike baseline ارتفاع متوسط' },
      { name: 'spikeMinUsd', label: 'costs.thresholds.spikeMinUsd', help: ['costs.thresholds.spikeMinUsdHelp'], words: 'spike ارتفاع' },
      { name: 'spikeTotalMinUsd', label: 'costs.thresholds.spikeTotalMinUsd', help: ['costs.thresholds.spikeTotalMinUsdHelp'], words: 'spike ارتفاع' },
      { name: 'digestEnabled', label: 'costs.thresholds.digestEnabled', words: `summary email report ملخص بريد تقرير ${ON_OFF}` },
      { name: 'digestWeekday', label: 'costs.thresholds.digestWeekday', of: 'costs.thresholds.digestTitle', words: 'weekday summary email يوم الأسبوع ملخص' },
      { name: 'digestHour', label: 'costs.thresholds.digestHour', of: 'costs.thresholds.digestTitle', words: 'time summary email وقت ملخص' },
      { name: 'resendPlan', label: 'costs.thresholds.resendPlan', help: ['costs.thresholds.resendPlanHelp'], words: 'email sending subscription بريد إرسال اشتراك' },
    ],
  },
  {
    place: { route: '/costs/rates', anchor: 'costs-plans-setting', page: 'nav.costs', access: 'super_admin' },
    title: 'costs.ledger.plans.title',
    help: ['costs.ledger.plans.note'],
    settings: ['workers_paid', 'r2_paid'].map((name) => ({ name, label: k(`costs.ledger.plans.keys.${name}`), of: 'costs.ledger.plans.title' as MessageKey, words: 'cloudflare subscription free paid اشتراك مجاني مدفوع' })),
  },
  {
    place: { route: '/costs/rates', anchor: 'rates', page: 'nav.costs', access: 'super_admin' },
    title: 'costs.rates.title',
    help: ['costs.rates.note'],
    words: 'price per unit vendor سعر الوحدة مزود',
    settings: [
      ...COST_RATE_KEYS.map((key) => ({ name: key, label: rateLabel(key), of: { en: 'Rate', ar: 'سعر' }, words: 'price per unit cost سعر الوحدة تكلفة' })),
      { name: 'schedule', label: 'costs.rates.addTitle', help: ['costs.rates.scheduledNote'], words: 'future price change date تغيير السعر مستقبل تاريخ' },
    ],
  },
  {
    section: 'costs-connections',
    title: 'costs.connections.title',
    help: ['costs.connections.note'],
    words: 'api key token billing مفتاح رمز فوترة',
    settings: ['cloudflare', 'cloudflare_old', 'bunny', 'resend'].map((name) => ({ name, label: k(`costs.connections.providers.${name}`), of: { en: 'Billing key', ar: 'مفتاح الفوترة' }, help: ['costs.connections.keyHelp' as MessageKey], words: 'api token secret billing connect رمز سر فوترة ربط' })),
  },
  { section: 'costs-fixed', title: 'subPages.costs.fixed', words: 'subscription monthly bill add اشتراك شهري فاتورة إضافة', settings: [] },
  {
    place: { route: '/operations/d1', anchor: 'd1-limits', page: 'nav.operations', access: 'super_admin' },
    title: { en: 'Database size limits', ar: 'حدود حجم قواعد البيانات' },
    help: ['costs.databases.limits.note'],
    settings: ['perDb', 'account'].map((name) => ({ name, label: k(`costs.databases.limits.${name}`), of: { en: 'Database size limit', ar: 'حد حجم قواعد البيانات' }, words: 'd1 storage size gb قاعدة بيانات تخزين حجم' })),
  },
  {
    place: { route: '/operations/d1', anchor: 'capacity-rules', page: 'nav.operations', access: 'super_admin' },
    title: 'costs.databases.rules.title',
    settings: [
      { name: 'storage_pct', label: { en: 'Warn when one database is this full (%)', ar: 'نبّه عندما تمتلئ قاعدة بيانات بهذه النسبة (٪)' }, words: 'd1 capacity storage سعة تخزين' },
      { name: 'storage_days_to_70', label: { en: 'Warn this many days before a database is nearly full', ar: 'نبّه قبل امتلاء قاعدة البيانات بهذا العدد من الأيام' }, words: 'd1 capacity forecast سعة توقع' },
      { name: 'busy_pct', label: { en: 'Warn when a database is this busy (%)', ar: 'نبّه عندما تنشغل قاعدة بيانات بهذه النسبة (٪)' }, words: 'd1 load cpu latency حمل بطء' },
      { name: 'account_storage_pct', label: { en: 'Warn when all databases together are this full (%)', ar: 'نبّه عندما تمتلئ كل قواعد البيانات معًا بهذه النسبة (٪)' }, words: 'd1 account capacity storage الحساب سعة تخزين' },
    ],
  },
  { section: 'operations-jobs-actions', title: 'jobsDash.settings.title', help: ['jobsDash.settings.intro'], words: 'queue rerun طابور إعادة تشغيل',
    settings: JOB_PIPELINES.map((name) => ({ name, label: k(`jobsDash.pipelines.${name}`), of: 'jobsDash.settings.title' as MessageKey, words: `jobs queue rerun مهام طابور ${ON_OFF}` })) },
  { section: 'operations-agents', title: 'relatedSettings.items.operationsAgents', words: 'ai agent ban block api mcp حظر وكيل منع', settings: [] },
  // Media
  {
    section: 'media-providers',
    title: 'mediaProviders.title',
    help: ['mediaProviders.intro'],
    words: 'bunny r2 cdn storage delivery تخزين توصيل شبكة',
    settings: [
      ...MEDIA_PROVIDERS.map((p) => ({ name: `provider.${p}`, label: filled('mediaProviders.toggleLabel', { provider: k(`mediaProviders.${p}`) }), help: ['mediaProviders.providersHint' as MessageKey], words: `cdn provider مزود ${ON_OFF}` })),
      { name: 'ingest', label: 'mediaProviders.ingestLegend', help: ['mediaProviders.ingestHint'], words: 'upload new videos stored transcode رفع مرئيات جديدة تخزين' },
      { name: 'strategy', label: 'mediaProviders.playbackLegend', of: 'mediaProviders.title', help: ['mediaProviders.strategyPriorityHint', 'mediaProviders.strategyWeightedHint'], words: 'split priority weighted traffic توزيع أولوية مشاهدة' },
      { name: 'order', label: 'mediaProviders.orderLegend', of: 'mediaProviders.title', help: ['mediaProviders.orderHint'], words: 'first priority weight ترتيب أولوية وزن' },
      { name: 'assign', label: 'mediaProviders.assignLegend', of: 'mediaProviders.title', help: ['mediaProviders.assignVideoHint', 'mediaProviders.assignViewHint'], words: 'per video per view split لكل مرئي لكل مشاهدة' },
      { name: 'healthEnabled', label: 'mediaProviders.healthEnabled', help: ['mediaProviders.healthEnabledHint'], words: `failover health check outage فحص الصحة تحويل عند العطل ${ON_OFF}` },
      ...fields('mediaProviders', ['failureThreshold', 'windowMinutes', 'probeFailures', 'cooldownMinutes'], Object.fromEntries(['failureThreshold', 'windowMinutes', 'probeFailures', 'cooldownMinutes'].map((n) => [n, { of: { en: 'Failing provider', ar: 'المزوّد المتعثّر' }, words: 'health check failover provider فحص الصحة تحويل مزود' }]))),
      { name: 'thumbnails', label: 'mediaProviders.thumbnailsLegend', of: 'mediaProviders.title', help: ['mediaProviders.thumbnailsHint'], words: 'posters cover images صور مصغرة أغلفة' },
      { name: 'channels', label: 'mediaProviders.channelsLegend', of: 'mediaProviders.title', help: ['mediaProviders.channelsHint'], words: 'per channel exception override استثناء قناة' },
    ],
  },
  {
    section: 'media-r2-transcode',
    title: 'mediaProviders.r2SettingsTitle',
    help: ['mediaProviders.r2SettingsIntro'],
    words: 'encode transcoder containers ترميز',
    settings: [
      { name: 'min', label: 'mediaDelivery.limitMinLabel', of: 'mediaDelivery.limitTitle', help: ['mediaDelivery.limitHelp'], words: 'transcode encode parallel concurrent ترميز متزامن' },
      { name: 'max', label: 'mediaDelivery.limitMaxLabel', of: 'mediaDelivery.limitTitle', help: ['mediaDelivery.limitHelp'], words: 'transcode encode parallel concurrent ترميز متزامن' },
      { name: 'longVideos', label: 'mediaDelivery.longVideosEnabled', help: ['mediaDelivery.longVideosIntro'], words: `split transcode تقسيم ترميز طويلة ${ON_OFF}` },
      { name: 'machines', label: 'mediaDelivery.longVideosMachines', help: ['mediaDelivery.longVideosHelp'], words: 'long videos split parallel containers طويلة تقسيم' },
      { name: 'retentionDays', label: 'mediaDelivery.originalsRetentionLabel', of: 'mediaDelivery.originalsTitle', help: ['mediaDelivery.originalsHelp'], words: 'source file upload keep delete ملف أصلي حفظ حذف' },
      { name: 'maxDays', label: 'mediaDelivery.originalsMaxLabel', of: 'mediaDelivery.originalsTitle', help: ['mediaDelivery.originalsHelp'], words: 'source file upload keep delete ملف أصلي حفظ حذف' },
    ],
  },
  {
    place: { route: '/media/troubleshooting', anchor: 'transcode-troubleshooting', page: 'nav.media', access: 'super_admin' },
    title: 'transcodeTroubleshoot.title',
    listed: false,
    settings: [{ name: 'token', label: 'transcodeTroubleshoot.tokenTitle', of: 'transcodeTroubleshoot.title', words: 'api key secret logs container مفتاح سر سجلات' }],
  },
  // Live
  {
    section: 'live-streaming-routing',
    title: 'live.mode.heading',
    help: ['live.intro'],
    words: 'bunny self-hosted broadcast بث مباشر توزيع',
    settings: [
      { name: 'mode', label: 'live.mode.legend', of: 'nav.liveStreaming', help: ['live.mode.round_robinHelp', 'live.mode.weightedHelp', 'live.mode.only_bunnyHelp', 'live.mode.only_selfhostedHelp'], words: 'round robin weighted provider توزيع مزود' },
      { name: 'split', label: 'live.mode.split', of: 'nav.liveStreaming', help: ['live.mode.weightedHelp'], words: 'weight percent share نسبة وزن' },
    ],
  },
  {
    place: { route: '/live-streaming', anchor: 'live-providers', page: 'nav.liveStreaming', access: 'any_admin' },
    title: { en: 'Live providers', ar: 'مزوّدو البث المباشر' },
    words: 'bunny self-hosted استضافة ذاتية',
    settings: LIVE_PROVIDERS.flatMap((p): SettingEntry[] => {
      const of = p === 'bunny' ? { en: 'Live on Bunny', ar: 'البث على Bunny' } : { en: 'Live on self-hosted', ar: 'البث على الاستضافة الذاتية' };
      return [
        { name: `${p}.enabled`, label: 'live.provider.enabledLabel', of, words: `live provider مزود بث ${ON_OFF}` },
        { name: `${p}.draining`, label: 'live.provider.drainLabel', of, help: ['live.provider.drainHelp'], words: 'live provider stop new streams maintenance إيقاف البثوث الجديدة صيانة' },
        { name: `${p}.note`, label: 'live.provider.note', of, words: 'live provider why سبب مزود' },
        { name: `${p}.maxConcurrent`, label: 'live.provider.maxConcurrent', of, help: ['live.provider.limitHelp'], words: 'live limit simultaneous حد متزامن بث' },
        { name: `${p}.budget`, label: 'live.provider.budget', of, help: ['live.provider.limitHelp'], words: `live ${MONEY}` },
        ...LIVE_RATES.map((r): SettingEntry => ({ name: `${p}.${r}`, label: k(`live.provider.${r}`), of, help: ['live.provider.ratesHelp'], words: 'live rate price cost سعر تكلفة بث' })),
      ];
    }),
  },
  {
    place: { route: '/live-streaming', anchor: 'live-failover', page: 'nav.liveStreaming', access: 'any_admin' },
    title: 'live.failover.heading',
    listed: false,
    settings: [{ name: 'fallback', label: 'live.failover.label', help: ['live.failover.help'], words: `failover backup outage احتياطي عطل ${ON_OFF}` }],
  },
  {
    place: { route: '/live-streaming', anchor: 'live-selfhosted', page: 'nav.liveStreaming', access: 'any_admin' },
    title: 'live.selfhosted.heading',
    settings: [
      { name: 'lowLatency', label: 'live.selfhosted.lowLatency', of: 'nav.liveStreaming', help: ['live.selfhosted.lowLatencyHelp'], words: `delay ll-hls تأخير ${ON_OFF}` },
      { name: 'recordVod', label: 'live.selfhosted.recordVod', of: 'nav.liveStreaming', help: ['live.selfhosted.recordVodHelp'], words: `recording save archive تسجيل أرشيف ${ON_OFF}` },
      { name: 'idleTimeout', label: 'live.selfhosted.idleTimeout', of: 'nav.liveStreaming', help: ['live.selfhosted.idleTimeoutHelp'], words: 'disconnect end stream انقطاع إنهاء البث' },
      { name: 'qoe', label: { en: 'QoE sample rate', ar: 'نسبة عيّنات جودة التجربة' }, of: 'nav.liveStreaming', help: ['live.selfhosted.qoeHelp'], words: 'quality of experience metrics playback جودة قياس' },
    ],
  },
  // Moderation
  {
    section: 'comment-approval',
    listed: false,
    settings: [{ name: 'required', label: 'comments.approvalLabel', help: ['comments.approvalHint'], words: `moderate hold review مراجعة قبل النشر تعليق ${ON_OFF}` }],
  },
  {
    section: 'ai-moderation-caps',
    words: `spend neurons ${ON_OFF}`,
    settings: [
      { name: 'ai-enabled-toggle', label: 'ai.killSwitch', help: ['ai.killSwitchHint'], words: `kill switch ذكاء اصطناعي ${ON_OFF}` },
      { name: 'ai-extensions-toggle', label: 'ai.extensions', help: ['ai.extensionsHint'], words: `ذكاء اصطناعي ${ON_OFF}` },
      { name: 'dailyCap', label: 'ai.dailyCap', of: 'nav.aiModeration', help: ['ai.dailyCapHint'], words: `neurons budget per day يومي ${MONEY}` },
      { name: 'liveChatShare', label: 'ai.liveChatShare', of: 'nav.aiModeration', help: ['ai.liveChatShareHint'], words: 'percent neurons chat نسبة دردشة' },
    ],
  },
  {
    section: 'ai-moderation-policies',
    title: 'ai.policiesTitle',
    help: ['ai.hideHint'],
    words: 'threshold auto hide shadow enforce category حد إخفاء تلقائي فئة',
    settings: POLICY_GROUPS.flatMap((g) => g.categories.map((category) => ({ name: category, label: k(`aiCategory.${category}`), of: 'nav.aiModeration' as MessageKey, words: 'ai moderation policy threshold action auto hide سياسة حد إجراء إخفاء' }))),
  },
  {
    section: 'review-settings',
    words: 'approve before publishing moderation موافقة قبل النشر',
    settings: [
      { name: 'mode', label: 'review.settings.mode', of: 'nav.videoReview', words: 'approve before publishing automatic manual موافقة قبل النشر تلقائي يدوي' },
      { name: 'eta', label: 'review.settings.eta', of: 'nav.videoReview', words: 'waiting time hours expected وقت الانتظار متوقع' },
      { name: 'budget', label: 'review.settings.budget', of: 'nav.videoReview', words: `ai check ${MONEY}` },
      { name: 'retention', label: 'review.settings.retention', of: 'nav.videoReview', words: 'keep days delete frames حفظ أيام حذف' },
      { name: 'exampleDays', label: 'review.settings.exampleDays', of: 'review.settings.examples', help: ['review.settings.examplesHint'], words: 'ai learning training أمثلة تعلم' },
      { name: 'examplesKeep', label: 'review.settings.examplesKeep', of: 'review.settings.examples', help: ['review.settings.examplesHint'], words: 'ai learning training أمثلة تعلم' },
      ...REVIEW_RISKS.map((name) => ({ name, label: k(`review.settings.threshold.${name}`), of: { en: 'Video review threshold', ar: 'عتبة مراجعة المرئيات' }, words: 'video review ai score risk nudity limit درجة خطر حد مراجعة' })),
    ],
  },
  {
    section: 'kids-check-settings',
    title: 'kidsCheck.settings.title',
    words: 'children safe made for kids أطفال آمن',
    settings: [
      { name: 'enabled', label: 'kidsCheck.settings.enabled', of: 'subPages.review.kids', help: ['kidsCheck.settings.enabledHint'], words: `children made for kids أطفال ${ON_OFF}` },
      { name: 'cap', label: 'kidsCheck.settings.cap', of: 'subPages.review.kids', help: ['kidsCheck.settings.capHint'], words: `children made for kids أطفال يومي ${MONEY}` },
    ],
  },
  {
    section: 'age-rules-form',
    title: 'ageRules.agesTitle',
    help: ['ageRules.agesSubtitle'],
    words: 'minimum age children minors birthday عمر أدنى قاصر أطفال تاريخ الميلاد',
    settings: [
      { name: 'liveChat', label: 'ageRules.keyLiveChat', of: 'nav.ageRules', words: 'minimum age years عمر أدنى سنوات' },
      { name: 'support', label: 'ageRules.keySupport', of: 'nav.ageRules', words: 'minimum age years donate عمر أدنى سنوات تبرع' },
      { name: 'ageRestricted', label: 'ageRules.keyAgeRestricted', of: 'nav.ageRules', words: 'minimum age years adult 18 عمر أدنى سنوات بالغ' },
    ],
  },
  {
    section: 'review-alerts-rota',
    help: ['reviewAlerts.subtitle'],
    words: 'on call push reviewer schedule مناوبة مراجع جدول',
    settings: [
      { name: 'enabled', label: 'reviewAlerts.enabled', help: ['reviewAlerts.enabledHint'], words: `push notification إشعار ${ON_OFF}` },
      { name: 'escalateAll', label: 'reviewAlerts.escalateAll', help: ['reviewAlerts.escalateAllHint'], words: 'escalation delay wait تصعيد انتظار' },
      { name: 'escalateSeniors', label: 'reviewAlerts.escalateSeniors', help: ['reviewAlerts.escalateSeniorsHint'], words: 'escalation delay wait تصعيد انتظار' },
      { name: 'owners', label: 'reviewAlerts.ownersTitle', of: 'nav.reviewAlerts', help: ['reviewAlerts.ownersHint'], words: 'escalation people تصعيد أشخاص' },
      { name: 'rota', label: 'reviewAlerts.rotaTitle', help: ['reviewAlerts.rotaHint', 'reviewAlerts.senior', 'reviewAlerts.paused', 'reviewAlerts.shifts', 'reviewAlerts.shiftDays', 'reviewAlerts.shiftStart', 'reviewAlerts.shiftEnd', 'reviewAlerts.addReviewer'], words: 'schedule shift reviewers hours days جدول ساعات أيام مراجعون' },
    ],
  },
  {
    place: { route: '/moderation/csam', anchor: 'csam-settings', page: 'csamPage.title', access: 'super_admin' },
    title: 'csamPage.settings.title',
    listed: false,
    settings: [
      { name: 'webhook', label: 'csamPage.settings.webhookTitle', of: 'csamPage.title', help: ['csamPage.settings.webhookNote'], words: 'secret alert child safety سر تنبيه سلامة الأطفال' },
      { name: 'retention', label: 'csamPage.settings.retentionLabel', of: 'csamPage.title', words: 'retention child safety legal hold days سلامة الأطفال قانوني أيام' },
    ],
  },
  { section: 'approvals-rules', title: 'workflows.rules.title', help: ['workflows.rules.subtitle'], words: 'two person sign off governance needs approval موافقة شخصين',
    settings: WORKFLOW_ACTION_TYPES.map((type) => ({ name: type, label: WORKFLOW_ACTIONS[type].label, of: 'workflows.rules.title' as MessageKey, words: 'approval rule who approves two person sign off قاعدة موافقة من يوافق' })) },
  // Discovery and content
  {
    section: 'categorize-settings',
    words: 'ai category auto تصنيف تلقائي ذكاء اصطناعي',
    settings: [
      { name: 'cap', label: 'categorySuggestions.cap', of: 'nav.categorySuggestions', help: ['categorySuggestions.capHint'], words: `ai daily يومي ${MONEY}` },
      { name: 'threshold', label: 'categorySuggestions.threshold', of: 'nav.categorySuggestions', help: ['categorySuggestions.thresholdHint'], words: 'ai confidence percent automatic ثقة نسبة تلقائي' },
    ],
  },
  { section: 'categories-list', words: 'topic genre rename reorder add موضوع إعادة تسمية ترتيب إضافة', settings: [] },
  {
    section: 'discovery-home-rails',
    title: 'discovery.home.title',
    help: ['discovery.home.hint'],
    words: 'home page rows sections order hide show الرئيسية صفوف أقسام ترتيب إخفاء إظهار',
    settings: ['featured', 'trending', 'new', 'popular', 'categories'].map((name) => ({ name, label: k(`discovery.home.names.${name}`), of: 'discovery.home.title' as MessageKey, words: 'home page row order show hide الرئيسية صف ترتيب إظهار إخفاء' })),
  },
  {
    place: { route: '/discovery', anchor: 'discovery-featured', page: 'nav.discovery', access: 'any_admin' },
    title: 'discovery.featured.title',
    help: ['discovery.featured.hint'],
    words: 'hero top banner big video أعلى الصفحة كبير',
    settings: FEATURED_SURFACES.map((s) => ({ name: s, label: 'discovery.featured.mode' as MessageKey, of: k(`discovery.featured.surface.${s}`), query: { surface: s }, words: 'featured hero automatic manual pin مميز تلقائي يدوي تثبيت' })),
  },
  {
    place: { route: '/ads/places', anchor: 'ads-platforms', page: 'nav.ads', access: 'settings' },
    title: 'ads.facts.platforms',
    help: ['ads.places.platformsHint'],
    words: 'advertising sponsor إعلان راعٍ',
    settings: AD_PLATFORMS.map((p) => ({ name: p, label: AD_PLATFORM_LABELS[p], of: 'nav.ads' as MessageKey, words: `ads advertising إعلان ${ON_OFF}` })),
  },
  // Creators
  { section: 'tiers-default', words: 'new users free basic starting مستخدم جديد مجاني أساسي', settings: [] },
  { place: { route: '/tiers', anchor: 'tiers-rank', page: 'nav.tiers', access: 'any_admin' }, title: 'creators.rankTitle', words: 'tier order higher lower ترتيب الفئات أعلى أدنى', settings: [] },
  {
    section: 'tiers-limits',
    words: 'creator plan quota upload size limit فئة صانع محتوى حصة حجم الرفع حد',
    settings: [
      tier('name', 'tierName', undefined, { of: 'nav.tiers', words: 'rename label إعادة تسمية' }),
      tier('description', 'tierDescription', undefined, { of: 'nav.tiers' }),
      tier('unlimited', 'tierUnlimited', 'helpUnlimited', { of: 'nav.tiers', words: 'no limits بلا حدود' }),
      tier('uploads', 'tierUploadsFlag', 'helpUploadsFlag', { words: `allow upload السماح رفع ${ON_OFF}` }),
      tier('channels', 'tierChannelsFlag', 'helpChannelsFlag', { words: `allow create channel السماح إنشاء قناة ${ON_OFF}` }),
      tier('requestable', 'tierRequestable', 'helpRequestable', { of: 'nav.tiers', words: `ask upgrade طلب ترقية ${ON_OFF}` }),
      tier('hidden', 'tierHidden', 'helpHidden', { of: 'nav.tiers', words: `hide public إخفاء ${ON_OFF}` }),
      tier('perHour', 'tierPerHour', 'helpPerHour', { words: 'upload limit rate حد الرفع' }),
      tier('perDay', 'tierPerDay', 'helpPerDay', { words: 'daily upload limit rate حد الرفع اليومي' }),
      tier('maxConcurrent', 'tierConcurrent', 'helpConcurrent', { words: 'simultaneous parallel upload limit حد الرفع المتزامن' }),
      tier('maxChannels', 'tierChannels', 'helpChannels', { words: 'maximum channels limit أقصى عدد القنوات' }),
      tier('captionMinutesMonth', 'tierCaptions', 'helpCaptions', { words: 'subtitles transcription limit ترجمة تفريغ حد' }),
      tier('audioTracksPerVideo', 'tierAudioTracks', 'helpAudioTracks', { words: 'dub dubbing languages limit دبلجة لغات حد' }),
      tier('shortsExtractPerMonth', 'tierShortsExtract', 'helpShortsExtract', { words: SHORTS_TIER }),
      tier('shortsSuggestHoursPerMonth', 'tierShortsSuggest', 'helpShortsSuggest', { words: `ai ${SHORTS_TIER}` }),
      tier('shortsSuggestAutoHoursPerMonth', 'tierShortsSuggestAuto', 'helpShortsSuggestAuto', { words: `ai automatic تلقائي ${SHORTS_TIER}` }),
      tier('maxFileMb', 'tierMaxFileMb', 'helpMaxFileMb', { of: 'creators.tierUploadLimits', words: 'upload size max file size maximum big large gigabytes gb mb حجم الرفع أقصى حجم الملف كبير غيغابايت ميغابايت' }),
      tier('maxDurationMinutes', 'tierMaxDuration', 'helpMaxDuration', { of: 'creators.tierUploadLimits', words: 'upload maximum video length long minutes طول المرئي أقصى مدة دقائق' }),
      tier('maxBatchFiles', 'tierMaxBatchFiles', 'helpMaxBatchFiles', { of: 'creators.tierUploadLimits', words: 'bulk upload many files رفع جماعي ملفات' }),
      tier('live', 'tierLiveAllowed', 'helpLive', { of: 'creators.tierLive', words: `${LIVE_TIER} ${ON_OFF}` }),
      tier('liveHoursMonth', 'tierLiveHours', 'helpLiveHours', { of: 'creators.tierLive', words: LIVE_TIER }),
      tier('liveMaxConcurrent', 'tierLiveConcurrent', 'helpLiveConcurrent', { of: 'creators.tierLive', words: `simultaneous متزامن ${LIVE_TIER}` }),
      tier('liveMaxStreamMinutes', 'tierLiveMaxMinutes', 'helpLiveMaxMinutes', { of: 'creators.tierLive', words: `maximum length أقصى مدة ${LIVE_TIER}` }),
      tier('liveChat', 'tierLiveChat', 'helpLiveChat', { of: 'creators.tierLive', words: `دردشة ${LIVE_TIER}` }),
      tier('livePremieres', 'tierPremieres', 'helpPremieres', { of: 'creators.tierLive', words: LIVE_TIER }),
      tier('liveEvents', 'tierEventTags', 'helpEventTags', { of: 'creators.tierLive', words: LIVE_TIER }),
      tier('channelDesign', 'tierChannelDesignAllowed', 'helpChannelDesign', { of: 'creators.tierChannelDesign', words: `theme colours branding تصميم ألوان هوية ${ON_OFF}` }),
      tier('agentAccess', 'tierAgentsAllowed', 'helpAgents', { of: 'creators.tierAgents', words: `${AGENT_TIER} ${ON_OFF}` }),
      tier('agentRequestsPerMinute', 'tierAgentRequests', 'helpAgentRequests', { of: 'creators.tierAgents', words: `rate limit حد ${AGENT_TIER}` }),
      tier('agentWritesPerDay', 'tierAgentWrites', 'helpAgentWrites', { of: 'creators.tierAgents', words: `rate limit حد ${AGENT_TIER}` }),
      tier('importCountsAgainstLimits', 'tierImportsCount', 'helpImportsCount', { words: `youtube import استيراد يوتيوب ${ON_OFF}` }),
    ],
  },
  { section: 'tier-requests-mode', title: 'tierRequests.allowTitle', words: 'upgrade ask higher ترقية طلب', settings: [] },
  { section: 'users-invites', words: 'invite creator email link دعوة صانع محتوى بريد رابط', settings: [] },
  // Payments
  { section: 'payments-providers', words: 'paygood checkout billing cards دفع بطاقات فوترة', settings: (Object.keys(PAYMENT_PROVIDERS) as PaymentProviderId[]).flatMap(paymentFields) },
  { section: 'payments-prices', words: 'subscription price currency monthly yearly add سعر اشتراك عملة شهري سنوي', settings: [] },
  {
    section: 'payments-tax',
    help: ['payments.tax.hint'],
    words: 'vat invoice receipt ضريبة القيمة المضافة فاتورة إيصال',
    settings: fields('payments.tax', ['sellerName', 'taxId', 'sellerAddress', 'sellerCountry', 'taxRatePercent', 'pricesIncludeTax'], {
      sellerName: { of: 'nav.payments', words: 'company legal name receipt invoice شركة اسم قانوني فاتورة' },
      taxId: { help: ['payments.tax.taxIdHint'], words: 'vat number invoice ضريبة رقم فاتورة' },
      sellerAddress: { of: 'nav.payments', words: 'company receipt invoice شركة عنوان فاتورة' },
      sellerCountry: { of: 'nav.payments', help: ['payments.tax.sellerCountryHint'], words: 'company tax شركة ضريبة' },
      taxRatePercent: { help: ['payments.tax.taxRateHint'], words: 'vat sales tax percent ضريبة القيمة المضافة نسبة' },
      pricesIncludeTax: { words: `vat inclusive شامل الضريبة ${ON_OFF}` },
    }),
  },
  // Site, email and social
  { section: 'site-theme-picker', words: 'colours look design appearance skin ramadan eid ألوان تصميم مظهر رمضان عيد', settings: [] },
  { section: 'site-theme-library', words: 'theme builder import export upload colours منشئ المظاهر استيراد تصدير', settings: [] },
  { section: 'scholar-sites', words: 'domain dns website grant نطاق موقع عالم', settings: [] },
  { section: 'email-templates', help: ['emailTemplates.intro'], words: 'wording message subject نص رسالة عنوان', settings: EMAIL_TEMPLATE_KEYS.map((key) => ({ name: key, label: k(`emailTemplates.keys.${key}`), of: 'relatedSettings.items.emailTemplates' as MessageKey, help: [k(`emailTemplates.keyHelp.${key}`)], words: 'wording subject message template edit نص عنوان رسالة قالب تعديل' })) },
  {
    section: 'social-switches',
    title: 'socialPosting.switchesTitle',
    words: 'twitter auto post share تويتر نشر تلقائي مشاركة',
    settings: [
      ...SOCIAL_NETWORKS.map((n) => ({ name: n, label: filled('socialPosting.networkEnabled', { network: k(`socialPosting.networks.${n}`) }), help: ['socialPosting.enabledHint' as MessageKey], words: `${n === 'x' ? 'twitter تويتر ' : ''}auto post share نشر تلقائي ${ON_OFF}` })),
      { name: 'xCap', label: 'socialPosting.xCap', of: 'socialPosting.xCapTitle', help: ['socialPosting.xCapHint'], words: 'twitter monthly posts limit تويتر حد المنشورات شهري' },
    ],
  },
  {
    section: 'social-credentials',
    title: 'socialPosting.credentialsTitle',
    words: 'api key token secret twitter مفتاح رمز سر تويتر',
    settings: [
      { name: 'clientId', label: 'socialPosting.clientId', of: 'socialPosting.xApp', help: ['socialPosting.xAppHint'], words: 'twitter oauth تويتر', access: 'settings' },
      { name: 'clientSecret', label: 'socialPosting.clientSecret', of: 'socialPosting.xApp', help: ['socialPosting.xAppHint'], words: 'twitter oauth key تويتر مفتاح سر', access: 'settings' },
      { name: 'botToken', label: 'socialPosting.botToken', of: 'socialPosting.telegramBot', help: ['socialPosting.telegramBotHint'], words: 'api key secret botfather مفتاح سر بوت', access: 'settings' },
    ],
  },
  // Apps
  {
    section: 'mobile-apps-apple',
    title: 'mobileApps.appleTitle',
    words: 'iphone ipad ios app store آيفون آيباد',
    settings: [
      { name: 'teamId', label: 'mobileApps.teamId', of: { en: 'Apple', ar: 'Apple' }, help: ['mobileApps.teamIdHint'], words: 'ios iphone developer آيفون مطور' },
      { name: 'bundleIds', label: 'mobileApps.bundleIds', words: 'ios iphone universal links آيفون روابط' },
      { name: 'appClipBundleId', label: 'mobileApps.appClipBundleId', help: ['mobileApps.appClipHint'], words: 'ios iphone آيفون' },
      { name: 'appAttest', label: 'mobileApps.appAttest', help: ['mobileApps.appAttestHint'], words: `ios iphone integrity genuine آيفون سلامة ${ON_OFF}` },
      { name: 'appAttestEnvironment', label: 'mobileApps.appAttestEnvironment', words: 'ios production development آيفون إنتاج تطوير' },
    ],
  },
  {
    section: 'mobile-apps-android',
    title: 'mobileApps.androidTitle',
    words: 'google play store أندرويد جوجل بلاي',
    settings: [
      { name: 'packages', label: 'mobileApps.packageColumn', of: { en: 'Android', ar: 'أندرويد' }, words: 'app links application id روابط التطبيق معرف' },
      { name: 'fingerprints', label: 'mobileApps.fingerprints', of: { en: 'Android', ar: 'أندرويد' }, help: ['mobileApps.fingerprintsHint'], words: 'sha256 certificate signing passkeys assetlinks شهادة توقيع بصمة' },
      { name: 'playIntegrity', label: 'mobileApps.playIntegrity', help: ['mobileApps.playIntegrityHint'], words: `android google genuine أندرويد سلامة ${ON_OFF}` },
      { name: 'cloudProject', label: 'mobileApps.cloudProject', words: 'android google play integrity أندرويد جوجل' },
    ],
  },
  {
    place: { route: '/mobile-apps', anchor: 'play-integrity-key', query: { tab: 'android' }, page: 'nav.mobileApps', access: 'super_admin' },
    title: 'mobileApps.playIntegrityKey.title',
    listed: false,
    settings: [{ name: 'key', label: 'mobileApps.playIntegrityKey.title', help: ['mobileApps.playIntegrityKey.intro'], words: 'android google service account json secret أندرويد جوجل حساب خدمة سر' }],
  },
  {
    section: 'mobile-apps-enforce',
    title: 'mobileApps.enforceTitle',
    listed: false,
    settings: [{ name: 'enforceClients', label: 'mobileApps.enforceClients', of: 'mobileApps.enforceTitle', help: ['mobileApps.enforceHint'], words: 'attestation require genuine client ids block إلزام تطبيق أصلي معرفات' }],
  },
  {
    section: 'app-config-docs',
    words: 'force update minimum version feature flag إجبار التحديث أدنى إصدار مفتاح ميزة',
    settings: [
      ...(
        [
          { name: 'app', label: 'appConfig.app' },
          { name: 'platform', label: 'appConfig.platform', words: 'ios android windows أندرويد آيفون ويندوز' },
          { name: 'channel', label: 'appConfig.channel', words: 'stable beta preview مستقر تجريبي' },
          { name: 'minimumVersion', label: 'appConfig.minimumVersion', help: ['appConfig.minimumHint'], words: 'force update required old إجبار التحديث قديم' },
          { name: 'storeUrl', label: 'appConfig.storeUrl', help: ['appConfig.storeUrlHint'], words: 'link app store google play رابط المتجر' },
          { name: 'messageEn', label: 'appConfig.messageEn', help: ['appConfig.messageHint'], words: 'update text رسالة التحديث' },
          { name: 'messageAr', label: 'appConfig.messageAr', help: ['appConfig.messageHint'], words: 'update text رسالة التحديث' },
          { name: 'notes', label: 'appConfig.notesTitle', help: ['appConfig.notesHint'], words: 'changelog what is new سجل التغييرات الجديد' },
        ] satisfies SettingEntry[] as SettingEntry[]
      ).map((f): SettingEntry => ({ ...f, name: `versions.${f.name}`, of: 'appConfig.tabs.versions', query: { tab: 'versions' }, access: 'super_admin' })),
      ...ruleFields('config'),
      ...ruleFields('flags'),
    ].map((f) => ({ ...f, words: `${f.words ?? ''} ${RULE_WORDS}` })),
  },
  {
    place: { route: '/app-config', anchor: 'downloads-visibility', query: { tab: 'releases' }, page: 'nav.appConfig', access: 'super_admin' },
    title: 'appConfig.releases.downloadsTitle',
    help: ['appConfig.releases.downloadsHint'],
    words: 'download page installer show hide صفحة التنزيل إظهار إخفاء',
    settings: DOWNLOAD_APPS.flatMap((app) => DOWNLOAD_PLATFORMS.map((platform) => ({
      name: `${app}.${platform}`,
      label: { parts: [k(`appConfig.appNames.${app}`), k(`appConfig.platformNames.${platform}`)] },
      of: { en: 'Download page', ar: 'صفحة التنزيل' },
      words: `download page installer show hide صفحة التنزيل إظهار إخفاء ${ON_OFF}`,
    }))),
  },
  // The admin's own
  {
    place: { route: '/notifications', anchor: 'notification-emails', page: 'notifications.title', access: 'any_admin' },
    title: 'notifications.email',
    words: 'my email me subscribe unsubscribe بريدي اشتراك إلغاء',
    settings: Object.entries(NOTIFICATION_EMAILS).map(([category, access]) => ({ name: category, label: k(`notifications.categories.${category}`), of: { en: 'Hourly email', ar: 'بريد كل ساعة' }, access, words: 'my notification email me subscribe unsubscribe إشعار بريد اشتراك إلغاء' })),
  },
  // Every feature switch: the page's rows carry the feature's key as their id
  {
    section: 'features-catalog',
    title: 'nav.features',
    listed: false,
    settings: FEATURE_KEYS.map((key) => {
      const def = featureDefinition(key);
      return { name: key, anchor: key, label: def.name, help: [def.line, def.help, FEATURE_GROUP_TEXT[def.group].name], words: `feature ميزة ${ON_OFF}` };
    }),
  },
];

/**
 * Sections of SETTINGS_REGISTRY that hold nothing to set, or that the features list above already holds: the test
 * asks for every section to be in the catalogue or here.
 */
export const NOT_SETTINGS: Readonly<Partial<Record<SettingId, string>>> = {
  'costs-workers-ai': 'a report: what Workers AI cost',
  'costs-containers': 'a report: what containers cost',
  'costs-r2': 'a report: what R2 cost',
  'costs-bunny': 'a report: what Bunny cost',
  'costs-deepl': 'a report: what DeepL cost',
  'costs-resend': 'a report: what Resend cost',
  'costs-ai-spend': 'a report: AI spend by feature',
  'media-delivery': 'a report: the delivery cost comparison',
  'ai-moderation-feedback': 'a report: how often the AI is right',
  'users-directory': 'the list of people, which the search finds by name',
  'newsletter-issues': 'the list of newsletter issues',
  'operations-abuse': 'a report: bot protection totals',
  'operations-shorts-jobs': 'a report: Shorts jobs',
  'operations-caption-jobs': 'a report: captions jobs',
};
