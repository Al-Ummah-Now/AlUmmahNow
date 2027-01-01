'use client';

/**
 * Pick videos of a channel, Shorts included: search, a format filter
 * (all / videos / Shorts), multi-select with "select all on this page", and
 * pages over every video through the API cursor. The selection keeps the
 * order the videos were chosen in (the order they are added to a playlist).
 *
 * Shared by the playlist editor, the create form and "Add to playlist"; the
 * upload flows can use it too.
 */

import { fillTemplate } from '@al-ummah/shared-types';
import { Autocomplete, Highlight, type AutocompleteOption } from '@/components/ui/Autocomplete';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Search, X, Film, Check } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { useFeatures } from '@/hooks/useFeatures';
import { SuggestedVideosRow, useSuggestedVideos } from './suggest/SuggestedVideosRow';
import { suggestTitle } from './suggest/SuggestedPlaylists';
import { listVideos } from '@/lib/api/videos';
import { reportError } from '@/lib/errors/reporter';
import { formatAbsoluteDateTime } from '@/lib/format/videoMeta';
import type { VideoObject } from '@/interfaces';
import '@/theme/playlist-tools.css';
import { counted, fill, formatDuration, formatPosition, localTitle } from './text';
import { FAINT, MUTED, NOTICE, TEXT } from './styles';

import { joinMeta } from '@/lib/i18n/meta-separator';
export type PickerFormat = 'all' | 'video' | 'short';

/** What the picker remembers of a chosen video (for the ordered selection tray). */
export interface PickedVideo {
  id: string;
  title: string;
  titleLocalized?: Record<string, string>;
  thumbnailUrl?: string;
  isShort?: boolean;
}

interface Props {
  channelId: string;
  /** Chosen videos, in the order they were chosen. */
  selected: PickedVideo[];
  onChange: (next: PickedVideo[]) => void;
  /** Videos already in the playlist: shown, but not selectable. */
  excludeIds?: ReadonlySet<string>;
  pageSize?: number;
  /** Prefix for element ids. */
  idPrefix?: string;
  /** The caller shows the selection itself (the create form's reorderable list) */
  hideTray?: boolean;
  /** Show the Suggested row (wiki AUN-PLAYLIST-SUGGEST): seeded by this playlist and the videos ticked so far. */
  suggestions?: { playlistId?: string };
}

/** Fetches per page at most, while a title search keeps coming back short. */
const MAX_FILL_FETCHES = 8;
const SEARCH_DELAY_MS = 300;

const NO_IDS: ReadonlySet<string> = new Set();
const FIRST_PAGE: readonly (string | null)[] = [null];

/** A title as the eye compares it: separators, spaces and case left out. */
const sameLook = (title: string) => title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** `of`: the search and filter it was loaded for; its cursor is good for no other. */
type Page = { videos: VideoObject[]; next: string | null; of: string };

/** The first page of one search: the box and the list both wait for this one. */
type Search = { of: string; page: Promise<Omit<Page, 'of'>>; failed: boolean };

export function toPicked(video: Pick<VideoObject, 'id' | 'title' | 'titleLocalized' | 'thumbnailUrl'> & { isShort?: boolean }): PickedVideo {
  return {
    id: video.id,
    title: video.title,
    ...(video.titleLocalized ? { titleLocalized: video.titleLocalized } : {}),
    ...(video.thumbnailUrl ? { thumbnailUrl: video.thumbnailUrl } : {}),
    ...(video.isShort ? { isShort: true } : {}),
  };
}

