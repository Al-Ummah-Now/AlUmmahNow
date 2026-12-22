/**
 * The channel's Home tab as its published layout (wiki AUN-CHANNEL-DESIGN §7): page-builder blocks
 * and the channel's own sections, in the owner's order.
 *
 * Blocks are drawn here, on the server, by the shared renderer (renderPageBlocks, page-blocks.css), so
 * they take the channel's theme and colour tokens by themselves; a run of blocks is one chunk of HTML.
 * Sections stay ids: the Home tab draws them with the existing shelf components, exactly as before.
 *
 * - Images are the channel's own (its design image library): a block names one by id, and the published
 *   design's `media` snapshot resolves it (lib/channel-design/media.ts). An id the snapshot no longer has
 *   (deleted or rejected since) draws nothing, and a block left with no image is left out.
 * - Links: https only (the channel's own links); videos and playlists open on this site.
 * - A featured video or playlist that is no longer public is left out, like a CMS page's.
 */
import { cache } from 'react';
import {
  renderPageBlocks,
  servePageBlocks,
  validBlockUrl,
  type ChannelDesignMediaEntry,
  type ChannelLayoutEntry,
  type PageBlock,
  type ShelfKind,
  type VideoSnapshot,
} from '@al-ummah/shared-types';
import { playlistName } from '@/lib/playlists/playlist-names';
import { loadPublicChannelDesign, loadPublicPlaylist, loadPublicVideo } from '@/lib/embed/content';
import { channelMediaRef } from './media';

export type ChannelHomeEntry =
  | { kind: 'blocks'; key: string; html: string }
  | { kind: 'section'; sectionId: string };

export interface ChannelHomeLayout {
  entries: ChannelHomeEntry[];
}

type Locale = 'en' | 'ar';
type Snapshots = Map<string, VideoSnapshot | undefined>;

const WATCH: Record<ShelfKind, string> = { video: 'video', playlist: 'playlist', channel: 'channels' };
const snapKey = (kind: string, id: string) => `${kind}:${id}`;

/** The channel's links: https only (a site path would mean another site's page here). */
export function channelBlockHref(url: string): string | null {
  return /^https:\/\//i.test(url) && validBlockUrl(url) ? url : null;
}

type Media = Readonly<Record<string, ChannelDesignMediaEntry>> | null | undefined;

/** Pure: the entries, given the featured items' snapshots (undefined = not public: left out) and the design's images. */
export function channelHomeLayout(layout: readonly ChannelLayoutEntry[], locale: Locale, snapshots: Snapshots, media?: Media): ChannelHomeLayout {
  const entries: ChannelHomeEntry[] = [];
  let run: PageBlock[] = [];
  const flush = () => {
    if (!run.length) return;
    const served = servePageBlocks(run, {
      // A channel block's media_id is a channel image id (a string): the published snapshot resolves it
      media: (id) => channelMediaRef(media, id),
      snapshot: (kind, refId) => snapshots.get(snapKey(kind, refId)),
      posts: () => [],
    });
    const html = served.length
      ? renderPageBlocks(served, {
          locale,
          // The channel header holds the page's h1 and the banner is its first image
          heroIsPageHeading: false,
          hasCover: true,
          href: channelBlockHref,
          watchHref: (kind, id) => (id ? `/${locale}/${WATCH[kind]}/${encodeURIComponent(id)}` : null),
        })
      : '';
    if (html) entries.push({ kind: 'blocks', key: run[0].id, html });
    run = [];
  };
  for (const entry of layout) {
    if (entry.kind === 'block') run.push(entry.block);
    else {
      flush();
      entries.push({ kind: 'section', sectionId: entry.sectionId });
    }
  }
  flush();
  return { entries };
}

async function snapshotOf(kind: 'video' | 'playlist', id: string, locale: Locale): Promise<VideoSnapshot | undefined> {
  if (kind === 'video') {
    const video = await loadPublicVideo(id).catch(() => null);
    if (!video) return undefined;
    return {
      title: video.titleLocalized?.[locale] || video.title,
      thumbnail_url: video.poster ?? null,
      channel_name: null,
      duration_seconds: video.duration ?? null,
    };
  }
  const playlist = await loadPublicPlaylist(id).catch(() => null);
  if (!playlist) return undefined;
  return { title: playlistName(playlist, locale), thumbnail_url: playlist.videos[0]?.poster ?? null, channel_name: playlist.channelName ?? null };
}

/** The Home tab's published layout, or null: the sections as they are (no layout, or not entitled). */
export const loadChannelHomeLayout = cache(async (channelId: string, locale: Locale): Promise<ChannelHomeLayout | null> => {
  const design = (await loadPublicChannelDesign(channelId).catch(() => null))?.design;
  const layout = design?.layout;
  if (!layout?.length) return null;
  const featured = layout.flatMap((e) => (e.kind === 'block' && e.block.type === 'video' && e.block.ref_id ? [{ kind: e.block.kind, id: e.block.ref_id }] : []));
  const snapshots: Snapshots = new Map(await Promise.all(featured.map(async (f) => [snapKey(f.kind, f.id), await snapshotOf(f.kind, f.id, locale)] as const)));
  return channelHomeLayout(layout, locale, snapshots, design?.media);
});

/** For a channel page: only while the owner's tier includes design (the record carries a summary then). */
export function homeLayoutFor(channel: { id: string; design?: unknown }, locale: string): Promise<ChannelHomeLayout | null> {
  return channel.design ? loadChannelHomeLayout(channel.id, locale === 'ar' ? 'ar' : 'en') : Promise.resolve(null);
}
