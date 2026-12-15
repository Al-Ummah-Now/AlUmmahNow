import { activeVideoFilterCount, activeVideoFilters, clearAllVideoFilters, clearVideoFilter, filterToggle, filterValue, FILTER_CLASS, VIDEO_FILTER_KEYS, videoFilterSet } from '../filter-state';
import { parseVideosQuery, videosQueryString } from '../videos';

const query = (search: string) => parseVideosQuery(new URLSearchParams(search));

describe('Studio filter state', () => {
  it('a toggle carries the shared class and aria-pressed, pressed or not', () => {
    expect(filterToggle(true)).toEqual({ 'aria-pressed': true, className: FILTER_CLASS });
    expect(filterToggle(false, 'min-h-11')).toEqual({ 'aria-pressed': false, className: `${FILTER_CLASS} min-h-11` });
  });

  it('a value filter is data-active only while set (no attribute at all when not)', () => {
    expect(filterValue(true, 'x')).toEqual({ 'data-active': 'true', className: `${FILTER_CLASS} x` });
    expect(filterValue(false)['data-active']).toBeUndefined();
    expect(filterValue(false).className).toBe(FILTER_CLASS);
  });

  it('a filter is set when it differs from its default', () => {
    const none = query('');
    for (const key of VIDEO_FILTER_KEYS) expect(videoFilterSet(none, key)).toBe(false);
    const set = query('visibility=public&type=shorts&duration=long&uploaded=30d&category=quran&language=ar&duplicates=true&hasTitleSuggestion=true');
    for (const key of VIDEO_FILTER_KEYS) expect(videoFilterSet(set, key)).toBe(true);
  });

  it('lists the set filters in bar order; search, status and sort are not filters', () => {
    expect(activeVideoFilters(query('q=patience&status=failed&sort=views'))).toEqual([]);
    expect(activeVideoFilters(query('language=ar&uploaded=7d&visibility=private'))).toEqual(['visibility', 'uploaded', 'language']);
  });

  it('counts what is set for the phone Filters button', () => {
    expect(activeVideoFilterCount(query(''))).toBe(0);
    expect(activeVideoFilterCount(query('status=processing&visibility=public&type=videos'))).toBe(2);
    expect(activeVideoFilterCount(query('visibility=private&sort=title&hasTitleSuggestion=true'))).toBe(2);
    // An unknown value falls back to the default, so it is not counted
    expect(activeVideoFilterCount(query('visibility=nonsense&uploaded=forever'))).toBe(0);
  });

  it('a chip × removes only its own filter from the URL', () => {
    const q = query('status=drafts&visibility=public&uploaded=90d&hasTitleSuggestion=true&sort=oldest');
    expect(videosQueryString({ ...q, ...clearVideoFilter('uploaded') })).toBe('status=drafts&sort=oldest&visibility=public&hasTitleSuggestion=true');
    expect(videosQueryString({ ...q, ...clearVideoFilter('hasTitleSuggestion') })).toBe('status=drafts&sort=oldest&visibility=public&uploaded=90d');
    expect(videosQueryString({ ...query('duplicates=true&type=shorts'), ...clearVideoFilter('duplicates') })).toBe('type=shorts');
  });

  it('Clear all clears every chip, the status back to All, and keeps the sort', () => {
    const q = query('status=needs_attention&q=x&visibility=public&type=shorts&duration=short&uploaded=7d&category=c&language=en&hasTitleSuggestion=true&sort=views');
    expect(videosQueryString({ ...q, ...clearAllVideoFilters() })).toBe('sort=views');
  });
});
