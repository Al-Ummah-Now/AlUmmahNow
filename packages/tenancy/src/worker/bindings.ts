/**
 * Every binding, var and secret of every Worker, as a tenant sees it (wiki AUN-TENANTS 3.2). Each one is
 * the tenant's own, or platform-wide with the reason. scripts/ci/check-tenancy.ts reads every wrangler
 * file and the secrets manifest, and fails on a name that is missing here or has another kind.
 */

/**
 * - `d1`, `r2`, `analytics`, `value` (a var or a secret): the tenant's own binding, `<NAME>__<SUFFIX>`.
 * - `kv`, `object` (Durable Objects), `limiter`: the same binding, with the tenant in each key or name.
 * - `queue`: the same queue, with the tenant on each message.
 * - `service`: the same service, with the tenant on each request.
 */
export type BindingKind = 'd1' | 'r2' | 'analytics' | 'value' | 'kv' | 'object' | 'limiter' | 'queue' | 'service';

const names = (text: string): string[] => text.trim().split(/\s+/);

export const TENANT_BINDINGS: Record<BindingKind, readonly string[]> = {
  // AUTH_DB is one database for all brands until Auth has one per tenant (step 2): a brand needs its own binding first
  d1: names('REPORTS_DB SEARCH_DB NOTIFICATIONS_DB AUTH_DB'),
  r2: names(`
    videos channels profiles playlists global_settings GLOBAL_SETTINGS REVIEW_MEDIA community_posts theme_packages
    DIAGNOSTICS reports watch_history channel_sections channel_tabs upload-defaults subtitles SCHEDULED_VIDEOS
    scheduled-videos analytics_rollups ANALYTICS_LAKE ADMIN_BACKUPS MEDIA MEDIA_PRIVATE MEDIA_ORIGINALS LIVE_MEDIA
    MESSAGES_BUCKET VIDEOS CHANNELS
  `),
  analytics: names('ABUSE_EVENTS RUM AD_EVENTS'),
  kv: names('APP_CONFIG HUMAN_VERIFIED TUS_SESSIONS MCP_SESSIONS_KV IDEMPOTENCY_KV SCHEDULER_LOCKS SCHEDULER_METRICS'),
  object: names('VIEW_COUNTER TUS_UPLOAD_GATE TRANSCODER BLUR_CHECK SCHEDULER_LOCK WEBSOCKET_DO'),
  limiter: names(`
    GUEST_REPORT_LIMITER WATCH_TIME_LIMITER SUGGEST_LIMITER COMMENT_LIMITER POST_LIMITER REACTION_LIMITER REPORT_LIMITER
    UPLOAD_INITIATE_LIMITER SEARCH_LIMITER ATTEST_LIMITER LIVE_VIEWER_LIMITER LIVE_CHAT_LIMITER LIVE_CHAT_IP_LIMITER
    PRAYER_LIMITER ADS_LIMITER AD_COUNT_LIMITER AGENT_READ_LIMITER AGENT_WRITE_LIMITER WS_CONNECT_LIMITER WS_MESSAGE_LIMITER
  `),
  queue: names(`
    queue QUEUE MESSAGE_QUEUE DLQ CONTACT_MAIL_QUEUE ERRORS_QUEUE ERRORS_DLQ AUTH_REQUESTS_QUEUE RELEASE_NOTES_QUEUE
    JOBS_QUEUE PROCESSING_CHECK_QUEUE MODERATION_QUEUE ADMIN_JOBS_QUEUE YT_IMPORT_QUEUE ACCOUNT_EVENTS_QUEUE
    TRANSCODE_QUEUE VIDEO_INGEST_PULL_QUEUE RUN_ERASE_QUEUE REVIEW_ALERTS_QUEUE
  `),
  service: names('VIDEOS PROCESSOR SCHEDULER MEDIA_WORKER COMMS API_VIDEOS'),
  value: names(`
    WEBSOCKET_URL REALTIME_URL Issuer OPENAUTH_ISSUER ADMIN_WEB_URL NEWSLETTER_SITE_URL VIDEOS_API_URL API_URL
    ADMIN_API_URL NEXT_PUBLIC_API_URL NEXT_PUBLIC_BASE_URL ERRORS_INGEST_URL LIVE_PUBLIC_HOST LIVE_RTMP_URL SITES_ENV VIDEOS_WEB_URL
    MEDIA_PUBLIC_HOST MEDIA_BUCKET_NAMES ZONE CORS_ORIGINS DOCS_URL CMS_INTERNAL_URL SITE_ORIGIN WWW_ORIGIN API_ORIGIN
    ADMIN_API_ORIGIN MCP_RESOURCE VIDEOS_API_RESOURCE
    ADMIN_APPS_URL AGENT_RESOURCE ALLOWED_ORIGINS AUTH_PROFILE_URL AUTH_URL CARD_PUBLIC_ORIGIN CMS_URL HELP_DIST_URL
    NEXT_PUBLIC_MAIN_SITE_URL NEXT_PUBLIC_WEBSOCKET_URL SHORT_LINK_URL WWW_URL SITES_SAAS_AVAILABLE SOCIAL_WEBHOOK_ALLOW_HOSTS
    NEXT_PUBLIC_ACTIVE_THEME CONTACT_FROM ALLOWED_CLIENT_IDS PLATFORM_OWNER_USER_IDS
    AUTH_MODERATION_CLIENT_ID AUTH_MODERATION_CLIENT_SECRET ClientId NATIVE_CLIENT_IDS Audience AGENT_MCP_CLIENT_ID
    AGENT_MCP_CLIENT_SECRET MCP_STATE_KEY RANK_SEED_OWNERS
    TURNSTILE_SITE_KEY TURNSTILE_SECRET RESEND_API_KEY SITES_SAAS_TOKEN SOCIAL_TOKEN_KEK LIVE_INGEST_SECRET
    GOOGLE_OAUTH_CLIENT_SECRET MEDIA_SIGN_KEY QF_CLIENT_ID QF_CLIENT_SECRET
    image_storage_key bunny-stream-key bunny_stream_library_id bunny_hostname BUNNY_TOKEN_KEY BUNNY_LEGACY_LIBRARY_ID
    BUNNY_LEGACY_HOSTNAME BUNNY_LEGACY_STREAM_KEY BUNNY_LEGACY_TOKEN_KEY BUNNY_SIGN_URLS BUNNY_NAME_PREFIX
    BUNNY_TEST_LIBRARY BUNNY_API_KEY BUNNY_LIVE_ENABLED BUNNY_LIVE_INGEST_URL BUNNY_SIGN_HOSTNAME NEXT_PUBLIC_BUNNY_CDN_URL
    NEXT_PUBLIC_BUNNY_LIBRARY_ID NEXT_PUBLIC_BUNNY_PULL_ZONE_URL NEXT_PUBLIC_BUNNY_TOKEN_AUTH
    AI_KEY_DEEPL PLAY_INTEGRITY_SERVICE_ACCOUNT SHORTS_SUGGEST_DAILY_NEURON_CAP YOUTUBE_IMPORT_DEFAULT_CLIENT_ID
    YOUTUBE_IMPORT_DEFAULT_ENABLED
    APNS_KEY_P8 APNS_KEY_ID APPLE_TEAM_ID APNS_BUNDLE_IDS FCM_SERVICE_ACCOUNT FCM_PROJECT_ID WNS_PACKAGE_SID
    WNS_CLIENT_SECRET VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY
  `),
};

