import type { Metadata, Viewport } from 'next';
import { QueryProvider } from '@/providers/QueryProvider';
import { I18nProvider } from '@/i18n/I18nProvider';
import { getI18n, getTheme } from '@/i18n/server';
import './globals.css';
import { VersionSkewProvider } from '@/lib/version-skew/VersionSkewProvider';
import { ErrorReportingProvider } from '@/lib/errors/ErrorReportingProvider';
import { appIcons } from '@/lib/favicon';
import { headers } from 'next/headers';
import { defaultSiteTheme, getSiteTheme } from '@/lib/site-theme';
import { STATIC_FILE_HEADER } from '@/lib/http/static-file';
import { MODE_SCRIPT } from '@/lib/color-mode';
import { TYPED_RECORDER_SCRIPT } from '@/lib/forms/keep-typed-before-hydration';
import { CLICK_RECORDER_SCRIPT } from '@/lib/forms/keep-click-before-hydration';
import { SUBMIT_GUARD_SCRIPT } from '@/lib/forms/submit-before-hydration';
import { KeepTypedBeforeHydration } from '@/components/forms/KeepTypedBeforeHydration';
import { KeepClickBeforeHydration } from '@/components/forms/KeepClickBeforeHydration';
import { FanousStreet } from '@/components/FanousStreet';
// The lantern street's tile variant, picked per request on the server (shared street module)
import { pickStreetVariant } from '../../../../packages/fanous-tokens/street/fanous-street.js';
import { brandScript } from '@/lib/brand';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getI18n();
  return {
    title: t('meta.title'),
    description: t('meta.description'),
    // Staff icon (octagon seal), marked on QA and stage; read per request, one build serves both
    icons: appIcons(process.env.NEXTJS_ENV),
    manifest: '/site.webmanifest',
    // Never for search engines (also X-Robots-Tag from next.config.ts)
    robots: { index: false, follow: false },
  };
}

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const brand: Record<string, string> = require('../../../../packages/fanous-tokens/generated/lantern/web/brand.cjs');

/** Browser chrome colour per scheme, from the Fanous tokens. */
export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: brand.parchment },
    { media: '(prefers-color-scheme: dark)', color: brand.night },
  ],
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { locale, dir } = await getI18n();
  const [theme, siteTheme, requestHeaders] = await Promise.all([
    getTheme(),
    (await headers()).has(STATIC_FILE_HEADER) ? defaultSiteTheme : getSiteTheme(),
    headers(),
  ]);
  // Lantern street: one of the theme's tile variants at random per request, in the server HTML so it
  // never swaps after paint (the aun_street_variant cookie pins it for visual tests)
  const streetVariant = pickStreetVariant(requestHeaders.get('cookie'));
  // The page's brand for the browser, for a tenant other than Al Ummah Now (packages/tenancy page.ts)
  const brand = brandScript();

  // data-theme: the site's theme (the admin follows it). data-color-mode: the admin's light/dark
  // preference; MODE_SCRIPT turns it into the .dark class before first paint (src/lib/color-mode.ts).
  return (
    <html lang={locale} dir={dir} data-theme={siteTheme.id} data-color-mode={theme ?? undefined} data-fanous-street-variant={streetVariant} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: MODE_SCRIPT }} />
        {brand && <script dangerouslySetInnerHTML={{ __html: brand }} />}
        {/* Text typed before hydration is kept (#1462, src/lib/forms/keep-typed-before-hydration.ts) */}
        <script dangerouslySetInnerHTML={{ __html: TYPED_RECORDER_SCRIPT }} />
        {/* A form sent that early never puts it in the address (src/lib/forms/submit-before-hydration.ts) */}
        <script dangerouslySetInnerHTML={{ __html: SUBMIT_GUARD_SCRIPT }} />
        {/* A click on a menu or filter is kept too (src/lib/forms/keep-click-before-hydration.ts) */}
        <script dangerouslySetInnerHTML={{ __html: CLICK_RECORDER_SCRIPT }} />
        {siteTheme.css && <style data-site-theme={siteTheme.id} dangerouslySetInnerHTML={{ __html: siteTheme.css }} />}
      </head>
      <body className="min-h-screen bg-bg text-fg">
        {/* A deploy while this page is open: notice + reload */}
        <VersionSkewProvider />
        <KeepTypedBeforeHydration />
        <KeepClickBeforeHydration />
        {/* Browser errors → Errors page (src/lib/errors/reporter.ts) */}
        <ErrorReportingProvider locale={locale} theme={theme ?? 'device'} />
        <I18nProvider locale={locale} theme={theme}>
          <QueryProvider>{children}</QueryProvider>
        </I18nProvider>
        {/* The site theme's lantern street (Fawanees): packages/fanous-tokens/street */}
        <FanousStreet />
      </body>
    </html>
  );
}
