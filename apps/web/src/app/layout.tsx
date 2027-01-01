import { WebVersionUpdate } from '@/components/version-update/WebVersionUpdate';
import { WriteFreezeBanner } from '@/components/WriteFreezeBanner';
import React from "react";
import { NuqsAdapter } from 'nuqs/adapters/next/app'
import { ThemeProvider } from "@/components/themeProvider";
import { authenticated } from "../lib/actions"
import type { Metadata, Viewport } from 'next'
import { cookies, headers } from "next/headers";
import { DEFAULT_LOCALE, LOCALE_REQUEST_HEADER } from "@/lib/i18n/locales";
import { getTextDirection, isLocaleSupported } from "@/lib/i18n/utils";
import "./globals.css";
import "@/theme/font-faces.css";
import "@/theme/fonts.css";
import "@/theme/materials.css";
// pb-glass (static info pages' section boxes) and the page-builder panels: one shared stylesheet
import "@al-ummah/shared-types/page-blocks.css";
// Each theme's art per mode (--fanous-header-graphic), from the theme packages; files load only where painted
import "@/theme/theme-art.css";
import "@/theme/bridge.css";
import "@/theme/demo-motion.css";
import "@/theme/system.css";
import "@/theme/pages.css";
import "@/theme/fawanees.css";
import backdrops from "@/theme/demo-backdrops.json";
import Navigation from "@/components/navigation";
import AuthProvider from "@/components/AuthProvider";
import { PrayerReminderLoader } from '@/components/islamic/PrayerReminderLoader';
import InlineTranslatorRegistrar from "@/components/translate/InlineTranslatorRegistrar";
import { WebSocketProvider } from "@/lib/websocket/WebSocketProvider";
import { NotificationCenter } from "@/components/notifications/NotificationCenter";
import { TranslationSyncProvider } from "@/components/TranslationSyncProvider";
import { MultiAccountProvider } from "@/hooks/useMultiAccount";
import { CookieSizeMonitor } from "@/components/CookieSizeMonitor";
import { ActiveChannelWrapper } from "@/components/ActiveChannelWrapper";
import { QueryProvider } from "@/providers/QueryProvider";
import { ViewerBlocksProvider } from "@/components/viewer-blocks/ViewerBlocksProvider";
import { NotInterestedProvider } from "@/components/not-interested/NotInterestedProvider";
import { initialViewerBlocks } from "@/lib/viewer-blocks/server";
import { NONCE_HEADER } from "@/lib/security/nonce-header";
import { PICKER_BEFORE_HYDRATION_SCRIPT } from "@/lib/forms/picker-before-hydration";
import { TYPED_RECORDER_SCRIPT } from "@/lib/forms/keep-typed-before-hydration";
import { SUBMIT_GUARD_SCRIPT } from "@/lib/forms/submit-before-hydration";
import { CLICK_RECORDER_SCRIPT } from "@/lib/forms/keep-click-before-hydration";
import { KeepTypedBeforeHydration } from "@/components/forms/KeepTypedBeforeHydration";
import { KeepClickBeforeHydration } from "@/components/forms/KeepClickBeforeHydration";
import { serializeForInlineScript } from "@/lib/security/csp";
import { authOrigin, deriveAuthProfileUrl, deriveShortLinkUrl } from "@/lib/runtime-config";
import { deriveCmsUrl, deriveWwwUrl } from "@/lib/scholars/sites";
import { SecurityBootstrap } from "@/components/security/SecurityBootstrap";
import { RuntimeConfigBootstrap } from "@/components/RuntimeConfigBootstrap";
import { ConsentBanner } from "@/components/consent/ConsentBanner";
import { CONSENT_COOKIE, parseConsent } from "@/lib/consent/consent-cookie";
import SkipLinks from "@/components/SkipLinks";
import { FanousStreet } from "@/components/FanousStreet";
import { EMBED_REQUEST_HEADER } from "@/lib/embed/routes";
import { defaultSiteTheme, getSiteTheme } from "@/lib/theme/site-theme";
import { CHANNEL_ROUTE_HEADER } from "@/lib/channel-url";
import { channelBackdrop, channelDesignForRoute, type ChannelDesignForPage } from "@/lib/channel-design/server";
import { forcedModeScript } from "@/lib/channel-design/render";
import { GUEST_BLOCKS_SYNC_SCRIPT } from "@/lib/viewer-blocks/guest-sync-script";
import { STATIC_FILE_HEADER } from "@/lib/http/static-file";
import { EARLY_SCRIPT_RETRY } from "@/lib/chunk-loading/early-retry-script";
import { MODE_MIGRATE_SCRIPT } from "@/lib/theme/color-mode";
// The lantern street's tile variant, picked per request on the server (shared street module)
import { pickStreetVariant } from "../../../../packages/fanous-tokens/street/fanous-street.js";
import { VersionSkewProvider } from "@/lib/version-skew/VersionSkewProvider";
import { ErrorReportingProvider } from "@/lib/errors/ErrorReportingProvider";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { appIcons } from "@/lib/favicon";
import { WebVitalsBeacon } from "@/components/analytics/WebVitalsBeacon";
import { originFromHost } from '@/lib/embed/request-origin';
import { siteMetadata } from '@/lib/seo/site-metadata';
import { PAGE_PATH_HEADER, pageAddress } from '@/lib/seo/page-address';
import { brandScript, pageBrand } from '@/lib/brand';
import { OpenInAppProvider } from '@/components/open-in-app/OpenInAppProvider';
import { openInAppFor } from '@/lib/open-in-app/eligible';
import { OPEN_IN_APP_COOKIE } from '@/lib/open-in-app/cookie';
import { fromAppScript } from '@/lib/open-in-app/from-app-script';

