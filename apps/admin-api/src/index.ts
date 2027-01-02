import releaseNotesRouter from './routers/release-notes.router';
import { consumeJobs, isJobsQueue } from './lib/jobs-dashboard/queue';
import { scheduleJobReads } from './lib/jobs-dashboard/project';
import { consumeReleaseNotes, isReleaseNotesQueue, requestReleaseScan } from './lib/release-notes-index';
import { withBatchFailureLog } from './lib/queue-failure';
import { sendHourlyAdminNotifications } from './lib/admin-notification-email';
import { errorIngestSealed, writeFreezeResponse } from './lib/write-freeze';
import { fromHono } from "chanfana";
import { withJobPokes, type JobSourceDb, recordDiscoveryWriter, withDiscoveryVisibilityWrites, withIndexedVideos, batchJob, idsFromRoute, loadRetention, type RetentionBucket } from '@al-ummah/shared-types';
import { runWithErrorTrail } from '@al-ummah/shared-types/error-trail';
import { runWithSteps, timedBindings } from '@al-ummah/shared-types/request-steps';
import { adminRequestOrigin } from './lib/request-origin';
import { Hono } from "hono";
import { cors } from 'hono/cors';
import { authMiddleware, adminMiddleware, platformAdminRequest } from "./middleware/auth";
import { passkeyMiddleware } from "./middleware/passkeys";
import { pageLimitMiddleware } from "./middleware/page-limit";
import { registerStepUpRoutes } from "./middleware/step-up-routes";
import { loggingMiddleware, markErrorLogged } from "./middleware/logging";
import { withLogging } from "@al-ummah/logger";
import { DEFAULT_TENANT_ID } from "@al-ummah/tenancy";
import { savedSettingsFromSearchDb, tenantIdOf, withTenancy } from "@al-ummah/tenancy/worker";
import { robotsTxtResponse, withNoIndex } from "./lib/crawlers";
import { logger } from './lib/logger';
import { loadTenantRetention } from './lib/tenant-retention';
import { registerAllRouters } from './routers';
import { publicSiteThemeRoute } from './lib/siteSettings';
import { publicGuidelinesSectionsRoute } from './lib/guidelinesSections';
import { mobileAppsEnvironment, readMobileApps } from './lib/mobileApps';
import { appleAppSiteAssociation, assetLinks, shortLinksAppleAppSiteAssociation, shortLinksAssetLinks } from '@al-ummah/shared-types';
import themesRouter, { publicThemes } from './routers/themes.router';
import contentRouter from './routers/content.router';
import suggestRouter from './routers/suggest.router';
import { auditRouter, namesRouter } from './routers/audit.router';
import reportQueueRouter from './routers/reportQueue.router';
import meRouter from './routers/me.router';
import reviewRouter from './routers/review.router';
import kidsChecksRouter from './routers/kidsChecks.router';
import { purgeReviewMedia, reviewStats } from './lib/review/queue';
import { TransientStorageError, writeReviewQueueMinutes } from '@al-ummah/shared-types';
import { scheduledReportMetaSync } from './lib/moderation/reportMeta';
import { errorsPipelineSink, syncCostAlerts } from './lib/opsCost';
import { costAlertNotifier } from './lib/cost-alert-mail';
import { queueCapacityEmails } from './lib/d1Capacity';
import { runWeeklyDigest } from './lib/costs';
import { registerAdminNotificationContract } from './routers/admin-notifications.openapi';
import notificationsRouter from './routers/admin-notifications.router';
import { sendPushAlerts } from './lib/admin-push-alerts';
import { collectTierNotifications, purgeAdminNotifications } from './lib/admin-notifications';
import costsRouter from './routers/costs.router';
import widgetsRouter from './routers/widgets.router';
import helpRouter from './routers/help.router';
import invitesRouter from './routers/invites.router';
import sitesRouter from './routers/sites.router';
import { channelReportsRouter, reportOutcomesRouter } from './routers/channelReports.router';
import { siteDomainsStatusRouter, staffSiteDomainsRouter, studioSiteDomainsRouter } from './routers/siteDomains.router';
import { runDomainChecks } from './lib/sites/domains';
import { scheduleInviteSyncs } from './lib/invites';
import processingRouter from './routers/processing.router';
import mediaRouter from './routers/media.router';
import youtubeImportRouter from './routers/youtubeImport.router';
import adminImportRouter from './routers/adminImport.router';
import platformCredentialsRouter from './routers/platformCredentials.router';
import notificationSettingsRouter from './routers/notificationSettings.router';
import downloadRateLimitRouter from './routers/downloadRateLimit.router';
import blurCorrectionsRouter from './routers/blurCorrections.router';
import retentionRouter from './routers/retention.router';
import platformLimitsRouter from './routers/platformLimits.router';
import alertRecipientsRouter from './routers/alertRecipients.router';
import socialRouter from './routers/social.router';
import videoCategoriesRouter from './routers/videoCategories.router';
import qafRouter from './routers/qaf.router';
import discoveryRouter from './routers/discovery.router';
import { watchAdLinks } from './lib/ads/link-watch';
import { addUpAds } from './lib/ads/totals';
import adsRouter from './routers/ads.router';
import translateRouter from './routers/translate.router';
import emailTemplatesRouter from './routers/emailTemplates.router';
import appConfigRouter from './routers/appConfig.router';
import opsRouter from './routers/ops.router';
import jobsRouter from './routers/jobs.router';
import abuseRouter from './routers/abuse.router';
import vitalsRouter from './routers/vitals.router';
import statusRouter from './routers/status.router';
import newsletterRouter from './routers/newsletter.router';
import newsletterInternal from './endpoints/newsletter/NewsletterInternal';
import { publicAdsRoute, publicFeaturesRoute } from './lib/public-features';
import reviewAlertsRouter from './routers/reviewAlerts.router';
import staleUploadsRouter from './routers/staleUploads.router';
import uploadsRouter from './routers/uploads.router';
import trashRouter from './routers/trash.router';
import csamRouter from './routers/csam.router';
import billingRouter from './routers/billing.router';
import supportRouter from './routers/support.router';
import workflowsRouter, { workflowCtx } from './routers/workflows.router';
import { runDueWorkflows } from './lib/workflows/engine';
import { handleCloudflareWebhook, isCsamRetentionTick, runCsamRetention } from './lib/csam';
import { isHourlyTick } from './lib/trash';
import { publishBrandSettings } from './lib/published-brand';
import { resumeStalePurgeRuns, runScheduledPurge } from './lib/retention-purge';
import { retireCaptionReviewActions } from './lib/errors-store';
import type { AdminBindings } from './base/types';
import { contactSubmit } from './endpoints/contact/ContactSubmit';
import { guestReportSubmit } from './endpoints/moderation/GuestReportSubmit';
import { deliverChildSafety } from './lib/moderation/childSafety';
import { runOpenReports } from './lib/moderation/openReports';
import { runReportRetention } from './lib/moderation/retention';
import { purgeGuestReportLimits } from './lib/guest-report-limits';
import { contactMailConsumer, type ContactMailJob, type QueueMessageLike } from './lib/contact-mail-queue';
import { handleAuthRequestBatch, scheduleSyncs, type AuthRequestMessage } from './lib/authModerationQueue';
import { consumeErrorQueue, errorsIngest, reportAdminApiError } from './endpoints/errors/ErrorsIngest';
import { statusNotifyConsumer } from './lib/status-notify';
import { sweepNeedsAction } from './lib/errors-sweep';
import { purgeWorkflowHistory } from './lib/workflows/retention';
import { purgeE2eReports } from './lib/report-stats';
import { errorEnvelope } from './middleware/error-envelope';
import featuresRouter from './routers/features.router';
import brandSettingsRouter, { publicBrandSettingsRoute } from './routers/brandSettings.router';
import tenantsRouter from './routers/tenants.router';
import { applyFeatureGates } from './middleware/require-feature';
import { apiError, isExpected503 } from './lib/api-error';
import { brandOfEnv } from '@al-ummah/tenancy';

