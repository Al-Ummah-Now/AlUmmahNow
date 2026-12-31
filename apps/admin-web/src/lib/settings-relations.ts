/**
 * Registry of every settings surface in the videos admin and how they relate to one another
 * (owner rule, 2026-12-06: "if a setting is related to other settings, it should have links to it").
 *
 * Pure TypeScript (no React or Next.js imports) so both server/client components and the
 * integrity test (test/settings-relations.test.ts) read the exact same source of truth.
 *
 * Relations are declared once in SETTINGS_RELATIONS and resolved bidirectionally by
 * getRelatedSettings(), so links always go both ways.
 */
import type { NavAccess } from '@/components/shell/nav-model';
import type { MessageKey } from '@/i18n/translate';

/**
 * How one setting relates to another.
 * Symmetric kinds map to themselves in reverse; directed kinds invert (`depends_on` ↔ `affects`).
 */
export type SettingRelationKind =
  | 'depends_on'
  | 'affects'
  | 'shared_budget'
  | 'shared_credential'
  | 'shared_limit';

/** Who may open this setting's route and see its section, evaluated against NavAccess. */
export type SettingAccessRule =
  | 'any_admin'
  | 'review_or_admin'
  | 'ops'
  | 'media'
  | 'media_read'
  | 'billing'
  | 'settings'
  | 'emails'
  | 'contact'
  | 'errors'
  | 'super_admin';

export interface SettingDefinition {
  /** Stable kebab-case identifier; used by <RelatedSettings settingId={...} /> and anchor helpers. */
  readonly id: SettingId;
  /** Protected route path under apps/admin-web/src/app/(protected), e.g. '/platform-settings'. */
  readonly route: string;
  /**
   * Stable DOM element `id` on the target section (without '#').
   * Empty string only for filtered overview targets (e.g. /costs?vendor=...&product=...)
   * where the query itself focuses the relevant breakdown.
   */
  readonly anchor: string;
  /** Optional query parameters applied when opening this setting (e.g. Costs vendor/product, Payments tab). */
  readonly query?: Readonly<Record<string, string>>;
  /** Localized short name of the setting section. */
  readonly labelKey: MessageKey;
  /** Localized page/area name (shown when linking across pages). */
  readonly pageLabelKey: MessageKey;
  /** Access rule mirroring the route and card guard. Inaccessible targets render as plain text. */
  readonly access: SettingAccessRule;
  /**
   * True for pages owned by sibling PRs (/captions-settings, /costs) whose anchors/filters are
   * coordinated by contract and validated against that contract in tests.
   */
  readonly externalOwner?: 'caption-settings' | 'costs-accuracy';
}

export interface SettingRelationEdge {
  readonly from: SettingId;
  readonly to: SettingId;
  readonly kind: SettingRelationKind;
}

export interface ResolvedSettingRelation {
  readonly target: SettingDefinition;
  readonly kind: SettingRelationKind;
}

export const SETTING_IDS = [
  // Platform settings (/platform-settings)
  'platform-notification-menu',
  'platform-download-rate-limit',
  'platform-retention',
  'platform-rate-limits',
  'platform-community-uploads',
  'platform-collaborators',
  'platform-qaf',
  'platform-youtube-import',
  'platform-credentials',
  'platform-alert-recipients',

  // Captions & translation (/captions-settings and its tabs, split 2026-12-20 — CAPTION-SETTINGS agent)
  'caption-budget',
  'caption-transcription',
  'caption-translation',
  'caption-deepl',
  'caption-inline',

  // Site languages (/translations)
  'translations-languages',

  // Costs (/costs, /costs/alerts, /costs/connections, /costs/fixed — COSTS-ACCURACY agent)
  'costs-workers-ai',
  'costs-containers',
  'costs-r2',
  'costs-bunny',
  'costs-deepl',
  'costs-resend',
  'costs-thresholds',
  'costs-connections',
  'costs-fixed',
  'costs-ai-spend',

  // Media pipeline & live streaming
  'media-providers',
  'media-r2-transcode',
  'media-delivery',
  'live-streaming-routing',

  // Moderation, categorize, video review & alerts
  'comment-approval',
  'ai-moderation-caps',
  'ai-moderation-policies',
  'ai-moderation-feedback',
  'review-settings',
  'review-alerts-rota',
  'kids-check-settings',
  'categorize-settings',
  'categories-list',
  'discovery-home-rails',

  // Tiers, payments, users, invites & approvals
  'tiers-default',
  'tiers-limits',
  'tier-requests-mode',
  'payments-providers',
  'payments-prices',
  'payments-tax',
  'users-directory',
  'users-invites',
  'approvals-rules',

  // Site, themes, emails, social, apps, age rules & operations
  'site-theme-picker',
  'site-theme-library',
  'scholar-sites',
  'email-templates',
  'newsletter-issues',
  'social-switches',
  'social-credentials',
  'app-config-docs',
  'mobile-apps-apple',
  'mobile-apps-android',
  'mobile-apps-enforce',
  'age-rules-form',
  'operations-abuse',
  'operations-agents',
  'operations-shorts-jobs',
  'operations-caption-jobs',

  // Feature switches (/features)
  'features-catalog',
  'features-upload',
  'features-youtube-import',
  'features-live',
  'features-live-chat',
  'features-captions-transcribe',
  'features-captions-translate',
  'features-inline-translate',
  'features-quran-editions',
  'features-social-autopost',
  'features-ai-category-suggest',
  'features-video-categories',
  'features-site-domains',
  'features-tier-requests',
  'features-collaborations',
  'features-newsletter',
  'features-offline-downloads',
  'features-app-updates',
  'features-app-downloads',
  'features-age-rules',
  'features-quiet-hours',
  'features-agent-access',
  'features-shorts-extract',
  'features-shorts-suggest',
  'features-shorts-suggest-auto',
  'features-create-channel',
  'features-audio-tracks',
  'features-live-premieres',
  'features-live-events',
  'features-viewer-translated-titles',
  'features-jobs-dashboard-actions',
  'caption-quran',
  'operations-jobs-actions',
] as const;

export type SettingId = (typeof SETTING_IDS)[number];

