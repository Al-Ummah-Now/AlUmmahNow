/**
 * Watch page social metadata (spec 25.2, docs/embeds/README.md §3):
 * Open Graph, the X large image card, hreflang alternates and the oEmbed discovery link. Only public
 * videos get it; others keep the site defaults. The X player card is on the page's `?card=player`
 * variant only (buildXPlayerMetadata), the URL "Share to X" sends.
 */

import type { Metadata } from 'next';
import { creditNames } from '@/lib/collaborations/credit';
import { isPublicMp4Url, videoAspect, type EmbedVideo } from './content';
import { canonicalWatchUrl, embedUrl, oembedEndpointUrl } from './snippets';
import { xStreamUrl } from './x-stream';
import { cardOgImages, channelCardVersion, siteCardPath, videoCardUrl } from '@/lib/share-card/layout';
import { LARGE_CARD, ogLocale, SITE_OTHER_META, twitterSite } from '@/lib/seo/site-share-image';
import { watchFallbackDescription } from '@/lib/seo/structured-data';
import type { siteWatchCanonical } from '@/lib/seo/site-link';
import { joinMeta, shortVideoTitle } from '@al-ummah/shared-types';
import { metaDescription } from '@/lib/seo/description';
import { brandName } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';

const PLAYER_WIDTH = 1280;
const PLAYER_HEIGHT = 720;
const STREAM_CONTENT_TYPE = 'video/mp4';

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
 * X requires `twitter:player` to be an absolute https URL. Keep loopback `http://` for local dev
 * and E2E stacks; upgrade any other `http://` origin to `https://`.
 */
function playerOrigin(origin: string): string {
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' && u.hostname !== 'localhost' && !u.hostname.startsWith('127.')) u.protocol = 'https:';
    return u.origin;
  } catch {
    return origin;
  }
}

/**
 * The direct progressive MP4 for `twitter:player:stream` (X's apps play it natively): the public R2
 * MP4 used for SEO (`contentUrl`, D-SEO-11). Never emitted for unlisted videos or signed/expiring URLs.
 */
export function publicStreamUrl(video: Pick<EmbedVideo, 'contentUrl' | 'isUnlisted'>): string | undefined {
  if (video.isUnlisted || !isPublicMp4Url(video.contentUrl)) return undefined;
  return video.contentUrl;
}

/**
 * The `twitter:player:stream` of the `?card=player` page: the public R2 MP4 when there is one, else
 * our stable `/media/v/<id>.mp4` (lib/embed/x-stream.ts), which redirects to a freshly signed Bunny
 * MP4 or, once made, the R2 one. So videos without a direct MP4 (Bunny-only, not yet backfilled)
 * play natively in X too. Never for unlisted videos (X would make them findable).
 */
export function xPlayerStreamUrl(video: Pick<EmbedVideo, 'id' | 'contentUrl' | 'isUnlisted'>, origin: string): string | undefined {
  if (video.isUnlisted) return undefined;
  return publicStreamUrl(video) ?? xStreamUrl(playerOrigin(origin), video.id);
}

/**
 * The 1200x630 card on our domain (a Short's frame centered on a landscape card): WhatsApp and the
 * other apps show the large preview only for a wide image, X requires twitter:image as the player
 * card fallback, and crawlers cache it, so never a signed CDN URL. Versioned by the thumbnail.
 */
function watchCardImage(video: EmbedVideo, origin: string): string {
  return video.poster
    ? videoCardUrl(origin, video.id, video.thumbnailSource ? channelCardVersion(video.thumbnailSource) : null)
    : `${origin.replace(/\/+$/, '')}${siteCardPath()}`;
}

/**
 * The text under a shared link. A video of several channels names them first (nothing is drawn on the
 * picture). Without a description: one naming the video and its channels, never the site's default text.
 */
function watchDescription(video: EmbedVideo, lang: 'en' | 'ar', title: string): string {
  const own = video.descriptionLocalized?.[lang] || video.description || '';
  const names = creditNames(video, lang);
  if (!own) return metaDescription(watchFallbackDescription(lang, title, names));
  return metaDescription(video.collaborators?.length ? joinMeta(lang, [names, own], '·') : own);
}

/**
 * `onSite`: the video's page on the channel's scholar site when that site, on the scholar's own
 * domain, holds the canonical (AUN-SCHOLAR-SITES §4.4, siteWatchCanonical); the cards still play here.
 */
export function buildWatchMetadata(video: EmbedVideo | null, locale: string, origin: string, onSite: ReturnType<typeof siteWatchCanonical> = null): Metadata {
  if (!video) return {};
  const lang = locale === 'ar' ? 'ar' : 'en';
  const title = shortVideoTitle(video.titleLocalized?.[lang] || video.title);
  const description = watchDescription(video, lang, title);
  // A Short's canonical page is /shorts/{id} (D-SEO-10)
  const ownUrl = canonicalWatchUrl(origin, lang, video);
  const pageUrl = onSite?.canonical ?? ownUrl;
  const image = watchCardImage(video, origin);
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
    // The plain URL has the large image card on X too (2026-12-15, owner: video links preview badly in
    // X direct messages, where most sharing happens). The player card, which plays inline in posts,
    // is on the ?card=player variant that "Share to X" sends (buildXPlayerMetadata).
    openGraph: {
      type: 'video.other',
      siteName: brandName(pageBrand(), 'en'),
      title,
      description,
      url: pageUrl,
      ...ogLocale(lang),
      images,
    },
    twitter: { card: LARGE_CARD, site: twitterSite(), title, description, images: [image] },
  };
}

/**
 * The X player card for a watch or Shorts page's `?card=player` variant (the URL "Share to X" sends):
 * `twitter:player` (our /embed/v page, https, framable by X, muted autoplay), its size at the video's ratio, the
 * MP4 as `twitter:player:stream` (xPlayerStreamUrl: X's apps play it natively), and the same
 * 1200x630 twitter:image, which X shows wherever it does not play the player. Only the twitter tags
 * change: the page layout's canonical, og:url and og:image stay the plain page's, so search and
 * analytics see one page. Private or missing videos: nothing (the layout's answer stands).
 */
export function buildXPlayerMetadata(video: EmbedVideo | null, locale: string, origin: string): Metadata {
  if (!video) return {};
  const lang = locale === 'ar' ? 'ar' : 'en';
  const title = shortVideoTitle(video.titleLocalized?.[lang] || video.title);
  const description = watchDescription(video, lang, title);
  // autoplay=1: X loads the iframe when the viewer taps the card, and the video starts at once, muted
  // with "Tap to unmute" (X's rule for players that play by themselves), instead of a second tap
  const player = embedUrl(playerOrigin(origin), 'video', video.id, { lang, autoplay: true });
  const size = declaredPlayerSize(video);
  const stream = xPlayerStreamUrl(video, origin);
  const image = watchCardImage(video, origin);
  return {
    twitter: {
      card: 'player',
      site: twitterSite(),
      title,
      description,
      images: [image],
      // Next renders twitter:player:stream from players[].streamUrl and fails without one, and has no
      // field for its content type: with a stream, players plus content_type in `other`; without, the
      // player tags go in `other` (no stream tags at all).
      players: stream ? [{ playerUrl: player, streamUrl: stream, width: size.width, height: size.height }] : [],
    },
    // `other` replaces the root layout's, so it carries those too
    other: stream
      ? { ...SITE_OTHER_META, 'twitter:player:stream:content_type': STREAM_CONTENT_TYPE }
      : { ...SITE_OTHER_META, 'twitter:player': player, 'twitter:player:width': size.width, 'twitter:player:height': size.height },
  };
}
