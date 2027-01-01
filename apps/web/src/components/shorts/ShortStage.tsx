'use client';

/**
 * The full-screen player of Shorts (wiki AUN-FEED-RANKING §10.4, SH17-SH27). On a phone it fills the space above the
 * tab bar, with Back and Search at the top; on larger screens the video stands in the middle with its buttons beside it
 * and the page's header and menu stay. The parts (player, like, share, comments) are the watch page's own.
 * Layout: theme/short-stage.css.
 */
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { FocusScope } from '@radix-ui/react-focus-scope';
import type { Player } from 'video.js';
import { useRouter } from 'next/navigation';
import { ArrowDown, ArrowLeft, ArrowUp, Ban, Captions, Edit, Flag, ListPlus, MoreHorizontal, Search, SlidersHorizontal, VideoOff } from 'lucide-react';
import SaveToPlaylist from '@/components/SaveToPlaylist';
import SaveToPlaylistRTL from '@/components/SaveToPlaylist/rtl';
import { COMMENTS_ID, MAIN_CONTENT_ID, VIDEO_PLAYER_ID } from '@/components/SkipLinks/SkipLinksBase';
import { MenuButton, type MenuButtonItem } from '@/components/common/MenuButton';
import { openHeaderSearch } from '@/components/Header/HeaderSearch';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';
import { OpenInAppBar } from '@/components/open-in-app/OpenInAppBar';
import { useLanguage } from '@/hooks/useLanguage';
import { openedFromBar, subscribeOpenedFromBar } from '@/lib/shorts/from-bar';
import { leavePlayer, notePagesBehind } from '@/lib/shorts/leave';
import { SETTINGS_TOGGLE_EVENT } from '@/lib/video/components';
import { updatePlayerUi } from '@/lib/video/player-ui';
import { useVideoPlayerI18n } from '@/lib/video/i18n';
import { captionOptions, qualityOptions, type QualityLevelLike, type TextTrackLike } from '@/lib/video/settings-model';
import type { ShortsMoves } from './useShortsMoves';
import '@/theme/player-themes.css';
import '@/theme/short-stage.css';

const SWIPE_MIN_PX = 80;
const SWIPE_MAX_MS = 700;

export interface ShortMore {
  /** Opens the report, or the address of the page where a guest reports */
  report?: (() => void) | string;
  block?: () => void;
  canSave: boolean;
  edit?: string;
}

interface ShortStageProps {
  id: string;
  lang: string;
  title: string;
  player: React.ReactNode;
  /** The server's placeholder, until the player is there */
  skeleton?: React.ReactNode;
  playerRef: React.RefObject<Player | null>;
  /** Anyone with the address can watch it: "Open in app" is offered under the player */
  inApp?: boolean;
  moves: ShortsMoves;
  /** This Short did not load: reads it again. Moving on and Back work all the same */
  retry?: () => void;
  /** Like, Comments and Share */
  actions: React.ReactNode;
  more: ShortMore;
  commentsOpen: boolean;
  onCommentsOpenChange: (open: boolean) => void;
  /** Description, sources and what else belongs to the video, above the comments */
  about: React.ReactNode;
  comments: React.ReactNode;
  children?: React.ReactNode;
}

/** A browser that does not know the word refuses the whole selector (Safari before 17) */
const openSheets = () => (typeof CSS !== 'undefined' && CSS.supports?.('selector(:popover-open)') ? ',[popover]:popover-open' : '');

/** Comments, a menu, a form or a question is open over the player */
const covered = () => !!document.querySelector(`[role=dialog][data-state=open],[role=alertdialog],[role=menu],[data-testid=save-to-playlist-menu]${openSheets()}`);

/** Keys and swipes that belong to a field, a menu or an open dialog are not moves */
const taken = (target: EventTarget | null) =>
  covered()
  || (target instanceof Element && !!target.closest('input,textarea,select,[contenteditable],[role=slider],.nv-panel'));

