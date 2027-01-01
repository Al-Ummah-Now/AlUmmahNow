'use client';
/**
 * The player's settings panel (docs/specs/VIDEO-PLAYER.md section 5): quality, speed, captions,
 * audio track and keyboard shortcuts in one menu above the gear. Portalled to the player layer (the
 * body, or the fullscreen element; lib/video/player-layer.ts) so page content never draws over it,
 * and placed in viewport coordinates over the frame: end-aligned with the gear, 8px above the whole
 * bar including the progress bar, never taller than the frame above the bar. It keeps the controls
 * awake while open.
 */
import { createElement, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { Player } from 'video.js';
import { AudioLines, BookOpenText, Captions, Check, ChevronLeft, ChevronRight, Download, Gauge, Keyboard, ListVideo, SlidersHorizontal, Type, type LucideIcon } from 'lucide-react';
import { getPlayerUi, setAutoplayNext } from '@/lib/video/player-ui';
import { SETTINGS_TOGGLE_EVENT } from '@/lib/video/components';
import { PLAYER_LAYER_ATTR } from '@/lib/video/player-layer';
import { isLivePlayback } from '@/lib/video/live-state';
import type { CaptionSettingsStore } from '@/lib/video/caption-style';
import { CaptionStyleDialog } from './CaptionStyleDialog';
import { usePlayerLayerHost } from './usePlayerLayerHost';
import { useVideoPlayerI18n, type SupportedLanguage } from '@/lib/video/i18n';
import { quranPlayerCredit } from './useQuranCaptionCredit';
import { showingCaptionTrack, trackHasQuranCredit, type CreditTrackLike } from '@/lib/video/quran-credit';
import {
  audioOptions,
  captionOptions,
  currentAudioId,
  currentCaptionId,
  currentCaptionTrack,
  currentQualityId,
  menuKeyAction,
  moveIndex,
  qualityOptions,
  qualityValue,
  rootRows,
  selectAudio,
  selectCaption,
  selectQuality,
  speedLabel,
  speedOptions,
  type AudioTrackLike,
  type MenuOption,
  type PanelId,
  type QualityLevelLike,
  type TextTrackLike,
} from '@/lib/video/settings-model';
import type { AudioTrackView } from '@al-ummah/shared-types';
import { audioTrackLabel, matchTracks, writeAudioPreference, type PlayerAudioTrack } from '@/lib/video/audio-tracks';

import { metaSeparator } from '@/lib/i18n/meta-separator';
interface Levels extends ArrayLike<QualityLevelLike> {
  selectedIndex: number;
  on(e: string, f: () => void): void;
  off(e: string, f: () => void): void;
}
type Tracks<T> = ArrayLike<T> & { addEventListener?(e: string, f: () => void): void; removeEventListener?(e: string, f: () => void): void };
interface PlayerApi {
  el(): HTMLElement;
  on(e: string, f: (event?: { panel?: PanelId }) => void): void;
  off(e: string, f: (event?: { panel?: PanelId }) => void): void;
  addClass(c: string): void;
  removeClass(c: string): void;
  userActive(v?: boolean): boolean;
  options_: { inactivityTimeout?: number; playbackRates?: number[] };
  qualityLevels?(): Levels;
  textTracks?(): Tracks<TextTrackLike>;
  audioTracks?(): Tracks<AudioTrackLike>;
  playbackRate(): number;
  playbackRate(r: number): void;
  getChild(name: string): object | undefined;
  liveTracker?: { isLive(): boolean };
  duration(): number;
}

const DEFAULT_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/** The leading icon of each root row: every row is [icon] label ... value > */
/** Settings rows are a fixed 44px (docs/specs/VIDEO-PLAYER.md, Settings menu) */
const ROW_HEIGHT = 44;

/**
 * Extra space at the end of a submenu that scrolls under its pinned back row, so that its furthest
 * scroll puts a row's top exactly at the back row's bottom. Without it the end of the scroll is
 * wherever the content runs out, and a few pixels of the row behind the back row show under it.
 * `rowTops` are the rows' tops in the scroll content, `stuckBottom` where the pinned back row ends
 * in the scrollport, `maxScroll` the current scroll range. 0 when it doesn't scroll.
 */
export function wholeRowEndPadding(rowTops: number[], stuckBottom: number, maxScroll: number): number {
  if (maxScroll <= 0.5) return 0;
  const stops = rowTops.map((top) => top - stuckBottom).filter((s) => s >= maxScroll - 0.5).sort((a, b) => a - b);
  return stops.length ? Math.max(0, Math.round(stops[0] - maxScroll)) : 0;
}
/** Below this many rows of room above the bar, the panel covers the bar instead */
const MIN_ROWS_ABOVE_BAR = 3;
/** Frames narrower than this (phones) are small players: the panel fills the frame */
const SMALL_FRAME_WIDTH = 480;

const ROW_ICONS: Record<'quality' | 'speed' | 'captions' | 'audio' | 'shortcuts', LucideIcon> = {
  quality: SlidersHorizontal,
  speed: Gauge,
  captions: Captions,
  audio: AudioLines,
  shortcuts: Keyboard,
};

/**
 * A value as text, with any Latin run in brackets ("Auto (720p)") isolated left to right: in an
 * Arabic row the brackets otherwise resolve right to left and some fonts mirror only one of them,
 * which drew "(720p( تلقائي".
 */
function valueText(value: string) {
  const m = value.match(/^(.*?)(\s*)(\([\x20-\x7E]*\))$/);
  if (!m) return value;
  return <>{m[1]}{m[2]}<bdi dir="ltr">{m[3]}</bdi></>;
}

export interface SettingsMenuProps {
  player: Player;
  lang: SupportedLanguage;
  /** Left out where the player has no keyboard shortcuts of its own (the live page) */
  onShowShortcuts?: () => void;
  /** The API's audio tracks (wiki AUN-MULTI-AUDIO), in the package master's order: labels and the saved choice */
  audioTracks?: AudioTrackView[];
  /**
   * The download URL of a caption track, by language and label (the API fills Quran text at download time, with the
   * attribution inside the file; QF 2026-11-22). Without it the captions panel offers no download.
   */
  playerCredits?: boolean;
  captionDownloadUrl?: (language: string, label?: string) => string | null;
}

export function SettingsMenu({ player, lang, onShowShortcuts, audioTracks, captionDownloadUrl, playerCredits = true }: SettingsMenuProps) {
  const p = player as unknown as PlayerApi;
  const { t, dir } = useVideoPlayerI18n(lang);
  const [open, setOpen] = useState(false);
  const [styling, setStyling] = useState(false);
  const closeStyling = useCallback(() => setStyling(false), []);
  const [panel, setPanel] = useState<PanelId>('root');
  const [direction, setDirection] = useState<'forward' | 'back'>('forward');
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const menuRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const focusAfterRef = useRef<string | null>(null);
  const savedTimeoutRef = useRef<number | undefined>(undefined);
  const host = usePlayerLayerHost(p.el?.());

  const gear = useCallback(() => p.el()?.querySelector<HTMLElement>('.vjs-fanous-settings'), [p]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setPanel('root');
    if (refocus) gear()?.focus();
  }, [gear]);

  // Gear clicks toggle the panel; `panel` opens it at that page (Captions and Quality in a Short's More)
  useEffect(() => {
    const toggle = (event?: { panel?: PanelId }) => {
      const at = event?.panel;
      setOpen((o) => {
        if (!o || at) { setPanel(at ?? 'root'); focusAfterRef.current = 'first'; }
        return at ? true : !o;
      });
    };
    p.on(SETTINGS_TOGGLE_EVENT, toggle);
    return () => p.off(SETTINGS_TOGGLE_EVENT, toggle);
  }, [p]);

  // Live values: re-render when anything the rows show changes
  useEffect(() => {
    const events = ['ratechange', 'loadedmetadata', 'durationchange'];
    events.forEach((e) => p.on(e, refresh));
    const levels = p.qualityLevels?.();
    ['change', 'addqualitylevel', 'removequalitylevel'].forEach((e) => levels?.on(e, refresh));
    const text = p.textTracks?.();
    const audio = p.audioTracks?.();
    ['change', 'addtrack', 'removetrack'].forEach((e) => { text?.addEventListener?.(e, refresh); audio?.addEventListener?.(e, refresh); });
    return () => {
      events.forEach((e) => p.off(e, refresh));
      ['change', 'addqualitylevel', 'removequalitylevel'].forEach((e) => levels?.off(e, refresh));
      ['change', 'addtrack', 'removetrack'].forEach((e) => { text?.removeEventListener?.(e, refresh); audio?.removeEventListener?.(e, refresh); });
    };
  }, [p]);

  // While open: the gear says so, and the controls stay up
  useEffect(() => {
    gear()?.setAttribute('aria-expanded', String(open));
    if (!open) return;
    p.addClass('vjs-menu-open');
    savedTimeoutRef.current = p.options_.inactivityTimeout;
    p.options_.inactivityTimeout = 0;
    p.userActive(true);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || gear()?.contains(target)) return;
      close(false);
      // A press on the video only dismisses the menu: swallow the click that follows, or
      // Video.js would also toggle playback
      if (p.el()?.contains(target) && !(target as Element).closest?.('.vjs-control-bar')) {
        const swallow = (ev: MouseEvent) => {
          ev.stopPropagation();
          ev.preventDefault();
        };
        document.addEventListener('click', swallow, { capture: true, once: true });
        // A press that never becomes a click (drag, cancelled touch) must not eat a later click
        window.setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 600);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      p.removeClass('vjs-menu-open');
      p.options_.inactivityTimeout = savedTimeoutRef.current;
      p.userActive(true);
    };
  }, [open, p, gear, close]);

  // Fit inside the frame above the bar, and grow or shrink to each view's content
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const view = viewRef.current;
    if (!open || !menu || !view) return;
    const fit = () => {
      const frameEl = p.el();
      const frame = frameEl.getBoundingClientRect();
      const bar = frameEl.querySelector<HTMLElement>('.vjs-control-bar');
      const barH = bar?.offsetHeight ?? 0;
      const viewportW = document.documentElement.clientWidth;
      const viewportH = window.innerHeight;
      // The panel is border-box: its height includes its padding and border around the view
      const cs = getComputedStyle(menu);
      const chrome = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((sum, k) => sum + (parseFloat(cs[k as 'paddingTop']) || 0), 0);
      // Above the bar when the player is wide enough and three rows fit there. A small player (a
      // phone-width frame, or one too short for three rows above its bar) gets the whole frame,
      // 8px in from every edge, over the controls: one clean surface with every row in reach,
      // never a 280px box half over the progress bar with the controls peeking out beside it.
      const above = frame.height - barH - 16;
      const over = frame.width < SMALL_FRAME_WIDTH || above < MIN_ROWS_ABOVE_BAR * ROW_HEIGHT + chrome;
      const inset = over || frame.width < 360 ? 8 : 12;
      menu.style.width = `${over ? Math.max(0, frame.width - 16) : Math.max(160, Math.min(280, frame.width - 16))}px`;
      menu.style.right = `${viewportW - frame.right + inset}px`;
      // The panel is fixed to the viewport: when the top of the frame is scrolled out of view it
      // only gets the room on screen above its anchor (8px clear of the viewport's top edge).
      // Sized to the frame, its top rows sat above the viewport, out of reach, and a click on one
      // scrolled the page, which moved the panel again, so it never settled.
      const anchor = (over ? frame.bottom : frame.bottom - barH) - 8;
      const room = Math.max(0, Math.min(over ? frame.height - 16 : above, anchor - 8));
      menu.toggleAttribute('data-over-bar', over);
      // The panel covering a small frame sits 8px in from its edges: the bar under it is hidden so
      // none of it (the active captions button's underline) shows in that margin
      if (over) p.addClass('vjs-menu-over-bar');
      else p.removeClass('vjs-menu-over-bar');
      menu.style.bottom = `${viewportH - anchor}px`;
      menu.style.maxHeight = `${room}px`;
      // A small player's panel is the whole frame whatever the view holds (Safari, playing HLS
      // natively, has no Quality row), so it never leaves a strip of controls showing above it
      const height = over ? room : Math.min(room, view.scrollHeight + chrome);
      menu.style.height = `${height}px`;
      // The pinned back row's backdrop paints the panel's gradient at the panel's size
      menu.style.setProperty('--vjs-fanous-menu-h', `${height}px`);
      // A submenu that scrolls under its pinned back row ends on a whole row: scrolled to the end,
      // a row starts right under the back row, never a strip of a half-hidden row showing there
      // (fit also runs on the panel's own scroll: the padding stays in place while measuring, so
      // the scroll position is never clamped back under the user)
      const backBar = view.querySelector<HTMLElement>('.vjs-fanous-mi-back-bar');
      const padNow = parseFloat(view.style.paddingBottom) || 0;
      let pad = 0;
      if (backBar) {
        const box = menu.getBoundingClientRect();
        const contentTop = box.top + menu.clientTop - menu.scrollTop;
        const rowTops = Array.from(view.querySelectorAll<HTMLElement>('.vjs-fanous-mi:not(.vjs-fanous-mi-back)')).map((r) => r.getBoundingClientRect().top - contentTop);
        // Sticky offsets count from the panel's content edge, inside its padding
        const stuckBottom = (parseFloat(cs.paddingTop) || 0) + (parseFloat(getComputedStyle(backBar).top) || 0) + backBar.offsetHeight;
        pad = wholeRowEndPadding(rowTops, stuckBottom, menu.scrollHeight - padNow - menu.clientHeight);
      }
      if (pad !== padNow) view.style.paddingBottom = pad > 0 ? `${pad}px` : '';
    };
    fit();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null;
    ro?.observe(p.el());
    ro?.observe(view);
    // The frame moves with the page; the panel is fixed to the viewport, so it follows
    window.addEventListener('scroll', fit, { capture: true, passive: true });
    window.addEventListener('resize', fit);
    return () => {
      ro?.disconnect();
      window.removeEventListener('scroll', fit, { capture: true });
      window.removeEventListener('resize', fit);
      p.removeClass('vjs-menu-over-bar');
    };
  }, [open, panel, p, host]);

  // Focus moves only on open and on changing view, never on a live refresh (ABR switches
  // re-render the Quality row): the first row on open, the checked option in a submenu, and
  // the row we came from on going back.
  useLayoutEffect(() => {
    const want = focusAfterRef.current;
    if (!open || want === null) return;
    const items = items_();
    if (items.length === 0) return;
    focusAfterRef.current = null;
    const checked = items.findIndex((el) => el.getAttribute('aria-checked') === 'true');
    const target = items.find((el) => el.dataset.row === want) ?? items[panel === 'root' ? 0 : Math.max(0, checked)];
    target?.focus({ preventScroll: true });
  });

  function items_(): HTMLElement[] {
    return Array.from(viewRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
  }

  if (!host || !(open || styling)) return null;
  const captionSettings = (p.getChild('textTrackSettings') ?? p.getChild('TextTrackSettings')) as CaptionSettingsStore | undefined;
  if (styling && captionSettings) return <CaptionStyleDialog settings={captionSettings} playerElement={p.el()} lang={lang} onClose={closeStyling} />;
  if (!open) return null;

  const levels = p.qualityLevels?.();
  const qualities = qualityOptions(levels, t.quality, lang);
  const qualityId = currentQualityId(levels);
  const playing = levels && levels.selectedIndex >= 0 ? levels[levels.selectedIndex]?.height : undefined;
  const live = isLivePlayback(p);
  const rates = p.options_.playbackRates?.length ? p.options_.playbackRates : DEFAULT_RATES;
  const text = p.textTracks?.();
  const captions = captionOptions(text, t.chrome.off);
  const captionId = currentCaptionId(text);
  // The shown track only: one video, one track per file
  const shown = currentCaptionTrack(text);
  const downloadHref = shown?.language && captionDownloadUrl ? captionDownloadUrl(shown.language, shown.label) : null;
  // QF's short credit, linked, while the shown track has Quran text from QF (QF 2026-11-23)
  const credit = playerCredits && trackHasQuranCredit(showingCaptionTrack(text as unknown as ArrayLike<CreditTrackLike>))
    ? quranPlayerCredit(lang)
    : undefined;
  const playerAudio = p.audioTracks?.();
  const audioMeta = playerAudio ? matchTracks(playerAudio, audioTracks) : [];
  // In the creator's order (the API's), whatever order the engine lists them in (Safari's own HLS
  // can list them differently); option ids stay the player's indexes
  const apiOrder = (i: number) => {
    const at = audioMeta[i] ? (audioTracks ?? []).indexOf(audioMeta[i]!) : -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const audio = audioOptions(playerAudio)
    .map((o, i) => {
      const meta = audioMeta[i] ?? null;
      const { name, kind } = audioTrackLabel(meta, playerAudio![i] as PlayerAudioTrack, (k) => t.chrome.audioKinds[k], i);
      return { ...o, label: name, ...(kind ? { suffix: kind } : {}), ...(meta ? { lang: meta.language } : {}), order: apiOrder(i) };
    })
    .sort((x, y) => x.order - y.order)
    .map(({ order: _order, ...o }) => o);
  const audioId = currentAudioId(playerAudio);
  const chooseAudio = (id: string) => {
    // Saved first: the next video starts on a track of this language and kind, and the first-track
    // rule (useAudioTrackChoice), which re-applies itself when the track changes, now agrees
    const meta = audioMeta[Number(id)];
    if (meta) writeAudioPreference({ language: meta.language, kind: meta.kind });
    selectAudio(playerAudio, id);
  };

  const rows = rootRows({
    labels: { quality: t.controls.quality, speed: t.controls.speed, captions: t.controls.captions, audio: t.chrome.audioTrack, shortcuts: t.chrome.shortcuts },
    quality: qualities.length ? qualityValue(qualityId, playing, t.quality, lang) : undefined,
    speed: live ? undefined : speedLabel(p.playbackRate(), t.speed.normal, lang),
    captions: captions.length ? captions.find((o) => o.id === captionId)?.label : undefined,
    audio: audio.length ? audio.find((o) => o.id === audioId)?.label : undefined,
  }).filter((r) => r.id !== 'shortcuts' || onShowShortcuts);

  const go = (next: PanelId, from?: string) => {
    setDirection(next === 'root' ? 'back' : 'forward');
    focusAfterRef.current = from ?? 'default';
    setPanel(next);
  };
  const choose = (apply: () => void, from: PanelId) => {
    apply();
    refresh();
    go('root', from);
  };

  const sub = (title: string, options: MenuOption[], current: string, apply: (id: string) => void, extra?: { label: string; run: () => void }, download?: { label: string; href: string }, source?: { label: string; ariaLabel: string; href: string }) => (
    <>
      {/* Pinned while the submenu scrolls: the rows pass under it (styles: .vjs-fanous-mi-back-bar) */}
      <div className="vjs-fanous-mi-back-bar" role="none">
        <button type="button" role="menuitem" className="vjs-fanous-mi vjs-fanous-mi-back" data-row="back" tabIndex={-1} onClick={() => go('root', panel)}>
          <span className="vjs-fanous-mi-icon" aria-hidden="true">{dir === 'rtl' ? <ChevronRight /> : <ChevronLeft />}</span>
          <span className="vjs-fanous-mi-label">{title}</span>
        </button>
      </div>
      <div role="group" aria-label={title}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            role="menuitemradio"
            aria-checked={o.id === current}
            className="vjs-fanous-mi vjs-fanous-mi-option"
            data-row={o.id}
            tabIndex={-1}
            onClick={() => choose(() => apply(o.id), panel)}
          >
            <span className="vjs-fanous-mi-icon vjs-fanous-mi-check" aria-hidden="true">{o.id === current && <Check />}</span>
            <span className="vjs-fanous-mi-label">
              {o.lang ? <bdi lang={o.lang} dir="auto">{o.label}</bdi> : o.label}
              {o.suffix && `${metaSeparator(lang, '·')}${o.suffix}`}
            </span>
          </button>
        ))}
      </div>
      {extra && (
        <button type="button" role="menuitem" className="vjs-fanous-mi vjs-fanous-mi-extra" data-row="extra" tabIndex={-1} onClick={() => { close(false); extra.run(); }}>
          <span className="vjs-fanous-mi-icon" aria-hidden="true"><Type /></span>
          <span className="vjs-fanous-mi-label">{extra.label}</span>
        </button>
      )}
      {download && (
        // An attachment: the browser saves it and the page stays
        <a role="menuitem" className="vjs-fanous-mi vjs-fanous-mi-extra" data-row="download" data-testid="player-download-captions" tabIndex={-1} href={download.href} download onClick={() => close(false)}>
          <span className="vjs-fanous-mi-icon" aria-hidden="true"><Download /></span>
          <span className="vjs-fanous-mi-label">{download.label}</span>
        </a>
      )}
      {source && (
        // Another site, in a new tab: the video keeps playing
        <a role="menuitem" className="vjs-fanous-mi vjs-fanous-mi-extra" data-row="source" data-testid="player-menu-quran-credit" tabIndex={-1} href={source.href} target="_blank" rel="noopener" aria-label={source.ariaLabel} onClick={() => close(false)}>
          <span className="vjs-fanous-mi-icon" aria-hidden="true"><BookOpenText /></span>
          <span className="vjs-fanous-mi-label">{source.label}</span>
        </a>
      )}
    </>
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const action = menuKeyAction(e.key, dir === 'rtl' ? 'rtl' : 'ltr', panel !== 'root');
    if (!action) return;
    e.preventDefault();
    const list = items_();
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (action === 'next' || action === 'prev' || action === 'first' || action === 'last') {
      list[moveIndex(at, list.length, action)]?.focus();
    } else if (action === 'activate') {
      (document.activeElement as HTMLElement | null)?.click();
    } else if (action === 'open') {
      const el = list[at];
      if (el?.getAttribute('aria-haspopup') === 'menu') el.click();
    } else if (action === 'back') {
      go('root', panel);
    } else if (action === 'close') {
      close(true);
    }
  };

  return createPortal(
    <div
      ref={menuRef}
      className="vjs-fanous-layer vjs-fanous-menu"
      {...{ [PLAYER_LAYER_ATTR]: '' }}
      role="menu"
      aria-label={t.controls.settings}
      dir={dir}
      data-panel={panel}
      data-testid="player-settings-menu"
      onKeyDown={onKeyDown}
    >
      <div ref={viewRef} key={panel} className="vjs-fanous-menu-view" data-direction={direction}>
        {panel === 'root' && rows.map((r) => (
          <button
            key={r.id}
            type="button"
            role="menuitem"
            className="vjs-fanous-mi vjs-fanous-mi-row"
            data-row={r.id}
            aria-haspopup={r.id === 'shortcuts' ? 'dialog' : 'menu'}
            tabIndex={-1}
            onClick={() => (r.id === 'shortcuts' ? (close(false), onShowShortcuts?.()) : go(r.id, undefined))}
          >
            <span className="vjs-fanous-mi-icon" aria-hidden="true">{createElement(ROW_ICONS[r.id])}</span>
            <span className="vjs-fanous-mi-label">{r.label}</span>
            {r.value !== undefined && <span className="vjs-fanous-mi-value">{valueText(r.value)}</span>}
            {r.id !== 'shortcuts' && <span className="vjs-fanous-mi-end" aria-hidden="true">{dir === 'rtl' ? <ChevronLeft /> : <ChevronRight />}</span>}
          </button>
        ))}
        {panel === 'root' && getPlayerUi().theatreAvailable && (
          // Watch page only (embeds and previews have no up next): the next video starts on its own (D8)
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={getPlayerUi().autoplayNext}
            className="vjs-fanous-mi vjs-fanous-mi-row"
            data-row="autoplay-next"
            data-testid="player-autoplay-next"
            tabIndex={-1}
            onClick={() => { setAutoplayNext(!getPlayerUi().autoplayNext); refresh(); }}
          >
            <span className="vjs-fanous-mi-icon" aria-hidden="true"><ListVideo /></span>
            <span className="vjs-fanous-mi-label">{t.chrome.autoplayNext}</span>
            <span className="vjs-fanous-mi-end vjs-fanous-mi-check" aria-hidden="true">{getPlayerUi().autoplayNext && <Check />}</span>
          </button>
        )}
        {panel === 'quality' && sub(t.controls.quality, qualities, qualityId, (id) => selectQuality(levels, id))}
        {panel === 'speed' && sub(t.controls.speed, speedOptions(rates, t.speed.normal, lang), String(p.playbackRate()), (id) => p.playbackRate(Number(id)))}
        {panel === 'captions' && sub(t.controls.captions, captions, captionId, (id) => selectCaption(text, id), captionSettings ? { label: t.chrome.captionStyle, run: () => setStyling(true) } : undefined, downloadHref ? { label: t.chrome.downloadCaptions, href: downloadHref } : undefined, credit)}
        {panel === 'audio' && sub(t.chrome.audioTrack, audio, audioId, chooseAudio)}
      </div>
    </div>,
    host,
  );
}
