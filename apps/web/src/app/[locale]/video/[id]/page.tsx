import { permanentRedirect } from 'next/navigation';
import { WatchSkeletonSlot } from '@/components/video/WatchSkeletonSlot';
import { loadPublicVideo } from '@/lib/embed/content';
import { isValidContentId } from '@/lib/embed/params';
import { X_PLAYER_PARAM, isXPlayerQuery } from '@/lib/embed/snippets';
import { parseListParams } from '@/lib/playlists/playback';
import { xPlayerPageMetadata } from '@/lib/embed/x-player-page';

interface VideoViewPageProps {
  params: Promise<{ id: string; locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** The X player card on the ?card=player variant ("Share to X"); the layout has the rest. */
export function generateMetadata({ params, searchParams }: VideoViewPageProps) {
  return xPlayerPageMetadata(params, searchParams);
}

/**
 * The watch page itself is in the /[locale]/video layout (components/video/WatchShell.tsx), so it
 * stays mounted from one video to the next. This page gives it the server's placeholder (title and
 * poster when known), shown until the first video's details load.
 *
 * A Short's page is /shorts/{id} (owner decision D-SEO-10): its /video/{id} answers 308 there, the
 * start time, the playlist (?list=, which plays on there) and the X player-card variant kept.
 */
export default async function VideoViewPage({ params, searchParams }: VideoViewPageProps) {
  const [{ id, locale }, query] = await Promise.all([params, searchParams]);
  if (isValidContentId(id)) {
    const video = await loadPublicVideo(id);
    if (video?.isShort) {
      const kept = new URLSearchParams();
      if (typeof query.t === 'string' && /^\d{1,6}$/.test(query.t)) kept.set('t', query.t);
      const list = parseListParams({ get: (name) => (typeof query[name] === 'string' ? (query[name] as string) : null) });
      if (list) {
        kept.set('list', list.list);
        if (list.index !== null) kept.set('index', String(list.index));
      }
      if (typeof query.channel === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(query.channel)) kept.set('channel', query.channel);
      if (isXPlayerQuery(query)) kept.set(X_PLAYER_PARAM, String(query[X_PLAYER_PARAM]));
      const qs = kept.toString();
      permanentRedirect(`/${locale}/shorts/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`);
    }
  }
  return <WatchSkeletonSlot id={id} locale={locale} />;
}
