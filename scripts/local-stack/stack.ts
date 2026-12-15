/**
 * The local E2E stack: which Workers run, on which ports, with which local-only values.
 * docs/testing/LOCAL-STACK.md explains how it fits together; boot.ts starts it.
 *
 * Every Worker runs in ONE Miniflare instance, so queues, Durable Objects, D1, R2, KV and the
 * Secrets Store are shared exactly as in a deployed environment; each Worker still listens on its
 * own port (Miniflare `unsafeDirectSockets`). Nothing here may name a deployed resource: the
 * configs are generated from the apps' wrangler files with every remote binding made local
 * (configs.ts), and every outbound fetch to a non-local host goes to the fakes (fake-external.ts)
 * or is refused.
 *
 * All values below are local test values, not secrets.
 */
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..', '..');

/** Where boot.ts keeps generated configs, bundles, persisted state and stack.json. */
export const STATE_DIR = process.env.LOCAL_STACK_DIR ? resolve(process.env.LOCAL_STACK_DIR) : join(ROOT, '.local-stack');

/** The Auth repo (Al-Ummah-Now/AlUmmahNowAuth), checked out at its last released commit (resolve-refs.ts). */
export const AUTH_DIR = process.env.LOCAL_STACK_AUTH_DIR ? resolve(process.env.LOCAL_STACK_AUTH_DIR) : join(STATE_DIR, 'repos', 'auth');
/**
 * The CMS and www (AlUmmahNowCMS, AlUmmahNowUI) as their released local-stack bundles
 * (fetch-auth.ts --repo cms|www). Optional: without a bundle the stack runs without them and the
 * specs that cross into them skip.
 */
export const CMS_DIR = process.env.LOCAL_STACK_CMS_DIR ? resolve(process.env.LOCAL_STACK_CMS_DIR) : join(STATE_DIR, 'repos', 'cms');
export const WWW_DIR = process.env.LOCAL_STACK_WWW_DIR ? resolve(process.env.LOCAL_STACK_WWW_DIR) : join(STATE_DIR, 'repos', 'www');

export const HOST = 'localhost';

/**
 * How long the stack's own Node servers (the control API and fake CDN, the browser proxy) keep an
 * idle connection. Node closes one after 5 s by default, which is about when a client that was
 * starved for a few seconds (a loaded runner) sends its next request on the connection it kept:
 * "SocketError: other side closed" (#1941). A server that holds idle connections for a minute
 * leaves that race to the client alone.
 */
export const IDLE_CONNECTION_MS = 65_000;

/** Ports: this repo's dev ports (CLAUDE.md) and the Auth repo's (its package.json dev scripts). */
export const PORTS = {
  web: 3001,
  'api-videos': 3086,
  websocket: 3087,
  processor: 3088,
  'admin-api': 3090,
  'admin-web': 3091,
  /** Short share links (apps/short-links, alummahnow.link on the deployed tiers) */
  'short-links': 3092,
  /** Public status page (apps/status): its D1 is shared with admin-api's STATUS_DB */
  status: 3095,
  auth: 3301,
  profile: 3302,
  'auth-admin': 3303,
  /** www (AlUmmahNowUI apps/www) and the CMS (AlUmmahNowCMS), when their bundles are fetched */
  www: 3401,
  cms: 3402,
  /** Fake third-party CDN + control API (Bunny HLS/thumbnails, image host, SQL): fake-external.ts */
  'fake-cdn': 3190,
  /** The browser's proxy (Playwright `proxy`): faked HTTPS hosts answered locally, others refused: browser-proxy.ts */
  'browser-proxy': 3191,
} as const;
export type StackApp = keyof typeof PORTS;

export const url = (app: StackApp): string => `http://${HOST}:${PORTS[app]}`;

/** Local test values for every Secrets Store binding and secret var. Never real values. */
export const LOCAL_SECRETS: Record<string, string> = {
  INTERNAL_API_KEY: 'local-stack-internal-key',
  // The CMS's binding for the same shared secret (internal-api-key): api-videos' /internal/* and its /internal/refs
  VIDEOS_INTERNAL_API_KEY: 'local-stack-internal-key',
  E2E_CODE_SINK_SECRET: 'local-stack-sink-secret',
  TEST_PROMOTE_SECRET: 'local-stack-promote-secret',
  MEDIA_SIGN_KEY: 'local-stack-media-sign-key',
  // api-videos, admin-api and cost-monitor share this one Secrets Store entry.
  'media-cdn-api-token': 'local-stack-fake',
  RESEND_API_KEY: 'local-stack-fake-resend',
  AUTH_MODERATION_CLIENT_SECRET: 'local-stack-moderation-secret',
  AUTH_ADMIN_CLIENT_SECRET: 'local-stack-auth-admin-secret',
  'bunny-stream-key': 'local-stack-fake-bunny',
  bunny_stream_library_id: '424242',
  BUNNY_TOKEN_KEY: 'local-stack-fake-bunny-token',
  image_storage_key: 'local-stack-fake-images',
  // Cloudflare's public always-pass Turnstile test secret: answered by our code, never sent to Cloudflare
  TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
  // Social auto-post sealing key (<version>:<base64 32 bytes>): a fixed test key, never a real one
  SOCIAL_TOKEN_KEK: '1:bG9jYWwtc3RhY2stc29jaWFsLXRva2VuLWtlay0zMmI=',
};

