'use client';

/**
 * State and data for the search page (Story 29.8): URL-driven query/filters,
 * index-backed results with cursor paging, and private on-device history.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import type { SearchResultItem, SearchTranscriptMatch } from '@al-ummah/shared-types';
import { searchContent } from '@/lib/api/search';
import {
  SearchHistoryEntry,
  addSearchHistory,
  clearSearchHistory,
  getSearchHistory,
  removeSearchHistoryEntry,
  subscribeSearchHistory,
} from '@/lib/search/history';
import {
  SearchFilterKey,
  SearchUrlState,
  canSearch,
  normalizeState,
  parseSearchParams,
  toSearchParams,
  toSearchQuery,
  withoutFilter,
} from '@/lib/search/url-state';
import { useViewerCategories } from '@/hooks/useVideoCategories';
import { addressParams, writeAddress } from '@/lib/url/address-filters';
import { logger } from '@/lib/logger-client';

/** The search as it is now: a change right after another starts from both */
const newest = () => parseSearchParams(addressParams());

export type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

const PAGE_SIZE = 20;

export function useSearchPage() {
  const params = useSearchParams();
  const pathname = usePathname();
  const paramsKey = params?.toString() ?? '';
  const address = useMemo(() => parseSearchParams(new URLSearchParams(paramsKey)), [paramsKey]);
  // While the admin hides the categories, an old link's category is left out: the search runs without it. Until the
  // first answer says so (FIRST_ANSWER_WAIT_MS at most), a search with a category waits, so its results are not replaced under the viewer
  const { hidden, pending } = useViewerCategories();
  const waiting = !!address.category && pending;
  const state = useMemo(() => (hidden && address.category ? { ...address, category: undefined } : address), [address, hidden]);

  const [draft, setDraft] = useState(state.q);
  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [relaxed, setRelaxed] = useState(false);
  // Videos whose captions say it (AUN-CAPTIONS §5.10): first page only
  const [transcripts, setTranscripts] = useState<SearchTranscriptMatch[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [history, setHistory] = useState<SearchHistoryEntry[]>([]);
  const requestId = useRef(0);
  // A new address was pushed and has not arrived yet
  const leaving = useRef(false);

  useEffect(() => setDraft(state.q), [state.q]);

  useEffect(() => {
    let active = true;
    getSearchHistory().then(entries => {
      if (active) setHistory(entries);
    });
    const unsubscribe = subscribeSearchHistory(setHistory);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const runSearch = useCallback(async (current: SearchUrlState) => {
    const id = ++requestId.current;
    setStatus('loading');
    setRelaxed(false);
    const response = await searchContent(toSearchQuery(current, null, PAGE_SIZE));
    if (id !== requestId.current) return;
    if (!response.ok) {
      logger.warn('[SearchPage] Search failed', { status: response.status });
      setResults([]);
      setTranscripts([]);
      setNextCursor(null);
      setStatus('error');
      return;
    }
    setResults(response.data.results);
    setTranscripts(response.data.transcripts ?? []);
    setNextCursor(response.data.nextCursor);
    setRelaxed(response.data.relaxed);
    setStatus('done');
    logger.debug('[SearchPage] Results shown', { count: response.data.results.length, type: response.data.type });
  }, []);

  useEffect(() => {
    leaving.current = false;
    if (waiting) {
      setStatus('loading');
    } else if (canSearch(state)) {
      runSearch(state);
    } else {
      requestId.current++;
      setResults([]);
      setTranscripts([]);
      setNextCursor(null);
      setStatus('idle');
    }
  }, [state, waiting, runSearch]);

  const navigate = useCallback((to: SearchUrlState) => {
    const next = hidden ? { ...to, category: undefined } : to;
    const query = toSearchParams(normalizeState(next)).toString();
    if (query !== toSearchParams(address).toString()) {
      leaving.current = true;
      requestId.current++;
      setStatus(canSearch(next) ? 'loading' : 'idle');
    } else if (leaving.current) {
      // Back to this address before the other one arrived: it never changes, so search again here
      leaving.current = false;
      if (canSearch(state)) runSearch(state);
      else setStatus('idle');
    }
    writeAddress(pathname, query, 'push');
  }, [address, hidden, pathname, runSearch, state]);

  const submit = useCallback((query?: string) => {
    const q = (query ?? draft).trim();
    setDraft(q);
    if (q) addSearchHistory(q).catch(error => logger.warn('[SearchPage] Could not save history', { error }));
    if (q === state.q && canSearch(state)) {
      runSearch(state);
      return;
    }
    navigate({ ...newest(), q });
  }, [draft, navigate, runSearch, state]);

  const update = useCallback((patch: Partial<SearchUrlState>) => navigate({ ...newest(), ...patch }), [navigate]);
  const removeFilter = useCallback((key: SearchFilterKey) => navigate(withoutFilter(newest(), key)), [navigate]);
  const clearFilters = useCallback(() => navigate({ q: newest().q, verified: false, sort: 'relevance' }), [navigate]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    const id = requestId.current;
    setLoadingMore(true);
    const response = await searchContent(toSearchQuery(state, nextCursor, PAGE_SIZE));
    setLoadingMore(false);
    if (id !== requestId.current) return;
    if (!response.ok) {
      logger.warn('[SearchPage] Load more failed', { status: response.status });
      return;
    }
    setResults(prev => {
      const seen = new Set(prev.map(r => `${r.type}:${r.id}`));
      return [...prev, ...response.data.results.filter(r => !seen.has(`${r.type}:${r.id}`))];
    });
    setNextCursor(response.data.nextCursor);
  }, [loadingMore, nextCursor, state]);

  const channelName = useMemo(() => {
    if (!state.channelId) return undefined;
    for (const item of results) {
      if (item.type === 'channel' && item.id === state.channelId) return item.channel.name;
      if (item.type !== 'channel' && item.channel?.id === state.channelId && item.channel.name) return item.channel.name;
    }
    return undefined;
  }, [results, state.channelId]);

  return {
    state,
    draft,
    setDraft,
    results,
    transcripts,
    status,
    relaxed,
    hasMore: !!nextCursor,
    loadingMore,
    channelName,
    history,
    submit,
    update,
    removeFilter,
    clearFilters,
    loadMore,
    retry: () => runSearch(state),
    removeHistoryEntry: (query: string) => removeSearchHistoryEntry(query),
    clearHistory: () => clearSearchHistory(),
  };
}

export type SearchPageModel = ReturnType<typeof useSearchPage>;
