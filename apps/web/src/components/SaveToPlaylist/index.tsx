'use client';

/**
 * "Save to playlist" control for the watch page and the video cards' menu.
 *
 * Shown to signed-in users. With a channel active it lists that channel's
 * playlists; without one, the user's personal playlists (no channel needed).
 * A checkbox per playlist (checked = video is in it), and a new playlist the
 * video is added to immediately. It opens with the first page of playlists;
 * "Show more playlists" pages on and the search box searches every playlist
 * on the server (hooks/usePlaylistPages.ts).
 */

import { playlistTextTooLong } from '@al-ummah/shared-types';
import { PlaylistNameFields } from '@/components/playlists/PlaylistDetailsFields';
import { pairPayload, playlistName, type LocalizedPair } from '@/lib/playlists/playlist-names';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ListPlus, Lock, Plus, Search, X } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { useAuth } from '@/components/AuthProvider/authContext';
import { useCurrentChannel } from '@/hooks/useMultiAccount';
import { logger } from '@/lib/logger-client';
import {
  addVideoToPlaylist,
  createPlaylist,
  removeVideoFromPlaylist,
  type PlaylistWithVideos,
} from '@/lib/api/playlists';
import { usePlaylistPages } from '@/hooks/usePlaylistPages';
import { normalizePlaylistTitle } from '@/lib/playlists/playlist-utils';
import { menuShift } from './menu-shift';
import { apiErrorMessage } from '@/lib/brand';

