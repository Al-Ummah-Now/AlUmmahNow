/**
 * Shorts as cards: the row on Home and the page with all of them (wiki AUN-FEED-RANKING §10.2). Both read
 * GET /api/v1/shorts, the list the player swipes through, so moving on from a card shows the next card.
 */
import type { VideoObject } from '@al-ummah/shared-types';

/** Cards in the row on Home */
export const HOME_SHORTS_LIMIT = 12;
/** Fewer than this is no row */
export const HOME_SHORTS_MIN = 4;
/** One page of all Shorts; the API gives at most 20 */
export const SHORTS_PAGE_LIMIT = 20;

export interface ShortsPage {
  data: VideoObject[];
  /** The next page's `after`; null at the end */
  cursor: string | null;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const size = (value: unknown): number | undefined => (typeof value === 'number' && value > 0 ? value : undefined);
const names = (value: unknown): Record<string, string> | undefined =>
  (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : undefined);

/** The API's answer as the cards read it; null when it is not a list of Shorts */
export function parseShorts(body: unknown): ShortsPage | null {
  const { items, next } = (body ?? {}) as { items?: unknown; next?: unknown };
  if (!Array.isArray(items)) return null;
  const data = (items as Record<string, unknown>[]).flatMap((item) => (text(item?.id) ? [{
    id: text(item.id),
    title: text(item.title),
    titleLocalized: names(item.titleLocalized),
    thumbnailUrl: text(item.poster),
    channelId: text(item.channelId),
    channelName: text(item.channelName),
    channelNameLocalized: names(item.channelNameLocalized),
    views: count(item.views),
    duration: count(item.durationSeconds),
    width: size(item.width),
    height: size(item.height),
    isShort: true,
    isPublic: true,
  } as unknown as VideoObject] : []));
  return { data, cursor: text(next) || null };
}