// ==========================================
// APP SETUP
// ==========================================

const app = new Hono();

// Global error handler
// Uncaught exceptions are recorded on the Errors page; the caller gets only a reference
app.onError((err, c) => {
  logger.error('Unhandled error', { error: err, method: c.req.method, path: c.req.path, ray: c.req.header('cf-ray') || undefined });
  markErrorLogged(c);
  const reference = reportAdminApiError(c as never, err, 500);
  return apiError(c, 500, 'server_error', { error: 'Internal server error', reference }, reference ? { 'X-Error-Ref': reference } : {});
});

// Error answers carry the shared envelope (outermost: sees X-Error-Ref and onError's answers)
app.use('*', async (c, next) => {
  const env = c.env as { APP_CONFIG?: import('./lib/write-freeze').FreezeConfig };
  // Keep the authenticated Errors ingest open for the migration's backlog reports, until the freeze seals it.
  if (c.req.path === '/internal/errors' && c.req.method === 'POST' && !await errorIngestSealed(env.APP_CONFIG)) return next();
  return await writeFreezeResponse(c.req.raw, brandOfEnv(env), env.APP_CONFIG) ?? await next();
});
app.use('*', errorEnvelope);

// Platform settings → Retention: restore windows and error retention read synchronously below
// (purgeAfter, cleanups); one R2 read per isolate every 30 s, defaults when it can't be read
app.use('*', async (c, next) => {
  await loadTenantRetention(c.env);
  await next();
});

// Feature switches (FEAT-2): mapped routes answer 404 feature_off while their switch is off.
// Registered before every route (the /internal routes come before the auth block below).
applyFeatureGates(app, 'admin-api');

// 5xx answers that did not throw are recorded too, except an expected, transient one: a 503 that
// says so (X-Error-Expected, with Retry-After: storage busy, maintenance), as withErrorReporting does.
// Before, the import's busy 503 (the caller tries again after Retry-After) made an error group.
app.use('*', async (c, next) => {
  await next();
  if (c.res.status >= 500 && !c.res.headers.has('X-Error-Ref') && !isExpected503(c.res)) {
    const reference = reportAdminApiError(c as never, null, c.res.status);
    try {
      if (reference) c.res.headers.set('X-Error-Ref', reference);
    } catch {
      // immutable headers (a proxied response): the event is recorded anyway
    }
  }
});

