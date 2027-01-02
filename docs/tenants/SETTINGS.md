# Every setting, and whose it is

The inventory for the tenants work (wiki, AUN-TENANTS section 4). The rule: a setting belongs to the brand, and lives in that brand's own database, bucket or binding. A setting is platform-wide only with a reason from section 3.6 of the spec.

Only names are listed here, never the value of a secret. Taken from the code on 20 December 2026. When you add a setting, add its row.

| | Per brand | Platform-wide | Total |
|---|---|---|---|
| Settings saved in databases, buckets and KV | 58 | 12 | 70 |
| Vars and secrets in the Workers' wrangler files | 66 | 34 | 100 |
| Vars and secrets the code reads but no wrangler file names | 33 | 34 | 67 |
| All | 157 | 80 | 237 |

"Per brand" says whose the setting should be. Today there is one brand, so every store holds Al Ummah Now's values.

## Values that fall back to Al Ummah Now

Each of these is right for Al Ummah Now and wrong for any other brand: leave it unset, and another brand would send, link or show Al Ummah Now's. They have to read the brand instead before a second brand opens.

1. **Mail senders.** `CONTACT_FROM` (admin-api `lib/contact-email.ts`) and `ALERT_EMAIL_FROM` (status `run.ts`) fall back to "Al Ummah Now <support@alummahnow.net>".
2. **Alert recipients.** With nothing saved, error, status and contact mail goes to `support@alummahnow.net` (`shared-types/alert-recipients.ts`). Another brand's contact messages would reach our inbox.
3. **Addresses with a fallback in code.**
   - `VIDEOS_WEB_URL`: admin-api `emailTemplates.router.ts`, which no wrangler file sets for admin-api; api-videos `social/deliver.ts` and `social/content.ts`
   - `VIDEOS_API_URL`: api-videos `social/platform.ts`
   - The viewer's address found from CORS: api-videos `media/public-play.ts`, `endpoints/events/eventsCalendar.ts`
   - `NEXT_PUBLIC_MAIN_SITE_URL`: admin-web errors pages and access-denied page
   - `WWW_URL`: web `GuestReportPage.tsx`, `CreatorTermsGate.tsx`
   - `DOCS_URL`: mcp `auth/challenge.ts`
   - `STATUS_PAGE_URL`: the `STATUS_PAGE_URLS` table in shared-types `status-page.ts`
   - mcp `connect-page.ts` starts from `alummahnow.net`
4. **The email frame.** Logo, site link and brand name are constants (admin-api `lib/email/layout.ts`), so every mail carries them. The sign-off and footer of each mail name Al Ummah Now too (`newsletter.ts`, `warning-mail.ts`, `status-notify.ts`, `rejection-mail.ts` and the others in `lib`).
5. **Seeded rows.** Migrations fill the invite email ("You're invited to Al Ummah Now", admin-api 0036) and the add-on plans that name `alummahnow.org` (0022). A new brand's empty database gets them.
6. **The image address** `https://images.alummahnow.net` is written in api-videos in the avatar, cover, community image, link preview, thumbnail, channel design, import and child-safety code. There is no setting for it.
7. **Hosts treated as ours.** The admin API's CORS list (`index.ts`), `contact.ts`, api-videos `post-v2.ts`, `social/adapters/mastodon.ts`, `media/public-play.ts`, processor `review/pipeline.ts`, web `share-image.ts` and `x-stream.ts`, the token audiences, short-links' hosts and the creator site suffix `alummahnow.org`.
8. **Identities given to other services.** Web Push subject (processor `senders/webpush.ts`), IndexNow key, Bluesky and Mastodon app names, MCP server name, oEmbed provider, link preview and status user agents.
9. **App identifiers.** `net.alummahnow.*` in admin-web `ReleasesPanel.tsx` and api-videos `app-updates/releases.ts`.
10. **The brand name in text.** Page titles, search data, the player, the apps page, reports, maintenance messages, calendar names and the AI moderation instructions name Al Ummah Now in both languages.