export default function VideoPicker({ channelId, selected, onChange, excludeIds, pageSize = 24, idPrefix = 'picker', hideTray, suggestions }: Props) {
  const { t, lang, isRTL } = useLanguage();
  const { features } = useFeatures(channelId);
  const p = t.playlistTools;
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [format, setFormat] = useState<PickerFormat>('all');
  const listingOf = useCallback((q: string) => JSON.stringify([channelId, format, q]), [channelId, format]);
  const listing = listingOf(debounced);
  // cursors[i] is the cursor that loads page i (page 0: none). A new search or filter starts at page 1
  const [place, setPlace] = useState({ of: listing, cursors: FIRST_PAGE, index: 0 });
  const { cursors, index: pageIndex } = place.of === listing ? place : { cursors: FIRST_PAGE, index: 0 };
  const cursor = cursors[pageIndex] ?? null;
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  /** The listing that could not be read */
  const [failed, setFailed] = useState<string | null>(null);
  /** Counts the times someone asked to try again */
  const [attempt, setAttempt] = useState(0);
  const request = useRef(0);
  /** What is listed is not (yet) the answer to what is typed and filtered for */
  const waiting = query.trim() !== debounced || (failed !== listing && page?.of !== listing);
  /** A page is being read (known before the next render): nothing is added to the old one */
  const reading = useRef(false);
  // A tick in the list must not move the list: the Suggested row waits until the creator is done there
  const [inList, setInList] = useState(false);
  const suggested = useSuggestedVideos({
    enabled: Boolean(suggestions && features.playlistSuggestions), channelId, playlistId: suggestions?.playlistId, selected, hold: inList,
  });
  // A video the Suggested row shows is not listed a second time, except in what someone searched or filtered for
  const everything = !debounced && format === 'all';
  const hidden = useMemo(() => (everything && suggested.length ? new Set(suggested.map((i) => i.video.id)) : NO_IDS), [everything, suggested]);
  const hiddenNow = useRef(hidden);
  hiddenNow.current = hidden;

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => setInList(false), [debounced, format, channelId]);

  /**
   * One page from `cursor` on. The API may answer short with a cursor, and suggested videos are not listed again:
   * it is followed until the page is full or the list ends, or `stillWanted` says no.
   */
  const read = useCallback(async (q: string, cursor: string | null, shown: VideoObject[], stillWanted: () => boolean): Promise<Omit<Page, 'of'>> => {
    const videos = new Map(shown.map((v) => [v.id, v]));
    const listed = () => (q ? videos.size : [...videos.keys()].filter((v) => !hiddenNow.current.has(v)).length);
    let next = cursor;
    for (let fetches = 0; fetches < MAX_FILL_FETCHES; fetches++) {
      const result = await listVideos({
        channelId,
        limit: Math.max(1, pageSize - listed()),
        ...(next ? { cursor: next } : {}),
        ...(format !== 'all' ? { format } : {}),
        ...(q ? { q } : {}),
      }, { channelId });
      if (!result) throw new Error('listVideos returned no answer');
      // Uploads meanwhile shift the cursor: a video read again is still one row
      for (const video of result.data || []) videos.set(video.id, video);
      next = (result as { cursor?: string }).cursor || null;
      if (!next || listed() >= pageSize || !stillWanted()) break;
    }
    return { videos: [...videos.values()], next };
  }, [channelId, format, pageSize]);

  /** The first page of a search, read once for the box and the list. Another search ends the one before it. */
  const current = useRef<Search | null>(null);
  const search = useCallback((q: string) => {
    const of = listingOf(q);
    if (current.current?.of === of) return current.current.page;
    const started: Search = { of, failed: false, page: read(q, null, [], () => current.current === started) };
    started.page.catch(() => { started.failed = true; });
    current.current = started;
    return started.page;
  }, [listingOf, read]);

  // Cleared: nobody waits for the search any more
  useEffect(() => { if (!debounced) current.current = null; }, [debounced]);

  const tryAgain = useCallback(() => {
    current.current = null;
    setAttempt((n) => n + 1);
  }, []);

  /** Loads the page at `cursor`; with `shown`, adds to the videos already on it instead. */
  const load = useCallback(async (cursor: string | null, shown: VideoObject[] = []) => {
    const id = ++request.current;
    const adding = shown.length > 0;
    if (!adding) { reading.current = true; setLoading(true); }
    setFailed(null);
    try {
      const result = await (debounced && !cursor ? search(debounced) : read(debounced, cursor, shown, () => id === request.current));
      if (id !== request.current) return;
      setPage({ ...result, of: listing });
    } catch (error) {
      if (id !== request.current) return;
      reportError(error, { shown: !adding, extra: { step: 'playlist-picker-load', channelId, format, searching: Boolean(debounced) } });
      // The videos it was adding to are still there
      if (shown.some((v) => !hiddenNow.current.has(v.id))) return;
      setFailed(listing);
      setPage(null);
    } finally {
      if (id === request.current && !adding) { reading.current = false; setLoading(false); }
    }
  }, [channelId, format, debounced, listing, read, search]);

  useEffect(() => {
    void load(cursor);
  }, [load, cursor, attempt]);

  // The videos the Suggested row took out of the page are made up for at its end, so nothing above moves
  const videos = useMemo(() => (page?.videos ?? []).filter((v) => !hidden.has(v.id)), [page, hidden]);
  const short = !loading && !!page?.next && page.of === listing && hidden.size > 0 && videos.length < pageSize;
  useEffect(() => {
    if (short && page && !reading.current) void load(page.next, page.videos);
  }, [short, page, load]);

  // Two uploads of one title, here or in the Suggested row, show when each was uploaded
  const looks = useMemo(() => {
    const count = new Map<string, number>();
    const titles = new Map([...suggested.map((i) => [i.video.id, suggestTitle(i.video, lang === 'ar' ? 'ar' : 'en')] as const), ...(page?.videos ?? []).map((v) => [v.id, localTitle(v, lang)] as const)]);
    for (const title of titles.values()) count.set(sameLook(title), (count.get(sameLook(title)) ?? 0) + 1);
    return count;
  }, [page, suggested, lang]);

  const selectedIds = useMemo(() => new Set(selected.map((v) => v.id)), [selected]);
  const selectable = videos.filter((v) => !excludeIds?.has(v.id));
  const allOnPage = selectable.length > 0 && selectable.every((v) => selectedIds.has(v.id));

  const toggle = (video: VideoObject) => {
    if (excludeIds?.has(video.id)) return;
    setInList(suggested.length > 0);
    onChange(selectedIds.has(video.id) ? selected.filter((v) => v.id !== video.id) : [...selected, toPicked(video)]);
  };

  /** Searches that stopped with videos left to look through, and nothing found */
  const [unfinished, setUnfinished] = useState(NO_IDS);
  const suggest = useCallback(async (q: string, signal: AbortSignal): Promise<AutocompleteOption[]> => {
    // Asked again after it failed: for the list as well
    if (current.current?.of === listingOf(q) && current.current.failed) tryAgain();
    const { videos, next } = await search(q);
    if (signal.aborted) return [];
    const more = !!next && !videos.length;
    setUnfinished((prev) => (prev.has(listingOf(q)) === more ? prev : new Set(more ? [...prev, listingOf(q)] : [...prev].filter((of) => of !== listingOf(q)))));
    return videos.map((video) => ({
      id: video.id,
      label: localTitle(video, lang),
      keywords: [video.title, ...Object.values(video.titleLocalized ?? {})],
      subtitle: joinMeta(lang, [video.isShort ? p.shortBadge : null, formatDuration(video.duration, lang) || null], '·') || undefined,
      thumbnailUrl: video.thumbnailUrl,
      thumbnailShape: 'wide' as const,
      value: video,
    }));
  }, [listingOf, search, tryAgain, lang, p.shortBadge]);

  const toggleAllOnPage = () => {
    setInList(suggested.length > 0);
    if (allOnPage) {
      const drop = new Set(selectable.map((v) => v.id));
      onChange(selected.filter((v) => !drop.has(v.id)));
    } else {
      onChange([...selected, ...selectable.filter((v) => !selectedIds.has(v.id)).map(toPicked)]);
    }
  };

  const goTo = (index: number, to = cursors) => {
    setInList(false);
    setPlace({ of: listing, cursors: to, index });
  };
  const goNext = () => {
    if (page?.next) goTo(pageIndex + 1, [...cursors.slice(0, pageIndex + 1), page.next]);
  };

  const Prev = isRTL ? ChevronRight : ChevronLeft;
  const Next = isRTL ? ChevronLeft : ChevronRight;
  const formats: { key: PickerFormat; label: string }[] = [
    { key: 'all', label: p.formatAll },
    { key: 'video', label: p.formatVideos },
    { key: 'short', label: p.formatShorts },
  ];

  return (
    <div className="pl-picker @container space-y-3" data-testid="video-picker">
      <p className={`text-sm ${MUTED}`}>{p.pickerHelp}</p>

      <SuggestedVideosRow items={suggested} selected={selected} onChange={(next) => { setInList(false); onChange(next); }} idPrefix={idPrefix} />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        {/* The standard live autocomplete: suggestions as you type (tick one to select it), and the
            grid below filters to the same text */}
        <Autocomplete
          className="flex-1"
          value={query}
          onValueChange={setQuery}
          load={suggest}
          loadKey={`${channelId}:${format}:${attempt}`}
          showLoading
          errorText={() => p.loadVideosFailed}
          noMatchesText={unfinished.has(listingOf(query.trim())) ? p.noMatchesYet : undefined}
          minChars={1}
          maxOptions={8}
          keepOpenOnSelect
          onSelect={(option) => toggle(option.value as VideoObject)}
          onSubmit={() => undefined}
          decorate={(option) => {
            const excluded = excludeIds?.has(option.id) ?? false;
            return { selected: selectedIds.has(option.id) || excluded, disabled: excluded };
          }}
          label={p.searchLabel}
          inputId={`${idPrefix}-search`}
          inputProps={{ type: 'search', placeholder: p.searchLabel }}
          inputClassName="f-input f-icon-start w-full py-2 text-sm"
          testId="picker-search"
          popupTestId="picker-suggestions"
          optionTestId={() => 'picker-suggestion'}
        >
          <Search className={`pointer-events-none absolute start-3 top-[22px] h-4 w-4 -translate-y-1/2 ${FAINT}`} aria-hidden="true" />
        </Autocomplete>
        <div role="group" aria-label={p.formatLabel} className="flex flex-wrap gap-2">
          {formats.map((f) => (
            <button
              key={f.key}
              type="button"
              className="chip"
              aria-pressed={format === f.key}
              onClick={() => setFormat(f.key)}
              data-testid={`picker-format-${f.key}`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className={`relative inline-flex cursor-pointer items-center gap-2 text-sm font-medium ${TEXT} ${selectable.length === 0 ? 'opacity-50' : ''}`}>
          <input
            type="checkbox"
            className="peer pl-hit"
            checked={allOnPage}
            disabled={selectable.length === 0 || loading || waiting}
            onChange={toggleAllOnPage}
            data-testid="picker-select-page"
          />
          <span className="ck pl-ck" data-on={allOnPage || undefined} aria-hidden="true">{allOnPage && <Check />}</span>
          {p.selectAllOnPage}
        </label>
        {/* The grid's match count is announced (the autocomplete announces its own suggestions) */}
        <span className="sr-only" role="status" aria-live="polite" data-testid="picker-match-count">
          {!debounced || loading || waiting || !page ? '' : page.next && !page.videos.length ? p.noMatchesYet : (selectable.length === 1 ? t.search.foundOneResult : fillTemplate(lang, t.search.foundResults, { count: selectable.length }))}
        </span>
        <span className={`text-sm ${MUTED}`} aria-live="polite" data-testid="picker-selected-count">
          {counted(selected.length, p.selectedOne, p.selectedOther, {}, lang)}
        </span>
      </div>

      {failed === listing && !waiting ? (
        <div role="alert" className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-md)] px-4 py-3 text-sm ${NOTICE.error}`}>
          <span>{p.loadVideosFailed}</span>
          <button type="button" className="b b-secondary b-sm" onClick={tryAgain}>{p.tryAgain}</button>
        </div>
      ) : waiting || (short && videos.length === 0) ? (
        <ul className="grid gap-2 @2xl:grid-cols-2" aria-busy="true" aria-label={p.loadingVideos} data-testid="picker-loading">
          {Array.from({ length: 6 }, (_, i) => (
            <li key={i} className="flex items-center gap-3 p-2"><span className="sk h-12 w-20 flex-none" /><span className="sk h-4 flex-1" /></li>
          ))}
        </ul>
      ) : page && page.videos.length === 0 ? (
        <div className="empty" data-testid="picker-none">
          <Film className="h-10 w-10" aria-hidden="true" />
          <p>{page.next ? p.noMatchesYet : debounced || format !== 'all' ? p.noMatches : p.noChannelVideos}</p>
        </div>
      ) : (
        <ul
          className={`grid gap-1 @2xl:grid-cols-2 ${loading ? 'opacity-60' : ''}`}
          aria-busy={loading}
          onMouseLeave={() => setInList(false)}
          onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setInList(false); }}
          data-testid="picker-list"
        >
          {videos.map((video) => {
            const title = localTitle(video, lang);
            const inPlaylist = excludeIds?.has(video.id) ?? false;
            const checked = selectedIds.has(video.id);
            const position = checked ? selected.findIndex((v) => v.id === video.id) + 1 : 0;
            const duration = formatDuration(video.duration, lang);
            const uploaded = (looks.get(sameLook(title)) ?? 0) > 1 ? formatAbsoluteDateTime(video.dateCreated, lang) : '';
            return (
              <li key={video.id}>
                <label
                  className={`pl-row relative flex items-center gap-3 p-2 ${inPlaylist ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
                  data-selected={checked || undefined}
                  data-testid="picker-video"
                  data-video-id={video.id}
                >
                  <input
                    type="checkbox"
                    className="peer pl-hit"
                    checked={checked || inPlaylist}
                    disabled={inPlaylist}
                    onChange={() => toggle(video)}
                    aria-label={fill(p.selectVideo, { title }, lang)}
                  />
                  <span className="ck pl-ck flex-none" data-on={checked || inPlaylist || undefined} aria-hidden="true">
                    {position > 0 ? <span className="pl-ck-num">{formatPosition(position, lang)}</span> : inPlaylist ? <Check /> : null}
                  </span>
                  <span className={`pl-thumb flex-none ${video.isShort ? 'pl-thumb-short' : ''}`}>
                    {video.thumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={video.thumbnailUrl} alt="" loading="lazy" />
                    ) : (
                      <Film className="h-5 w-5" aria-hidden="true" />
                    )}
                    {duration && <span className="pl-dur">{duration}</span>}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`own-dir line-clamp-2 text-sm font-medium ${TEXT}`} dir="auto" data-testid="picker-video-title"><Highlight text={title} query={debounced} /></span>
                    {uploaded && <span className={`block text-xs ${MUTED}`} data-testid="picker-video-uploaded">{uploaded}</span>}
                    <span className="mt-1 flex flex-wrap gap-1">
                      {video.isShort && <span className="bdg bdg-ok">{p.shortBadge}</span>}
                      {video.isPublic === false && <span className="bdg pl-bdg-muted">{t.playlist.privateLabel}</span>}
                      {video.uploadStatus && video.uploadStatus !== 'ready' && <span className="bdg pl-bdg-muted">{p.processingBadge}</span>}
                      {inPlaylist && <span className="bdg pl-bdg-muted">{p.inPlaylist}</span>}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      <nav className="flex flex-wrap items-center justify-between gap-2" aria-label={p.pagerLabel}>
        <button type="button" className="b b-secondary b-sm" onClick={() => goTo(Math.max(0, pageIndex - 1))} disabled={pageIndex === 0 || loading || waiting} data-testid="picker-prev">
          <Prev aria-hidden="true" />
          {p.previousPage}
        </button>
        <span className={`text-sm ${MUTED}`} aria-live="polite" data-testid="picker-page">{fill(p.pageLabel, { page: pageIndex + 1 }, lang)}</span>
        <button type="button" className="b b-secondary b-sm" onClick={goNext} disabled={!page?.next || loading || waiting} data-testid="picker-next">
          {p.nextPage}
          <Next aria-hidden="true" />
        </button>
      </nav>

      {selected.length > 0 && !hideTray && (
        <div className="pl-tray rounded-[var(--r-md)] p-3" data-testid="picker-tray">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h4 className={`text-sm font-semibold ${TEXT}`}>{p.selectedHeading}</h4>
            <button type="button" className="b b-ghost b-sm" onClick={() => onChange([])}>{p.clearSelection}</button>
          </div>
          <ol className="flex flex-wrap gap-2">
            {selected.map((video, i) => {
              const title = localTitle(video, lang);
              return (
                <li key={video.id} className="pl-pill inline-flex max-w-full items-center gap-1.5 ps-2.5" data-testid="picker-tray-item">
                  <span className={`text-xs font-semibold ${MUTED}`}>{formatPosition(i + 1, lang)}</span>
                  <span dir="auto" className={`own-dir max-w-[14rem] truncate text-sm ${TEXT}`}>{title}</span>
                  <button type="button" className="pl-pill-x" onClick={() => onChange(selected.filter((v) => v.id !== video.id))} aria-label={fill(p.unselect, { title }, lang)}>
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </div>
  );
}