// ==========================================
// GLOBAL MIDDLEWARE
// ==========================================

// CORS origin validation
const isAllowedOrigin = (origin: string, env: object): boolean => {
  const { production } = brandOfEnv(env).domains;
  const allowedOrigins = [
    // The brand's own site and admin
    ...new Set([brandOfEnv(env).site, production.www, production.admin].filter(Boolean).map((host) => `https://${host}`)),
    // Development
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3090',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
    'http://127.0.0.1:3086',
    'http://127.0.0.1:3090',
  ];
  return allowedOrigins.includes(origin);
};

// Setup CORS
app.use('*', cors({
  origin: (origin, c) => isAllowedOrigin(origin, c.env) ? origin : '',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-App-Locale'],
  exposeHeaders: ['Content-Length', 'Content-Language', 'Retry-After', 'X-Error-Ref'],
  maxAge: 600,
  credentials: false,
}));

// OPTIONS handler for API endpoints
app.options('/api/*', (c) => {
  const origin = c.req.header('Origin') || '';
  const allowedOrigin = isAllowedOrigin(origin, c.env as object) ? origin : '';
  if (allowedOrigin) {
    c.header('Access-Control-Allow-Origin', allowedOrigin);
  }
  c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  c.header('Access-Control-Max-Age', '600');
  c.header('Allow', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  return new Response('', { status: 204 });
});

// ==========================================
// LOGGING MIDDLEWARE
// ==========================================

// Apply logging middleware to all API routes
app.use('/api/*', loggingMiddleware);

// ==========================================
// AUTHENTICATION MIDDLEWARE
// ==========================================

// The site theme is public and read by the web apps on every page, so it is short-lived at the edge
app.get('/public/site-theme', (c) => publicSiteThemeRoute(c as never));

// The community guidelines sections an admin hid, for the videos site's page
app.get('/public/community-guidelines', (c) => publicGuidelinesSectionsRoute(c as never));

// The brand's saved name, pictures and legal pages, for the web apps' pages (tenancy saved.ts)
app.get('/public/brand', (c) => publicBrandSettingsRoute(c as never));

// Which optional public-site features can work (booleans only): www leaves out what can't (lib/public-features.ts)
app.get('/public/features', (c) => publicFeaturesRoute(c as never));
app.get('/public/features/ads', (c) => publicAdsRoute(c as never));

// Mobile apps settings, all public by nature (they are published in the domain association files):
// the videos site serves AASA / assetlinks.json from them and api-videos reads the attestation switches
app.get('/public/mobile-apps', async (c) => {
  const env = c.env as AdminBindings;
  const { settings } = await readMobileApps(env.REPORTS_DB, mobileAppsEnvironment(env.ENVIRONMENT), brandOfEnv(env).apps);
  return c.json({ settings }, 200, { 'Cache-Control': 'public, max-age=60' });
});
// The two domain association files, built here so the sites that serve them (videos web on its host)
// only pass them through. 404 while they would list no app: empty means not served.
app.get('/public/mobile-apps/:file{apple-app-site-association|assetlinks\\.json}', async (c) => {
  const env = c.env as AdminBindings;
  const { settings } = await readMobileApps(env.REPORTS_DB, mobileAppsEnvironment(env.ENVIRONMENT), brandOfEnv(env).apps);
  const doc = c.req.param('file') === 'assetlinks.json' ? assetLinks(settings) : appleAppSiteAssociation(settings);
  if (!doc) return c.json({ error: 'not_configured' }, 404, { 'Cache-Control': 'public, max-age=60' });
  return c.json(doc, 200, { 'Cache-Control': 'public, max-age=60' });
});
// Domain association files for alummahnow.link (Viewer universal links + App Clips + Instant Apps, E22-D8)
app.get('/public/mobile-apps/short-links/:file{apple-app-site-association|assetlinks\\.json}', async (c) => {
  const env = c.env as AdminBindings;
  const { settings } = await readMobileApps(env.REPORTS_DB, mobileAppsEnvironment(env.ENVIRONMENT), brandOfEnv(env).apps);
  const doc = c.req.param('file') === 'assetlinks.json' ? shortLinksAssetLinks(settings) : shortLinksAppleAppSiteAssociation(settings);
  if (!doc) return c.json({ error: 'not_configured' }, 404, { 'Cache-Control': 'public, max-age=60' });
  return c.json(doc, 200, { 'Cache-Control': 'public, max-age=60' });
});

// Contact us messages from the videos site's server (X-API-Key; endpoints/contact/ContactSubmit.ts)
app.post('/internal/contact', (c) => contactSubmit(c as never));
// Reports of people who are not signed in, from /[locale]/report (X-API-Key; endpoints/moderation/GuestReportSubmit.ts)
app.post('/internal/guest-reports', (c) => guestReportSubmit(c as never));
// Newsletter sign-up, confirm and unsubscribe from www's server (X-API-Key; endpoints/newsletter/NewsletterInternal.ts)
app.route('/internal/newsletter', newsletterInternal as never);

// Published theme packages: compiled CSS, theme.json and assets, immutable per version
app.route('/public/themes', publicThemes as never);
// Error events from every app (X-API-Key; endpoints/errors/ErrorsIngest.ts)
app.post('/internal/errors', (c) => errorsIngest(c as never));
// Cloudflare Notifications (docs/specs/CSAM-RESPONSE.md §9): signed with cf-webhook-auth; our URLs open CSAM cases
app.post('/webhooks/cloudflare/notifications', async (c) => {
  const out = await handleCloudflareWebhook(c.env as never, { secret: c.req.header('cf-webhook-auth'), body: await c.req.text() });
  return c.json({ success: out.status === 200, ...(out.opened !== undefined ? { opened: out.opened } : {}) }, out.status);
});
// Studio → Site → Domains from the videos site's server (X-API-Key + the user's token; channel.edit)
app.route('/internal/site-domains', studioSiteDomainsRouter as never);
// Whether own domains can be offered at all (api-videos /api/me/features → siteDomains)
app.route('/internal/site-domains-status', siteDomainsStatusRouter as never);
// Whether a report about a channel is under review (api-videos' channel moves)
app.route('/internal/channel-reports', channelReportsRouter as never);
// What became of a person's own reports (api-videos' data export)
app.route('/internal/report-outcomes', reportOutcomesRouter as never);

// Apply auth + admin middleware to all API routes
app.use('/api/*', authMiddleware);
app.use('/api/*', adminMiddleware);
// Staff passkeys (wiki AUTH-PASSKEYS): 403 passkey_required after the deadline without a passkey sign-in
app.use('/api/*', passkeyMiddleware);
// Every list's page size is 1–100: larger is a 400, never clamped (middleware/page-limit.ts)
app.use('/api/*', pageLimitMiddleware);
// High-risk actions need a sign-in under 15 minutes old (401 step_up_required); list in middleware/step-up-routes.ts
registerStepUpRoutes(app);

// ==========================================
// OPENAPI SETUP
// ==========================================

const openapi = fromHono(app, {
  docs_url: "/",
  schema: {
    info: {
      title: "Al Ummah Admin API",
      version: "1.0.0",
      description: "Admin and moderation API for Al Ummah platform. All endpoints require admin or moderator role.",
    },
    servers: [
      { url: "http://127.0.0.1:3090", description: "Local development" },
      { url: "https://admin-api.alummahnow.net", description: "Production" },
    ],
    security: [
      { bearerAuth: [] }
    ],
  },
});

// ==========================================
// REGISTER ROUTERS
// ==========================================

registerAllRouters(openapi);
registerAdminNotificationContract(openapi);

// Theme builder (zip and file bodies, so plain Hono): /api/themes
app.route('/api/themes', themesRouter as never);

// Platform content management (channels, videos, comments, playlists, posts,
// videos users): permission-checked, audited proxy to api-videos
app.route('/api/content', contentRouter);

// Reports queue: Action needed (grouped per item) and History, with search (shared-types report-queue.ts)
app.route('/api/moderation/queue', reportQueueRouter as never);
// Videos for kids: whether each suits young children, and what a person decides (review:decide, audited). Before
// /api/review, whose /:id would take it
app.route('/api/review/kids', kidsChecksRouter as never);
// Pre-publication video review: the queue for people, web and native (docs/specs/VIDEO-REVIEW.md §6)
app.route('/api/review', reviewRouter as never);
// Who is signed in and what they may do, for the native Admin app: every staff role
app.route('/api/me', meRouter as never);

// Admin autocomplete: suggestions for every search and lookup box in admin-web
app.route('/api/suggest', suggestRouter);
// Audit log page (merged audit tables, audit:read) and names for the ids every admin page shows
app.route('/api/audit', auditRouter);
app.route('/api/names', namesRouter);
// Invite creators: pre-provisioned accounts, plan and channels before first sign-in (docs/admin/INVITES.md)
app.route('/api/invites', invitesRouter);
// White-label scholar sites: grant, change, revoke, restore (wiki AUN-SCHOLAR-SITES §8)
app.route('/api/sites', staffSiteDomainsRouter as never);
app.route('/api/sites', sitesRouter);

// Upload processing health (sync from Bunny, retry, mark failed): permission-checked, audited proxy to api-videos
app.route('/api/processing', processingRouter);

// Delivery comparison (Bunny vs R2, epic #687): the switch, transcode jobs, QoE and cost; permission-checked, audited proxy to api-videos
app.route('/api/media', mediaRouter);

// Move from YouTube (wiki AUN-YT-IMPORT): on/off and the Google client id; media:manage, audited proxy to api-videos
app.route('/api/youtube-import', youtubeImportRouter);
// Admin Tools, the desktop import app (wiki TOOLS-ADMIN): imports:manage, audited
app.route('/api/admin/import', adminImportRouter);
app.route('/api/platform-credentials', platformCredentialsRouter);

// Platform notification settings (what opening the notification menu does): settings:manage to change, audited proxy to api-videos
app.route('/api/notification-settings', notificationSettingsRouter);
app.route('/api/download-rate-limit', downloadRateLimitRouter);
// What the check for women got wrong (docs/features/blur-women.md §Corrections): reviewers; audited proxy to api-videos
app.route('/api/blur-corrections', blurCorrectionsRouter);
// Retention (#1432): restore window + error retention in R2 global_settings; every admin reads, super admins change (audited)
app.route('/api/retention', retentionRouter);
// Rate limits under the deployed bindings and community upload sizes (#1430)
app.route('/api/platform-limits', platformLimitsRouter);
// Alert and contact recipients per kind (#1433): every admin reads, super admins change; audited
app.route('/api/alert-recipients', alertRecipientsRouter);
// Social auto-post (wiki AUN-SOCIAL): kill switches, the X spend cap, network credentials; settings:manage, audited proxy to api-videos
app.route('/api/social', socialRouter);
// Video categories (admin-managed list in the search D1): videos:categories to change, audited
app.route('/api/video-categories', videoCategoriesRouter);
app.route('/api/features', featuresRouter);
// Brands (wiki AUN-TENANTS §4): the brands this admin may open, and the open brand's settings (brand:manage to change, audited)
app.route('/api/tenants', tenantsRouter as never);
app.route('/api/brand-settings', brandSettingsRouter as never);
// Discovery curation (pins, exclusions, home rail order, run now, preview): discovery:manage to change, audited (wiki E07)
app.route('/api/discovery', discoveryRouter);
// Our own ads (wiki AUN-ADS): sponsors, campaigns, pictures, platforms, where ads are off; ads:read, ads:manage to change, audited
app.route('/api/ads', adsRouter);
// Translate for staff-set en/ar fields (L10N rule; routers/translate.router.ts)
app.route('/api/qaf', qafRouter);
app.route('/api/translate', translateRouter);
// Settings › Emails: admin-edited system emails, versions, preview and test send (emails:manage; routers/emailTemplates.router.ts)
app.route('/api/email-templates', emailTemplatesRouter);
app.route('/api/app-config', appConfigRouter);

// Operations → Jobs (docs/admin/JOBS-DASHBOARD.md): before /api/ops, whose routes also need the costs database
app.route('/api/ops/jobs', jobsRouter);
// Platform analytics (Operations page, docs/admin/LIVE_OPS.md): reads apps/cost-monitor's rollups; ops:read / ops:manage
app.route('/api/ops', opsRouter);
// Costs page (COST-1): connections, alert settings, opt-in alert emails, the cost dashboard
app.route('/api/costs', costsRouter);
// The desktop widgets of Admin Tools: users, costs and site visits in one small, cached answer (each section by its own page's rule)
app.route('/api/widgets', widgetsRouter);
// The admin guide synced from the wiki (wiki AUN-ADMIN-HELP AH-22): every admin role reads; Sync now needs help:sync
app.route('/api/help', helpRouter);
app.route('/api/notifications', notificationsRouter);
app.route('/api/release-notes', releaseNotesRouter);
// Abuse panel: Turnstile and rate-limit counters from Analytics Engine (routers/abuse.router.ts); ops:read
app.route('/api/abuse', abuseRouter);
app.route('/api/vitals', vitalsRouter);

// Public status page incidents and maintenance (docs/status-page/README.md): writes apps/status's D1; status:manage
app.route('/api/status', statusRouter);
// Newsletter subscribers and issues (AlUmmahNowUI#6): newsletter:manage, audited
app.route('/api/newsletter', newsletterRouter as never);
// Review alerts for the native Admin app: rota, escalation, staff devices, timings
app.route('/api/review-alerts', reviewAlertsRouter);

// Stale uploads (abandoned placeholders, Bunny orphans): permission-checked, audited proxy to api-videos
app.route('/api/uploads/stale', staleUploadsRouter as never);
// Every upload that goes on now or ended in the last 14 days (Media pipeline, Uploads)
app.route('/api/uploads', uploadsRouter as never);

// Recently deleted (contact messages, themes, creator tiers): restore, delete permanently now
app.route('/api/trash', trashRouter as never);

// CSAM cases (docs/specs/CSAM-RESPONSE.md): super admins only, audited
app.route('/api/csam', csamRouter as never);

// Payments (wiki AUN-SUBS): providers, prices, subscriptions; billing:* permissions, audited, credentials to Secrets Store
app.route('/api/billing', billingRouter as never);
// Creator support (wiki AUN-MEMBERS): finance list, decisions, payout batches, countries; money actions only for the finance list
app.route('/api/support', supportRouter as never);
app.route('/api/workflows', workflowsRouter as never);

// ==========================================
// HEALTH CHECK
// ==========================================

app.get('/health', (c) => {
  return c.json({
    status: 'healthy',
    service: 'admin-api',
    // Worker version id serving this request (the release smoke checks it)
    deployment: (c.env as { CF_VERSION_METADATA?: { id: string } }).CF_VERSION_METADATA?.id ?? 'unknown',
    timestamp: new Date().toISOString(),
  });
});

// ==========================================
// EXPORT
// ==========================================

/** The env of every event: a video written through it ends what is kept of it, and its index row follows. */
export function indexedEnv<E>(env: E, ctx?: { waitUntil(promise: Promise<unknown>): void }): E {
  return withIndexedVideos(withDiscoveryVisibilityWrites(env), { queue: (env as { queue?: { send(message: unknown): Promise<unknown> } } | undefined)?.queue, logger, waitUntil: ctx && ((promise) => ctx.waitUntil(promise)) });
}

/**
 * Cron (wrangler triggers.crons):
 *   - every 5 minutes: queue status reads of open requests to auth (lib/authModerationQueue.ts)
 *     and of open invites (lib/invites.ts); fill the name copies of new reports (lib/moderation/reportMeta.ts)
 *   - every 5 minutes: the jobs dashboard's outboxes are read (lib/jobs-dashboard/project.ts); daily, jobs finished 30 days ago are dropped
 *   - every 5 minutes: purge runs left open move on (lib/retention-purge.ts resumeStalePurgeRuns)
 *   - 03:17 UTC daily: the errors purge run (error data, bundles, old source maps; lib/retention-purge.ts), workflow history
 *   - hourly (the 5-minute tick at the top of each UTC hour): the needs-action sweep (lib/errors-sweep.ts), the restorable purge run (lib/retention-purge.ts), the only hard
 *     delete of contact messages, themes and creator tiers (lib/trash.ts); on QA/stage also the
 *     admin E2E suite's old reports (lib/report-stats.ts purgeE2eReports); spend alerts: the configured monthly budget
 *     at 50/80/100% and a projected overrun (production), daily spend jumps per env and driver (lib/opsCost.ts)
 */
/** 1 or 2 in the morning US Eastern */
const ADS_NIGHT_UTC_HOUR = 6;

async function scheduled(controller: ScheduledController, env: AdminBindings, ctx: ExecutionContext): Promise<void> {
  env = indexedEnv(env, ctx);
  if (controller.cron === '*/5 * * * *' && env.RELEASE_NOTES_QUEUE) {
    ctx.waitUntil(requestReleaseScan(env).catch((error) => logger.error('[ReleaseNotes] Could not schedule index', { error })));
  }
  if (controller.cron === '*/5 * * * *' && env.global_settings) {
    ctx.waitUntil(recordDiscoveryWriter(env.global_settings, 'admin-api', env.CF_VERSION_METADATA?.id).catch(error =>
      logger.error('[Discovery] Writer readiness failed', { error: String(error) })));
  }
  // The jobs dashboard reads every outbox each tick, in case a producer's poke was lost; its 30-day sweep runs daily.
  // Both only queue the work (lib/jobs-dashboard/queue.ts)
  ctx.waitUntil(scheduleJobReads(env, controller.cron === '17 3 * * *').catch((error) => logger.error('[Jobs] Reads not scheduled', { error: String(error) })));
  // Fresh: every cleanup uses the window saved now, not one this isolate read earlier
  await loadTenantRetention(env, Date.now(), true);
  if (controller.cron === '17 3 * * *') {
    ctx.waitUntil(purgeAdminNotifications(env, controller.scheduledTime).catch((error) => logger.error('[AdminNotifications] Retention failed', { error: String(error) })));
    // Errors page data past the error window, as a purge run admins watch (Platform settings → Retention, lib/retention-purge.ts)
    ctx.waitUntil(
      runScheduledPurge(env as never, 'errors', new Date(controller.scheduledTime))
        .then(() => undefined)
        .catch((error) => logger.error('[RetentionPurge] Scheduled errors purge failed', { error: String(error) })),
    );
    ctx.waitUntil(
      retireCaptionReviewActions(env.REPORTS_DB as never, new Date(controller.scheduledTime))
        .then(() => undefined)
        .catch((error) => logger.error('[Errors] Caption review actions not retired', { error: String(error) })),
    );
    if (env.SEARCH_DB) {
      ctx.waitUntil(
        purgeWorkflowHistory(env.SEARCH_DB)
          .then((purged) => { if (purged) logger.info('[Workflows] Purged expired history', { purged }); })
          .catch((error) => logger.error('[Workflows] Retention sweep failed', { error: String(error) })),
      );
    }
    // Pre-publication review retention (VR12): media 30 days after the decision, findings 12 months
    ctx.waitUntil(
      purgeReviewMedia(env as never)
        .then(({ purged }) => { if (purged > 0) logger.info('[Review] Purged review media', { purged }); })
        .catch((error) => logger.error('[Review] Review media purge failed', { error: String(error) })),
    );
    return;
  }
  // The copy the sites read their brand's saved name, pictures and legal pages from
  if (env.SEARCH_DB) ctx.waitUntil(publishBrandSettings(env));
  ctx.waitUntil(collectTierNotifications(env, new Date(controller.scheduledTime)).catch((error) => logger.error('[AdminNotifications] Tier collection failed', { error: String(error) })));
  // Admin app alerts: overdue reports, the site, costs and approvals, to the staff who turned them on
  ctx.waitUntil(sendPushAlerts(env, controller.scheduledTime).catch((error) => logger.error('[PushAlerts] Check failed', { error: String(error) })));
  ctx.waitUntil(scheduleSyncs(env).catch((error) => logger.error('[AuthRequests] scheduled status reads failed', { error: String(error) })));
  // Approval workflows (wiki AUN-WORKFLOWS §5): expire pending requests (every 5 minutes; approved changes apply at once, WF-D6)
  // and close requests opened under a money floor that is gone (creatorSupport, owner 2026-11-24)
  if (env.SEARCH_DB) {
    ctx.waitUntil(
      runDueWorkflows(workflowCtx(env as never))
        .then((r) => { if (r.expired || r.errors || r.superseded) logger.info('[Workflows] Expired requests', r); })
        .catch((error) => logger.error('[Workflows] Due requests failed', { error: String(error) })),
    );
  }
  // Purge runs left open (a stopped Worker, or waiting on the videos job) move on (lib/retention-purge.ts)
  ctx.waitUntil(resumeStalePurgeRuns(env as never, new Date(controller.scheduledTime)).then(() => undefined).catch((error) => logger.error('[RetentionPurge] Resume failed', { error: String(error) })));
  if (isHourlyTick(controller.scheduledTime)) {
    ctx.waitUntil(sendHourlyAdminNotifications(env, controller.scheduledTime).catch((error) => logger.error('[AdminNotifications] Hourly email failed', { error: String(error) })));
    // Soft deletes past the restore window, as a purge run admins watch (contact messages, themes, creator tiers,
    // invites, status incidents and webhooks, then the videos side's job; lib/retention-purge.ts)
    ctx.waitUntil(
      runScheduledPurge(env as never, 'restorable', new Date(controller.scheduledTime))
        .then(() => undefined)
        .catch((error) => logger.error('[RetentionPurge] Scheduled restorable purge failed', { error: String(error) })),
    );
    // Our own ads (docs/features/ads.md): after midnight US Eastern all year, yesterday's counts, and a look at each link
    if (new Date(controller.scheduledTime).getUTCHours() === ADS_NIGHT_UTC_HOUR) {
      ctx.waitUntil(addUpAds(env, controller.scheduledTime).catch((error) => logger.error('[Ads] The counts were not added up', { error: String(error) })));
      ctx.waitUntil(
        watchAdLinks(env as never, controller.scheduledTime)
          .then((r) => { if (r.stopped) logger.warn('[Ads] Stopped for their links', r); })
          .catch((error) => logger.error('[Ads] The links were not looked at', { error: String(error) })),
      );
    }
    // Needs-action items whose work is done or superseded close themselves; quiet groups resolve (#2198)
    ctx.waitUntil(sweepNeedsAction(env as never, new Date(controller.scheduledTime)).then(() => undefined).catch((error) => logger.error('[Errors] Needs-action sweep failed', { error: String(error) })));
    ctx.waitUntil(
      purgeE2eReports(env.REPORTS_DB as never, env.ENVIRONMENT)
        .then((purged) => { if (purged > 0) logger.info('[Reports] Purged E2E reports', { purged }); })
        .catch((error) => logger.error('[Reports] E2E report purge failed', { error: String(error) })),
    );
    // The platform's costs (COSTS_DB) are one for all tenants: their mail goes out once, to Al Ummah Now's admins
    if (tenantIdOf(env) === DEFAULT_TENANT_ID) {
      ctx.waitUntil(
        syncCostAlerts(env as never, errorsPipelineSink(env), new Date(controller.scheduledTime), costAlertNotifier(env as never))
          .then(() => undefined)
          .catch((error) => logger.error('[OpsCost] Spend alert check failed', { error: String(error) })),
      );
      // D1 capacity emails (wiki AUN-D1-SCALING D1-1): each open capacity alert once per opted-in admin
      ctx.waitUntil(
        queueCapacityEmails(env as never, new Date(controller.scheduledTime))
          .then((queued) => { if (queued) logger.info('[Costs] Capacity emails queued', { queued }); })
          .catch((error) => logger.error('[Costs] Capacity emails failed', { error: String(error) })),
      );
      // Weekly cost digest to the admins who opted in (COST-1), on the Costs page's weekday and hour
      ctx.waitUntil(
        runWeeklyDigest(env as never, new Date(controller.scheduledTime))
          .then((queued) => { if (queued) logger.info('[Costs] Weekly digest queued', { queued }); })
          .catch((error) => logger.error('[Costs] Weekly digest failed', { error: String(error) })),
      );
    }
  }
  // CSAM evidence past its retention (never before the report + retention days, never under a hold)
  if (isCsamRetentionTick(controller.scheduledTime)) {
    ctx.waitUntil(
      runCsamRetention(env as never)
        .then((out) => { if (out.deleted || out.failed) logger.info('[CSAM] Retention sweep', out); })
        .catch((error) => logger.error('[CSAM] Retention sweep failed', { error: String(error) })),
    );
  }
  if (isCsamRetentionTick(controller.scheduledTime)) {
    ctx.waitUntil(
      runReportRetention(env as never)
        .then((out) => { if (out.guestReports || out.deleted || out.failed) logger.info('[ReportRetention] Sweep', out); })
        .catch((error) => logger.error('[ReportRetention] Sweep failed', { error: String(error) })),
    );
  }
  // A channel reported by its @handle gets its id first, so its alert is the channel's
  ctx.waitUntil(scheduledReportMetaSync(env as never).then(() => deliverChildSafety(env as never)));
  // Which videos have an open report, for the videos site (no ads beside them): what a report or a decision could not write
  ctx.waitUntil(runOpenReports(env));
  ctx.waitUntil(purgeGuestReportLimits(env.REPORTS_DB as never).catch((error) => logger.warn('[GuestReport] Old limit counters not purged', { error: String(error) })));
  // Pre-publication review: the live queue time creators see when a video is held (VR6)
  if ((env as { VIDEO_REVIEW_ALLOWED?: string }).VIDEO_REVIEW_ALLOWED === 'true') ctx.waitUntil(
    reviewStats(env.REPORTS_DB as never)
      .then((stats) => (env.global_settings ? writeReviewQueueMinutes(env.global_settings as never, stats.queueMinutes) : undefined))
      .catch((error) => {
        if (error instanceof TransientStorageError) {
          logger.warn('[Review] Queue time temporarily unavailable; next tick retries', { code: error.code, attempts: error.attempts });
          return;
        }
        logger.error('[Review] Queue time not published', { error: String(error) });
      }),
  );
  ctx.waitUntil(scheduleInviteSyncs(env as never).catch((error) => logger.error('[Invites] scheduled status reads failed', { error: String(error) })));
  // Own domains of scholar sites (#1212): only the due checks (indexed), every 10 min then daily
  ctx.waitUntil(runDomainChecks(env as never, controller.scheduledTime).then(() => undefined).catch((error) => logger.error('[SiteDomains] scheduled checks failed', { error: String(error) })));
}

/**
 * Queue consumers:
 *   - contact mail jobs (lib/contact-mail-queue.ts)
 *   - status page subscriptions: confirmations, incident fan-out, deliveries (lib/status-notify.ts)
 *   - requests to auth: auth-moderation-requests[-env] and its DLQ (lib/authModerationQueue.ts)
 *   - error ingest and its DLQ: al-ummah-now-errors[-dlq][-env] (endpoints/errors/ErrorsIngest.ts)
 *   - the jobs dashboard and its DLQ: al-ummah-now-jobs[-dlq][-env] (lib/jobs-dashboard/queue.ts)
 */
function queue(batch: { queue: string; messages: readonly QueueMessageLike<ContactMailJob>[] }, env: AdminBindings): Promise<void> {
  return runWithErrorTrail({ job: batchJob(batch as never) }, () => withBatchFailureLog(batch, () => withJobPokes(env, jobSourcesOf(batch.queue), undefined, () => handleQueueBatch(batch, indexedEnv(env)))));
}

/** The databases whose job rows a queue's work changes: the jobs dashboard reads them while it runs */
function jobSourcesOf(queue: string): JobSourceDb[] {
  if (isJobsQueue(queue) || /(^|-)errors(-dlq)?(-|$)/.test(queue)) return [];
  if (/(^|-)status-notify(-|$)/.test(queue)) return ['status'];
  // Cost alert emails ride on the contact mail queue
  return /(^|-)contact-mail(-|$)/.test(queue) ? ['reports', 'costs'] : ['reports'];
}

async function handleQueueBatch(batch: { queue: string; messages: readonly QueueMessageLike<ContactMailJob>[] }, env: AdminBindings): Promise<void> {
  if (isJobsQueue(batch.queue)) return consumeJobs(batch, env);
  if (isReleaseNotesQueue(batch.queue)) return consumeReleaseNotes(batch as unknown as Parameters<typeof consumeReleaseNotes>[0], env);
  await loadTenantRetention(env); // the error ingest's stale-version rule
  if (/(^|-)contact-mail(-|$)/.test(batch.queue)) return contactMailConsumer(batch, env);
  if (/(^|-)status-notify(-|$)/.test(batch.queue)) return statusNotifyConsumer(batch, env);
  if (/^auth-moderation-requests(-|$)/.test(batch.queue)) return handleAuthRequestBatch(batch as unknown as MessageBatch<AuthRequestMessage>, env);
  if (/(^|-)errors(-dlq)?(-|$)/.test(batch.queue)) return consumeErrorQueue(batch, env);
  logger.error('[Queue] Batch for an unknown queue; retrying', { queue: batch.queue });
  for (const m of batch.messages) m.retry();
}

/** Nothing on the admin API host is for search engines (lib/crawlers.ts) */
// One error trail per request / queue batch: errors reported meanwhile carry the ids, failed upstream calls and steps
const fetchHandler: typeof app.fetch = (request, env, ctx) =>
  runWithErrorTrail({ ...idsFromRoute(new URL(request.url).pathname), origin: adminRequestOrigin(request, env as object) }, () =>
    runWithSteps(async () => robotsTxtResponse(request) ?? withNoIndex(await app.fetch(request, timedBindings(indexedEnv(env, ctx)), ctx))),
  );

// A paused brand's admin API stays open to platform admins (wiki AUN-TENANTS 4)
export default withTenancy(withLogging({ fetch: fetchHandler, scheduled, queue }), { pausedAccess: platformAdminRequest, brandSettings: savedSettingsFromSearchDb });
export { app };