const reason = (text: string, list: string): Record<string, string> => Object.fromEntries(names(list).map((name) => [name, text]));

/** Passed through unchanged to every tenant: name → why it is shared. */
export const PLATFORM_BINDINGS: Readonly<Record<string, string>> = {
  ...reason("the platform's own cost records (spec 3.6)", 'COSTS_DB COST_JOBS_QUEUE COLLECT_ENVS CF_MOVED_FROM COST_CREDENTIALS_KEY'),
  ...reason("the status page covers the whole platform (spec 3.6)", 'STATUS_DB STATUS_NOTIFY_QUEUE STATUS_PAGE_URL ALERT_EMAIL_FROM'),
  ...reason('the operator keeps child-safety evidence in one place by law (spec 3.6)', 'CSAM_EVIDENCE CSAM_EVIDENCE_KEY'),
  ...reason('encoding capacity is shared (spec 3.6)', 'TRANSCODE_SLOTS MEDIA_TRANSCODE_CEILING TRANSCODER_INSTANCE BLUR_BUDGET_CENTS'),
  ...reason(
    'releases are one for all tenants (spec 3.6)',
    'SOURCEMAPS CF_VERSION_METADATA UPDATE_ROOT_KEYS NEXT_DEPLOYMENT_ID NEXT_PUBLIC_BUILD_COMMIT NEXT_PUBLIC_BUILD_VERSION NEXT_PUBLIC_RELEASE',
  ),
  ...reason('a Cloudflare service that holds no data', 'AI IMAGES ASSETS'),
  ...reason("Workers call each other with one key; the tenant travels in X-AUN-Tenant", 'INTERNAL_API_KEY'),
  ...reason(
    "the platform's one Cloudflare account",
    'CLOUDFLARE_ACCOUNT_ID PAYMENTS_SECRETS_STORE_ID CF_ANALYTICS_TOKEN CF_TOKEN_MANAGER MEDIA_CDN_API_TOKEN MEDIA_ANALYTICS_TOKEN AI_GATEWAY_ID CARD_RENDER_ACCOUNT CARD_RENDER_TOKEN PAYMENTS_SECRETS_TOKEN',
  ),
  ...reason('Auth writes it under IDs that are unique across tenants; a prefix would hide its revocations', 'TOKEN_REVOCATIONS'),
  ...reason(
    'describes the deployment, not a brand',
    'ENVIRONMENT IMAGE_FOLDER NEXTJS_ENV NODE_ENV LOG_LEVEL NEXT_PUBLIC_LOG_LEVEL CF_WORKER_NAME CF_PREVIEW_DOMAIN CF_DEPLOYMENT_MAPPING APNS_SANDBOX',
  ),
  ...reason(
    'an operating limit or switch of the code',
    `BLUR_MEASURE_ID BLUR_YOUNG_GIRLS UPLOAD_RATE_LIMIT MAX_RETRIES BATCH_SIZE LOCK_TTL SHORTS_PATH MESSAGE_ARCHIVE ANALYTICS_SOURCE AUD_MODE
    DUPLICATE_MEDIA_SLICE_BYTES MAX_CONNECTIONS_PER_DO RATE_LIMIT_MESSAGES RATE_LIMIT_WINDOW_MS SOCKET_SHARDS STEP_UP_MAX_AGE_S
    VIDEO_FORMAT_PAGE_DELAY_SECONDS`,
  ),
  ...reason(
    'turns a feature on for an environment; what a brand turns off is a setting in its own database',
    'VIDEO_REVIEW_ALLOWED AI_MODERATION_ENABLED AI_CATEGORIZE_ENABLED TURNSTILE_MODE FEATURES_FORCE_OFF',
  ),
  ...reason(
    'QA and test switches of an environment',
    `SUPPORT_TEST_PROVIDERS PAYMENTS_FAKE_PROVIDER PAYMENTS_SECRETS_LOCAL_SHIM CATEGORY_AI_TEST_HOOK AD_UNUSUAL_QA BOT_BYPASS_SECRET E2E_ENV
    FEATURES_STUB NEXT_PUBLIC_PLAYER_HARNESS CAPTION_PROVIDER QURAN_PROVIDER REVIEW_PROVIDER TRANSLATION_PROVIDER`,
  ),
  ...reason("the Quran Foundation's public hosts", 'QF_OAUTH_HOST QF_API_HOST'),
};

