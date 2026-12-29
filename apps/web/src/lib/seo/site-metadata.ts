/** The videos site's own metadata, for pages that set none (app/layout.tsx), in the page's brand. */
import type { Metadata } from 'next';
import { pageCopy } from '@/lib/brand';
import { LARGE_CARD, ogLocale, SITE_OTHER_META, siteShareImage, twitterSite } from '@/lib/seo/site-share-image';
import { siteCardPath } from '@/lib/share-card/layout';

/** Default title and description per language (pages override them): the site tagline's long line
 * (owner pick 2026-11-13, matches www). Tone: wiki Copy-Tone-Guide. */
const SITE_COPY = {
  en: {
    title: '{brand}',
    description: 'Upload videos, go live and post to your channel, and see what the community is sharing, in Arabic and English.',
    keywords: '{brand}, Islamic, videos, Shorts, live, channels, community',
    imageAlt: '{brand} Videos',
  },
  ar: {
    title: '{brand}',
    description: 'ارفع المرئيات وابدأ البث المباشر وانشر في قناتك، وتابع ما يشاركه المجتمع، بالعربية والإنجليزية.',
    keywords: '{brand}، إسلامي، مرئيات، مقاطع قصيرة، بث مباشر، قنوات، مجتمع',
    imageAlt: 'مرئيات {brand}',
  },
} as const;

export function siteMetadata(locale: string): Metadata {
  const copy = locale === 'ar' ? pageCopy(SITE_COPY.ar, 'ar') : pageCopy(SITE_COPY.en, 'en');
  const x = twitterSite();
  return {
    title: copy.title,
    description: copy.description,
    keywords: copy.keywords,
    authors: [{ name: copy.title }],
    robots: 'index, follow',
    openGraph: {
      title: copy.title,
      description: copy.description,
      // The owner's 1200x630 brand card (large previews); url and metadataBase are set per request.
      images: [{ ...siteShareImage(), alt: copy.imageAlt }],
      type: 'website',
      ...ogLocale(locale),
    },
    twitter: {
      card: LARGE_CARD,
      title: copy.title,
      description: copy.description,
      images: [siteCardPath()],
      ...(x ? { site: x, creator: x } : {}),
    },
    manifest: '/site.webmanifest',
    other: { ...SITE_OTHER_META },
  };
}