export function ShortStage({ id, lang, title, player, skeleton, playerRef, inApp = false, moves, retry, actions, more, commentsOpen, onCommentsOpenChange, about, comments, children }: ShortStageProps) {
  const { t, isRTL } = useLanguage();
  const blockText = useViewerBlocksText();
  const { t: playerText } = useVideoPlayerI18n(lang === 'ar' ? 'ar' : 'en');
  const router = useRouter();
  const fromBar = useSyncExternalStore(subscribeOpenedFromBar, openedFromBar, () => false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [has, setHas] = useState({ captions: false, quality: false });
  const Save = isRTL ? SaveToPlaylistRTL : SaveToPlaylist;

  // The next Short does not come while the viewer writes a comment or has a menu open
  useEffect(() => {
    updatePlayerUi({ advanceHeld: covered });
    return () => updatePlayerUi({ advanceHeld: null });
  }, []);

  const { next, previous } = moves;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || taken(e.target)) return;
      const down = e.key === 'ArrowDown' || e.key === 'PageDown';
      if (!down && e.key !== 'ArrowUp' && e.key !== 'PageUp') return;
      // On More the arrows open its menu
      if (e.target instanceof Element && e.target.closest('[aria-haspopup=menu]')) return;
      // Before the player, where these keys change the volume
      e.preventDefault();
      e.stopPropagation();
      if (down) next();
      else previous();
    };
    let start: { y: number; x: number; at: number } | null = null;
    const onStart = (e: TouchEvent) => {
      const p = e.touches.length > 1 || taken(e.target) ? null : e.touches[0];
      start = p ? { y: p.clientY, x: p.clientX, at: Date.now() } : null;
    };
    const onEnd = (e: TouchEvent) => {
      const p = e.changedTouches[0];
      if (!start || !p) return;
      const dy = p.clientY - start.y;
      const dx = p.clientX - start.x;
      const quick = Date.now() - start.at <= SWIPE_MAX_MS;
      start = null;
      if (!quick || Math.abs(dy) < SWIPE_MIN_PX || Math.abs(dx) > Math.abs(dy)) return;
      if (dy < 0) next();
      else previous();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchend', onEnd);
    };
  }, [next, previous]);

  // A sheet or a form belongs to the Short it was opened on
  const shown = useRef(id);
  useEffect(() => {
    notePagesBehind();
    if (shown.current === id) return;
    shown.current = id;
    onCommentsOpenChange(false);
    setSaveOpen(false);
  }, [id, onCommentsOpenChange]);

  const back = () => leavePlayer(() => router.back(), () => router.push(`/${lang}`));
  const stage = useRef<HTMLElement>(null);

  const readPlayer = () => {
    const p = playerRef.current as unknown as (Player & { textTracks(): ArrayLike<TextTrackLike>; qualityLevels?: () => ArrayLike<QualityLevelLike> }) | null;
    if (!p || p.isDisposed()) return;
    setHas({
      captions: captionOptions(p.textTracks(), '').length > 0,
      quality: qualityOptions(p.qualityLevels?.(), playerText.quality).length > 0,
    });
  };
  const settings = (panel: 'captions' | 'quality') => () => { (playerRef.current as unknown as { trigger(event: object): void } | null)?.trigger({ type: SETTINGS_TOGGLE_EVENT, panel }); };
  const { report, block, canSave, edit } = more;
  const items: MenuButtonItem[] = [
    ...(report ? [{ id: 'report', label: t.reportContent.report, icon: <Flag className="h-4 w-4" />, testId: 'watch-more-report', onSelect: () => (typeof report === 'string' ? router.push(report) : report()) }] : []),
    ...(block ? [{ id: 'block-channel', label: blockText.blockChannel, icon: <Ban className="h-4 w-4" />, testId: 'watch-more-block-channel', onSelect: block }] : []),
    ...(has.captions ? [{ id: 'captions', label: playerText.controls.captions, icon: <Captions className="h-4 w-4" />, testId: 'short-more-captions', onSelect: settings('captions') }] : []),
    ...(canSave ? [{ id: 'save', label: t.playlist.saveToPlaylist, icon: <ListPlus className="h-4 w-4" />, testId: 'short-more-save', onSelect: () => setSaveOpen(true) }] : []),
    ...(has.quality ? [{ id: 'quality', label: playerText.controls.quality, icon: <SlidersHorizontal className="h-4 w-4" />, testId: 'short-more-quality', onSelect: settings('quality') }] : []),
    ...(edit ? [{ id: 'edit', label: t.video.editVideo, icon: <Edit className="h-4 w-4" />, testId: 'video-owner-edit-link', onSelect: () => router.push(edit) }] : []),
  ];

  return (
    <>
    <main ref={stage} id={MAIN_CONTENT_ID} className="short-stage" dir={isRTL ? 'rtl' : 'ltr'} data-testid="short-stage">
      {retry ? (
        <div className="short-missing" role="alert" data-testid="short-missing">
          <VideoOff aria-hidden="true" />
          <h1>{t.rails.shortFailed}</h1>
          <p>{t.rails.shortFailedHint}</p>
          <button type="button" onClick={retry} data-testid="short-retry">{t.video.relatedRetry}</button>
        </div>
      ) : player ? (
        <section id={VIDEO_PLAYER_ID} className="short-player" tabIndex={-1}>{player}</section>
      ) : (
        <div className="short-player" data-testid="watch-skeleton">{skeleton}</div>
      )}
      <div className="short-top">
        {!fromBar && <button type="button" className="short-round" onClick={back} aria-label={t.common.back} data-testid="short-back"><ArrowLeft className="rtl:-scale-x-100" aria-hidden="true" /></button>}
        <button type="button" className="short-round short-search" onClick={openHeaderSearch} aria-label={t.common.search} data-testid="short-search"><Search aria-hidden="true" /></button>
      </div>
      {!retry && player && (
        <div className="watch-actions short-actions" data-testid="watch-actions">
          {actions}
          <MenuButton label={t.a11y.moreVideoActions} testId="watch-more-button" onOpen={readPlayer} items={items}>
            <MoreHorizontal aria-hidden="true" />
          </MenuButton>
        </div>
      )}
      <nav className="short-moves" aria-label={`${t.video.previousShort} / ${t.video.nextShort}`} data-testid="shorts-nav">
        <button type="button" className="short-round" onClick={previous} disabled={!moves.canPrevious} aria-label={t.video.previousShort} data-testid="shorts-prev"><ArrowUp aria-hidden="true" /></button>
        <button type="button" className="short-round" onClick={() => next()} disabled={moves.busy || moves.atEnd} aria-label={t.video.nextShort} data-testid="shorts-next"><ArrowDown aria-hidden="true" /></button>
      </nav>
      <p className="short-note" role="status">
        {moves.keepLooking && <><span className="short-note-wide">{t.rails.shortsKeepLooking}</span><span className="short-note-phone">{t.rails.shortsKeepLookingSwipe}</span></>}
      </p>
      {canSave && saveOpen && (
        <FocusScope className="short-save" loop trapped onUnmountAutoFocus={(e) => { e.preventDefault(); stage.current?.querySelector<HTMLElement>('[data-testid=watch-more-button]')?.focus({ preventScroll: true }); }}>
          <Save videoId={id} open onOpenChange={setSaveOpen} />
        </FocusScope>
      )}
      <Dialog open={commentsOpen} onOpenChange={onCommentsOpenChange}>
        <DialogContent className="short-sheet" data-testid="short-comments" aria-describedby={undefined}
          // Back to the button that opens it, also when a link to the comments did
          onCloseAutoFocus={(e) => { e.preventDefault(); stage.current?.querySelector<HTMLElement>('.wa-comments')?.focus({ preventScroll: true }); }}>
          <DialogTitle className="sr-only">{title}</DialogTitle>
          <div className="short-sheet-body">
            {about}
            <div id={COMMENTS_ID} tabIndex={-1}>{comments}</div>
          </div>
        </DialogContent>
      </Dialog>
      {children}
    </main>
    {inApp && !retry && <OpenInAppBar target={{ kind: 'short', id }} player={playerRef} place="short" />}
    </>
  );
}