const SETTINGS_KEYS = {
  'ops/media-transcode-limit.json': 'encoding capacity is shared (spec 3.6)',
  'ops/media-long-videos.json': 'encoding capacity is shared (spec 3.6)',
  'ops/cost-rates.json': "the platform's own provider rates (spec 3.6)",
  'credentials/': "tokens of the platform's one Cloudflare account",
};

/**
 * Keys of a tenant's binding that hold a platform-wide value: name → key → why. Every tenant reads the one in
 * the plain binding, and only Al Ummah Now's admin may change it. A key ending in `/` covers all under it.
 */
export const PLATFORM_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  APP_CONFIG: {
    'maintenance:write-freeze': 'a write freeze stops every tenant: the databases move together',
    releases: 'releases are one for all tenants (spec 3.6)',
    'releases:running': 'the one release index',
    'releases:health': 'the one release index',
    'releases:feeds': 'the one release index',
  },
  global_settings: SETTINGS_KEYS,
  GLOBAL_SETTINGS: SETTINGS_KEYS,
};

/**
 * Platform-wide values inside a store that is otherwise the tenant's: rows of a table, or a field of a document.
 * Code that needs one asks for the plain binding by name with `platformStore`.
 */
export const PLATFORM_PARTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  REPORTS_DB: {
    csam_settings: 'child-safety evidence, and how long it is kept, is one for the operator (spec 3.6)',
    'site_settings ops:cloudflare-troubleshoot-token': "a token of the platform's one Cloudflare account",
  },
  global_settings: { 'ops/retention.json errors': 'how long error records are kept (spec 3.6)' },
};

export const isPlatformKey = (binding: string, key: string): boolean =>
  Object.keys(PLATFORM_KEYS[binding] ?? {}).some((known) => (known.endsWith('/') ? key.startsWith(known) : key === known));

const kinds = new Map<string, BindingKind[]>();
for (const [kind, list] of Object.entries(TENANT_BINDINGS) as [BindingKind, readonly string[]][]) {
  for (const name of list) kinds.set(name, [...(kinds.get(name) ?? []), kind]);
}

export const isPlatformBinding = (name: string): boolean => Object.hasOwn(PLATFORM_BINDINGS, name);

/** The kinds a tenant binding has (VIDEOS is a bucket in one Worker and a service in another); empty when unclassified. */
export const bindingKinds = (name: string): readonly BindingKind[] => kinds.get(name) ?? [];
