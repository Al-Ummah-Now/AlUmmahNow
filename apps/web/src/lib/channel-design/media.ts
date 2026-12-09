/**
 * A channel's own images in its Home blocks and background (wiki AUN-CHANNEL-DESIGN, design v2).
 *
 * On a channel, a block's `media_id` (hero with an image, image, text and image, gallery and card items)
 * is a channel image id, a string from the design's image library, never a URL or a CMS library number.
 * The page-builder type names it `number` for the CMS; `ChannelPageBlock` is the channel's view of the
 * same block. A published design resolves the ids through its `media` snapshot (no other read).
 */
import type { ChannelDesignMediaEntry, MediaRef, PageBlock } from '@al-ummah/shared-types';
import { isAllowedImageSource } from '@/lib/embed/share-image';

type WithStringMedia<T> = T extends { media_id: number | null } ? Omit<T, 'media_id'> & { media_id: string | null } : T;
type WithStringItems<T> = T extends { items: (infer I)[] } ? Omit<T, 'items'> & { items: WithStringMedia<I>[] } : T;
type Channelise<B> = B extends unknown ? WithStringItems<WithStringMedia<B>> : never;

/** A page-builder block as a channel stores it: `media_id` holds a channel image id (string) or null. */
export type ChannelPageBlock = Channelise<PageBlock>;

/** The channel's view of a stored block (the same object: only the media ids' type differs). */
export const asChannelBlock = (block: PageBlock): ChannelPageBlock => block as unknown as ChannelPageBlock;
/** Back to the page-builder type, for the shared helpers (servePageBlocks reads ids only through the media lookup). */
export const asPageBlock = (block: ChannelPageBlock): PageBlock => block as unknown as PageBlock;

/** A URL safe inside url("…") and src: a host, a path and a query of plain characters (no quotes, spaces, parentheses or escapes) */
const CSS_SAFE_URL = /^https:\/\/[a-z0-9.-]+\/[a-z0-9._~!$&*+,=:@%/-]*(?:\?[a-z0-9._~!$&*+,=:@%/-]*)?$/i;

/**
 * An image URL a channel page or Studio may draw: only our own image hosts (https, no credentials, no
 * port: the same rule as the share images), and plain characters only. Anything else is never drawn, so
 * a design can't make visitors' browsers call another site.
 */
export function safeImageUrl(url: unknown): string | null {
  return typeof url === 'string' && CSS_SAFE_URL.test(url) && isAllowedImageSource(url) ? url : null;
}

/** A channel image id → the image as servePageBlocks expects it; null when the design no longer has it. */
export function channelMediaRef(media: Readonly<Record<string, ChannelDesignMediaEntry>> | null | undefined, id: unknown): MediaRef | null {
  if (typeof id !== 'string' || !media || !Object.prototype.hasOwnProperty.call(media, id)) return null;
  const entry = media[id];
  const url = safeImageUrl(entry?.url);
  if (!entry || !url) return null;
  return { url, alt: entry.alt || null, width: entry.width ?? null, height: entry.height ?? null };
}

/** Every channel image id a block names (its own, and its items'). */
export function blockImageIds(block: PageBlock): string[] {
  const b = asChannelBlock(block) as { media_id?: unknown; items?: { media_id?: unknown }[] };
  const ids = [b.media_id, ...(Array.isArray(b.items) ? b.items.map((x) => x?.media_id) : [])];
  return ids.filter((id): id is string => typeof id === 'string' && id !== '');
}
