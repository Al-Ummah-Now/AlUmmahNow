import { notFound } from 'next/navigation';
import { headers } from 'next/headers';
import { isValidContentId } from '@/lib/embed/params';
import type { Metadata } from 'next';
import { shortVideoTitle } from '@al-ummah/shared-types';
import { LiveWatch } from '@/components/live/LiveWatch';
import { loadPublicLiveStream } from '@/lib/embed/content';
import { creditNames } from '@/lib/collaborations/credit';
import { originFromHost } from '@/lib/embed/request-origin';
import { loadChannelById } from '@/lib/channel-loaders';
import { LARGE_CARD, ogImages, ogLocale, twitterSite, twitterImages } from '@/lib/seo/site-share-image';
import { siteName } from '@/lib/seo/structured-data';
import { channelCardUrl, channelPicturesVersion } from '@/lib/share-card/layout';
import { getTranslations } from '@/lib/i18n';

interface Props {
  params: Promise<{ id: string; locale: string }>;
}

/**
 * The stream's own link preview (wiki AUN-SOCIAL): its title, its URL and its channel's 1200x630 card. A stream
 * has no cover of its own, and without these tags a shared live link (an auto-post, a pasted link) showed the
 * site's card titled with the site's name and pointing at the home page.
 */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale, id } = await params;
  const lang = locale === 'ar' ? 'ar' : 'en';
  const t = getTranslations(lang);
  const generic: Metadata = { title: { absolute: `${t.liveWatch.live} | ${t.common.appName}` } };
  if (!isValidContentId(id)) return generic;
  const stream = await loadPublicLiveStream(id);
  if (!stream) return generic;
  const channel = stream.channelId ? await loadChannelById(stream.channelId).catch(() => null) : null;
  const channelName = channel ? creditNames({ channelName: channel.name, channelNameLocalized: channel.nameLocalized, collaborators: stream.collaborators }, lang) : '';
  const name = shortVideoTitle(stream.title) || t.liveWatch.live;
  const host = (await headers()).get('host');
  const origin = host ? originFromHost(host) : null;
  const url = origin ? `${origin}/${lang}/live/${encodeURIComponent(id)}` : undefined;
  // The channel page's card (avatar on its banner); the site's card when the channel has neither picture
  const image =
    origin && stream.channelId && (channel?.avatarUrl || channel?.coverUrl)
      ? channelCardUrl(origin, stream.channelId, lang, channelPicturesVersion(channel.avatarUrl, channel.coverUrl))
      : undefined;
  const description = channelName ? `${t.liveWatch.live} · ${channelName}` : t.liveWatch.live;
  return {
    // Already names the site: not run through the locale layout's title template
    title: { absolute: `${name} | ${t.liveWatch.live} | ${t.common.appName}` },
    description,
    ...(url ? { alternates: { canonical: url } } : {}),
    openGraph: { type: 'video.other', siteName: siteName(lang), ...ogLocale(lang), ...(url ? { url } : {}), title: name, description, images: ogImages(image, name) },
    twitter: { card: LARGE_CARD, site: twitterSite(), title: name, description, images: twitterImages(image) },
  };
}

/** The live watch page: either provider's stream, then its recording (components/live/LiveWatch.tsx). */
export default async function LiveWatchPage({ params }: Props) {
  const { id } = await params;
  if (!isValidContentId(id)) notFound();
  // The metadata already asked for it (per-request cache)
  return <LiveWatch streamId={id} inApp={(await loadPublicLiveStream(id)) !== null} />;
}