/** Worker version id and environment for client error reports (admin Errors page). */
async function errorReportingContext(): Promise<{ workerVersion?: string; environment?: string }> {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const e = env as unknown as { CF_VERSION_METADATA?: { id?: string }; NEXTJS_ENV?: string };
    return { workerVersion: e.CF_VERSION_METADATA?.id, environment: e.NEXTJS_ENV || process.env.NEXTJS_ENV };
  } catch {
    return { environment: process.env.NEXTJS_ENV };
  }
}

/** Per request: the tab icon marks QA and stage (same build as production, so read at runtime). */
export async function generateMetadata(): Promise<Metadata> {
  const { environment } = await errorReportingContext();
  const origin = await requestOrigin();
  const locale = await requestLocale();
  const metadata = siteMetadata(locale);
  return {
    ...metadata,
    icons: appIcons(environment),
    // Without a base, Next resolves relative share images against localhost:3000. og:url is the page's own
    // address (lib/seo/page-address.ts); a page that sets its own openGraph names it itself.
    ...(origin ? { metadataBase: new URL(origin), openGraph: { ...metadata.openGraph, url: pageAddress(origin, (await headers()).get(PAGE_PATH_HEADER), locale) } } : {}),
  };
}

/** The language middleware resolved for this request (English when absent). */
async function requestLocale(): Promise<string> {
  try {
    const requested = (await headers()).get(LOCALE_REQUEST_HEADER);
    return requested && isLocaleSupported(requested) ? requested : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** This deployment's public origin, from the request (QA, stage and production share one build). */
async function requestOrigin(): Promise<string | undefined> {
  try {
    const h = await headers();
    // Use Host only: X-Forwarded-Host is client-controllable on Workers
    const host = h.get('host');
    if (!host) return undefined;
    // the same origin rule as every page's canonical (originFromHost)
    return originFromHost(host);
  } catch {
    return undefined;
  }
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Pinch-zoom must stay enabled (WCAG 1.4.4 Resize Text / axe meta-viewport)
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#111827' }, // gray-900
  ],
};

/** Runtime configuration injected from the server (read by client API helpers). */
function serverRuntimeConfig() {
  return {
    API_URL: process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || '',
    WEBSOCKET_URL: process.env.WEBSOCKET_URL || process.env.NEXT_PUBLIC_WEBSOCKET_URL || '',
    AUTH_PROFILE_URL: deriveAuthProfileUrl(
      process.env.OPENAUTH_ISSUER || process.env.Issuer,
      process.env.AUTH_PROFILE_URL
    ),
    AUTH_URL: authOrigin(process.env.OPENAUTH_ISSUER || process.env.Issuer),
    CMS_URL: deriveCmsUrl(process.env.OPENAUTH_ISSUER || process.env.Issuer, process.env.CMS_URL),
    WWW_URL: deriveWwwUrl(process.env.OPENAUTH_ISSUER || process.env.Issuer, process.env.WWW_URL),
    SHORT_LINK_URL: deriveShortLinkUrl(process.env.API_URL || process.env.NEXT_PUBLIC_API_URL, process.env.SHORT_LINK_URL),
    // The header's QA / STAGE badge (read per request: stage and production share one build)
    ENVIRONMENT: process.env.NEXTJS_ENV || '',
  };
}

function RuntimeConfigScript({ nonce }: { nonce?: string }) {
  return (
    <script
      nonce={nonce}
      dangerouslySetInnerHTML={{
        // Then the page's brand, for a tenant other than Al Ummah Now (packages/tenancy page.ts)
        __html: `window.__RUNTIME_CONFIG__ = ${serializeForInlineScript(serverRuntimeConfig())};${brandScript() ?? ''}`,
      }}
    />
  );
}

/**
 * Minimal document for embed frames (docs/embeds): no navigation, auth,
 * websocket, notifications or consent banner, and no session lookup, so an
 * embed never acts as the viewer even when the browser sent a session cookie.
 */
/** A theme package made in the admin: its compiled CSS, scoped to its own data-theme. */
function ThemePackageStyle({ css, nonce }: { css: string | null; nonce?: string }) {
  return css ? <style id="theme-package" nonce={nonce} dangerouslySetInnerHTML={{ __html: css }} /> : null;
}

function EmbedDocument({ locale, nonce, theme, themeCss, design, children }: { locale: string; nonce?: string; theme: string; themeCss: string | null; design: ChannelDesignForPage | null; children: React.ReactNode }) {
  // A video embed in its channel's design (wiki AUN-CHANNEL-DESIGN §6): the theme, its single mode and
  // its colours, in the server HTML (an embed never changes page, so nothing is applied later)
  return (
    <html
      lang={locale}
      dir={getTextDirection(locale)}
      className={design?.forcedMode ?? undefined}
      data-theme={design?.themeId ?? theme}
      data-channel-accent={design?.accent ? '' : undefined}
      data-aun-explicit-mode=""
      suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: EARLY_SCRIPT_RETRY }} />
        <ThemePackageStyle css={themeCss} nonce={nonce} />
        {design?.themeCss && <style nonce={nonce} data-channel-theme={design.themeId} dangerouslySetInnerHTML={{ __html: design.themeCss }} />}
        {design?.css && <style nonce={nonce} data-channel-design-style="" dangerouslySetInnerHTML={{ __html: design.css }} />}
        <RuntimeConfigScript nonce={nonce} />
      </head>
      <body className="font-inter">
        {/* Embed errors are reported too, never as the viewer (no user id) */}
        <ErrorReportingProvider />
        <VersionSkewProvider />
        <QueryProvider>{design ? <div data-channel-design="" className="contents">{children}</div> : children}</QueryProvider>
      </body>
    </html>
  );
}

