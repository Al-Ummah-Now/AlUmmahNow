/**
 * oEmbed provider: GET /oembed?url=…&maxwidth=&maxheight=&format=json
 * (docs/embeds/README.md §3, spec 25.3). Public data, CORS *, no credentials.
 */

import { channelCardUrl, channelPicturesVersion } from '@/lib/share-card/layout';
import { NextRequest, NextResponse } from 'next/server';
import { creditNames } from '@/lib/collaborations/credit';
import { logger } from '@/lib/logger-server';
import { loadPublicPlaylist, loadPublicVideo, localizedTitle, videoAspect } from '@/lib/embed/content';
import { buildChannelOEmbed, buildOEmbed, fitSize, parseChannelUrl, parseContentUrl, type OEmbedContent } from '@/lib/embed/oembed';
import { loadChannelByHandle, loadChannelById } from '@/lib/channel-loaders';
import { channelPath } from '@/lib/channel-url';
import { requestOrigin } from '@/lib/embed/request-origin';
import { playlistName } from '@/lib/playlists/playlist-names';
import { shareImageUrl } from '@/lib/embed/share-image';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

function json(body: unknown, status: number, cacheSeconds = 0): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** `ar` for an /ar/ page URL, else `en` */
function pageLang(raw: string): 'en' | 'ar' {
  try {
    return /^\/ar(?:\/|$)/.test(new URL(raw).pathname) ? 'ar' : 'en';
  } catch {
    return 'en';
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = request.nextUrl;
  const format = searchParams.get('format');
  if (format && format !== 'json') return json({ error: 'Only format=json is supported' }, 501);

  const url = searchParams.get('url');
  if (!url) return json({ error: 'Missing url parameter' }, 400);

  const origin = requestOrigin(request);
  let ref = parseContentUrl(url, new URL(origin).host);
  if (!ref) {
    // A channel page: a link card (scheduler tools and chat apps show its name and avatar)
    const channelRef = parseChannelUrl(url, new URL(origin).host);
    if (!channelRef) return json({ error: 'URL not recognized' }, 404);
    const channel = 'handle' in channelRef ? await loadChannelByHandle(channelRef.handle) : await loadChannelById(channelRef.id);
    if (!channel?.id || (channel as { isHidden?: boolean }).isHidden || (channel as { isPrivate?: boolean }).isPrivate) return json({ error: 'Not found' }, 404);
    // The language of the page asked about: an Arabic channel page gets its Arabic name, URL and mirrored card
    const lang = pageLang(url);
    return json(
      buildChannelOEmbed(origin, channel.id, {
        title: channel.nameLocalized?.[lang] || channel.name,
        url: `${origin}${channelPath(lang, { id: channel.id, handle: channel.handle ?? undefined })}`,
        // The channel's 1200x630 card (avatar on its cover banner), the same URL as its page's og:image
        thumbnailUrl: channel.avatarUrl || channel.coverUrl ? channelCardUrl(origin, channel.id, lang, channelPicturesVersion(channel.avatarUrl, channel.coverUrl)) : undefined,
      }),
      200,
      300,
    );
  }

  let size = fitSize(searchParams.get('maxwidth'), searchParams.get('maxheight'));
  let content: OEmbedContent | null = null;

  // A video inside a public playlist embeds the playlist, starting at that video (PLAYLIST-PLAYBACK.md 2.5)
  if (ref.kind === 'video' && ref.list) {
    const videoId = ref.id;
    const playlist = await loadPublicPlaylist(ref.list);
    const at = playlist ? playlist.videos.findIndex((v) => v.id === videoId) : -1;
    if (playlist && at >= 0) {
      ref = { kind: 'playlist', id: playlist.id, index: at };
      content = { title: playlistName(playlist, pageLang(url)), authorName: playlist.channelName || undefined, thumbnailUrl: playlist.videos[at].poster };
    }
  }

  if (content) {
    logger.debug('[oembed] Video in a playlist: playlist embed', { playlistId: ref.id, index: ref.index });
  } else if (ref.kind === 'video') {
    const video = await loadPublicVideo(ref.id);
    if (video) {
      // the video's own ratio (a Short is 9:16), not always 16:9
      size = fitSize(searchParams.get('maxwidth'), searchParams.get('maxheight'), videoAspect(video));
      content = {
        title: localizedTitle(video, 'en'),
        // Every channel by name; the link is the video's own channel, oEmbed has room for one
        authorName: creditNames(video, 'en') || undefined,
        authorUrl: video.channelId
          ? `${origin}${channelPath('en', { id: video.channelId, handle: video.channelHandle ?? undefined })}`
          : undefined,
        thumbnailUrl: video.poster ? shareImageUrl(origin, video.id) : undefined,
        duration: video.duration,
      };
    }
  } else {
    const playlist = await loadPublicPlaylist(ref.id);
    if (playlist && playlist.videos.length > 0) {
      content = {
        title: playlistName(playlist, pageLang(url)),
        authorName: playlist.channelName || undefined,
        thumbnailUrl: playlist.videos[0].poster ? shareImageUrl(origin, playlist.videos[0].id) : undefined,
      };
    }
  }

  if (!content) {
    logger.debug('[oembed] Not available', { kind: ref.kind, id: ref.id });
    return json({ error: 'Not found' }, 404);
  }
  return json(buildOEmbed(origin, ref, size, content), 200, 300);
}

export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
