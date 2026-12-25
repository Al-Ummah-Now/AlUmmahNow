import { metaDescription } from '@/lib/seo/description';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { Channel } from '@al-ummah/shared-types';
import { channelPath } from '@/lib/channel-url';
import { originFromHost } from '@/lib/embed/request-origin';
import { oembedEndpointUrl } from '@/lib/embed/snippets';
import { LARGE_CARD, ogImages, ogLocale, twitterSite, twitterImages } from '@/lib/seo/site-share-image';
import { channelCardUrl, channelPicturesVersion } from '@/lib/share-card/layout';
import { channelFallbackDescription, channelLd, siteName } from '@/lib/seo/structured-data';

/** Absolute origin of the current request (canonical links need absolute URLs). */
async function requestOrigin(): Promise<string | null> {
  try {
    const h = await headers();
    // Use Host only: X-Forwarded-Host is client-controllable on Workers
    const host = h.get('host');
    if (!host) return null;
    // the same origin rule as the watch, playlist and home pages (originFromHost)
    return originFromHost(host);
  } catch {
    return null;
  }
}

/**
 * Channel page metadata: title/description in the page locale and a canonical
 * link to /{locale}/@{handle} (old /channels/{id} URLs keep working but point
 * search engines at the handle URL).
 */
export async function buildChannelMetadata(channel: Channel | null, locale: string): Promise<Metadata> {
  if (!channel) return {};
  const title = channel.nameLocalized?.[locale] || channel.name;
  // A channel without a description gets one naming it, never the site's default text
  const description = metaDescription((channel.descriptionLocalized?.[locale] || channel.description || '').trim() || channelFallbackDescription(locale, title));
  const origin = await requestOrigin();
  const path = channelPath(locale, channel);
  const otherLocale = locale === 'ar' ? 'en' : 'ar';
  // The channel's 1200x630 card (avatar on its cover banner); the site's card without either picture.
  // Its URL carries the pictures' version: a new avatar or banner is a new URL for link-preview caches.
  const image = origin && (channel.avatarUrl || channel.coverUrl) ? channelCardUrl(origin, channel.id, locale, channelPicturesVersion(channel.avatarUrl, channel.coverUrl)) : undefined;
  return {
    // The site's own channel: its name alone, not "site | site"
    title: title.trim() === siteName(locale) ? { absolute: title } : title,
    description,
    alternates: origin
      ? {
          canonical: `${origin}${path}`,
          // Each language is its own canonical; x-default is English (D-SEO-1)
          languages: { [locale]: `${origin}${path}`, [otherLocale]: `${origin}${channelPath(otherLocale, channel)}`, 'x-default': `${origin}${channelPath('en', channel)}` },
          // oEmbed discovery (a link card: name and avatar), like the watch page's
          types: { 'application/json+oembed': [{ url: oembedEndpointUrl(origin, `${origin}${path}`), title }] },
        }
      : undefined,
    // The channel's own card (it used to inherit the site's, with og:url = the site root)
    openGraph: {
      type: 'profile',
      title,
      description,
      siteName: siteName(locale),
      ...ogLocale(locale),
      ...(origin ? { url: `${origin}${path}` } : {}),
      // This object replaces the root layout's openGraph: a channel without an avatar gets the site's image
      images: ogImages(image, title),
    },
    twitter: { card: LARGE_CARD, site: twitterSite(), title, description, images: twitterImages(image) },
  };
}

/** The channel page's JSON-LD (ProfilePage about the channel), or null without an origin. */
export async function buildChannelJsonLd(channel: Channel | null, locale: string, sameAs: string[] = []) {
  if (!channel) return null;
  const origin = await requestOrigin();
  if (!origin) return null;
  const name = channel.nameLocalized?.[locale] || channel.name;
  return channelLd({
    name,
    description: (channel.descriptionLocalized?.[locale] || channel.description || '').trim() || undefined,
    avatarUrl: channel.avatarUrl || undefined,
    url: `${origin}${channelPath(locale, channel)}`,
    sameAs,
  }, locale);
}
