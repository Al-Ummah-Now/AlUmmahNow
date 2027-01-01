import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { JsonLd } from '@/components/seo/JsonLd';
import PostPermalinkView from '@/components/Community/permalink/PostPermalinkView';
import { loadPermalinkPost } from '@/lib/community/post-permalink';
import { loadChannelById } from '@/lib/channel-loaders';
import { channelPath } from '@/lib/channel-url';
import { originFromHost } from '@/lib/embed/request-origin';
import { ContentUnavailableError } from '@/lib/seo/availability';
import { breadcrumbLd, siteName } from '@/lib/seo/structured-data';
import { loadSiteLink, sitePostCanonical } from '@/lib/seo/site-link';
import { LARGE_CARD, ogImages, ogLocale, twitterSite, twitterImages } from '@/lib/seo/site-share-image';
import { isIndexablePost, postChannelName, postDescription, postHeadline, postCardUrl, postPermalink, postShareTitle, socialMediaPostingLd } from '@/lib/seo/post';
import { notFoundMetadata } from '@/lib/seo/not-found-metadata';

interface PostPageProps {
  params: Promise<{ locale: string; id: string }>;
}

/** The channel's page path, by handle when it has one (its @handle URL is the canonical one). */
async function channelHref(locale: string, channelId: string): Promise<string> {
  const channel = await loadChannelById(channelId).catch(() => null);
  return channelPath(locale, { id: channelId, handle: channel?.handle });
}

/**
 * Title from the post's first line, description from its first 160 characters, its image, each
 * language its own canonical with the en/ar pair and x-default English (D-SEO-1). A post that is not
 * public renders for whoever may open it, but is never indexed and has no link preview: only their tab has its title.
 */
export async function generateMetadata({ params }: PostPageProps): Promise<Metadata> {
  const { locale, id } = await params;
  const lang = locale === 'ar' ? 'ar' : 'en';
  const read = await loadPermalinkPost(id);
  // A missing post is the 404 page: its title and robots, not ours
  if (read.status === 'missing') return notFoundMetadata();
  if (read.status !== 'ok') return { robots: { index: false, follow: false } };
  const { post } = read;
  const title = postHeadline(post, lang);
  if (!isIndexablePost(post)) return { title, description: null, openGraph: null, twitter: null, robots: { index: false, follow: false } };
  const description = postDescription(post, lang);
  // The link preview's title is who posted it: with the headline it repeated the text above the description
  const shareTitle = postShareTitle(post, lang);
  const host = (await headers()).get('host');
  const image = host ? postCardUrl(post, originFromHost(host), lang) : undefined;
  const url = (l: string) => (host ? postPermalink(originFromHost(host), l, id) : `/${l}/post/${encodeURIComponent(id)}`);
  // A channel with a live scholar site: the post is canonical there (AUN-SCHOLAR-SITES §4.4)
  const onSite = sitePostCanonical(await loadSiteLink(post.channelId), lang, id);
  const canonical = onSite?.canonical ?? url(lang);
  return {
    title,
    description,
    alternates: { canonical, languages: onSite?.languages ?? { en: url('en'), ar: url('ar'), 'x-default': url('en') } },
    openGraph: { type: 'article', siteName: siteName(lang), ...ogLocale(lang), url: canonical, title: shareTitle, description, images: ogImages(image, title), ...(post.createdAt ? { publishedTime: post.createdAt } : {}) },
    twitter: { card: LARGE_CARD, site: twitterSite(), title: shareTitle, description, images: twitterImages(image) },
  };
}

/**
 * A community post's own page: /[locale]/post/[id] (wiki AUN-SEO, post permalinks). Linked from the
 * time on every post card. 404 when nobody here may see the post, 503 when the API is down.
 */
export default async function PostPage({ params }: PostPageProps) {
  const { locale, id } = await params;
  const lang = locale === 'ar' ? 'ar' : 'en';
  const read = await loadPermalinkPost(id);
  if (read.status === 'missing') notFound();
  if (read.status === 'unavailable') throw new ContentUnavailableError('a community post');
  const { post } = read;
  const channelUrl = await channelHref(lang, post.channelId);
  const host = (await headers()).get('host');
  const origin = host ? originFromHost(host) : '';
  const onSite = sitePostCanonical(await loadSiteLink(post.channelId), lang, id);
  const posting = host && isIndexablePost(post) ? socialMediaPostingLd(post, lang, origin, `${origin}${channelUrl}`) : null;
  if (posting && onSite) Object.assign(posting, { '@id': `${onSite.canonical}#post`, url: onSite.canonical, mainEntityOfPage: onSite.canonical });
  const ld = posting
    ? [
        posting,
        breadcrumbLd([
          { name: postChannelName(post, lang), url: `${origin}${channelUrl}` },
          { name: postHeadline(post, lang), url: postPermalink(origin, lang, id) },
        ]),
      ]
    : null;

  return (
    <main className="flex-1 min-h-screen bg-[var(--fanous-color-background)]">
      {ld ? <JsonLd data={ld} /> : null}
      <PostPermalinkView post={post} locale={lang} channelHref={channelUrl} channelName={postChannelName(post, lang)} inApp={isIndexablePost(post)} />
    </main>
  );
}