Where these stand after the brand work (step 3, PRs #2643, #2646 and #2647, and the saved settings below):

1. The sender is the saved one, else `CONTACT_FROM` (local stacks only), else the brand's own registry sender. `ALERT_EMAIL_FROM` stays: the status page is the platform's.
2. Alert recipients fall back to the brand's own `email.support`.
3. Each address comes from the brand's domains for the environment, or is left out when the brand has none.
4. The email frame and every sign-off take the brand's name, logo and site; the guidelines link is the saved one when set.
5. The seeded invite email is filled with the brand when sent (`rebrandSeedText`). The add-on plan rows of 0022 are read by no code.
6. Image hosts are the brand's `images` domains.
7. Hosts treated as ours are the brand's own (`ownHostsOf`, `isBrandSiteHost`).
8. Identities given to other services use the brand's name and domains.
9. App identifiers are the brand's `apps`.
10. Text uses `{brand}` placeholders, filled with the saved name, else the registry's.

### How saved settings reach mail and pages

Each Worker with a SEARCH_DB (admin-api, api-videos, processor, websocket-server) reads its tenant's `tenant_settings` in `withTenancy` (`brandSettings`), waiting for the first read and then once a minute behind the request (`packages/tenancy/src/saved.ts`). `brandOfEnv(env)` is then the registry's brand with the saved values over it, for that tenant only. web and admin-web have no SEARCH_DB. They read the copy admin-api publishes in the brand's `APP_CONFIG` (`brand-settings:public`: names, pictures and legal pages; never the mail settings) after each save and every 5 minutes. It ends after 30 minutes without a renewal, and while there is none they ask admin-api `GET /public/brand`; a page waits a second for both at most. A read that fails keeps the last values, or the brand's own registry entry, never another brand's. Mail uses the saved sender and reply-to; pages use the saved name, logo, icon and legal pages. A save is in force at once in the isolate that saved it, in the other Workers within a minute, and on the sites' pages within about two (KV keeps a value up to a minute in each location, and each isolate another).

`CLOUDFLARE_ACCOUNT_ID` also falls back to a value in the code. That is the platform's one account, so it isn't a brand leak.

## Platform-wide values kept in per-brand stores

Giving each brand its own bucket and its own KV prefix would split these in two. They need a platform store, or must always be read from Al Ummah Now's:

- `maintenance:write-freeze`, `releases`, `releases:running` and `releases:health` in KV `APP_CONFIG`. With a prefix per brand, a write freeze would stop Al Ummah Now only.
- `ops/media-transcode-limit.json` in `global_settings`.
- The days errors are kept, in `ops/retention.json`, next to the trash setting that is the brand's own.
- `ops/cost-rates.json` and `credentials/<id>.json` in `global_settings`.
- `csam_settings` and `ops:cloudflare-troubleshoot-token` in REPORTS_DB.

## Saved settings

### Brand settings (new, spec section 4)

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Brand name (English, Arabic) | SEARCH_DB `tenant_settings` | `/api/brand-settings` (screen being designed) | the brand's registry entry | Brand |
| Logo, icon | same | same | registry entry | Brand |
| Sender name, sender address, reply-to | same | same | registry entry; reply-to none | Brand |
| Terms, privacy, guidelines links | same | same | the brand's own site, or none | Brand |
| Feature switches (51) | SEARCH_DB `feature_switches`, `feature_switch_changes` | /features | `feature-registry.ts`, per switch; eight follow an old setting while they have no row | Brand |

### Site, content and discovery

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Site theme | REPORTS_DB `site_settings` `site.theme`, `theme_packages` | /site-theme | `fawanees` | Brand |
| Hidden sections of the community guidelines | REPORTS_DB `site_settings` `community-guidelines:<section>` | /translations?section=communityGuidelines (super admins) | all shown | Brand |
| Home page rows | SEARCH_DB `discovery_home_rails`, `discovery_rails`, `_pins`, `_exclusions` | /discovery | rows in the registry of home rails | Brand |
| Featured videos | SEARCH_DB `featured_settings`, `_pins`, `_never` | /discovery | none | Brand |
| Islamic seasons | SEARCH_DB `islamic_seasons`; R2 `explore/seasonal.json` (Explore, edited as a file) | admin API | seeded by migration | Brand |
| Video categories | SEARCH_DB `video_categories` | /categories | seeded by migration | Brand |
| Whether suggested categories show to viewers | R2 `categorize/visibility.json` | /category-suggestions | code | Brand |
| Prayer times sources and limits | R2 `settings/prayer.json` | environment (the file) | Aladhan, HJCoSA; 4 requests at once, 5 a second | Brand |
| Quran translation defaults | SEARCH_DB `quran_translation_defaults` | /captions-settings | code | Brand |
| Help articles | R2 `help/*` | release script | bundled | Brand |
| App downloads shown to visitors | KV `APP_CONFIG` `downloads-visibility`, `availability` | /app-config | hidden | Brand |
| App store listings | REPORTS_DB `site_settings` `mobile_apps` | /mobile-apps | none | Brand |
| App configuration: flags | KV `APP_CONFIG` `flags` | /app-config | none | Brand |
| App configuration: telemetry sample rate, position sync interval | KV `APP_CONFIG` `config` | /app-config | 1; 30 s | Brand |
| App versions: minimum and recommended | KV `APP_CONFIG` `versions` | /app-config | none | Brand |

### Captions, translation and AI

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Caption settings (providers, models, budgets, limits) | SEARCH_DB `caption_settings`; R2 `captions/settings.json` (old, read once) | /captions-settings | $100 a month in production, $5 elsewhere; inline translation $20 a month in production, $2 elsewhere | Brand |
| Caption minutes granted to a channel | SEARCH_DB `caption_minute_grants` | /captions-settings | none | Brand |
| Channel translation choices | SEARCH_DB `channel_translation_settings`, `channel_quran_translations` | the creator | off | Brand |
| DeepL key | SEARCH_DB `service_credentials` (sealed) | /captions-settings | the `AI_KEY_DEEPL` secret, else Workers AI | Brand |
| AI categorisation, Shorts suggestion and text moderation budgets | REPORTS_DB `moderation_config`, `ai_budget_daily` | /moderation/ai | 100,000 neurons a day; categorisation 20,000; Shorts 30,000; live chat a quarter | Brand |
| QAF key and limits | SEARCH_DB `qaf_settings` (sealed key) | /platform-settings | no key; 6 a minute for a user, 30 in all | Brand |
| Video review (mode, daily budget) | R2 `video-review/settings.json` | /moderation/review | off; $10 a day; 30 days | Brand |

### Creators, uploads and safety

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Creator tiers and limits | SEARCH_DB `creator_tiers`, `creator_tier_assignments` | /tiers | seeded by migration | Brand |
| Default tier, tier requests | SEARCH_DB `creator_tier_settings` | /tiers | seeded tier; requests on | Brand |
| Agent access per creator | SEARCH_DB `creator_agent_overrides` | /tiers | follows the tier | Brand |
| Plans and entitlements | REPORTS_DB `plans`, `plan_entitlements`, `entitlement_overrides`, `subscriptions` | /sites (site add-on); the rest by migration | seeded by migration | Brand |
| Community upload limits | R2 `ops/community-upload-limits.json` | /platform-settings | 5 MB and 10 MB | Brand |
| Download rate limit | R2 `ops/download-rate-limit.json` | /platform-settings | 100 a day, 10 a minute | Brand |
| Request rate limits | R2 `ops/edge-rate-limits.json` | /platform-settings | code; capped by the bindings | Brand |
| Age rules | SEARCH_DB `age_rules` | /age-rules | not set (16, 18, 18 suggested) | Brand |
| Text moderation: on, policies, extensions | REPORTS_DB `moderation_config` | /moderation/ai | seeded by migration | Brand |
| Child-safety scanning and reporting | REPORTS_DB `csam_settings` | /moderation/csam | code | Platform: the legal minimum is one for all brands; a brand may only be stricter |
| YouTube import | R2 `youtube-import/settings.json`, `client-secret.json` (sealed) | /platform-settings | off unless `YOUTUBE_IMPORT_DEFAULT_*` says otherwise | Brand |
| Approval rules | SEARCH_DB `workflow_rules` | /approvals | code | Brand |
| Platforms that get our own ads | SEARCH_DB `ad_platforms` | the admin's Ads page | off | Brand |
| Super-admin job dashboard actions | REPORTS_DB `site_settings` `jobs-dashboard-actions` | /operations/jobs | off | Brand |
| Android app check key | SEARCH_DB `service_credentials` `play_integrity` (sealed) | /mobile-apps | the `PLAY_INTEGRITY_SERVICE_ACCOUNT` secret | Brand |

### Live and media delivery

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Live providers and key routing | SEARCH_DB `live_settings` | /live-streaming | round robin, 50% | Brand |
| Live choice per channel | SEARCH_DB `live_channel_overrides` | /live-streaming | none | Brand |
| Storage, playback and thumbnail provider | R2 `ops/media-delivery.json` | /media/delivery | uploads to Bunny and R2; Bunny plays; Bunny thumbnails | Brand |
| Encoders running at once | R2 `ops/media-transcode-limit.json` | /media/providers | 4 to 4 | Platform: encoding capacity is shared |
| Long videos on several encoders | R2 `ops/media-long-videos.json` | /media/providers | on, 8 | Platform: encoding capacity is shared |
| How long originals are kept | R2 `ops/media-originals-retention.json` | /media/providers | 30 and 90 days | Brand |
| Clean-up of unfinished uploads | R2 `ops/upload-reaper/config.json` | admin API | code | Brand |

### Money and social

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Billing settings, providers, prices | SEARCH_DB `billing_settings`, `billing_providers`, `billing_prices`, `billing_price_links` | /payments | no provider; tax empty | Brand |
| Creator support: set-up, country rules, fees, staff | SEARCH_DB `support_config`, `support_country_rules`, `support_fee_schedules`, `support_finance_members`, `support_tech_staff` | admin API `/api/support` | code | Brand |
| Creator support of one channel | SEARCH_DB `support_settings` | the creator | off | Brand |
| Social networks, monthly cap for X | SEARCH_DB `social_settings` (holds the Bluesky client key), `social_instance_apps` | /social | X off, cap 0 | Brand |
| Social post rules and templates | SEARCH_DB `social_rules`, `social_templates` | the creator | code | Brand |

### Mail, alerts and people

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Email templates | REPORTS_DB `email_templates`, `_versions` | /settings/emails | seeded by migration (flag 5) | Brand |
| Who gets errors, contact and cost mail | REPORTS_DB `site_settings` `alert-recipients` | /platform-settings | `support@alummahnow.net` (flag 2) | Brand |
| Who gets status mail | STATUS_DB `status_settings` `alert-recipients` | /platform-settings | `support@alummahnow.net` (flag 2) | Platform: the status page covers the whole platform |
| Review alert timing and subscribers | REPORTS_DB `site_settings` `review-alerts:settings`, `review_alert_subscribers` | /review-alerts | 120 s, 240 s | Brand |
| Admin app alerts: overdue reports, site down, costs, approvals | REPORTS_DB `admin_push_alerts` | the staff member, in the Admin app | off | Brand |
| Admin app alerts: an item waits for review, a followed review was decided | REPORTS_DB `admin_review_push` | the staff member, in the Admin app | off | Brand |
| Address an admin gets mail at | REPORTS_DB `admin_notification_email` | the admin | the account's address | Brand |
| What opening the notification menu does | R2 `ops/notifications.json` | /platform-settings | code | Brand |
| Notification categories | NOTIFICATIONS_DB `notification_settings` | the user | on | Brand |
| Email preferences and quiet hours | NOTIFICATIONS_DB `notification_email_prefs`, `notification_quiet_hours` | the user | mail on; quiet hours off | Brand |

### Operations

| Setting | Where it lives | Who edits it | Code default | Scope |
|---|---|---|---|---|
| Maintenance: write freeze | KV `APP_CONFIG` `maintenance:write-freeze` | environment (release tools) | off | Platform: maintenance is one state for all brands |
| App releases offered, running version, health | KV `APP_CONFIG` `releases`, `releases:running`, `releases:health` | release script, /app-config | none | Platform: releases are one for all brands |
| Trash: days before deletion | R2 `ops/retention.json`, STATUS_DB `status_settings` `retention-soft-delete` | /platform-settings | 30 | Brand |
| Days errors are kept | R2 `ops/retention.json` | /platform-settings | 30 | Platform: error reporting |
| Provider rates used for estimates | R2 `ops/cost-rates.json`, COSTS_DB `cost_settings` `rates` | /costs/* | code | Platform: the cost monitor watches the platform's own provider accounts |
| Cost alerts, limits, plans, collector | COSTS_DB `cost_settings` | /costs/* | cycle starts on day 23; no budget; spike at twice normal | Platform: the cost monitor watches the platform's own provider accounts |
| Fixed costs, thresholds, subscribers | COSTS_DB `cost_fixed_items`, `ops_thresholds`, `cost_alert_subscriptions` | /costs/*, /operations | none | Platform: the cost monitor watches the platform's own provider accounts |
| Cost monitor keys (Cloudflare, Bunny, Resend) | COSTS_DB `cost_credentials` (sealed) | /costs/* | none | Platform: the cost monitor watches the platform's own provider accounts |
| Cloudflare media tokens | R2 `credentials/<id>.json` (sealed) | /platform-settings | the bound secrets | Platform: one Cloudflare account |
| Cloudflare troubleshooting token | REPORTS_DB `site_settings` `ops:cloudflare-troubleshoot-token` (sealed) | /media/troubleshooting | none | Platform: one Cloudflare account |

Buckets and tables that hold state, not settings, are left out: the home page snapshot, the reconcilers and health checks under `ops/`, `video-review/queue.json`, usage counters and logs.

## Vars and secrets in wrangler files

Edited in the repository (vars) or the Secrets Store (secrets), never in the admin. An empty "When unset" means there is no fallback value: the feature is off or the request fails.

| Name | Kind | Workers | When unset | Scope |
|---|---|---|---|---|
| `ADMIN_API_ORIGIN` | var | short-links |  | Brand: its own addresses |
| `ADMIN_API_URL` | var | admin-web, api-videos, web |  | Brand: its own addresses |
| `ADMIN_WEB_URL` | var | admin-api |  | Brand: its own addresses |
| `AGENT_MCP_CLIENT_ID` | var | mcp |  | Brand: its own sign-in clients and accounts |
| `AGENT_MCP_CLIENT_SECRET` | secret | mcp |  | Brand: its own sign-in clients and accounts |
| `AI_CATEGORIZE_ENABLED` | var | processor | on | Platform: switch of an environment; a brand turns its own features off in its database |
| `AI_MODERATION_ENABLED` | var | processor | on | Platform: switch of an environment; a brand turns its own features off in its database |
| `API_ORIGIN` | var | short-links |  | Brand: its own addresses |
| `API_URL` | var | admin-web, web |  | Brand: its own addresses |
| `APNS_BUNDLE_IDS` | secret | processor |  | Brand: its own apps and push keys |
| `APNS_KEY_ID` | secret | processor |  | Brand: its own apps and push keys |
| `APNS_KEY_P8` | secret | processor |  | Brand: its own apps and push keys |
| `APPLE_TEAM_ID` | secret | processor |  | Brand: its own apps and push keys |
| `Audience` | var | api-videos |  | Brand: its own sign-in clients and accounts |
| `AUTH_MODERATION_CLIENT_ID` | var | admin-api |  | Brand: its own sign-in clients and accounts |
| `BATCH_SIZE` | var | scheduler |  | Platform: operating limit of the code |
| `bunny-stream-key` | secret | api-videos |  | Brand: its own storage and video library |
| `bunny_hostname` | var | api-videos |  | Brand: its own storage and video library |
| `BUNNY_LEGACY_HOSTNAME` | var | api-videos |  | Brand: its own storage and video library |
| `BUNNY_LEGACY_LIBRARY_ID` | var | api-videos |  | Brand: its own storage and video library |
| `BUNNY_LEGACY_STREAM_KEY` | secret | api-videos |  | Brand: its own storage and video library |
| `BUNNY_LEGACY_TOKEN_KEY` | secret | api-videos |  | Brand: its own storage and video library |
| `BUNNY_NAME_PREFIX` | var | api-videos |  | Brand: its own storage and video library |
| `BUNNY_SIGN_URLS` | var | api-videos |  | Brand: its own storage and video library |
| `bunny_stream_library_id` | secret | api-videos |  | Brand: its own storage and video library |
| `BUNNY_TEST_LIBRARY` | var | api-videos |  | Brand: its own storage and video library |
| `BUNNY_TOKEN_KEY` | secret | api-videos |  | Brand: its own storage and video library |
| `CATEGORY_AI_TEST_HOOK` | var | processor |  | Platform: test switch |
| `CF_ANALYTICS_TOKEN` | secret | admin-api, cost-monitor |  | Platform: one Cloudflare account |
| `CF_MOVED_FROM` | var | cost-monitor |  | Platform: cost monitor |
| `CF_PREVIEW_DOMAIN` | var | admin-web, web |  | Platform: releases are one for all brands |
| `CF_TOKEN_MANAGER` | secret | admin-api |  | Platform: one Cloudflare account |
| `CF_WORKER_NAME` | var | admin-web, web |  | Platform: releases are one for all brands |
| `ClientId` | var | admin-web, api-videos, web |  | Brand: its own sign-in clients and accounts |
| `CLOUDFLARE_ACCOUNT_ID` | var | admin-api, cost-monitor | account written in code | Platform: one Cloudflare account |
| `CMS_INTERNAL_URL` | var | processor |  | Brand: its own addresses |
| `COLLECT_ENVS` | var | cost-monitor |  | Platform: cost monitor |
| `CORS_ORIGINS` | var | api-videos |  | Brand: its own addresses |
| `CSAM_EVIDENCE_KEY` | secret | api-videos |  | Platform: child-safety evidence is kept in one place |
| `DOCS_URL` | var | mcp | Al Ummah Now address (flag 3) | Brand: its own addresses |
| `ENVIRONMENT` | var | admin-api, api-videos, cost-monitor, mcp, processor, scheduler, short-links, status, websocket-server |  | Platform: describes the deployment |
| `ERRORS_INGEST_URL` | var | admin-web, api-videos, cost-monitor, mcp, processor, scheduler, short-links, status, web, websocket-server |  | Platform: error reporting |
| `FCM_PROJECT_ID` | secret | processor |  | Brand: its own apps and push keys |
| `FCM_SERVICE_ACCOUNT` | secret | processor |  | Brand: its own apps and push keys |
| `GOOGLE_OAUTH_CLIENT_SECRET` | secret | api-videos |  | Brand: its own provider accounts |
| `IMAGE_FOLDER` | var | api-videos |  | Platform: describes the deployment |
| `image_storage_key` | secret | api-videos |  | Brand: its own storage and video library |
| `INTERNAL_API_KEY` | secret, var locally | all 12 |  | Platform: one key between our Workers; the brand travels with the request |
| `Issuer` | var | admin-api, admin-web, api-videos, web, websocket-server |  | Brand: its own addresses |
| `LIVE_INGEST_SECRET` | secret | api-videos |  | Brand: its own provider accounts |
| `LIVE_PUBLIC_HOST` | var | api-videos |  | Brand: its own addresses |
| `LOCK_TTL` | var | scheduler |  | Platform: operating limit of the code |
| `LOG_LEVEL` | var | all 12 |  | Platform: describes the deployment |
| `MAX_RETRIES` | var | scheduler |  | Platform: operating limit of the code |
| `MCP_RESOURCE` | var | mcp |  | Brand: its own addresses |
| `MCP_STATE_KEY` | secret | mcp |  | Brand: its own sign-in clients and accounts |
| `MEDIA_ANALYTICS_TOKEN` | secret | api-videos |  | Platform: one Cloudflare account |
| `MEDIA_BUCKET_NAMES` | var | api-videos |  | Brand: its own storage and video library |
| `MEDIA_CDN_API_TOKEN` | secret | api-videos |  | Platform: one Cloudflare account |
| `MEDIA_PUBLIC_HOST` | var | api-videos |  | Brand: its own addresses |
| `MEDIA_SIGN_KEY` | secret | api-videos, media |  | Brand: its own storage and video library |
| `MEDIA_TRANSCODE_CEILING` | var | api-videos, media |  | Platform: encoding capacity is shared |
| `MESSAGE_ARCHIVE` | var | processor |  | Platform: operating limit of the code |
| `NATIVE_CLIENT_IDS` | var | api-videos |  | Brand: its own sign-in clients and accounts |
| `NEWSLETTER_SITE_URL` | var | admin-api |  | Brand: its own addresses |
| `NEXT_PUBLIC_API_URL` | var | admin-web |  | Brand: its own addresses |
| `NEXT_PUBLIC_BASE_URL` | var | admin-web |  | Brand: its own addresses |
| `NEXTJS_ENV` | var | admin-web, web |  | Platform: describes the deployment |
| `OPENAUTH_ISSUER` | var | admin-web, mcp, web | `Issuer` | Brand: its own addresses |
| `PAYMENTS_FAKE_PROVIDER` | var | api-videos |  | Platform: test switch |
| `PAYMENTS_SECRETS_STORE_ID` | var | admin-api |  | Platform: one Cloudflare account |
| `QF_API_HOST` | var | api-videos, processor | the public host | Platform: the Quran Foundation's public hosts |
| `QF_CLIENT_ID` | secret | api-videos, processor |  | Brand: its own provider accounts |
| `QF_CLIENT_SECRET` | secret | api-videos, processor |  | Brand: its own provider accounts |
| `QF_OAUTH_HOST` | var | api-videos, processor | the public host | Platform: the Quran Foundation's public hosts |
| `RANK_SEED_OWNERS` | var | api-videos |  | Brand: its own sign-in clients and accounts |
| `REALTIME_URL` | var | admin-web |  | Brand: its own addresses |
| `RESEND_API_KEY` | secret | admin-api, status |  | Brand: its own provider accounts |
| `SHORTS_PATH` | var | short-links |  | Platform: operating limit of the code |
| `SITE_ORIGIN` | var | processor, short-links |  | Brand: its own addresses |
| `SITES_ENV` | var | api-videos |  | Brand: its own addresses |
| `SITES_SAAS_TOKEN` | secret | admin-api |  | Brand: its own provider accounts |
| `SOCIAL_TOKEN_KEK` | secret | api-videos |  | Brand: its own provider accounts |
| `SUPPORT_TEST_PROVIDERS` | var | admin-api, api-videos |  | Platform: test switch |
| `TRANSCODER_INSTANCE` | var | media | standard-4 | Platform: encoding capacity is shared |
| `TURNSTILE_MODE` | var | admin-api, api-videos |  | Platform: switch of an environment; a brand turns its own features off in its database |
| `TURNSTILE_SECRET` | secret | admin-api, api-videos |  | Brand: its own provider accounts |
| `TURNSTILE_SITE_KEY` | var | admin-api, api-videos |  | Brand: its own provider accounts |
| `UPDATE_ROOT_KEYS` | var | api-videos |  | Platform: releases are one for all brands |
| `UPLOAD_RATE_LIMIT` | var | api-videos |  | Platform: operating limit of the code |
| `VAPID_PRIVATE_KEY` | secret | processor |  | Brand: its own apps and push keys |
| `VAPID_PUBLIC_KEY` | secret | api-videos, processor |  | Brand: its own apps and push keys |
| `VIDEO_REVIEW_ALLOWED` | var | admin-api, api-videos, processor |  | Platform: switch of an environment; a brand turns its own features off in its database |
| `VIDEOS_API_RESOURCE` | var | mcp |  | Brand: its own addresses |
| `VIDEOS_API_URL` | var | admin-api, api-videos | Al Ummah Now address (flag 3) | Brand: its own addresses |
| `VIDEOS_WEB_URL` | var | api-videos | Al Ummah Now address (flag 3) | Brand: its own addresses |
| `WEBSOCKET_URL` | var | admin-api, api-videos, processor, scheduler, web, websocket-server |  | Brand: its own addresses |
| `WNS_CLIENT_SECRET` | secret | processor |  | Brand: its own apps and push keys |
| `WNS_PACKAGE_SID` | secret | processor |  | Brand: its own apps and push keys |
| `WWW_ORIGIN` | var | short-links |  | Brand: its own addresses |
| `ZONE` | var | api-videos |  | Brand: its own storage and video library |

## Vars and secrets no wrangler file names

Read by the code, set outside the files (a Worker secret, a build or a test), or never set.

| Name | Kind | Workers | When unset | Scope |
|---|---|---|---|---|
| `ADMIN_APPS_URL` | optional | api-videos |  | Brand: its own addresses |
| `AGENT_RESOURCE` | optional | api-videos |  | Brand: its own addresses |
| `AI_GATEWAY_ID` | optional | processor |  | Platform: one Cloudflare account |
| `AI_KEY_DEEPL` | optional | api-videos, processor | Workers AI translates | Brand: its own provider accounts |
| `ALERT_EMAIL_FROM` | optional | status | Al Ummah Now sender (flag 1) | Platform: the status page covers the whole platform |
| `ALLOWED_CLIENT_IDS` | optional | websocket-server |  | Brand: its own sign-in clients and accounts |
| `ALLOWED_ORIGINS` | optional | mcp | Claude and other known assistants | Brand: its own addresses |
| `ANALYTICS_SOURCE` | optional | api-videos |  | Platform: operating limit of the code |
| `APNS_SANDBOX` | optional | processor |  | Platform: describes the deployment |
| `AUD_MODE` | optional | admin-api, admin-web, api-videos, web, websocket-server |  | Platform: operating limit of the code |
| `AUTH_MODERATION_CLIENT_SECRET` | optional | admin-api |  | Brand: its own sign-in clients and accounts |
| `AUTH_PROFILE_URL` | optional | web |  | Brand: its own addresses |
| `AUTH_URL` | optional | web |  | Brand: its own addresses |
| `BOT_BYPASS_SECRET` | optional | admin-api, api-videos |  | Platform: test switch |
| `BUNNY_API_KEY` | optional | api-videos |  | Brand: its own storage and video library |
| `BUNNY_LIVE_ENABLED` | optional | api-videos |  | Brand: its own provider accounts |
| `BUNNY_LIVE_INGEST_URL` | optional | api-videos |  | Brand: its own provider accounts |
| `BUNNY_SIGN_HOSTNAME` | optional | api-videos |  | Brand: its own storage and video library |
| `CAPTION_PROVIDER` | optional | processor |  | Platform: test switch |
| `CARD_PUBLIC_ORIGIN` | optional | api-videos |  | Brand: its own addresses |
| `CARD_RENDER_ACCOUNT` | optional | api-videos |  | Platform: one Cloudflare account |
| `CARD_RENDER_TOKEN` | optional | api-videos |  | Platform: one Cloudflare account |
| `CF_DEPLOYMENT_MAPPING` | optional | admin-web, web |  | Platform: releases are one for all brands |
| `CMS_URL` | optional | web |  | Brand: its own addresses |
| `CONTACT_FROM` | optional | admin-api | Al Ummah Now sender (flag 1) | Brand: its own sender |
| `COST_CREDENTIALS_KEY` | optional | admin-api, cost-monitor | `INTERNAL_API_KEY` | Platform: cost monitor |
| `DUPLICATE_MEDIA_SLICE_BYTES` | optional | api-videos |  | Platform: operating limit of the code |
| `E2E_ENV` | optional | api-videos, processor |  | Platform: test switch |
| `FEATURES_FORCE_OFF` | optional | admin-api, api-videos, processor |  | Platform: switch of an environment; a brand turns its own features off in its database |
| `FEATURES_STUB` | optional | admin-web |  | Platform: test switch |
| `HELP_DIST_URL` | optional | api-videos |  | Brand: its own addresses |
| `LIVE_RTMP_URL` | optional | api-videos | none: no RTMP is offered | Brand: its own addresses |
| `MAX_CONNECTIONS_PER_DO` | optional | websocket-server | 1,000 | Platform: operating limit of the code |
| `NEXT_DEPLOYMENT_ID` | optional | admin-web, web |  | Platform: releases are one for all brands |
| `NEXT_PUBLIC_ACTIVE_THEME` | optional | admin-web, web |  | Brand: its own theme at build time |
| `NEXT_PUBLIC_BUILD_COMMIT` | optional | admin-web, web |  | Platform: releases are one for all brands |
| `NEXT_PUBLIC_BUILD_VERSION` | optional | admin-web, web |  | Platform: releases are one for all brands |
| `NEXT_PUBLIC_BUNNY_CDN_URL` | optional | web | video.bunnycdn.com | Brand: its own storage and video library |
| `NEXT_PUBLIC_BUNNY_LIBRARY_ID` | optional | web |  | Brand: its own storage and video library |
| `NEXT_PUBLIC_BUNNY_PULL_ZONE_URL` | optional | web |  | Brand: its own storage and video library |
| `NEXT_PUBLIC_BUNNY_TOKEN_AUTH` | optional | web |  | Brand: its own storage and video library |
| `NEXT_PUBLIC_LOG_LEVEL` | optional | admin-web, web |  | Platform: describes the deployment |
| `NEXT_PUBLIC_MAIN_SITE_URL` | optional | admin-web | Al Ummah Now address (flag 3) | Brand: its own addresses |
| `NEXT_PUBLIC_PLAYER_HARNESS` | optional | web |  | Platform: test switch |
| `NEXT_PUBLIC_RELEASE` | optional | admin-web, web |  | Platform: releases are one for all brands |
| `NEXT_PUBLIC_WEBSOCKET_URL` | optional | web |  | Brand: its own addresses |
| `NODE_ENV` | optional | admin-web, api-videos, processor, web |  | Platform: describes the deployment |
| `PAYMENTS_SECRETS_LOCAL_SHIM` | optional | admin-api |  | Platform: test switch |
| `PAYMENTS_SECRETS_TOKEN` | optional | admin-api |  | Platform: one Cloudflare account |
| `PLATFORM_OWNER_USER_IDS` | optional | admin-api |  | Brand: its own sign-in clients and accounts |
| `PLAY_INTEGRITY_SERVICE_ACCOUNT` | optional | api-videos |  | Brand: its own provider accounts |
| `QURAN_PROVIDER` | optional | api-videos |  | Platform: test switch |
| `RATE_LIMIT_MESSAGES` | optional | websocket-server | 100 | Platform: operating limit of the code |
| `RATE_LIMIT_WINDOW_MS` | optional | websocket-server | 60,000 | Platform: operating limit of the code |
| `REVIEW_PROVIDER` | optional | processor |  | Platform: test switch |
| `SHORT_LINK_URL` | optional | web |  | Brand: its own addresses |
| `SHORTS_SUGGEST_DAILY_NEURON_CAP` | optional | processor | 30,000 | Brand: its own daily budget |
| `SITES_SAAS_AVAILABLE` | optional | api-videos |  | Brand: its own addresses |
| `SOCIAL_WEBHOOK_ALLOW_HOSTS` | optional | api-videos |  | Brand: its own addresses |
| `SOCKET_SHARDS` | optional | websocket-server | 8 | Platform: operating limit of the code |
| `STATUS_PAGE_URL` | optional | admin-api | our status page | Platform: the status page covers the whole platform |
| `STEP_UP_MAX_AGE_S` | optional | admin-api |  | Platform: operating limit of the code |
| `TRANSLATION_PROVIDER` | optional | processor |  | Platform: test switch |
| `VIDEO_FORMAT_PAGE_DELAY_SECONDS` | optional | api-videos |  | Platform: operating limit of the code |
| `WWW_URL` | optional | web | derived from the sign-in address, then flag 3 | Brand: its own addresses |
| `YOUTUBE_IMPORT_DEFAULT_CLIENT_ID` | optional | api-videos |  | Brand: its own provider accounts |
| `YOUTUBE_IMPORT_DEFAULT_ENABLED` | optional | api-videos |  | Brand: its own provider accounts |
