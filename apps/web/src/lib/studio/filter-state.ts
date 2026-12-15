/**
 * The selected state of Studio list filters, one system for every list (Videos, Comments, Live,
 * Shorts suggestions). The look lives in theme/system.css (.aun-filter) with theme tokens only:
 * - a choice among options (status tabs, toggles, chips) is a button with aria-pressed; pressed is filled;
 * - a filter holding a value (a select off its "Any" value, the phone Filters button while any are set)
 *   carries data-active="true": a 2px primary edge and semibold text on its own surface.
 */

import { cn } from '@/lib/utils';
import type { VideosQuery } from './videos';

export const FILTER_CLASS = 'aun-filter';

/** A toggle or one choice of a group: aria-pressed is both what assistive tech reads and what CSS styles. */
export function filterToggle(pressed: boolean, className?: string) {
  return { 'aria-pressed': pressed, className: cn(FILTER_CLASS, className) } as const;
}

/** A select (or a disclosure button) that is set: data-active only while it holds a value. */
export function filterValue(active: boolean, className?: string) {
  return { 'data-active': active ? ('true' as const) : undefined, className: cn(FILTER_CLASS, className) };
}

/**
 * The Videos tab's filters (one bar, owner 2026-12-15). A filter equal to its default is not set.
 * Sort is not a filter: it orders whatever the filters leave, so it is not counted or cleared.
 */
export const VIDEO_FILTER_DEFAULTS = { visibility: 'all', type: 'all', duration: 'all', uploaded: 'all', category: '', language: '' } as const;

type VideoSelectKey = keyof typeof VIDEO_FILTER_DEFAULTS;
/** Every filter the bar can add, in the order its menu and chips show them. */
export type VideoFilterKey = VideoSelectKey | VideoFlagKey;
/** Yes-or-nothing filters: set is 'true' in the URL */
export type VideoFlagKey = 'duplicates' | 'hasTitleSuggestion';
export const VIDEO_FLAG_KEYS: readonly VideoFlagKey[] = ['duplicates', 'hasTitleSuggestion'];
export const VIDEO_FILTER_KEYS: readonly VideoFilterKey[] = ['visibility', 'type', 'duration', 'uploaded', 'category', 'language', 'duplicates', 'hasTitleSuggestion'];
export const isVideoFlag = (key: VideoFilterKey): key is VideoFlagKey => (VIDEO_FLAG_KEYS as readonly string[]).includes(key);

type FilterQuery = Pick<VideosQuery, VideoSelectKey | VideoFlagKey>;

/** Whether one filter holds a value other than its default. */
export function videoFilterSet(query: FilterQuery, key: VideoFilterKey): boolean {
  if (isVideoFlag(key)) return query[key] === 'true';
  return query[key] !== VIDEO_FILTER_DEFAULTS[key];
}

/** The filters that are set, in bar order: one removable chip each. Search and status are not chips. */
export function activeVideoFilters(query: FilterQuery): VideoFilterKey[] {
  return VIDEO_FILTER_KEYS.filter((key) => videoFilterSet(query, key));
}

/** How many filters are set: the phone "Filters (n)" button and the sheet show it. */
export function activeVideoFilterCount(query: FilterQuery): number {
  return activeVideoFilters(query).length;
}

/** The URL change that removes one filter (its chip's ×). */
export function clearVideoFilter(key: VideoFilterKey): Partial<VideosQuery> {
  if (isVideoFlag(key)) return { [key]: undefined } as Partial<VideosQuery>;
  return { [key]: VIDEO_FILTER_DEFAULTS[key] } as Partial<VideosQuery>;
}

/**
 * Clear all: every chip (the status back to All, each filter) and the search; never the sort,
 * which is not a filter.
 */
export function clearAllVideoFilters(): Partial<VideosQuery> {
  return { ...VIDEO_FILTER_DEFAULTS, status: 'all', duplicates: undefined, hasTitleSuggestion: undefined, q: '' };
}
