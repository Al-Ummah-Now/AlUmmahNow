/**
 * The videos site's own copy, metadata and files in the page's brand (wiki AUN-TENANTS step 3): Al Ummah Now's
 * are what they were before the brand came from the tenant, and a made-up brand's name nothing of Al Ummah Now.
 */
import { MADE_UP_TENANT, alUmmahNowIn, registerMadeUpTenant } from '@al-ummah/tenancy/testing';
import { brandOf, brandOfEnv, brandScript, savedLegalLink, setSavedSettingsForTest } from '@al-ummah/tenancy';
import { ABOUT_FALLBACK } from '@/lib/about/fallback';
import { APPS_COPY } from '@/lib/apps/copy';
import { CREDITS_COPY } from '@/lib/credits/copy';
import { versionCopy } from '@/components/version-update/copy';
import { embedStrings } from '@/lib/embed/strings';
import { GUEST_REPORT_COPY, resolveManualReportTarget } from '@/lib/report/guest-report';
import { siteMetadata } from '@/lib/seo/site-metadata';
import { webManifest } from '@/lib/seo/web-manifest';
import { widgetScript } from '@/lib/embed/widget-script';
import { channelFallbackDescription, listPageMetadata, playlistFallbackDescription, siteName, watchFallbackDescription, wwwOrganizationId } from '@/lib/seo/structured-data';
import { postDescription } from '@/lib/seo/post';
import { appIcons } from '@/lib/favicon';
import { statusPageUrl } from '@/lib/navigation/destinations';
import { buildContentSecurityPolicy } from '@/lib/security/csp';
import { isProductionDeployment } from '@/lib/seo/robots';

const g = globalThis as { __AUN_BRAND__?: unknown };
const LANGS = ['en', 'ar'] as const;

function texts(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'function') texts((value as (...a: unknown[]) => unknown)('x', 'y'), out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) texts(item, out);
  return out;
}

const post = { channel: { name: 'Chan' } } as never;

const everything = (lang: 'en' | 'ar'): string =>
  [
    ...texts(ABOUT_FALLBACK[lang]),
    ...texts(APPS_COPY[lang]),
    ...texts(CREDITS_COPY[lang]),
    ...texts(versionCopy[lang]),
    ...texts(embedStrings(lang)),
    ...texts(GUEST_REPORT_COPY[lang]),
    ...texts(siteMetadata(lang)),
    ...texts(listPageMetadata(lang, '/live', 'Live')),
    siteName(lang),
    watchFallbackDescription(lang, 'T', 'C'),
    channelFallbackDescription(lang, 'C'),
    playlistFallbackDescription(lang, 'T', 'C'),
    postDescription(post, lang),
    wwwOrganizationId(),
    ...texts(appIcons('production')),
  ].join('\n');