export const SETTINGS_REGISTRY: Readonly<Record<SettingId, SettingDefinition>> = Object.freeze({
  // --- Platform settings ----------------------------------------------------
  'platform-notification-menu': {
    id: 'platform-notification-menu',
    route: '/platform-settings/notifications',
    anchor: 'notification-menu',
    labelKey: 'relatedSettings.items.platformNotificationMenu',
    pageLabelKey: 'nav.platformSettings',
    access: 'any_admin',
  },
  'platform-download-rate-limit': {
    id: 'platform-download-rate-limit',
    route: '/platform-settings',
    anchor: 'download-rate-limit',
    labelKey: 'relatedSettings.items.platformDownloadRateLimit',
    pageLabelKey: 'nav.platformSettings',
    access: 'any_admin',
  },
  'platform-retention': {
    id: 'platform-retention',
    route: '/platform-settings/retention',
    anchor: 'retention',
    labelKey: 'relatedSettings.items.platformRetention',
    pageLabelKey: 'nav.platformSettings',
    access: 'any_admin',
  },
  'platform-rate-limits': {
    id: 'platform-rate-limits',
    route: '/platform-settings',
    anchor: 'rate-limits',
    labelKey: 'relatedSettings.items.platformRateLimits',
    pageLabelKey: 'nav.platformSettings',
    access: 'any_admin',
  },
  'platform-community-uploads': {
    id: 'platform-community-uploads',
    route: '/platform-settings',
    anchor: 'community-uploads',
    labelKey: 'relatedSettings.items.platformCommunityUploads',
    pageLabelKey: 'nav.platformSettings',
    access: 'any_admin',
  },
  'platform-collaborators': {
    id: 'platform-collaborators',
    route: '/platform-settings',
    anchor: 'collaborators',
    labelKey: 'relatedSettings.items.platformCollaborators',
    pageLabelKey: 'nav.platformSettings',
    access: 'any_admin',
  },
  'platform-alert-recipients': {
    id: 'platform-alert-recipients',
    route: '/platform-settings/notifications',
    anchor: 'alert-recipients',
    labelKey: 'relatedSettings.items.platformAlertRecipients',
    pageLabelKey: 'nav.platformSettings',
    access: 'ops',
  },
  'platform-qaf': {
    id: 'platform-qaf',
    route: '/platform-settings/integrations',
    anchor: 'qaf-settings',
    labelKey: 'relatedSettings.items.platformQaf',
    pageLabelKey: 'nav.platformSettings',
    access: 'super_admin',
  },
  'platform-youtube-import': {
    id: 'platform-youtube-import',
    route: '/platform-settings/integrations',
    anchor: 'youtube-import',
    labelKey: 'relatedSettings.items.platformYoutubeImport',
    pageLabelKey: 'nav.platformSettings',
    access: 'media',
  },
  'platform-credentials': {
    id: 'platform-credentials',
    route: '/platform-settings/credentials',
    anchor: 'platform-credentials',
    labelKey: 'relatedSettings.items.platformCredentials',
    pageLabelKey: 'nav.platformSettings',
    access: 'super_admin',
  },

  // --- Captions & translation (/captions-settings, one route per tab since 2026-12-20) ---
  'caption-budget': {
    id: 'caption-budget',
    route: '/captions-settings',
    anchor: 'caption-budget',
    labelKey: 'relatedSettings.items.captionBudget',
    pageLabelKey: 'nav.captionSettings',
    access: 'any_admin',
    externalOwner: 'caption-settings',
  },
  'caption-transcription': {
    id: 'caption-transcription',
    route: '/captions-settings/transcription',
    anchor: 'caption-transcription',
    labelKey: 'relatedSettings.items.captionTranscription',
    pageLabelKey: 'nav.captionSettings',
    access: 'any_admin',
    externalOwner: 'caption-settings',
  },
  'caption-translation': {
    id: 'caption-translation',
    route: '/captions-settings/translation',
    anchor: 'caption-translation',
    labelKey: 'relatedSettings.items.captionTranslation',
    pageLabelKey: 'nav.captionSettings',
    access: 'any_admin',
    externalOwner: 'caption-settings',
  },
  'caption-deepl': {
    id: 'caption-deepl',
    route: '/captions-settings/translation',
    anchor: 'caption-deepl',
    labelKey: 'relatedSettings.items.captionDeepl',
    pageLabelKey: 'nav.captionSettings',
    access: 'any_admin',
    externalOwner: 'caption-settings',
  },
  'caption-inline': {
    id: 'caption-inline',
    route: '/captions-settings/titles',
    anchor: 'caption-inline',
    labelKey: 'relatedSettings.items.captionInline',
    pageLabelKey: 'nav.captionSettings',
    access: 'any_admin',
    externalOwner: 'caption-settings',
  },

  // --- Site languages (/translations) ---------------------------------------
  'translations-languages': {
    id: 'translations-languages',
    route: '/translations',
    anchor: 'translations-languages',
    labelKey: 'relatedSettings.items.translationsLanguages',
    pageLabelKey: 'nav.translations',
    access: 'any_admin',
  },

  // --- Costs (/costs, /costs/alerts, /costs/connections, /costs/fixed) --------
  'costs-workers-ai': {
    id: 'costs-workers-ai',
    route: '/costs',
    anchor: '',
    query: { vendor: 'cloudflare', product: 'workers_ai' },
    labelKey: 'relatedSettings.items.costsWorkersAi',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-containers': {
    id: 'costs-containers',
    route: '/costs',
    anchor: '',
    query: { vendor: 'cloudflare', product: 'containers' },
    labelKey: 'relatedSettings.items.costsContainers',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-r2': {
    id: 'costs-r2',
    route: '/costs',
    anchor: '',
    query: { vendor: 'cloudflare', product: 'r2' },
    labelKey: 'relatedSettings.items.costsR2',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-bunny': {
    id: 'costs-bunny',
    route: '/costs',
    anchor: '',
    query: { vendor: 'bunny' },
    labelKey: 'relatedSettings.items.costsBunny',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-deepl': {
    id: 'costs-deepl',
    route: '/costs',
    anchor: '',
    query: { vendor: 'deepl' },
    labelKey: 'relatedSettings.items.costsDeepl',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-resend': {
    id: 'costs-resend',
    route: '/costs',
    anchor: '',
    query: { vendor: 'resend' },
    labelKey: 'relatedSettings.items.costsResend',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-thresholds': {
    id: 'costs-thresholds',
    route: '/costs/alerts',
    anchor: 'thresholds',
    labelKey: 'relatedSettings.items.costsThresholds',
    pageLabelKey: 'nav.costs',
    access: 'super_admin',
    externalOwner: 'costs-accuracy',
  },
  'costs-connections': {
    id: 'costs-connections',
    route: '/costs/connections',
    anchor: 'connections',
    labelKey: 'relatedSettings.items.costsConnections',
    pageLabelKey: 'nav.costs',
    access: 'super_admin',
    externalOwner: 'costs-accuracy',
  },
  'costs-fixed': {
    id: 'costs-fixed',
    route: '/costs/fixed',
    anchor: 'fixed-costs',
    labelKey: 'relatedSettings.items.costsFixed',
    pageLabelKey: 'nav.costs',
    access: 'ops',
    externalOwner: 'costs-accuracy',
  },
  'costs-ai-spend': {
    id: 'costs-ai-spend',
    route: '/costs',
    anchor: 'costs-ai-spend',
    labelKey: 'relatedSettings.items.costsAiSpend',
    pageLabelKey: 'nav.costs',
    access: 'ops',
  },

  // --- Media pipeline & live streaming --------------------------------------
  'media-providers': {
    id: 'media-providers',
    route: '/media/providers',
    anchor: 'media-providers',
    labelKey: 'relatedSettings.items.mediaProviders',
    pageLabelKey: 'nav.media',
    access: 'media',
  },
  'media-r2-transcode': {
    id: 'media-r2-transcode',
    route: '/media/providers',
    anchor: 'r2-settings',
    labelKey: 'relatedSettings.items.mediaR2Transcode',
    pageLabelKey: 'nav.media',
    access: 'media',
  },
  'media-delivery': {
    id: 'media-delivery',
    route: '/media/delivery',
    anchor: 'delivery-cost',
    labelKey: 'relatedSettings.items.mediaDelivery',
    pageLabelKey: 'nav.media',
    access: 'media',
  },
  'live-streaming-routing': {
    id: 'live-streaming-routing',
    route: '/live-streaming',
    anchor: 'live-routing',
    labelKey: 'relatedSettings.items.liveStreamingRouting',
    pageLabelKey: 'nav.liveStreaming',
    access: 'any_admin',
  },

  // --- Moderation, categorize, review & alerts ------------------------------
  'comment-approval': {
    id: 'comment-approval',
    route: '/comments/settings',
    anchor: 'comment-approval',
    labelKey: 'relatedSettings.items.commentApproval',
    pageLabelKey: 'nav.comments',
    access: 'any_admin',
  },
  'ai-moderation-caps': {
    id: 'ai-moderation-caps',
    route: '/moderation/ai/settings',
    anchor: 'ai-moderation-caps',
    labelKey: 'relatedSettings.items.aiModerationCaps',
    pageLabelKey: 'nav.aiModeration',
    access: 'any_admin',
  },
  'ai-moderation-policies': {
    id: 'ai-moderation-policies',
    route: '/moderation/ai/settings',
    anchor: 'ai-moderation-policies',
    labelKey: 'relatedSettings.items.aiModerationPolicies',
    pageLabelKey: 'nav.aiModeration',
    access: 'any_admin',
  },
  'ai-moderation-feedback': {
    id: 'ai-moderation-feedback',
    route: '/moderation/ai/settings',
    anchor: 'ai-moderation-feedback',
    labelKey: 'relatedSettings.items.aiModerationFeedback',
    pageLabelKey: 'nav.aiModeration',
    access: 'any_admin',
  },
  'review-settings': {
    id: 'review-settings',
    route: '/moderation/review/settings',
    anchor: 'review-settings',
    labelKey: 'relatedSettings.items.reviewSettings',
    pageLabelKey: 'nav.videoReview',
    access: 'review_or_admin',
  },
  'review-alerts-rota': {
    id: 'review-alerts-rota',
    route: '/review-alerts',
    anchor: 'review-alerts-rota',
    labelKey: 'relatedSettings.items.reviewAlertsRota',
    pageLabelKey: 'nav.reviewAlerts',
    access: 'any_admin',
  },
  'kids-check-settings': {
    id: 'kids-check-settings',
    route: '/moderation/review/kids/settings',
    anchor: 'kids-check-settings',
    labelKey: 'relatedSettings.items.kidsCheckSettings',
    pageLabelKey: 'subPages.review.kids',
    access: 'review_or_admin',
  },
  'categorize-settings': {
    id: 'categorize-settings',
    route: '/category-suggestions',
    anchor: 'categorize-settings',
    labelKey: 'relatedSettings.items.categorizeSettings',
    pageLabelKey: 'nav.categorySuggestions',
    access: 'any_admin',
  },
  'categories-list': {
    id: 'categories-list',
    route: '/categories',
    anchor: 'categories-list',
    labelKey: 'relatedSettings.items.categoriesList',
    pageLabelKey: 'nav.categories',
    access: 'any_admin',
  },
  'discovery-home-rails': {
    id: 'discovery-home-rails',
    route: '/discovery/home',
    anchor: 'discovery-home-rails',
    labelKey: 'relatedSettings.items.discoveryHomeRails',
    pageLabelKey: 'nav.discovery',
    access: 'any_admin',
  },

  // --- Tiers, payments, users, invites & approvals --------------------------
  'tiers-default': {
    id: 'tiers-default',
    route: '/tiers',
    anchor: 'tiers-default',
    labelKey: 'relatedSettings.items.tiersDefault',
    pageLabelKey: 'nav.tiers',
    access: 'any_admin',
  },
  'tiers-limits': {
    id: 'tiers-limits',
    route: '/tiers',
    anchor: 'tiers-limits',
    labelKey: 'relatedSettings.items.tiersLimits',
    pageLabelKey: 'nav.tiers',
    access: 'any_admin',
  },
  'tier-requests-mode': {
    id: 'tier-requests-mode',
    route: '/tier-requests',
    anchor: 'tier-requests-mode',
    labelKey: 'relatedSettings.items.tierRequestsMode',
    pageLabelKey: 'nav.tierRequests',
    access: 'any_admin',
  },
  'payments-providers': {
    id: 'payments-providers',
    route: '/payments',
    anchor: 'payments-providers',
    query: { tab: 'providers' },
    labelKey: 'relatedSettings.items.paymentsProviders',
    pageLabelKey: 'nav.payments',
    access: 'billing',
  },
  'payments-prices': {
    id: 'payments-prices',
    route: '/payments',
    anchor: 'payments-prices',
    query: { tab: 'prices' },
    labelKey: 'relatedSettings.items.paymentsPrices',
    pageLabelKey: 'nav.payments',
    access: 'billing',
  },
  'payments-tax': {
    id: 'payments-tax',
    route: '/payments',
    anchor: 'payments-tax',
    query: { tab: 'tax' },
    labelKey: 'relatedSettings.items.paymentsTax',
    pageLabelKey: 'nav.payments',
    access: 'billing',
  },
  'users-directory': {
    id: 'users-directory',
    route: '/users',
    anchor: 'users-directory',
    labelKey: 'relatedSettings.items.usersDirectory',
    pageLabelKey: 'nav.users',
    access: 'any_admin',
  },
  'users-invites': {
    id: 'users-invites',
    route: '/users/invites',
    anchor: 'users-invites',
    labelKey: 'relatedSettings.items.usersInvites',
    pageLabelKey: 'nav.users',
    access: 'any_admin',
  },
  'approvals-rules': {
    id: 'approvals-rules',
    route: '/approvals/rules',
    anchor: 'approval-rules',
    labelKey: 'relatedSettings.items.approvalsRules',
    pageLabelKey: 'nav.approvals',
    access: 'any_admin',
  },

  // --- Site, themes, emails, social, apps, age rules & operations -----------
  'site-theme-picker': {
    id: 'site-theme-picker',
    route: '/site-theme',
    anchor: 'site-theme-picker',
    labelKey: 'relatedSettings.items.siteThemePicker',
    pageLabelKey: 'nav.siteTheme',
    access: 'any_admin',
  },
  'site-theme-library': {
    id: 'site-theme-library',
    route: '/site-theme',
    anchor: 'site-theme-library',
    labelKey: 'relatedSettings.items.siteThemeLibrary',
    pageLabelKey: 'nav.siteTheme',
    access: 'any_admin',
  },
  'scholar-sites': {
    id: 'scholar-sites',
    route: '/sites',
    anchor: 'scholar-sites',
    labelKey: 'relatedSettings.items.scholarSites',
    pageLabelKey: 'nav.scholarSites',
    access: 'any_admin',
  },
  'email-templates': {
    id: 'email-templates',
    route: '/settings/emails',
    anchor: 'email-templates',
    labelKey: 'relatedSettings.items.emailTemplates',
    pageLabelKey: 'nav.emails',
    access: 'emails',
  },
  'newsletter-issues': {
    id: 'newsletter-issues',
    route: '/newsletter',
    anchor: 'newsletter-issues',
    labelKey: 'relatedSettings.items.newsletterIssues',
    pageLabelKey: 'nav.newsletter',
    access: 'contact',
  },
  'social-switches': {
    id: 'social-switches',
    route: '/social',
    anchor: 'social-switches',
    labelKey: 'relatedSettings.items.socialSwitches',
    pageLabelKey: 'nav.socialPosting',
    access: 'any_admin',
  },
  'social-credentials': {
    id: 'social-credentials',
    route: '/social/credentials',
    anchor: 'social-credentials',
    labelKey: 'relatedSettings.items.socialCredentials',
    pageLabelKey: 'nav.socialPosting',
    access: 'any_admin',
  },
  'app-config-docs': {
    id: 'app-config-docs',
    route: '/app-config',
    anchor: 'app-config-docs',
    labelKey: 'relatedSettings.items.appConfigDocs',
    pageLabelKey: 'nav.appConfig',
    access: 'settings',
  },
  'mobile-apps-apple': {
    id: 'mobile-apps-apple',
    route: '/mobile-apps',
    anchor: 'mobile-apps-apple',
    query: { tab: 'apple' },
    labelKey: 'relatedSettings.items.mobileAppsApple',
    pageLabelKey: 'nav.mobileApps',
    access: 'any_admin',
  },
  'mobile-apps-android': {
    id: 'mobile-apps-android',
    route: '/mobile-apps',
    anchor: 'mobile-apps-android',
    query: { tab: 'android' },
    labelKey: 'relatedSettings.items.mobileAppsAndroid',
    pageLabelKey: 'nav.mobileApps',
    access: 'any_admin',
  },
  'mobile-apps-enforce': {
    id: 'mobile-apps-enforce',
    route: '/mobile-apps',
    anchor: 'mobile-apps-enforce',
    query: { tab: 'attestation' },
    labelKey: 'relatedSettings.items.mobileAppsEnforce',
    pageLabelKey: 'nav.mobileApps',
    access: 'any_admin',
  },
  'age-rules-form': {
    id: 'age-rules-form',
    route: '/age-rules',
    anchor: 'age-rules-form',
    labelKey: 'relatedSettings.items.ageRulesForm',
    pageLabelKey: 'nav.ageRules',
    access: 'settings',
  },
  'operations-abuse': {
    id: 'operations-abuse',
    route: '/operations/abuse',
    anchor: 'abuse-totals',
    labelKey: 'relatedSettings.items.operationsAbuse',
    pageLabelKey: 'nav.operations',
    access: 'ops',
  },
  'operations-agents': {
    id: 'operations-agents',
    route: '/operations/agents',
    anchor: 'agent-blocks',
    labelKey: 'relatedSettings.items.operationsAgents',
    pageLabelKey: 'nav.operations',
    access: 'ops',
  },
  'operations-shorts-jobs': {
    id: 'operations-shorts-jobs',
    route: '/operations/shorts-jobs',
    anchor: 'shorts-jobs-metrics',
    labelKey: 'relatedSettings.items.operationsShortsJobs',
    pageLabelKey: 'nav.operations',
    access: 'any_admin',
  },
  // Captions jobs: the transcription and translation jobs these settings drive (every admin reads; Retry needs creators:manage)
  'operations-caption-jobs': {
    id: 'operations-caption-jobs',
    route: '/operations/caption-jobs',
    anchor: 'caption-jobs-summary',
    labelKey: 'relatedSettings.items.operationsCaptionJobs',
    pageLabelKey: 'nav.operations',
    access: 'any_admin',
  },

  // --- Feature switches (/features) -----------------------------------------
  'features-catalog': {
    id: 'features-catalog',
    route: '/features',
    anchor: 'features-catalog',
    labelKey: 'relatedSettings.items.featuresCatalog',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-upload': {
    id: 'features-upload',
    route: '/features',
    anchor: 'upload',
    labelKey: 'relatedSettings.items.featuresUpload',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-youtube-import': {
    id: 'features-youtube-import',
    route: '/features',
    anchor: 'youtubeImport',
    labelKey: 'relatedSettings.items.featuresYoutubeImport',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-live': {
    id: 'features-live',
    route: '/features',
    anchor: 'live',
    labelKey: 'relatedSettings.items.featuresLive',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-live-chat': {
    id: 'features-live-chat',
    route: '/features',
    anchor: 'liveChat',
    labelKey: 'relatedSettings.items.featuresLiveChat',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-captions-transcribe': {
    id: 'features-captions-transcribe',
    route: '/features',
    anchor: 'captionsTranscribe',
    labelKey: 'relatedSettings.items.featuresCaptionsTranscribe',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-captions-translate': {
    id: 'features-captions-translate',
    route: '/features',
    anchor: 'captionsTranslate',
    labelKey: 'relatedSettings.items.featuresCaptionsTranslate',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-inline-translate': {
    id: 'features-inline-translate',
    route: '/features',
    anchor: 'inlineTranslate',
    labelKey: 'relatedSettings.items.featuresInlineTranslate',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-quran-editions': {
    id: 'features-quran-editions',
    route: '/features',
    anchor: 'quranEditions',
    labelKey: 'relatedSettings.items.featuresQuranEditions',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-social-autopost': {
    id: 'features-social-autopost',
    route: '/features',
    anchor: 'socialAutopost',
    labelKey: 'relatedSettings.items.featuresSocialAutopost',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-ai-category-suggest': {
    id: 'features-ai-category-suggest',
    route: '/features',
    anchor: 'aiCategorySuggest',
    labelKey: 'relatedSettings.items.featuresAiCategorySuggest',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-video-categories': {
    id: 'features-video-categories',
    route: '/features',
    anchor: 'videoCategories',
    labelKey: 'relatedSettings.items.featuresVideoCategories',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-site-domains': {
    id: 'features-site-domains',
    route: '/features',
    anchor: 'siteDomains',
    labelKey: 'relatedSettings.items.featuresSiteDomains',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-tier-requests': {
    id: 'features-tier-requests',
    route: '/features',
    anchor: 'tierRequests',
    labelKey: 'relatedSettings.items.featuresTierRequests',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-collaborations': {
    id: 'features-collaborations',
    route: '/features',
    anchor: 'collaborations',
    labelKey: 'relatedSettings.items.featuresCollaborations',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-newsletter': {
    id: 'features-newsletter',
    route: '/features',
    anchor: 'newsletter',
    labelKey: 'relatedSettings.items.featuresNewsletter',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-offline-downloads': {
    id: 'features-offline-downloads',
    route: '/features',
    anchor: 'offlineDownloads',
    labelKey: 'relatedSettings.items.featuresOfflineDownloads',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-app-updates': {
    id: 'features-app-updates',
    route: '/features',
    anchor: 'appUpdates',
    labelKey: 'relatedSettings.items.featuresAppUpdates',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-app-downloads': {
    id: 'features-app-downloads',
    route: '/features',
    anchor: 'appDownloads',
    labelKey: 'relatedSettings.items.featuresAppDownloads',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-age-rules': {
    id: 'features-age-rules',
    route: '/features',
    anchor: 'ageRules',
    labelKey: 'relatedSettings.items.featuresAgeRules',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-quiet-hours': {
    id: 'features-quiet-hours',
    route: '/features',
    anchor: 'quietHours',
    labelKey: 'relatedSettings.items.featuresQuietHours',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-agent-access': {
    id: 'features-agent-access',
    route: '/features',
    anchor: 'agentAccess',
    labelKey: 'relatedSettings.items.featuresAgentAccess',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-shorts-extract': {
    id: 'features-shorts-extract',
    route: '/features',
    anchor: 'shortsExtract',
    labelKey: 'relatedSettings.items.featuresShortsExtract',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-shorts-suggest': {
    id: 'features-shorts-suggest',
    route: '/features',
    anchor: 'shortsSuggest',
    labelKey: 'relatedSettings.items.featuresShortsSuggest',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-shorts-suggest-auto': {
    id: 'features-shorts-suggest-auto',
    route: '/features',
    anchor: 'shortsSuggestAuto',
    labelKey: 'relatedSettings.items.featuresShortsSuggestAuto',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-create-channel': {
    id: 'features-create-channel',
    route: '/features',
    anchor: 'createChannel',
    labelKey: 'relatedSettings.items.featuresCreateChannel',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-audio-tracks': {
    id: 'features-audio-tracks',
    route: '/features',
    anchor: 'audioTracks',
    labelKey: 'relatedSettings.items.featuresAudioTracks',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-live-premieres': {
    id: 'features-live-premieres',
    route: '/features',
    anchor: 'livePremieres',
    labelKey: 'relatedSettings.items.featuresLivePremieres',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-live-events': {
    id: 'features-live-events',
    route: '/features',
    anchor: 'liveEvents',
    labelKey: 'relatedSettings.items.featuresLiveEvents',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-viewer-translated-titles': {
    id: 'features-viewer-translated-titles',
    route: '/features',
    anchor: 'viewerTranslatedTitles',
    labelKey: 'relatedSettings.items.featuresViewerTranslatedTitles',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'features-jobs-dashboard-actions': {
    id: 'features-jobs-dashboard-actions',
    route: '/features',
    anchor: 'jobsDashboardActions',
    labelKey: 'relatedSettings.items.featuresJobsDashboardActions',
    pageLabelKey: 'nav.features',
    access: 'any_admin',
  },
  'caption-quran': {
    id: 'caption-quran',
    route: '/captions-settings/quran',
    anchor: 'quran',
    labelKey: 'relatedSettings.items.captionQuran',
    pageLabelKey: 'nav.captionSettings',
    access: 'any_admin',
    externalOwner: 'caption-settings',
  },
  // Which pipelines get Retry and Cancel: on the live dashboard only (the jobsDashboard switch), for super admins
  'operations-jobs-actions': {
    id: 'operations-jobs-actions',
    route: '/operations/jobs',
    anchor: 'jobs-action-settings',
    labelKey: 'relatedSettings.items.operationsJobsActions',
    pageLabelKey: 'nav.operations',
    access: 'super_admin',
  },
});

/**
 * Canonical undirected/directed relations between settings.
 * Each edge is listed once; `getRelatedSettings(id)` emits both directions automatically
 * (`depends_on` ↔ `affects`; shared_* kinds stay symmetric).
 */
export const SETTINGS_RELATIONS: readonly SettingRelationEdge[] = Object.freeze([
  // Platform settings
  { from: 'platform-notification-menu', to: 'features-quiet-hours', kind: 'affects' },
  { from: 'platform-notification-menu', to: 'review-alerts-rota', kind: 'affects' },

  { from: 'platform-download-rate-limit', to: 'features-offline-downloads', kind: 'depends_on' },
  { from: 'platform-download-rate-limit', to: 'operations-abuse', kind: 'shared_limit' },
  { from: 'platform-download-rate-limit', to: 'media-providers', kind: 'affects' },

  { from: 'platform-retention', to: 'scholar-sites', kind: 'affects' },
  { from: 'platform-retention', to: 'site-theme-library', kind: 'affects' },
  { from: 'platform-retention', to: 'tiers-limits', kind: 'affects' },
  { from: 'platform-rate-limits', to: 'operations-abuse', kind: 'shared_limit' },
  { from: 'platform-rate-limits', to: 'features-live-chat', kind: 'affects' },

  { from: 'platform-community-uploads', to: 'costs-bunny', kind: 'affects' },
  { from: 'platform-collaborators', to: 'features-collaborations', kind: 'depends_on' },

  { from: 'platform-qaf', to: 'caption-translation', kind: 'affects' },

  { from: 'platform-youtube-import', to: 'features-youtube-import', kind: 'depends_on' },
  { from: 'platform-youtube-import', to: 'features-upload', kind: 'depends_on' },
  { from: 'platform-youtube-import', to: 'media-providers', kind: 'affects' },
  { from: 'platform-youtube-import', to: 'media-r2-transcode', kind: 'affects' },

  { from: 'platform-credentials', to: 'costs-connections', kind: 'shared_credential' },
  { from: 'platform-alert-recipients', to: 'costs-thresholds', kind: 'affects' },
  { from: 'platform-credentials', to: 'media-providers', kind: 'affects' },
  { from: 'platform-credentials', to: 'media-r2-transcode', kind: 'affects' },
  { from: 'platform-credentials', to: 'costs-r2', kind: 'shared_credential' },

  // Captions & translation (reverse links into /captions-settings and /costs)
  { from: 'caption-budget', to: 'costs-workers-ai', kind: 'shared_budget' },
  { from: 'caption-budget', to: 'costs-thresholds', kind: 'shared_budget' },
  { from: 'caption-budget', to: 'ai-moderation-caps', kind: 'shared_budget' },
  { from: 'caption-budget', to: 'categorize-settings', kind: 'shared_budget' },
  { from: 'caption-budget', to: 'tiers-limits', kind: 'shared_limit' },
  { from: 'caption-budget', to: 'users-directory', kind: 'shared_limit' },

  { from: 'caption-transcription', to: 'features-captions-transcribe', kind: 'depends_on' },
  { from: 'caption-transcription', to: 'caption-budget', kind: 'depends_on' },
  { from: 'caption-transcription', to: 'tiers-limits', kind: 'shared_limit' },
  { from: 'caption-transcription', to: 'costs-workers-ai', kind: 'shared_budget' },

  { from: 'caption-translation', to: 'features-captions-translate', kind: 'depends_on' },
  { from: 'caption-translation', to: 'features-inline-translate', kind: 'depends_on' },
  { from: 'caption-translation', to: 'features-quran-editions', kind: 'depends_on' },
  { from: 'caption-quran', to: 'features-quran-editions', kind: 'depends_on' },
  { from: 'caption-quran', to: 'caption-translation', kind: 'affects' },
  { from: 'caption-translation', to: 'caption-budget', kind: 'depends_on' },
  { from: 'caption-translation', to: 'caption-deepl', kind: 'depends_on' },
  { from: 'caption-translation', to: 'costs-workers-ai', kind: 'shared_budget' },

  { from: 'caption-translation', to: 'translations-languages', kind: 'affects' },
  { from: 'caption-inline', to: 'features-inline-translate', kind: 'depends_on' },
  { from: 'caption-inline', to: 'features-viewer-translated-titles', kind: 'depends_on' },
  { from: 'caption-inline', to: 'caption-budget', kind: 'shared_budget' },
  { from: 'caption-inline', to: 'translations-languages', kind: 'affects' },

  { from: 'caption-deepl', to: 'costs-deepl', kind: 'shared_budget' },
  { from: 'caption-deepl', to: 'costs-connections', kind: 'shared_credential' },

  // Media pipeline & live streaming
  { from: 'media-providers', to: 'media-r2-transcode', kind: 'affects' },
  { from: 'media-providers', to: 'media-delivery', kind: 'affects' },
  { from: 'media-providers', to: 'costs-bunny', kind: 'shared_budget' },
  { from: 'media-providers', to: 'costs-r2', kind: 'shared_budget' },
  { from: 'media-providers', to: 'features-upload', kind: 'depends_on' },

  { from: 'media-r2-transcode', to: 'costs-containers', kind: 'shared_budget' },
  { from: 'media-r2-transcode', to: 'costs-thresholds', kind: 'shared_budget' },
  { from: 'media-r2-transcode', to: 'tiers-limits', kind: 'shared_limit' },

  { from: 'media-delivery', to: 'costs-thresholds', kind: 'shared_budget' },
  { from: 'media-delivery', to: 'costs-r2', kind: 'shared_budget' },
  { from: 'media-delivery', to: 'costs-bunny', kind: 'shared_budget' },

  { from: 'live-streaming-routing', to: 'features-live', kind: 'depends_on' },
  { from: 'live-streaming-routing', to: 'features-live-chat', kind: 'affects' },
  { from: 'live-streaming-routing', to: 'tiers-limits', kind: 'shared_limit' },
  { from: 'live-streaming-routing', to: 'age-rules-form', kind: 'depends_on' },
  { from: 'live-streaming-routing', to: 'ai-moderation-caps', kind: 'shared_limit' },
  { from: 'live-streaming-routing', to: 'costs-fixed', kind: 'shared_budget' },

  // Moderation, categorize, video review & alerts
  // Both decide what happens to a new comment; a video made for kids has none, whatever this says
  { from: 'comment-approval', to: 'ai-moderation-policies', kind: 'affects' },
  { from: 'comment-approval', to: 'age-rules-form', kind: 'depends_on' },
  { from: 'comment-approval', to: 'platform-rate-limits', kind: 'affects' },
  { from: 'ai-moderation-caps', to: 'ai-moderation-policies', kind: 'affects' },
  { from: 'ai-moderation-caps', to: 'costs-workers-ai', kind: 'shared_budget' },
  { from: 'ai-moderation-caps', to: 'categorize-settings', kind: 'shared_budget' },
  { from: 'ai-moderation-caps', to: 'review-settings', kind: 'affects' },

  { from: 'ai-moderation-policies', to: 'review-settings', kind: 'affects' },
  // The answers suggest limits for the categories
  { from: 'ai-moderation-feedback', to: 'ai-moderation-policies', kind: 'affects' },

  { from: 'review-settings', to: 'review-alerts-rota', kind: 'affects' },
  { from: 'review-settings', to: 'costs-thresholds', kind: 'shared_budget' },

  { from: 'review-alerts-rota', to: 'users-directory', kind: 'depends_on' },

  { from: 'kids-check-settings', to: 'categories-list', kind: 'depends_on' },
  { from: 'kids-check-settings', to: 'costs-workers-ai', kind: 'shared_budget' },
  { from: 'kids-check-settings', to: 'caption-budget', kind: 'shared_budget' },
  { from: 'kids-check-settings', to: 'features-captions-transcribe', kind: 'depends_on' },

  { from: 'categorize-settings', to: 'features-ai-category-suggest', kind: 'depends_on' },
  { from: 'categorize-settings', to: 'categories-list', kind: 'depends_on' },
  { from: 'categorize-settings', to: 'costs-workers-ai', kind: 'shared_budget' },

  { from: 'categories-list', to: 'discovery-home-rails', kind: 'affects' },
  // Off: viewers see no categories, whatever this list says
  { from: 'categories-list', to: 'features-video-categories', kind: 'depends_on' },

  // Tiers, payments, users, invites & approvals
  { from: 'tiers-default', to: 'tiers-limits', kind: 'depends_on' },
  { from: 'tiers-default', to: 'users-directory', kind: 'affects' },
  { from: 'tiers-default', to: 'approvals-rules', kind: 'depends_on' },

  { from: 'tiers-limits', to: 'payments-prices', kind: 'affects' },
  { from: 'tiers-limits', to: 'tier-requests-mode', kind: 'affects' },
  { from: 'tiers-limits', to: 'users-directory', kind: 'affects' },
  { from: 'tiers-limits', to: 'users-invites', kind: 'affects' },
  { from: 'tiers-limits', to: 'approvals-rules', kind: 'depends_on' },

  { from: 'tier-requests-mode', to: 'features-tier-requests', kind: 'depends_on' },
  { from: 'tier-requests-mode', to: 'payments-providers', kind: 'depends_on' },
  { from: 'tier-requests-mode', to: 'approvals-rules', kind: 'depends_on' },

  { from: 'payments-providers', to: 'payments-prices', kind: 'affects' },
  { from: 'payments-providers', to: 'payments-tax', kind: 'depends_on' },
  { from: 'payments-providers', to: 'approvals-rules', kind: 'depends_on' },

  { from: 'payments-prices', to: 'payments-tax', kind: 'depends_on' },

  { from: 'users-directory', to: 'users-invites', kind: 'affects' },
  { from: 'users-directory', to: 'approvals-rules', kind: 'affects' },
  { from: 'users-directory', to: 'operations-agents', kind: 'affects' },

  { from: 'users-invites', to: 'email-templates', kind: 'depends_on' },

  { from: 'approvals-rules', to: 'features-catalog', kind: 'affects' },

  // Site, themes, emails, social, apps, age rules & operations
  { from: 'site-theme-picker', to: 'site-theme-library', kind: 'depends_on' },
  { from: 'site-theme-picker', to: 'scholar-sites', kind: 'affects' },
  { from: 'site-theme-library', to: 'scholar-sites', kind: 'affects' },
  { from: 'scholar-sites', to: 'features-site-domains', kind: 'depends_on' },

  { from: 'email-templates', to: 'costs-resend', kind: 'shared_budget' },
  { from: 'email-templates', to: 'costs-thresholds', kind: 'shared_credential' },
  { from: 'email-templates', to: 'costs-connections', kind: 'shared_credential' },

  { from: 'newsletter-issues', to: 'features-newsletter', kind: 'depends_on' },
  { from: 'newsletter-issues', to: 'costs-resend', kind: 'shared_budget' },
  { from: 'newsletter-issues', to: 'costs-connections', kind: 'shared_credential' },

  { from: 'social-switches', to: 'features-social-autopost', kind: 'depends_on' },
  { from: 'social-switches', to: 'social-credentials', kind: 'depends_on' },
  { from: 'social-switches', to: 'costs-fixed', kind: 'shared_budget' },
  // The X spend cap may not pass the monthly budget set in Costs › Alert settings (#1427)
  { from: 'social-switches', to: 'costs-thresholds', kind: 'depends_on' },

  { from: 'app-config-docs', to: 'features-app-updates', kind: 'depends_on' },
  { from: 'app-config-docs', to: 'features-app-downloads', kind: 'depends_on' },
  { from: 'app-config-docs', to: 'mobile-apps-apple', kind: 'affects' },
  { from: 'app-config-docs', to: 'mobile-apps-android', kind: 'affects' },

  { from: 'mobile-apps-apple', to: 'mobile-apps-enforce', kind: 'affects' },
  { from: 'mobile-apps-apple', to: 'operations-abuse', kind: 'affects' },
  { from: 'mobile-apps-android', to: 'mobile-apps-enforce', kind: 'affects' },
  { from: 'mobile-apps-android', to: 'operations-abuse', kind: 'affects' },
  { from: 'mobile-apps-enforce', to: 'operations-abuse', kind: 'affects' },

  { from: 'age-rules-form', to: 'features-age-rules', kind: 'depends_on' },

  { from: 'operations-agents', to: 'features-agent-access', kind: 'depends_on' },

  // Shorts jobs (wiki AUN-SHORTS-SUGGEST, AUN-SHORTS-EXTRACT): the jobs run only while their switches
  // are on, use the tiers' monthly allowances, and the suggestions' AI cost is a Costs › AI spend row
  { from: 'operations-caption-jobs', to: 'caption-transcription', kind: 'depends_on' },
  { from: 'operations-caption-jobs', to: 'caption-translation', kind: 'depends_on' },
  { from: 'operations-caption-jobs', to: 'caption-budget', kind: 'shared_budget' },
  { from: 'operations-shorts-jobs', to: 'features-shorts-suggest', kind: 'depends_on' },
  { from: 'operations-shorts-jobs', to: 'features-shorts-suggest-auto', kind: 'depends_on' },
  { from: 'operations-shorts-jobs', to: 'features-shorts-extract', kind: 'depends_on' },
  { from: 'operations-shorts-jobs', to: 'tiers-limits', kind: 'shared_limit' },
  { from: 'operations-shorts-jobs', to: 'costs-ai-spend', kind: 'shared_budget' },
  { from: 'features-shorts-suggest', to: 'tiers-limits', kind: 'shared_limit' },
  { from: 'features-shorts-suggest-auto', to: 'features-shorts-suggest', kind: 'depends_on' },
  { from: 'features-shorts-extract', to: 'tiers-limits', kind: 'shared_limit' },
  { from: 'features-shorts-suggest', to: 'costs-ai-spend', kind: 'affects' },
  { from: 'features-shorts-suggest-auto', to: 'tiers-limits', kind: 'shared_limit' },

  // Switches whose limits or permissions per creator are in the tier editor
  { from: 'tiers-limits', to: 'features-create-channel', kind: 'depends_on' },
  { from: 'tiers-limits', to: 'features-audio-tracks', kind: 'depends_on' },
  { from: 'tiers-limits', to: 'features-live-chat', kind: 'depends_on' },
  { from: 'tiers-limits', to: 'features-live-premieres', kind: 'depends_on' },
  { from: 'tiers-limits', to: 'features-live-events', kind: 'depends_on' },
  { from: 'tiers-limits', to: 'features-agent-access', kind: 'depends_on' },

  { from: 'operations-jobs-actions', to: 'features-jobs-dashboard-actions', kind: 'depends_on' },
]);

/** Invert a relation kind when traversing an edge in reverse (`to` → `from`). */
export function invertRelationKind(kind: SettingRelationKind): SettingRelationKind {
  if (kind === 'depends_on') return 'affects';
  if (kind === 'affects') return 'depends_on';
  return kind;
}

/** Return the SettingDefinition for a registered id. */
export function getSettingDefinition(id: SettingId): SettingDefinition {
  return SETTINGS_REGISTRY[id];
}

/**
 * Bidirectional lookup: every setting related to `id` (both outgoing edges and inverted
 * incoming edges), deduplicated while preserving declaration order.
 */
export function getRelatedSettings(id: SettingId): ResolvedSettingRelation[] {
  const seen = new Set<SettingId>();
  const result: ResolvedSettingRelation[] = [];
  for (const edge of SETTINGS_RELATIONS) {
    if (edge.from === id && !seen.has(edge.to)) {
      seen.add(edge.to);
      result.push({ target: SETTINGS_REGISTRY[edge.to], kind: edge.kind });
    } else if (edge.to === id && !seen.has(edge.from)) {
      seen.add(edge.from);
      result.push({ target: SETTINGS_REGISTRY[edge.from], kind: invertRelationKind(edge.kind) });
    }
  }
  return result;
}

/**
 * One card that holds several registered settings (Captions › Translation holds caption-translation
 * and caption-deepl) shows one "Related settings" list, not one per setting: the relations of every
 * id, each target once (the first id's kind wins), and none pointing at a setting of the same card.
 */
export function getRelatedSettingsFor(ids: readonly SettingId[]): ResolvedSettingRelation[] {
  const own = new Set<SettingId>(ids);
  const seen = new Set<SettingId>();
  const result: ResolvedSettingRelation[] = [];
  for (const id of ids) {
    for (const relation of getRelatedSettings(id)) {
      if (own.has(relation.target.id) || seen.has(relation.target.id)) continue;
      seen.add(relation.target.id);
      result.push(relation);
    }
  }
  return result;
}

/** Look up a feature-row setting id by its FeatureKey (e.g. 'youtubeImport' → 'features-youtube-import'). */
export function featureSettingId(featureKey: string): SettingId | null {
  for (const id of SETTING_IDS) {
    const def = SETTINGS_REGISTRY[id];
    if (def.route === '/features' && def.anchor === featureKey) return id;
  }
  return null;
}

/**
 * Whether the signed-in admin can open `setting`'s route and see its section.
 * Mirrors the route and card guards in src/lib/roles.ts and nav-model.ts so an inaccessible
 * target is always shown as plain text rather than a dead link.
 */
export function canAccessSetting(setting: Pick<SettingDefinition, 'access'>, access: NavAccess | null): boolean {
  if (!access) return false;
  if (access.reviewOnly) return setting.access === 'review_or_admin';
  switch (setting.access) {
    case 'any_admin':
    case 'review_or_admin':
      return true;
    case 'ops':
      return access.ops === true;
    case 'media':
      return access.media === true;
    case 'media_read':
      return access.mediaRead === true || access.media === true;
    case 'billing':
      return access.billing === true;
    case 'settings':
      return access.settings === true;
    case 'emails':
      return access.emails === true;
    case 'contact':
      return access.contact === true;
    case 'errors':
      return access.errors === true;
    case 'super_admin':
      return access.superAdmin === true;
  }
}
