'use client';

/**
 * One paged list read through an API cursor (`{ data, cursor }`), for the
 * channel tabs (Videos, Shorts, Live, Playlists). The first page loads on
 * mount and whenever `key` changes; `loadMore` appends the next page until the
 * API returns no cursor. Every tab used to read only the first 20 items
 * (2026-11-10: a channel of 51 Shorts showed 20, one of 369 videos showed 22).
 *
 * A failed page keeps what is already shown and offers a retry; an answer for
 * an older `key` (the user switched channel) is dropped.
 *
 * `initial` is the first page the server already read (server-rendered list, wiki AUN-SEO phase 4):
 * it is shown from the first paint and not fetched again; later pages load as usual.
 *
 * `revision` changes when the list did (a stream started): as many pages as are shown are read again while they
 * stay on the page, and take their place. When that fails the list loads anew: what is gone must not stay.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { logger } from '@/lib/logger-client';
import { mergeFresh } from '@/lib/ssr/merge-fresh';

export interface CursorPage<T> {
  data?: T[] | null;
  cursor?: string | null;
  /** Server-rendered page that had to drop an image only the viewer may see: reloaded after hydration */
  partial?: boolean;
}

export type FetchCursorPage<T> = (cursor: string | undefined) => Promise<CursorPage<T> | null>;

export interface CursorListState<T> {
  items: T[];
  /** Where the next page starts; null at the end */
  cursor: string | null;
  /** The first page is loading */
  loading: boolean;
  /** A later page is loading */
  loadingMore: boolean;
  /** More pages exist */
  hasMore: boolean;
  /** The first page failed (nothing to show) */
  failed: boolean;
  /** A later page failed (items stay; retry with loadMore) */
  moreFailed: boolean;
  loadMore: () => void;
  retry: () => void;
}

export function useCursorList<T extends { id?: string }>(key: string, fetchPage: FetchCursorPage<T>, label: string, initial?: CursorPage<T>, revision = 0): CursorListState<T> {
  const [items, setItems] = useState<T[]>(() => initial?.data ?? []);
  const [cursor, setCursor] = useState<string | null>(() => initial?.cursor || null);
  const [loading, setLoading] = useState(!initial);
  // The key the server's page belongs to: its first load is skipped (a retry or another key fetches)
  const seededKey = useRef<string | null>(initial ? key : null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  // The server's page dropped an image: fetch the first page once, quietly, and take its items in place
  /** Pages read so far */
  const pages = useRef(1);
  const readRevision = useRef(revision);

  const refreshKey = useRef<string | null>(initial?.partial ? key : null);
  useEffect(() => {
    if (refreshKey.current !== key) return;
    refreshKey.current = null;
    const mine = generation.current;
    fetchRef
      .current(undefined)
      .then((page) => {
        if (mine === generation.current) setItems((shown) => mergeFresh(shown, page?.data));
      })
      .catch((error) => logger.warn(`Failed to refresh ${label}`, { key, error }));
  }, [key, label]);

  useEffect(() => {
    if (seededKey.current === key && attempt === 0) return;
    seededKey.current = null;
    const mine = ++generation.current;
    pages.current = 1;
    setItems([]);
    setCursor(null);
    setLoading(true);
    // A page still on its way is for the old list: it does not hold the new one's back
    setLoadingMore(false);
    setFailed(false);
    setMoreFailed(false);
    fetchRef
      .current(undefined)
      .then((page) => {
        if (mine !== generation.current) return;
        setItems(page?.data ?? []);
        setCursor(page?.cursor || null);
      })
      .catch((error) => {
        if (mine !== generation.current) return;
        logger.error(`Failed to load ${label}`, { key, error });
        setFailed(true);
      })
      .finally(() => {
        if (mine === generation.current) setLoading(false);
      });
  }, [key, label, attempt]);

  useEffect(() => {
    if (readRevision.current === revision) return;
    readRevision.current = revision;
    const mine = ++generation.current;
    setLoadingMore(false);
    void (async () => {
      try {
        const fresh = new Map<string | number, T>();
        let next: string | undefined;
        for (let read = 0; read < pages.current; read += 1) {
          const page = await fetchRef.current(next);
          if (mine !== generation.current) return;
          for (const item of page?.data ?? []) fresh.set(item.id ?? fresh.size, item);
          next = page?.cursor || undefined;
          if (!next) break;
        }
        setItems([...fresh.values()]);
        setCursor(next ?? null);
        setLoading(false);
        setFailed(false);
      } catch (error) {
        if (mine !== generation.current) return;
        logger.warn(`Failed to read ${label} again`, { error });
        setAttempt((n) => n + 1);
      }
    })();
  }, [revision, label]);

  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return;
    const mine = generation.current;
    setLoadingMore(true);
    setMoreFailed(false);
    fetchRef
      .current(cursor)
      .then((page) => {
        if (mine !== generation.current) return;
        pages.current += 1;
        // A page can overlap the previous one if the list changed meanwhile
        setItems((prev) => {
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...(page?.data ?? []).filter((item) => !item.id || !seen.has(item.id))];
        });
        setCursor(page?.cursor || null);
      })
      .catch((error) => {
        if (mine !== generation.current) return;
        logger.warn(`Failed to load more ${label}`, { key, error });
        setMoreFailed(true);
      })
      .finally(() => {
        if (mine === generation.current) setLoadingMore(false);
      });
  }, [cursor, loadingMore, key, label]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return { items, cursor, loading, loadingMore, hasMore: !!cursor, failed, moreFailed, loadMore, retry };
}