/**
 * Bot protection on the stack (docs/features/bot-protection.md): Turnstile enforced with Cloudflare's
 * always-pass test site key, so pages load the same-origin stub and E2E exercises the real check
 * without calling Cloudflare. Production keeps its own keys and mode (wrangler env.production).
 */
const TURNSTILE_TEST_VARS = { TURNSTILE_MODE: 'enforce', TURNSTILE_SITE_KEY: '1x00000000000000000000AA' };

/**
 * Confidential OAuth clients of the local issuer and the local secret each one's caller uses: boot
 * stores their hash (deployed environments set it with the Auth repo's rotate-client-secret.ts).
 */
/** The auth admin dashboard's OAuth client (apps/admin wrangler.json ADMIN_CLIENT_ID, production id). */
export const AUTH_ADMIN_CLIENT_ID = '1448ed27-39a6-417d-b4c8-07f881e81269';

export const LOCAL_CLIENT_SECRETS: Record<string, string> = {
  // admin-api's machine client for requests to auth and invites (AUTH_MODERATION_CLIENT_ID)
  'd7464de8-363d-4fc1-b1af-7c71653f0afc': LOCAL_SECRETS.AUTH_MODERATION_CLIENT_SECRET,
  // The auth admin dashboard's client (Auth migration 0004): its sign-in and its M2M calls to the issuer
  [AUTH_ADMIN_CLIENT_ID]: LOCAL_SECRETS.AUTH_ADMIN_CLIENT_SECRET,
};

/** The secret value for a Secrets Store binding: by binding name, then by secret name. */
export function localSecret(binding: string, secretName?: string): string {
  return LOCAL_SECRETS[binding] ?? (secretName ? LOCAL_SECRETS[secretName] : undefined) ?? `local-stack-${binding}`;
}

/** Deployed hosts → local origins: CORS lists, client redirect URIs, issuer-derived links. */
export const PROD_HOST_TO_LOCAL: Record<string, string> = {
  'videos.alummahnow.net': url('web'),
  'admin.alummahnow.net': url('admin-web'),
  'videos.api.alummahnow.net': url('api-videos'),
  'admin.api.alummahnow.net': url('admin-api'),
  'realtime.alummahnow.net': url('websocket'),
  'auth.alummahnow.net': url('auth'),
  'profile.auth.alummahnow.net': url('profile'),
  'admin.auth.alummahnow.net': url('auth-admin'),
  'www.alummahnow.net': url('www'),
  'cms.alummahnow.net': url('cms'),
};

const COMMON_VARS = {
  ENVIRONMENT: 'qa',
  LOG_LEVEL: 'info',
  ERRORS_INGEST_URL: `${url('admin-api')}/internal/errors`,
};

const BROWSER_ORIGINS = [url('web'), url('admin-web'), url('profile'), url('auth-admin'), url('auth')].join(',');

export interface StackWorker {
  app: StackApp;
  /** Repo the worker lives in. */
  repo: 'videos' | 'auth' | 'cms' | 'www';
  /** App directory, relative to the repo root. */
  dir: string;
  /** The wrangler file the local config is generated from (top level: complete bindings, prod client ids). */
  config: string;
  /** Replaces the wrangler `main` (OpenNext and React Router builds emit their own entry). */
  main?: string;
  /** Var overrides on top of the config's top-level vars. */
  vars: Record<string, string>;
  /** Present only when this build output exists (built apps); otherwise the worker is left out with a warning. */
  requires?: string;
}