describe("the videos site's own copy in the page's brand", () => {
  afterEach(() => {
    delete g.__AUN_BRAND__;
  });

  it("keeps Al Ummah Now's metadata and manifest as they were", () => {
    expect(siteMetadata('en')).toEqual({
      title: 'Al Ummah Now',
      description: 'Upload videos, go live and post to your channel, and see what the community is sharing, in Arabic and English.',
      keywords: 'Al Ummah Now, Islamic, videos, Shorts, live, channels, community',
      authors: [{ name: 'Al Ummah Now' }],
      robots: 'index, follow',
      openGraph: {
        title: 'Al Ummah Now',
        description: 'Upload videos, go live and post to your channel, and see what the community is sharing, in Arabic and English.',
        images: [{ url: '/brand/og-mosque-night.jpg', width: 1200, height: 630, type: 'image/jpeg', alt: 'Al Ummah Now Videos' }],
        type: 'website',
        locale: 'en_US',
        alternateLocale: ['ar_AR'],
      },
      twitter: {
        card: 'summary_large_image',
        title: 'Al Ummah Now',
        description: 'Upload videos, go live and post to your channel, and see what the community is sharing, in Arabic and English.',
        images: ['/brand/og-mosque-night.jpg'],
        site: '@alummahnow',
        creator: '@alummahnow',
      },
      manifest: '/site.webmanifest',
      other: { referrer: 'origin' },
    });
    expect(siteMetadata('ar')).toMatchObject({ title: 'الأمة الآن', keywords: 'الأمة الآن، إسلامي، مرئيات، مقاطع قصيرة، بث مباشر، قنوات، مجتمع', openGraph: { images: [{ alt: 'مرئيات الأمة الآن' }] } });
    expect(JSON.parse(webManifest(brandOf()))).toEqual({
      name: 'Al Ummah Now Videos',
      short_name: 'Videos',
      start_url: '/',
      display: 'standalone',
      background_color: '#09273a',
      theme_color: '#09273a',
      icons: [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
    expect(wwwOrganizationId()).toBe('https://www.alummahnow.net/#organization');
    expect(statusPageUrl('videos.qa.alummahnow.net', 'ar')).toBe('https://status.qa.alummahnow.net/ar');
    expect(statusPageUrl('localhost', 'en')).toBe('https://status.alummahnow.net/');
    expect(isProductionDeployment(undefined, 'videos.alummahnow.net')).toBe(true);
    expect(isProductionDeployment(undefined, 'videos.qa.alummahnow.net')).toBe(false);
    expect(resolveManualReportTarget('video', 'alummahnow.link/@synthetic')).toMatchObject({ ok: true, fromUrl: true });
    const csp = buildContentSecurityPolicy({ isDevelopment: false, nonce: 'n' });
    expect(csp).toContain('https://media.alummahnow.net https://media.stage.alummahnow.net https://media.qa.alummahnow.net');
    expect(csp).toContain('https://live.alummahnow.net https://live.stage.alummahnow.net https://live.qa.alummahnow.net');
  });

  it.each(LANGS)("shows nothing of Al Ummah Now on a made-up brand's pages (%s)", (lang) => {
    const remove = registerMadeUpTenant();
    try {
      g.__AUN_BRAND__ = MADE_UP_TENANT.brand;
      const all = everything(lang);
      expect(alUmmahNowIn(all)).toEqual([]);
      expect(all).toContain(MADE_UP_TENANT.brand.name[lang]);
      expect(alUmmahNowIn(webManifest(MADE_UP_TENANT.brand))).toEqual([]);
      expect(alUmmahNowIn(widgetScript(MADE_UP_TENANT.brand))).toEqual([]);
      expect(alUmmahNowIn(buildContentSecurityPolicy({ isDevelopment: false, nonce: 'n' }))).toEqual([]);
      expect(statusPageUrl('web.qa.palmgrove.test', lang)).toBe(`https://status.qa.palmgrove.test${lang === 'ar' ? '/ar' : '/'}`);
    } finally {
      remove();
    }
  });

  it("shows the name, icon and legal pages an admin saved for Al Ummah Now, and only then changes its page", () => {
    const at = '2026-12-20T00:00:00.000Z';
    try {
      setSavedSettingsForTest('default', {});
      expect(brandScript(brandOfEnv(undefined))).toBeNull();
      setSavedSettingsForTest('default', {
        'identity.name.en': { value: 'Ummah Renamed', by: 'u1', at },
        'identity.icon': { value: 'https://videos.alummahnow.net/brand/new-icon.png', by: 'u1', at },
        'legal.terms': { value: 'https://www.alummahnow.net/{lang}/new-terms/', by: 'u1', at },
      });
      const saved = brandOfEnv(undefined);
      expect(brandScript(saved)).toContain('Ummah Renamed');
      g.__AUN_BRAND__ = saved;
      expect(siteMetadata('en')).toMatchObject({ title: 'Ummah Renamed', authors: [{ name: 'Ummah Renamed' }] });
      expect(siteMetadata('ar')).toMatchObject({ title: 'الأمة الآن' });
      expect(appIcons('production')).toEqual({ icon: [{ url: 'https://videos.alummahnow.net/brand/new-icon.png', sizes: '16x16 32x32 48x48' }], apple: 'https://videos.alummahnow.net/brand/new-icon.png' });
      expect(savedLegalLink(saved, 'terms', 'ar')).toBe('https://www.alummahnow.net/ar/new-terms/');
    } finally {
      setSavedSettingsForTest();
    }
  });
});