interface SaveToPlaylistProps {
  videoId: string;
  /** The channel whose playlists to use. Defaults to the active channel; without one, the user's personal playlists */
  channelId?: string;
  className?: string;
  actionLabel?: string;
  /** Controlled: the dialog is opened from elsewhere (the card menu) and there is no button of its own */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export default function SaveToPlaylist({ videoId, channelId: channelIdProp, className = '', actionLabel, open: openProp, onOpenChange }: SaveToPlaylistProps) {
  const { t, isRTL } = useLanguage();
  const { user } = useAuth();
  const channel = useCurrentChannel();
  const channelId = channelIdProp ?? channel?.id;

  const [openState, setOpenState] = useState(false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : openState;
  const setOpen = useCallback((next: boolean | ((was: boolean) => boolean)) => {
    const value = typeof next === 'function' ? next(open) : next;
    if (!controlled) setOpenState(value);
    onOpenChange?.(value);
  }, [controlled, onOpenChange, open]);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [newNames, setNewNames] = useState<LocalizedPair>({ en: '', ar: '' });
  const [newIsPublic, setNewIsPublic] = useState(true);
  const [creating, setCreating] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // The menu hangs from the button's start edge, which can leave it partly
  // off-screen (e.g. Safari at x = -183 when the button sits near the far edge
  // of a wrapped row). Measure it once open and slide it back into view.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = menuRef.current;
      if (!menu) return;
      menu.style.transform = '';
      const rect = menu.getBoundingClientRect();
      const shift = menuShift(rect.left, rect.right, document.documentElement.clientWidth);
      menu.style.transform = shift ? `translateX(${Math.round(shift)}px)` : '';
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  // Playlists created in this dialog: a list load that started before them (it can take seconds,
  // #909) must not drop them when it lands
  const [createdHere, setCreatedHere] = useState<PlaylistWithVideos[]>([]);
  // The video's membership after a toggle here (the loaded pages predate it)
  const [videosOf, setVideosOf] = useState<Map<string, string[]>>(() => new Map());
  const [search, setSearch] = useState('');
  // Each opening starts afresh and reads the list again (set while rendering, so it is read once)
  const [openings, setOpenings] = useState(open ? 1 : 0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setMessage(null);
      setSearch('');
      setVideosOf(new Map());
      setOpenings((n) => n + 1);
    }
  }

  // The active channel's playlists, or (no channel) the user's personal ones, a page at a time
  const pages = usePlaylistPages(channelId, { enabled: open, query: search, reloadKey: openings });

  useEffect(() => {
    if (pages.failed) logger.warn('[SaveToPlaylist] Playlists not loaded', { channelId });
  }, [pages.failed, channelId]);

  const playlists = useMemo(() => {
    const loadedIds = new Set(pages.items.map((p) => p.id));
    // While searching, the server's matches only; otherwise the new ones first, then every loaded page
    const created = pages.searched ? [] : createdHere.filter((p) => !loadedIds.has(p.id));
    return [...created, ...pages.items].map((p) => {
      const videos = videosOf.get(p.id);
      return videos ? { ...p, videos } : p;
    });
  }, [pages.items, pages.searched, createdHere, videosOf]);
  const loading = pages.loading;

  // The menu grows when the list arrives. Bring all of it on screen then, so "Create and add" is not left
  // below the fold or under the phone's bottom bar (its scroll margins keep it clear of both bars)
  useEffect(() => {
    if (open && !loading) menuRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, loading]);

  // Close on outside click / Escape
  useEffect(() => {
    if (!open) return;
    // The "replace your text?" question of a Translate button opens outside the menu: answering it keeps the menu
    const asking = () => !!document.querySelector('[role="alertdialog"]');
    const onPointer = (e: MouseEvent) => {
      if (asking()) return;
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !asking()) setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    // Captured, so the question is still open when its own Escape is read here
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, setOpen]);

  if (!user) return null;

  const toggle = async (playlist: PlaylistWithVideos) => {
    if (pendingId) return;
    const contains = (playlist.videos || []).includes(videoId);
    const title = playlistName(playlist, isRTL ? 'ar' : 'en');
    setPendingId(playlist.id);
    setMessage(null);

    const result = contains
      ? await removeVideoFromPlaylist(playlist.id, videoId, { channelId: playlist.channelId || channelId || '' })
      : await addVideoToPlaylist(playlist.id, { videoId }, { channelId: playlist.channelId || channelId || '' });

    setPendingId(null);

    if (!result?.success) {
      logger.error('[SaveToPlaylist] Toggle failed', { playlistId: playlist.id, videoId, contains });
      setMessage({ type: 'error', text: t.playlist.saveFailed });
      return;
    }

    setVideosOf((prev) => new Map(prev).set(
      playlist.id,
      contains ? (playlist.videos || []).filter((id) => id !== videoId) : [...(playlist.videos || []), videoId],
    ));
    setMessage({
      type: 'success',
      text: (contains ? t.playlist.removedFrom : t.playlist.addedTo).replace('{title}', title),
    });
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const names = pairPayload({ en: normalizePlaylistTitle(newNames.en) ?? '', ar: normalizePlaylistTitle(newNames.ar) ?? '' });
    const title = names.base;
    if (!title) {
      setMessage({ type: 'error', text: t.playlist.nameRequired });
      return;
    }
    const tooLong = playlistTextTooLong({ titles: Object.values(names.localized) });
    if (tooLong) {
      setMessage({ type: 'error', text: apiErrorMessage(tooLong, 400, isRTL ? 'ar' : 'en') });
      return;
    }

    setCreating(true);
    setMessage(null);
    // No channel header without an active channel: a personal playlist, the user's own
    const created = await createPlaylist({ name: title, titleLocalized: names.localized, isPublic: newIsPublic }, { channelId: channelId || '' });
    const playlist = created?.result?.playlist;

    if (!created?.success || !playlist) {
      setCreating(false);
      logger.error('[SaveToPlaylist] Create failed', { channelId, error: created?.error });
      setMessage({ type: 'error', text: t.playlist.createFailed });
      return;
    }

    const added = await addVideoToPlaylist(playlist.id, { videoId }, { channelId: channelId || '' });
    setCreating(false);
    setNewNames({ en: '', ar: '' });

    const entry: PlaylistWithVideos = {
      ...playlist,
      name: playlist.name || title,
      title: playlist.title || title,
      titleLocalized: playlist.titleLocalized ?? names.localized,
      videos: added?.success ? [videoId] : [],
    };
    setCreatedHere((prev) => [entry, ...prev.filter((p) => p.id !== entry.id)]);
    setVideosOf((prev) => new Map(prev).set(entry.id, entry.videos || []));
    setMessage(added?.success
      ? { type: 'success', text: t.playlist.addedTo.replace('{title}', playlistName(entry, isRTL ? 'ar' : 'en')) }
      : { type: 'error', text: t.playlist.saveFailed });
  };

  return (
    <div ref={containerRef} className={`relative inline-block ${className}`} dir={isRTL ? 'rtl' : 'ltr'}>
      {!controlled && <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="save-to-playlist-button"
        title={actionLabel ?? t.playlist.saveToPlaylist}
        className="inline-flex items-center gap-2 px-4 py-2 border dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors dark:text-white"
      >
        <ListPlus size={20} />
        <span className="wa-label">{actionLabel ?? t.playlist.saveToPlaylist}</span>
      </button>}

      {open && (
        // The space under the menu counts as page, so a menu at the end of a short page still scrolls clear of the bottom bar
        <div className="pointer-events-none absolute start-0 z-50 mt-2 pb-[4.5rem]">
          <div
            ref={menuRef}
            role="dialog"
            data-testid="save-to-playlist-menu"
            aria-label={actionLabel ?? t.playlist.saveToPlaylistTitle}
            data-popover=""
            // No taller than the screen between the header and the phone's bottom bar: the list gives way first, then the menu scrolls
            className={`pointer-events-auto flex max-h-[calc(100dvh-10rem)] w-72 max-w-[calc(100vw-2rem)] scroll-my-[4.5rem] flex-col overflow-y-auto bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl`}
          >
            <div className="flex shrink-0 items-center justify-between px-4 py-3 border-b dark:border-gray-700">
              <h2 className="font-semibold text-gray-900 dark:text-white">{actionLabel ?? t.playlist.saveToPlaylistTitle}</h2>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-800"
                aria-label={t.common.close}
              >
                <X size={16} />
              </button>
            </div>

            {(
              <>
                <div className="shrink-0 px-3 pt-3" role="search">
                  <label className="sr-only" htmlFor={`playlist-search-${videoId}`}>{t.playlist.searchYourPlaylists}</label>
                  <div className="relative">
                    <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--fanous-color-text-muted)]" aria-hidden="true" />
                    <input
                      id={`playlist-search-${videoId}`}
                      type="search"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder={t.playlist.searchYourPlaylists}
                      autoComplete="off"
                      data-testid="save-to-playlist-search"
                      className="f-input f-icon-start w-full py-1.5 text-sm"
                    />
                  </div>
                </div>
                <div className="max-h-64 min-h-28 overflow-y-auto py-2" aria-busy={loading || pages.loadingMore}>
                  {loading && playlists.length === 0 ? (
                    <p className="px-4 py-2 text-sm text-gray-500">{t.common.loading}</p>
                  ) : pages.failed && playlists.length === 0 ? (
                    <p role="alert" className="px-4 py-2 text-sm text-[var(--fanous-color-error-text)]">
                      {t.playlist.loadFailed}{' '}
                      <button type="button" className="underline" onClick={pages.retry}>{t.playlistTools.tryAgain}</button>
                    </p>
                  ) : playlists.length === 0 ? (
                    <p className="px-4 py-2 text-sm text-[var(--fanous-color-text-muted)]">{pages.searched ? t.playlist.noMatchingPlaylists : t.playlist.noPlaylists}</p>
                  ) : (
                    playlists.map((playlist) => {
                      const checked = (playlist.videos || []).includes(videoId);
                      return (
                        <label
                          key={playlist.id}
                          data-playlist-id={playlist.id}
                          className="flex items-center gap-3 px-4 py-2 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800"
                        >
                          <input
                            type="checkbox"
                            className="w-4 h-4"
                            checked={checked}
                            disabled={pendingId !== null}
                            onChange={() => toggle(playlist)}
                          />
                          <span dir="auto" className="own-dir flex-1 min-w-0 truncate text-sm text-gray-900 dark:text-white">
                            {playlistName(playlist, isRTL ? 'ar' : 'en')}
                          </span>
                          {playlist.isPublic === false && (
                            <Lock className="w-3.5 h-3.5 text-gray-400" aria-label={t.playlist.privateLabel} />
                          )}
                        </label>
                      );
                    })
                  )}
                  {!loading && (pages.hasMore || pages.moreFailed) && (
                    <div className="px-4 pt-1">
                      {pages.moreFailed && <p role="alert" className="text-xs text-[var(--fanous-color-error-text)]">{t.playlist.morePlaylistsFailed}</p>}
                      <button
                        type="button"
                        onClick={pages.loadMore}
                        disabled={pages.loadingMore}
                        data-testid="save-to-playlist-more"
                        className="b b-ghost b-sm"
                      >
                        {pages.loadingMore ? t.common.loading : t.playlist.showMorePlaylists}
                      </button>
                    </div>
                  )}
                </div>

                <form onSubmit={handleCreate} className="shrink-0 border-t dark:border-gray-700 p-3 pt-4 space-y-2" data-testid="save-to-playlist-create">
                  <h3 className="text-sm font-semibold text-[var(--fanous-color-text-primary)]">{t.playlist.upload.newPlaylist}</h3>
                  <PlaylistNameFields value={newNames} onChange={setNewNames} idPrefix={`save-to-playlist-${videoId}`} testId="save-to-playlist" disabled={creating} />
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400">
                      <input
                        type="checkbox"
                        checked={!newIsPublic}
                        onChange={(e) => setNewIsPublic(!e.target.checked)}
                      />
                      {t.playlist.privateLabel}
                    </label>
                    <button
                      type="submit"
                      disabled={creating}
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white aun-disabled-primary"
                    >
                      <Plus size={14} />
                      {creating ? t.common.saving : t.playlist.createAndAdd}
                    </button>
                  </div>
                </form>
              </>
            )}

            {message && (
              <p
                role="status"
                className={`shrink-0 px-4 pb-3 text-sm ${message.type === 'success' ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}
              >
                {message.text}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
