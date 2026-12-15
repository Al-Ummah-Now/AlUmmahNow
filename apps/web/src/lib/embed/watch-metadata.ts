/**
 * Watch page social metadata (spec 25.2, docs/embeds/README.md §3):
 * Open Graph, the X large image card (not the player card since 2026-12-15), hreflang
 * alternates and the oEmbed discovery link. Only public videos get it; others keep the site defaults.
 */

import type { Metadata } from 'next';
import { isPublicMp4Url, videoAspect, type EmbedVideo } from './content';
import { canonicalWatchUrl, oembedEndpointUrl } from './snippets';
import { cardOgImages, channelCardVersion, SITE_CARD_PATH, videoCardUrl } from '@/lib/share-card/layout';
import { LARGE_CARD, ogLocale, TWITTER_SITE } from '@/lib/seo/site-share-image';
import { watchFallbackDescription } from '@/lib/seo/structured-data';
import type { siteWatchCanonical } from '@/lib/seo/site-link';
import { metaDescription } from '@/lib/seo/description';

const PLAYER_WIDTH = 1280;
const PLAYER_HEIGHT = 720;

/**
 * The player size the cards declare: the video's own ratio (a Short is 405x720, 9:16), so X and
 * others that size their player card from it give a Short a tall box, not a 16:9 one with bars.
 * Landscape keeps 1280 wide; square and taller are 720 tall. Always positive integers; unknown: 1280x720.
 */
export function declaredPlayerSize(video: Pick<EmbedVideo, 'width' | 'height' | 'isShort'>): { width: number; height: number } {
  const a = videoAspect(video);
  if (!a || !Number.isFinite(a) || a <= 0) return { width: PLAYER_WIDTH, height: PLAYER_HEIGHT };
  return a > 1
    ? { width: PLAYER_WIDTH, height: Math.max(1, Math.round(PLAYER_WIDTH / a)) }
    : { width: Math.max(1, Math.round(PLAYER_HEIGHT * a)), height: PLAYER_HEIGHT };
}

/**
 * The direct progressive MP4 (it was X's twitter:player:stream until 2026-12-15): the public R2 MP4
 * used for SEO (`contentUrl`, D-SEO-11). Never emitted for unlisted videos or signed/expiring URLs.
 */
export function publicStreamUrl(video: Pick<EmbedVideo, 'contentUrl' | 'isUnlisted'>): string | undefined {
  if (video.isUnlisted || !isPublicMp4Url(video.contentUrl)) return undefined;
  return video.contentUrl;
}

/**
 * `onSite`: the video's page on the channel's scholar site when that site, on the scholar's own
 * domain, holds the canonical (AUN-SCHOLAR-SITES §4.4, siteWatchCanonical); the cards still play here.
 */
export function buildWatchMetadata(video: EmbedVideo | null, locale: string, origin: string, onSite: ReturnType<typeof siteWatchCanonical> = null): Metadata {
  if (!video) return {};
  const lang = locale === 'ar' ? 'ar' : 'en';
  const title = video.titleLocalized?.[lang] || video.title;
  const rawDescription = video.descriptionLocalized?.[lang] || video.description || '';
  // A video without a description gets one naming it and its channel, never the site's default text
  const description = metaDescription(rawDescription || watchFallbackDescription(lang, title, video.channelName));
  // A Short's canonical page is /shorts/{id} (D-SEO-10)
  const ownUrl = canonicalWatchUrl(origin, lang, video);
  const pageUrl = onSite?.canonical ?? ownUrl;
  // The 1200x630 card on our domain (a Short's frame centered on a landscape card): WhatsApp and the
  // other apps show the large preview only for a wide image, X requires twitter:image as the player
  // card fallback, and crawlers cache it, so never a signed CDN URL.
  const image = video.poster ? videoCardUrl(origin, video.id, video.thumbnailSource ? channelCardVersion(video.thumbnailSource) : null) : `${origin.replace(/\/+$/, '')}${SITE_CARD_PATH}`;
  // type and secure_url: Meta's apps (WhatsApp, Facebook, Messenger) and LinkedIn read them for the large card
  const images = cardOgImages(image, title);

  return {
    title,
    description,
    alternates: {
      canonical: pageUrl,
      // Each language is its own canonical; x-default is English (D-SEO-1), or the site's languages
      languages: onSite?.languages ?? { en: canonicalWatchUrl(origin, 'en', video), ar: canonicalWatchUrl(origin, 'ar', video), 'x-default': canonicalWatchUrl(origin, 'en', video) },
      // oEmbed answers for this site's own watch URL
      types: { 'application/json+oembed': [{ url: oembedEndpointUrl(origin, ownUrl), title }] },
    },
    // No og:video (2026-11-15): it named our HTML player, which no chat app plays (WhatsApp, Telegram,
    // iMessage, Facebook/Messenger, Slack and Discord only play allow-listed players). Apps that see
    // og:video switch to a video-link layout with the small side thumbnail instead of the large card.
    // No X player card either (2026-12-15, owner: video links preview badly in X direct messages): X
    // shows a player card only for approved player domains and not in DMs, where most sharing happens;
    // the large image card renders in posts and DMs alike. The embed stays available through oEmbed.
    openGraph: {
      type: 'video.other',
      siteName: 'Al Ummah Now',
      title,
      description,
      url: pageUrl,
      ...ogLocale(lang),
      images,
    },
    twitter: { card: LARGE_CARD, site: TWITTER_SITE, title, description, images: [image] },
  };
}
