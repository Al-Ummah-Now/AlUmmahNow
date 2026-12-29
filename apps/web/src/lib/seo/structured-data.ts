/**
 * Page metadata and JSON-LD for the videos site (wiki AUN-SEO, "Page templates" and "Structured
 * data"). Values are in the page's language; thumbnails are always the stable /thumb image, never a
 * signed CDN URL; the Organization @id is shared with www. The site's default description comes
 * from the root layout (D-SEO-6, the copy PR); nothing here sets one.
 */
import { creditChannels, creditNames } from '@/lib/collaborations/credit';
import { channelPath } from '@/lib/channel-url';
import { videoLanguages } from '@/lib/video/audio-tracks';
import type { Metadata } from 'next';
import type { EmbedVideo, PublicChapter } from '@/lib/embed/content';
import { canonicalWatchUrl, embedUrl } from '@/lib/embed/snippets';
import { shareImageUrl } from '@/lib/embed/share-image';
import { LARGE_CARD, ogImages, ogLocale, twitterImages } from './site-share-image';
import { brandName, brandOrigin } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';

/** The brand's Organization, described on its www site (or its videos site when it has none). */
export function wwwOrganizationId(): string {
  const brand = pageBrand();
  return `${brandOrigin(brand, 'www') ?? brandOrigin(brand, 'web')}/#organization`;
}

export const siteName = (locale: string) => brandName(pageBrand(), locale);

/** The description a watch page uses when its video has none. */
export function watchFallbackDescription(locale: string, title: string, channelName?: string): string {
  const site = siteName(locale);
  if (locale === 'ar') return channelName ? `شاهد «${title}» من ${channelName} على ${site}.` : `شاهد «${title}» على ${site}.`;
  return channelName ? `Watch “${title}” from ${channelName} on ${site}.` : `Watch “${title}” on ${site}.`;
}

/** The description a channel page uses when the channel has none. */
export function channelFallbackDescription(locale: string, name: string): string {
  const site = siteName(locale);
  return locale === 'ar' ? `${name} على ${site}: المرئيات والمقاطع القصيرة والمنشورات.` : `${name} on ${site}: videos, Shorts and posts.`;
}

/** The description a playlist page uses when the playlist has none. */
export function playlistFallbackDescription(locale: string, title: string, channelName?: string): string {
  const site = siteName(locale);
  if (locale === 'ar') return channelName ? `قائمة التشغيل «${title}» من ${channelName} على ${site}.` : `قائمة التشغيل «${title}» على ${site}.`;
  return channelName ? `The “${title}” playlist from ${channelName} on ${site}.` : `The “${title}” playlist on ${site}.`;
}

/**
 * A list page (videos, channels, sections): the full title as is (it already names the site),
 * self-canonical, each language its own canonical with x-default English (D-SEO-1).
 */
export function listPageMetadata(locale: string, path: string, name: string, description?: string): Metadata {
  const title = `${name} | ${siteName(locale)}`;
  const at = (lang: string) => `/${lang}${path}`;
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: at(locale), languages: { en: at('en'), ar: at('ar'), 'x-default': at('en') } },
    openGraph: { title, description, type: 'website', url: at(locale), siteName: siteName(locale), ...ogLocale(locale), images: ogImages(null, title) },
    twitter: { card: LARGE_CARD, title, description, images: twitterImages(null) },
  };
}

/**
 * The home page: its title says what the site is, and it is self-canonical per language with the en/ar
 * pair and x-default (D-SEO-1). Its description and share image are the root layout's site defaults
 * (Next merges metadata per key, so setting openGraph here would drop the root's image).
 */
export function homeMetadata(locale: string): Metadata {
  const lang = locale === 'ar' ? 'ar' : 'en';
  const what = lang === 'ar' ? 'مرئيات ومقاطع قصيرة وبث مباشر' : 'videos, Shorts and live';
  return { title: { absolute: `${siteName(lang)}: ${what}` }, alternates: { canonical: `/${lang}`, languages: { en: '/en', ar: '/ar', 'x-default': '/en' } } };
}