export default async function RootLayout({ children, }: Readonly<{ children: React.ReactNode; }>) {
  const requestHeaders = await headers();
  const requestedLocale = requestHeaders.get(LOCALE_REQUEST_HEADER);
  const locale = requestedLocale && isLocaleSupported(requestedLocale) ? requestedLocale : DEFAULT_LOCALE;
  // Per-request CSP nonce set by middleware (production only).
  const nonce = requestHeaders.get(NONCE_HEADER) ?? undefined;

  const site = requestHeaders.has(STATIC_FILE_HEADER) ? defaultSiteTheme : await getSiteTheme();
  const { id: theme, css: themeCss } = site;

  if (requestHeaders.get(EMBED_REQUEST_HEADER) === '1') {
    const embedDesign = await channelDesignForRoute(requestHeaders.get(CHANNEL_ROUTE_HEADER), site);
    return <EmbedDocument locale={locale} nonce={nonce} theme={theme} themeCss={themeCss} design={embedDesign}>{children}</EmbedDocument>;
  }

  const subject = await authenticated()
  const user = subject ? subject.properties : null;
  const reporting = await errorReportingContext();
  // What the viewer blocked, so the page renders without it from the first paint (wiki AUN-VIEWER-BLOCKS)
  const viewerBlocks = await initialViewerBlocks(user?.id ?? null);
  // A first visit (no valid choice stored) gets the consent bar in the server HTML, not after hydration (#1205)
  const consentPending = parseConsent((await cookies()).get(CONSENT_COOKIE)?.value) === null;
  // The "Open in app" bar is decided here, from the request, so it is in the first HTML or never (wiki AUN-APP-UPDATES §14.2)
  const openInApp = openInAppFor(requestHeaders.get('user-agent'), (await cookies()).get(OPEN_IN_APP_COOKIE)?.value);
  // Lantern street: one of the theme's tile variants at random per request, in the server HTML so it
  // never swaps after paint (the aun_street_variant cookie pins it for visual tests)
  const streetVariant = pickStreetVariant(requestHeaders.get('cookie'));
  // A channel page in its published design from the first paint (wiki AUN-CHANNEL-DESIGN §6): its theme
  // and, with one mode, that mode; the channel's layout renders the rest (components/Channel/ChannelDesign)
  const channelDesign = await channelDesignForRoute(requestHeaders.get(CHANNEL_ROUTE_HEADER), site);
  const channelHasBackdrop = channelDesign ? channelBackdrop(channelDesign, site) !== null : false;

  return (
    <html
      lang={locale}
      dir={getTextDirection(locale)}
      data-theme={channelDesign?.themeId ?? theme}
      data-site-theme={theme}
      data-channel-mode={channelDesign ? channelDesign.forcedMode ?? 'both' : undefined}
      data-channel-accent={channelDesign?.accent ? '' : undefined}
      data-channel-backdrop={channelHasBackdrop ? '' : undefined}
      data-aun-explicit-mode=""
      data-fanous-street-variant={streetVariant}
      suppressHydrationWarning>
      <head>
        {/* First: a script of the page that did not arrive is asked for again (lib/chunk-loading/early-retry-script.ts) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: EARLY_SCRIPT_RETRY }} />
        {/* Signed out: blocks only in localStorage reach the cookie before anything paints (lib/viewer-blocks/guest-sync-script.ts) */}
        {!user && <script nonce={nonce} dangerouslySetInnerHTML={{ __html: GUEST_BLOCKS_SYNC_SCRIPT }} />}
        {/* Light / Dark: an old saved "system" becomes the device's mode once (src/lib/theme/color-mode.ts) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: MODE_MIGRATE_SCRIPT }} />
        {/* No third-party stylesheet or script in the critical path (wiki AUN-SEO, phase 4): icons are
            inline SVG (lucide), fonts are self-hosted (theme/font-faces.css) */}
        <ThemePackageStyle css={themeCss} nonce={nonce} />
        <RuntimeConfigScript nonce={nonce} />
        {/* A tab our own app opened shows no "Open in app" bar (lib/open-in-app/from-app-script.ts) */}
        {openInApp && <script nonce={nonce} dangerouslySetInnerHTML={{ __html: fromAppScript(openInApp.packageName) }} />}
        {/* Text typed before hydration is kept (#1462, lib/forms/keep-typed-before-hydration.ts) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: TYPED_RECORDER_SCRIPT }} />
        {/* A form sent that early never puts it in the address (lib/forms/submit-before-hydration.ts) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: SUBMIT_GUARD_SCRIPT }} />
        {/* A click on a menu, chip or filter is kept too (lib/forms/keep-click-before-hydration.ts) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: CLICK_RECORDER_SCRIPT }} />
        {/* A photo's Change button opens its picker before hydration too (lib/forms/picker-before-hydration.ts) */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: PICKER_BEFORE_HYDRATION_SCRIPT }} />
      </head>
      <body className="font-inter">
        <SecurityBootstrap />
        <KeepTypedBeforeHydration />
        <KeepClickBeforeHydration />
        {/* Every client-side error reaches the admin Errors page (lib/errors/reporter.ts) */}
        <ErrorReportingProvider userId={user?.id} workerVersion={reporting.workerVersion} environment={reporting.environment} />
        {/* A deploy while this page is open: notice + reload, never mid-upload */}
        <VersionSkewProvider />
        {/* Sampled, cookieless field Core Web Vitals (D-SEO-9, #1207) */}
        <WebVitalsBeacon />
        <RuntimeConfigBootstrap config={serverRuntimeConfig()} {...(brandScript() ? { brand: pageBrand() } : {})} />
        {/* No <Suspense> around the app: with one, the shell (and a 200 status)
            streamed before a page or layout could call notFound(), so unknown
            channels/handles/playlists were soft 404s rendered twice. Every route
            is dynamic (cookies/headers above), so nothing needs the boundary. */}
          <QueryProvider>
            <NuqsAdapter>
              <ThemeProvider
              attribute="class"
              // First visit follows the device; no control offers "System" (src/lib/theme/color-mode.ts)
              defaultTheme="system"
              enableSystem
              nonce={nonce}
              disableTransitionOnChange>
              {/* After next-themes' own script: a channel with one mode shows in it before first paint */}
              {channelDesign?.forcedMode && <script nonce={nonce} dangerouslySetInnerHTML={{ __html: forcedModeScript(channelDesign.forcedMode) }} />}
              <MultiAccountProvider>
                <AuthProvider>
                  <ViewerBlocksProvider initial={viewerBlocks}>
                  <NotInterestedProvider>
                  <ActiveChannelWrapper>
                    <WebSocketProvider user={user}>
                      <TranslationSyncProvider>
                        <div className="theme-bg" aria-hidden="true" dangerouslySetInnerHTML={{ __html: backdrops[theme as keyof typeof backdrops] ?? "" }} />
                        <div className="demo-layer flex flex-col min-h-screen bg-white dark:bg-gray-900">
                          {/* Skip links must be the first focusable elements (WCAG 2.4.1) */}
                          <SkipLinks />
                          {/* Header */}
                          <Navigation></Navigation>
                          <WebVersionUpdate stage={process.env.NEXTJS_ENV === 'stage'} />
                          <WriteFreezeBanner apiUrl={serverRuntimeConfig().API_URL} locale={locale} />
                          {/* Skip-link target for pages without <main id="main-content"> (PAGE_CONTENT_ID in SkipLinks; a literal because this is a server component) */}
                          <div id="page-content" className="flex flex-1 flex-col">
                            <OpenInAppProvider app={openInApp}>{children}</OpenInAppProvider>
                          </div>

                          {/* Translate buttons beside English/Arabic fields (signed in only) */}
                          <InlineTranslatorRegistrar />

                          {/* Real-time notification center */}
                          <NotificationCenter />

                          {/* Prayer reminder, 10 minutes before (wiki E21): only for the prayers the viewer chose */}
                          <PrayerReminderLoader />

                          {/* Cookie / tracking consent (GDPR, Story 1.3) */}
                          <ConsentBanner initialVisible={consentPending} />
                          <FanousStreet />
                        </div>
                      </TranslationSyncProvider>
                    </WebSocketProvider>
                  </ActiveChannelWrapper>
                  </NotInterestedProvider>
                  </ViewerBlocksProvider>
                </AuthProvider>
                {/* Cookie size monitor (dev mode only) */}
                <CookieSizeMonitor />
              </MultiAccountProvider>
            </ThemeProvider>
            </NuqsAdapter>
          </QueryProvider>
      </body>
    </html>
  );
}
