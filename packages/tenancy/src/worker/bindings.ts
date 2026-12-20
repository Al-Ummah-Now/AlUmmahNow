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
  analytics: names('ABUSE_EVENTS RUM'),
  kv: names('APP_CONFIG HUMAN_VERIFIED TUS_SESSIONS MCP_SESSIONS_KV IDEMPOTENCY_KV SCHEDULER_LOCKS SCHEDULER_METRICS'),
  object: names('VIEW_COUNTER TUS_UPLOAD_GATE TRANSCODER SCHEDULER_LOCK WEBSOCKET_DO'),
  limiter: names(`
    GUEST_REPORT_LIMITER WATCH_TIME_LIMITER SUGGEST_LIMITER COMMENT_LIMITER POST_LIMITER REACTION_LIMITER REPORT_LIMITER
    UPLOAD_INITIATE_LIMITER SEARCH_LIMITER ATTEST_LIMITER LIVE_VIEWER_LIMITER LIVE_CHAT_LIMITER LIVE_CHAT_IP_LIMITER
    PRAYER_LIMITER AGENT_READ_LIMITER AGENT_WRITE_LIMITER WS_CONNECT_LIMITER WS_MESSAGE_LIMITER
  `),
  queue: names(`
    queue QUEUE MESSAGE_QUEUE DLQ CONTACT_MAIL_QUEUE ERRORS_QUEUE ERRORS_DLQ AUTH_REQUESTS_QUEUE RELEASE_NOTES_QUEUE
    JOBS_QUEUE PROCESSING_CHECK_QUEUE MODERATION_QUEUE ADMIN_JOBS_QUEUE YT_IMPORT_QUEUE ACCOUNT_EVENTS_QUEUE
    TRANSCODE_QUEUE VIDEO_INGEST_PULL_QUEUE RUN_ERASE_QUEUE REVIEW_ALERTS_QUEUE
  `),
  service: names('VIDEOS PROCESSOR SCHEDULER MEDIA_WORKER COMMS API_VIDEOS'),
  value: names(`
    WEBSOCKET_URL REALTIME_URL Issuer OPENAUTH_ISSUER ADMIN_WEB_URL NEWSLETTER_SITE_URL VIDEOS_API_URL API_URL
    ADMIN_API_URL NEXT_PUBLIC_API_URL NEXT_PUBLIC_BASE_URL ERRORS_INGEST_URL LIVE_PUBLIC_HOST SITES_ENV VIDEOS_WEB_URL
    MEDIA_PUBLIC_HOST MEDIA_BUCKET_NAMES ZONE CORS_ORIGINS DOCS_URL CMS_INTERNAL_URL SITE_ORIGIN WWW_ORIGIN API_ORIGIN
    ADMIN_API_ORIGIN MCP_RESOURCE VIDEOS_API_RESOURCE
    AUTH_MODERATION_CLIENT_ID AUTH_MODERATION_CLIENT_SECRET ClientId NATIVE_CLIENT_IDS Audience AGENT_MCP_CLIENT_ID
    AGENT_MCP_CLIENT_SECRET MCP_STATE_KEY RANK_SEED_OWNERS
    TURNSTILE_SITE_KEY TURNSTILE_SECRET RESEND_API_KEY SITES_SAAS_TOKEN SOCIAL_TOKEN_KEK LIVE_INGEST_SECRET
    GOOGLE_OAUTH_CLIENT_SECRET MEDIA_SIGN_KEY QF_CLIENT_ID QF_CLIENT_SECRET
    image_storage_key bunny-stream-key bunny_stream_library_id bunny_hostname BUNNY_TOKEN_KEY BUNNY_LEGACY_LIBRARY_ID
    BUNNY_LEGACY_HOSTNAME BUNNY_LEGACY_STREAM_KEY BUNNY_LEGACY_TOKEN_KEY BUNNY_SIGN_URLS BUNNY_NAME_PREFIX
    BUNNY_TEST_LIBRARY
    APNS_KEY_P8 APNS_KEY_ID APPLE_TEAM_ID APNS_BUNDLE_IDS FCM_SERVICE_ACCOUNT FCM_PROJECT_ID WNS_PACKAGE_SID
    WNS_CLIENT_SECRET VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY
  `),
};

const reason = (text: string, list: string): Record<string, string> => Object.fromEntries(names(list).map((name) => [name, text]));

/** Passed through unchanged to every tenant: name → why it is shared. */
export const PLATFORM_BINDINGS: Readonly<Record<string, string>> = {
  ...reason("the platform's own cost records (spec 3.6)", 'COSTS_DB COST_JOBS_QUEUE COLLECT_ENVS CF_MOVED_FROM'),
  ...reason("the status page covers the whole platform (spec 3.6)", 'STATUS_DB STATUS_NOTIFY_QUEUE'),
  ...reason('the operator keeps child-safety evidence in one place by law (spec 3.6)', 'CSAM_EVIDENCE CSAM_EVIDENCE_KEY'),
  ...reason('encoding capacity is shared (spec 3.6)', 'TRANSCODE_SLOTS MEDIA_TRANSCODE_CEILING TRANSCODER_INSTANCE'),
  ...reason('releases are one for all tenants (spec 3.6)', 'SOURCEMAPS CF_VERSION_METADATA UPDATE_ROOT_KEYS'),
  ...reason('a Cloudflare service that holds no data', 'AI IMAGES ASSETS'),
  ...reason("Workers call each other with one key; the tenant travels in X-AUN-Tenant", 'INTERNAL_API_KEY'),
  ...reason(
    "the platform's one Cloudflare account",
    'CLOUDFLARE_ACCOUNT_ID PAYMENTS_SECRETS_STORE_ID CF_ANALYTICS_TOKEN CF_TOKEN_MANAGER MEDIA_CDN_API_TOKEN MEDIA_ANALYTICS_TOKEN',
  ),
  ...reason('Auth writes it under IDs that are unique across tenants; a prefix would hide its revocations', 'TOKEN_REVOCATIONS'),
  ...reason('describes the deployment, not a brand', 'ENVIRONMENT NEXTJS_ENV LOG_LEVEL CF_WORKER_NAME CF_PREVIEW_DOMAIN CF_DEPLOYMENT_MAPPING'),
  ...reason('an operating limit or switch of the code', 'UPLOAD_RATE_LIMIT MAX_RETRIES BATCH_SIZE LOCK_TTL SHORTS_PATH MESSAGE_ARCHIVE'),
  ...reason(
    'turns a feature on for an environment; what a brand turns off is a setting in its own database',
    'VIDEO_REVIEW_ALLOWED AI_MODERATION_ENABLED AI_CATEGORIZE_ENABLED TURNSTILE_MODE',
  ),
  ...reason('QA and test switches of an environment', 'SUPPORT_TEST_PROVIDERS PAYMENTS_FAKE_PROVIDER CATEGORY_AI_TEST_HOOK'),
  ...reason("the Quran Foundation's public hosts", 'QF_OAUTH_HOST QF_API_HOST'),
};

const kinds = new Map<string, BindingKind[]>();
for (const [kind, list] of Object.entries(TENANT_BINDINGS) as [BindingKind, readonly string[]][]) {
  for (const name of list) kinds.set(name, [...(kinds.get(name) ?? []), kind]);
}

export const isPlatformBinding = (name: string): boolean => Object.hasOwn(PLATFORM_BINDINGS, name);

/** The kinds a tenant binding has (VIDEOS is a bucket in one Worker and a service in another); empty when unclassified. */
export const bindingKinds = (name: string): readonly BindingKind[] => kinds.get(name) ?? [];