/** ISO 8601 duration (PT1H2M3S) for whole seconds; undefined when unknown. */
export function isoDuration(seconds?: number): string | undefined {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s || (!h && !m) ? `${s}S` : ''}`;
}

/**
 * A video's chapters as schema.org Clips (Google's key moments), each linking to the watch page at its
 * start (`?t=`, which the player honours). Sorted, inside the video, at least 1 s long, with a title in
 * the page's language; fewer than two usable chapters give none (one chapter is just the video).
 */
export function chapterClips(chapters: PublicChapter[], page: string, locale: string, duration?: number) {
  const lang = locale === 'ar' ? 'ar' : 'en';
  const end = duration && duration > 0 ? Math.floor(duration) : Infinity;
  const usable = chapters
    .map((c) => ({ start: Math.max(0, Math.floor(c.startTime)), end: c.endTime, name: (c.titleLocalized?.[lang] || c.title).replace(/\s+/g, ' ').trim() }))
    .filter((c) => c.name && c.start < end)
    .sort((a, b) => a.start - b.start)
    .filter((c, i, all) => i === 0 || c.start > all[i - 1].start);
  const clips = usable.flatMap((c, i) => {
    // Ends where the next chapter starts, else at its own end, else at the video's end (unknown: none)
    const stop = Math.min(usable[i + 1]?.start ?? (c.end && c.end > c.start ? Math.floor(c.end) : end), end);
    if (stop - c.start < 1) return [];
    const clip = { '@type': 'Clip', name: c.name.slice(0, 200), startOffset: c.start, url: `${page}?t=${c.start}` };
    return [Number.isFinite(stop) ? { ...clip, endOffset: stop } : clip];
  });
  return clips.length >= 2 ? clips : [];
}

/** A watch page's VideoObject. Only for public videos: never for unlisted or private ones. */
export function videoObjectLd(video: EmbedVideo, locale: string, origin: string, chapters: PublicChapter[] = []) {
  const lang = locale === 'ar' ? 'ar' : 'en';
  const name = video.titleLocalized?.[lang] || video.title;
  const own = (video.descriptionLocalized?.[lang] || video.description || '').replace(/\s+/g, ' ').trim();
  // A Short's page is /shorts/{id} (D-SEO-10)
  const page = canonicalWatchUrl(origin, lang, video);
  const duration = isoDuration(video.duration);
  const clips = chapterClips(chapters, page, lang, video.duration);
  const authors = creditChannels(video, lang).filter((channel) => channel.name)
    .map(({ id, name: channel, handle }) => ({ '@type': 'Organization', name: channel, ...(id || handle ? { url: `${origin}${channelPath(lang, { id: id ?? '', handle })}` } : {}) }));
  return {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    '@id': `${page}#video`,
    name,
    description: (own || watchFallbackDescription(lang, name, creditNames(video, lang))).slice(0, 2048),
    ...(video.poster ? { thumbnailUrl: [shareImageUrl(origin, video.id)] } : {}),
    ...(video.uploadDate ? { uploadDate: video.uploadDate } : {}),
    ...(duration ? { duration } : {}),
    // The stable public MP4 (D-SEO-11): only public R2 videos have one, never unlisted or private
    ...(video.contentUrl && !video.isUnlisted ? { contentUrl: video.contentUrl } : {}),
    embedUrl: embedUrl(origin, 'video', video.id),
    url: page,
    // Every audio language of a multi-audio video (wiki AUN-MULTI-AUDIO), else the page's language
    inLanguage: videoLanguages(video.audioTracks, lang),
    ...(typeof video.views === 'number'
      ? { interactionStatistic: { '@type': 'InteractionCounter', interactionType: { '@type': 'WatchAction' }, userInteractionCount: video.views } }
      : {}),
    // Every channel named on the video, its own first (AUN-958); one channel is one author, as before
    ...(authors.length ? { author: authors.length > 1 ? authors : authors[0] } : {}),
    publisher: { '@id': wwwOrganizationId() },
    ...(video.isLive ? { publication: { '@type': 'BroadcastEvent', isLiveBroadcast: true } } : {}),
    ...(clips.length && !video.isLive ? { hasPart: clips } : {}),
  };
}

export function breadcrumbLd(items: { name: string; url: string }[]) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({ '@type': 'ListItem', position: i + 1, name: item.name, item: item.url })),
  };
}

/** The videos site's home: WebSite with its search box, published by the shared Organization. */
export function websiteLd(locale: string, origin: string) {
  const lang = locale === 'ar' ? 'ar' : 'en';
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${origin}/#website`,
    name: siteName(lang),
    alternateName: siteName(lang === 'ar' ? 'en' : 'ar'),
    url: `${origin}/${lang}`,
    inLanguage: lang,
    publisher: { '@id': wwwOrganizationId() },
    potentialAction: {
      '@type': 'SearchAction',
      target: { '@type': 'EntryPoint', urlTemplate: `${origin}/${lang}/search?q={search_term_string}` },
      'query-input': 'required name=search_term_string',
    },
  };
}

/** A channel page: a ProfilePage about the channel. */
export function channelLd(channel: { name: string; description?: string; avatarUrl?: string; url: string; sameAs?: string[] }, locale: string) {
  return {
    '@context': 'https://schema.org',
    '@type': 'ProfilePage',
    url: channel.url,
    inLanguage: locale === 'ar' ? 'ar' : 'en',
    mainEntity: {
      '@type': 'Organization',
      '@id': `${channel.url}#channel`,
      name: channel.name,
      url: channel.url,
      ...(channel.description ? { description: channel.description.slice(0, 500) } : {}),
      ...(channel.avatarUrl ? { image: channel.avatarUrl } : {}),
      ...(channel.sameAs?.length ? { sameAs: channel.sameAs } : {}),
    },
  };
}

/** JSON for a <script type="application/ld+json">: HTML-special & line-separator chars escaped so content can never close the tag. */
export const jsonLdText = (data: unknown) =>
  JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