export const WORKERS: StackWorker[] = [
  {
    app: 'api-videos',
    repo: 'videos',
    dir: 'apps/api-videos',
    config: 'wrangler.jsonc',
    vars: {
      ...COMMON_VARS,
      Issuer: url('auth'),
      Audience: url('api-videos'),
      WEBSOCKET_URL: url('websocket'),
      CORS_ORIGINS: BROWSER_ORIGINS,
      // R2 delivery's media Worker is not in the stack (delivery stays on the default, Bunny)
      MEDIA_PUBLIC_HOST: 'media.local-stack.test',
      // The self-hosted live edge (lib/live/edge.ts) answers on this host; nothing in the stack streams to it
      LIVE_PUBLIC_HOST: 'live.local-stack.test',
      // White-label scholar sites: <slug>.sites.localhost hosts, revoked sites redirect to the local web app
      SITES_ENV: 'local',
      VIDEOS_WEB_URL: url('web'),
      // Payments (wiki AUN-SUBS): the test provider's checkout page and webhooks live on this worker;
      // E2E pays with it, no money moves (lib/billing/fake.ts); its URLs use VIDEOS_API_URL below
      PAYMENTS_FAKE_PROVIDER: '1',
      // Creator support (wiki AUN-MEMBERS): the test collector and test rail, no money moves (lib/support/test-*.ts)
      SUPPORT_TEST_PROVIDERS: '1',
      // Mobile apps settings (attestation switches, NAT-REL) come from the stack's admin-api
      ADMIN_API_URL: url('admin-api'),
      // Social OAuth callbacks and the Telegram webhook point here
      VIDEOS_API_URL: url('api-videos'),
      // Fake webhook receivers of the social E2E (fake-external.ts) are plain-http local hosts
      SOCIAL_WEBHOOK_ALLOW_HOSTS: 'hooks.local-stack.test',
      // The fake Bunny CDN (fake-external.ts FAKE_CDN_HOST): workers reach it through the outbound
      // fakes, the browser through Playwright routes to PORTS['fake-cdn']
      bunny_hostname: 'vz-local-stack.b-cdn.net',
      BUNNY_TEST_LIBRARY: 'true',
      // Move from YouTube on, against the fake Google (fake-google.ts); the client secret is the
      // local Secrets Store fallback. Used only while no admin settings file exists.
      YOUTUBE_IMPORT_DEFAULT_ENABLED: 'true',
      YOUTUBE_IMPORT_DEFAULT_CLIENT_ID: '123456789012-localstackfakeclient.apps.googleusercontent.com',
      // Quran Foundation translations: fixed editions and texts, never the real API
      QURAN_PROVIDER: 'fixture',
      ...TURNSTILE_TEST_VARS,
    },
  },
  {
    app: 'admin-api',
    repo: 'videos',
    dir: 'apps/admin-api',
    config: 'wrangler.jsonc',
    vars: {
      ...COMMON_VARS,
      Issuer: url('auth'),
      // Creator support's test adapters exist here, so the Features page precondition can pass (wiki AUN-MEMBERS)
      SUPPORT_TEST_PROVIDERS: '1',
      // The videos web app invites continue to (lib/invites.ts videosWebOrigin): on the stack it cannot
      // be derived from ADMIN_WEB_URL (no "admin." host), so an invite fell back to the profile app
      VIDEOS_WEB_URL: url('web'),
      // A worker secret when deployed; its client's hash is set by boot (LOCAL_CLIENT_SECRETS)
      AUTH_MODERATION_CLIENT_SECRET: LOCAL_SECRETS.AUTH_MODERATION_CLIENT_SECRET,
      WEBSOCKET_URL: url('websocket'),
      ADMIN_WEB_URL: url('admin-web'),
      VIDEOS_API_URL: url('api-videos'),
      // Links in status page mail (lib/status-notify.ts): the stack's status Worker
      STATUS_PAGE_URL: url('status'),
      // Payments keys can be saved on the Payments page without a Secrets Store (lib/billing-secrets.ts):
      // the value is dropped, only "present" and its last 4 are recorded. Never in a deployed config
      PAYMENTS_SECRETS_LOCAL_SHIM: '1',
      // Step-up window (middleware/passkeys.ts): the admin E2E run signs in once in its global setup and
      // purges in its teardown, well past 15 minutes; the 900 s rule is unit tested (test/passkeys.test.ts)
      STEP_UP_MAX_AGE_S: '86400',
      // Confirm and unsubscribe links in newsletter emails (lib/newsletter.ts) open www's pages
      NEWSLETTER_SITE_URL: url('www'),
      ...TURNSTILE_TEST_VARS,
    },
  },
  {
    // Public status page: no cron here (triggers are dropped), so it shows what the admin posts
    app: 'status',
    repo: 'videos',
    dir: 'apps/status',
    config: 'wrangler.jsonc',
    vars: { ...COMMON_VARS },
  },
  {
    app: 'processor',
    repo: 'videos',
    dir: 'apps/processor',
    config: 'wrangler.jsonc',
    vars: {
      ...COMMON_VARS,
      WEBSOCKET_URL: url('websocket'),
      // The scholar post reference outbox (handlers/scholar-refs.ts) calls the local CMS; boot.ts
      // empties it when the CMS is not in the stack (no bundle), so nothing retries against nothing
      CMS_INTERNAL_URL: url('cms'),
      // No channel share-card pre-render (handlers/share-card.ts skips without an origin): the local
      // web has no Images binding, so every card would be the fallback and the queue would retry it
      SITE_ORIGIN: '',
      // Never paid AI in tests: the Workers AI binding is dropped and the AI steps are off
      AI_MODERATION_ENABLED: 'false',
      AI_CATEGORIZE_ENABLED: 'false',
      CATEGORY_AI_TEST_HOOK: 'true',
      // Captions: transcription and translation (Studio and the Translate button) answer with fixtures
      CAPTION_PROVIDER: 'fixture',
      TRANSLATION_PROVIDER: 'fixture',
    },
  },
  {
    app: 'websocket',
    repo: 'videos',
    dir: 'apps/websocket-server',
    config: 'wrangler.jsonc',
    vars: { ...COMMON_VARS, Issuer: url('auth'), WEBSOCKET_URL: url('websocket') },
  },
  {
    app: 'web',
    repo: 'videos',
    dir: 'apps/web',
    config: 'wrangler.jsonc',
    requires: '.open-next/worker.js',
    vars: {
      LOG_LEVEL: 'info',
      // The header's environment badge: 'qa' for tests; owner-facing pictures boot with
      // LOCAL_STACK_NEXTJS_ENV=production so no QA pill shows (help-pictures.yml)
      NEXTJS_ENV: process.env.LOCAL_STACK_NEXTJS_ENV || 'qa',
      Issuer: url('auth'),
      OPENAUTH_ISSUER: url('auth'),
      API_URL: url('api-videos'),
      ADMIN_API_URL: url('admin-api'),
      WEBSOCKET_URL: `ws://${HOST}:${PORTS.websocket}/ws`,
      ERRORS_INGEST_URL: `${url('admin-api')}/internal/errors`,
      AUTH_PROFILE_URL: url('profile'),
      INTERNAL_API_KEY: LOCAL_SECRETS.INTERNAL_API_KEY,
      // Share buttons copy short links of the stack's short-links Worker (wiki AUN-SHORT-LINKS)
      SHORT_LINK_URL: url('short-links'),
      // The CSP lets the player fetch the fake R2 media host's HLS (fake-external.ts FAKE_MEDIA_HOST)
      MEDIA_PUBLIC_HOST: 'media.local-stack.test',
      // The About page reads the CMS page and links to www (src/lib/about); without the CMS in the
      // stack the read fails fast and the page shows its built-in copy
      CMS_URL: url('cms'),
      WWW_URL: url('www'),
    },
  },
  {
    app: 'short-links',
    repo: 'videos',
    dir: 'apps/short-links',
    config: 'wrangler.jsonc',
    vars: {
      ...COMMON_VARS,
      SITE_ORIGIN: url('web'),
      // www (AlUmmahNowUI) is booted only by the suites that need it, on this port (e2e targets.ts)
      WWW_ORIGIN: 'http://localhost:3401',
      API_ORIGIN: url('api-videos'),
      ADMIN_API_ORIGIN: url('admin-api'),
    },
  },
  {
    app: 'admin-web',
    repo: 'videos',
    dir: 'apps/admin-web',
    config: 'wrangler.jsonc',
    requires: '.open-next/worker.js',
    vars: {
      LOG_LEVEL: 'info',
      // The header's environment badge: 'qa' for tests; owner-facing pictures boot with
      // LOCAL_STACK_NEXTJS_ENV=production so no QA pill shows (help-pictures.yml)
      NEXTJS_ENV: process.env.LOCAL_STACK_NEXTJS_ENV || 'qa',
      Issuer: url('auth'),
      API_URL: url('api-videos'),
      NEXT_PUBLIC_API_URL: url('api-videos'),
      ADMIN_API_URL: url('admin-api'),
      REALTIME_URL: url('websocket'),
      NEXT_PUBLIC_BASE_URL: url('admin-web'),
      NEXT_PUBLIC_MAIN_SITE_URL: url('web'),
      ERRORS_INGEST_URL: `${url('admin-api')}/internal/errors`,
      INTERNAL_API_KEY: LOCAL_SECRETS.INTERNAL_API_KEY,
    },
  },
  {
    app: 'auth',
    repo: 'auth',
    dir: 'apps/auth',
    config: 'wrangler.json',
    vars: {
      ENVIRONMENT: 'development',
      LOG_LEVEL: 'info',
      OPENAUTH_ISSUER: url('auth'),
      PROFILE_APP_URL: `${url('profile')}/`,
      SIGN_IN_FALLBACK_URL: `${url('profile')}/`,
      // Exact origins (the issuer matches them exactly; wildcards are https only): every app that
      // calls the session API with credentials (/session/accounts: the silent sign-in probe)
      // (the CMS's account chooser too, when it is booted)
      ALLOWED_ORIGINS: [url('web'), url('admin-web'), url('profile'), url('auth-admin'), url('cms')].join(','),
      // Same apps and paths as QA/stage/production (the Auth repo's wrangler configs); www and the CMS only when booted
      FRONTCHANNEL_LOGOUT_URLS: [`${url('profile')}/logout`, `${url('auth-admin')}/logout`, `${url('web')}/api/auth/logout`, `${url('admin-web')}/api/auth/logout`].join(','),
      CLIENT_REGISTRY_MODE: 'enforce',
      // The E2E code sink (codes stored in KV instead of emailed) and the test routes, as on QA/stage
      E2E_CODE_SINK_SECRET: LOCAL_SECRETS.E2E_CODE_SINK_SECRET,
      TEST_PROMOTE_SECRET: LOCAL_SECRETS.TEST_PROMOTE_SECRET,
      E2E_RUN_USERS: 'enabled',
      // Must resolve before a code goes to the sink; any real send goes to the Resend fake
      RESEND_API_KEY: LOCAL_SECRETS.RESEND_API_KEY,
      // Auth's dev config carries the test secret as a plain var
      ...TURNSTILE_TEST_VARS,
    },
  },
  {
    app: 'profile',
    repo: 'auth',
    dir: 'apps/profile',
    config: 'wrangler.json',
    vars: { APP_ENV: 'development', LOG_LEVEL: 'info', AUTH_SERVER_URL: url('auth'), APP_URL: url('profile') },
  },
  {
    app: 'auth-admin',
    repo: 'auth',
    // `react-router build` (Cloudflare Vite plugin) emits the worker and its own wrangler.json here
    dir: 'apps/admin/build/server',
    config: 'wrangler.json',
    requires: 'index.js',
    // ADMIN_CLIENT_SECRET is a worker secret when deployed; its client's hash is set by boot (LOCAL_CLIENT_SECRETS)
    vars: { AUTH_SERVER_URL: url('auth'), APP_URL: url('auth-admin'), ADMIN_CLIENT_ID: AUTH_ADMIN_CLIENT_ID, ADMIN_CLIENT_SECRET: LOCAL_SECRETS.AUTH_ADMIN_CLIENT_SECRET },
  },
  {
    app: 'cms',
    repo: 'cms',
    dir: '.',
    config: 'wrangler.jsonc',
    // The public and internal APIs (www's reads, the scholar reference outbox) and the staff screens:
    // staff sign in through the local issuer with the production AUTH_CLIENT_ID from wrangler.jsonc
    // (boot points that client's redirect URI at this port); ENVIRONMENT=local gives the session its
    // local secret
    vars: {
      ENVIRONMENT: 'local',
      PUBLIC_URL: url('cms'),
      AUTH_ISSUER: url('auth'),
      VIDEOS_API_URL: url('api-videos'),
      VIDEOS_WEB_URL: url('web'),
      ADMIN_API_URL: url('admin-api'),
      ADMIN_WEB_URL: url('admin-web'),
      WWW_URL: url('www'),
      WWW_ORIGINS: url('www'),
    },
  },
  {
    app: 'www',
    repo: 'www',
    dir: 'apps/www',
    config: 'wrangler.jsonc',
    requires: 'dist',
    vars: {
      APP_ENV: 'development',
      SITE_URL: url('www'),
      AUTH_URL: url('auth'),
      VIDEOS_WEB_URL: url('web'),
      VIDEOS_API_URL: url('api-videos'),
      PROFILE_URL: url('profile'),
      CMS_PUBLIC_URL: url('cms'),
      ADMIN_API_URL: url('admin-api'),
    },
  },
];

export function repoDir(worker: StackWorker): string {
  return worker.repo === 'auth' ? AUTH_DIR : worker.repo === 'cms' ? CMS_DIR : worker.repo === 'www' ? WWW_DIR : ROOT;
}

export function appDir(worker: StackWorker): string {
  return join(repoDir(worker), worker.dir);
}
