'use client';
/**
 * Caption style (docs/specs/VIDEO-PLAYER.md section 5, Layers): how captions look, for every video on
 * this device. A sample caption stays in view and changes with each choice, and so does the caption on
 * the video. Ready-made looks, the size and the font come first; the rest is under More options.
 *
 * On wide screens it stands at the end side so the video's own captions stay in sight; on phones it is
 * a bottom sheet; on a short landscape screen the sample stands beside the choices. The values and what
 * they look like are in lib/video/caption-style.ts.
 */
import { Fragment, useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, X } from 'lucide-react';
import { trapFocus } from '@/lib/accessibility/focus-manager';
import {
  applyCaptionStyle,
  CAPTION_COLORS,
  CAPTION_EDGES,
  CAPTION_FONTS,
  CAPTION_LOOKS,
  CAPTION_OPACITIES,
  CAPTION_SIZES,
  captionFace,
  captionLook,
  lookOf,
  styleFromValues,
  TEXT_OPACITIES,
  USUAL_STYLE,
  VOWEL_MARKS_FONT,
  type CaptionColor,
  type CaptionFont,
  type CaptionLookName,
  type CaptionSettingsStore,
  type CaptionStyle,
} from '@/lib/video/caption-style';
import { useVideoPlayerI18n, type SupportedLanguage } from '@/lib/video/i18n';
import { PLAYER_LAYER_ATTR } from '@/lib/video/player-layer';
import { formatLevel } from '@/lib/video/player-time';
import { usePlayerLayerHost } from './usePlayerLayerHost';

export interface CaptionStyleDialogProps {
  /** Video.js's text track settings: they hold, draw and store the choices */
  settings: CaptionSettingsStore;
  /** The player's element: the window follows it into fullscreen */
  playerElement: HTMLElement;
  lang: SupportedLanguage;
  onClose: () => void;
}

/** The usual colours and edge, for a sample that shows only a font or an edge */
const PLAIN = { ...CAPTION_LOOKS.usual, backgroundOpacity: '0' } as const;
/** The vowel marks font is 1.9 MB, fetched only when chosen: its tile is drawn in the site's own Naskh */
const VOWEL_MARKS_TILE: CSSProperties = { fontFamily: "'Amiri', serif" };

export function CaptionStyleDialog({ settings, playerElement, lang, onClose }: CaptionStyleDialogProps) {
  const { t, dir } = useVideoPlayerI18n(lang);
  const copy = t.chrome.captionStyleDialog;
  const host = usePlayerLayerHost(playerElement);
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const pressedScrim = useRef(false);
  const [style, setStyle] = useState<CaptionStyle>(() => styleFromValues(settings.getValues()));
  const [more, setMore] = useState(false);

  const change = useCallback((next: CaptionStyle) => {
    setStyle(next);
    applyCaptionStyle(settings, next);
  }, [settings]);
  const set = (part: Partial<CaptionStyle>) => change({ ...style, ...part });

  // Escape closes (and does not reach the player's shortcuts or exit fullscreen handlers first)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  // Focus starts on the close button and stays inside; the menu that opened the window is gone, so
  // it goes back to the gear
  useEffect(() => {
    if (!host || !dialogRef.current) return undefined;
    const release = trapFocus(dialogRef.current, { initialFocus: closeRef.current, restoreFocus: false });
    return () => {
      release();
      playerElement.querySelector<HTMLElement>('.vjs-fanous-settings')?.focus({ preventScroll: true });
    };
  }, [host, playerElement]);

  // The page behind does not scroll while the window is open
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  // Opened, the extra options come into view instead of staying under the fold
  useEffect(() => {
    if (more) moreRef.current?.scrollIntoView?.({ block: 'start' });
  }, [more]);

  if (!host) return null;

  const look = lookOf(style);
  const sizeAt = CAPTION_SIZES.indexOf(style.fontPercent);
  const sizeText = formatLevel(lang, style.fontPercent);
  const step = (by: 1 | -1) => {
    const size = CAPTION_SIZES[sizeAt + by];
    if (size) set({ fontPercent: size });
  };
  // A colour chosen for something hidden shows it, or the choice would do nothing
  const pickBehind = (part: 'background' | 'window', color: CaptionColor) => {
    const opacity = style[`${part}Opacity`] === '0' ? '1' : style[`${part}Opacity`];
    set({ [`${part}Color`]: color, [`${part}Opacity`]: opacity });
  };

  return createPortal(
    <div
      className="vjs-fanous-layer vjs-fanous-dialog-layer vjs-fanous-cs-layer"
      dir={dir}
      data-testid="player-caption-style-layer"
      {...{ [PLAYER_LAYER_ATTR]: '' }}
      // Both the press and the release outside: letting go of the size slider there does not close it
      onPointerDown={(e) => { pressedScrim.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pressedScrim.current && e.target === e.currentTarget) onClose(); }}
    >
      <div ref={dialogRef} className="vjs-fanous-dialog vjs-fanous-cs" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} dir={dir} data-testid="player-caption-style-dialog">
        <div className="vjs-fanous-dialog-head vjs-fanous-cs-head">
          <h2 id={`${id}-title`} className="vjs-fanous-dialog-title vjs-fanous-dialog-heading">{t.chrome.captionStyle}</h2>
          <button ref={closeRef} type="button" className="vjs-fanous-dialog-close" onClick={onClose} aria-label={t.keyboard.closeButton} data-testid="player-caption-style-close">
            <X aria-hidden="true" />
          </button>
        </div>

        <Preview style={style} label={copy.preview} sample={copy.sample} lang={lang} />

        <div className="vjs-fanous-cs-body" data-testid="player-caption-style-body">
          <Section id={`${id}-look`} title={copy.look}>
            <div className="vjs-fanous-cs-grid vjs-fanous-cs-looks" data-columns="4" role="radiogroup" aria-labelledby={`${id}-look`}>
              {(Object.keys(CAPTION_LOOKS) as CaptionLookName[]).map((name) => (
                <Choice key={name} group={`${id}-look`} value={name} checked={look === name} onPick={() => set(CAPTION_LOOKS[name])} className="vjs-fanous-cs-picture-tile">
                  <span className="vjs-fanous-cs-thumb" aria-hidden="true">
                    <Backdrop />
                    <span className="vjs-fanous-cs-thumb-text" style={captionLook(CAPTION_LOOKS[name]).text}>{copy.letters}</span>
                  </span>
                  <span className="vjs-fanous-cs-name">{copy.looks[name]}</span>
                </Choice>
              ))}
            </div>
          </Section>

          <Section id={`${id}-size`} title={copy.size} value={sizeText}>
            <div className="vjs-fanous-cs-size">
              <button type="button" className="vjs-fanous-cs-step" onClick={() => step(-1)} aria-label={copy.smaller} aria-disabled={sizeAt === 0} data-testid="caption-size-smaller">
                <span aria-hidden="true" style={{ fontSize: 14 }}>{copy.letter}</span>
              </button>
              <span className="vjs-fanous-cs-slider" style={{ '--cs-at': sizeAt / (CAPTION_SIZES.length - 1) } as CSSProperties}>
                <span className="vjs-fanous-cs-stops" aria-hidden="true">
                  {CAPTION_SIZES.map((size, i) => <i key={size} data-on={i <= sizeAt ? '' : undefined} />)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={CAPTION_SIZES.length - 1}
                  step={1}
                  value={sizeAt}
                  onChange={(e) => set({ fontPercent: CAPTION_SIZES[Number(e.target.value)] ?? 1 })}
                  aria-labelledby={`${id}-size`}
                  aria-valuetext={sizeText}
                  data-testid="caption-size"
                />
              </span>
              <button type="button" className="vjs-fanous-cs-step" onClick={() => step(1)} aria-label={copy.larger} aria-disabled={sizeAt === CAPTION_SIZES.length - 1} data-testid="caption-size-larger">
                <span aria-hidden="true" style={{ fontSize: 24 }}>{copy.letter}</span>
              </button>
            </div>
          </Section>

          <Section id={`${id}-font`} title={copy.font}>
            <div className="vjs-fanous-cs-grid" data-columns="2" role="radiogroup" aria-labelledby={`${id}-font`}>
              {CAPTION_FONTS.map((font) => (
                <Fragment key={font}>
                  <Choice group={`${id}-font`} value={font} checked={style.fontFamily === font} onPick={() => set({ fontFamily: font })} className="vjs-fanous-cs-font" describedBy={font === VOWEL_MARKS_FONT ? `${id}-marks` : undefined}>
                    <FontName font={font} name={copy.fonts[font]} lang={lang} />
                  </Choice>
                  {/* Right under its choice, or it would open out of sight on a phone */}
                  {font === VOWEL_MARKS_FONT && <p id={`${id}-marks`} className="vjs-fanous-cs-hint" hidden={style.fontFamily !== font} data-testid="caption-vowel-marks-hint">{t.chrome.captionFonts.vowelMarksHint}</p>}
                </Fragment>
              ))}
            </div>
          </Section>

          <button ref={moreRef} type="button" className="vjs-fanous-cs-more" aria-expanded={more} aria-controls={`${id}-more`} onClick={() => setMore(!more)} data-testid="caption-style-more">
            <span>{copy.more}</span>
            <ChevronDown aria-hidden="true" />
          </button>

          <div id={`${id}-more`} hidden={!more}>
            <Section id={`${id}-color`} title={copy.textColor} value={copy.colors[nameOf(style.color)]}>
              <Swatches id={`${id}-color`} value={style.color} names={copy.colors} onPick={(color) => set({ color })} />
            </Section>
            <Section id={`${id}-strength`} title={copy.textStrength}>
              <Segments id={`${id}-strength`} options={TEXT_OPACITIES} value={style.textOpacity} names={copy.opacities} onPick={(textOpacity) => set({ textOpacity })} />
            </Section>
            <Section id={`${id}-edge`} title={copy.edge}>
              <div className="vjs-fanous-cs-grid" data-columns="5" role="radiogroup" aria-labelledby={`${id}-edge`}>
                {CAPTION_EDGES.map((edge) => (
                  <Choice key={edge} group={`${id}-edge`} value={edge} checked={style.edgeStyle === edge} onPick={() => set({ edgeStyle: edge })} className="vjs-fanous-cs-picture-tile">
                    <span className="vjs-fanous-cs-thumb" aria-hidden="true">
                      <Backdrop />
                      <span className="vjs-fanous-cs-thumb-text" style={captionLook({ ...PLAIN, edgeStyle: edge }).text}>{copy.letters}</span>
                    </span>
                    <span className="vjs-fanous-cs-name">{copy.edges[edge]}</span>
                  </Choice>
                ))}
              </div>
            </Section>
            <Section id={`${id}-bg`} title={copy.background} value={style.backgroundOpacity === '0' ? undefined : copy.colors[nameOf(style.backgroundColor)]}>
              <Segments id={`${id}-bg`} options={CAPTION_OPACITIES} value={style.backgroundOpacity} names={copy.opacities} onPick={(backgroundOpacity) => set({ backgroundOpacity })} />
              <Swatches id={`${id}-bg-color`} label={copy.backgroundColor} value={style.backgroundOpacity === '0' ? undefined : style.backgroundColor} names={copy.colors} onPick={(color) => pickBehind('background', color)} />
            </Section>
            <Section id={`${id}-band`} title={copy.band} value={style.windowOpacity === '0' ? undefined : copy.colors[nameOf(style.windowColor)]} hint={copy.bandHint}>
              <Segments id={`${id}-band`} options={CAPTION_OPACITIES} value={style.windowOpacity} names={copy.opacities} onPick={(windowOpacity) => set({ windowOpacity })} />
              <Swatches id={`${id}-band-color`} label={copy.bandColor} value={style.windowOpacity === '0' ? undefined : style.windowColor} names={copy.colors} onPick={(color) => pickBehind('window', color)} />
            </Section>
          </div>
        </div>

        <div className="vjs-fanous-cs-foot">
          <button type="button" className="vjs-fanous-cs-button" onClick={() => change(USUAL_STYLE)} data-testid="caption-style-reset">{copy.reset}</button>
          <button type="button" className="vjs-fanous-cs-button" data-primary="" onClick={onClose} data-testid="caption-style-done">{copy.done}</button>
        </div>
      </div>
    </div>,
    host,
  );
}

const nameOf = (color: CaptionColor) => CAPTION_COLORS.find(([value]) => value === color)![1];

function Section({ id, title, value, hint, children }: { id: string; title: string; value?: string; hint?: string; children: ReactNode }) {
  return (
    <section className="vjs-fanous-cs-section">
      <div className="vjs-fanous-cs-label">
        <h3 id={id}>{title}</h3>
        {value && <span>{value}</span>}
      </div>
      {hint && <p className="vjs-fanous-cs-hint">{hint}</p>}
      {children}
    </section>
  );
}

/** One choice of a group: a native radio over the whole tile, so the arrow keys work in both directions */
function Choice({ group, value, checked, onPick, className, describedBy, children }: { group: string; value: string; checked: boolean; onPick: () => void; className: string; describedBy?: string; children: ReactNode }) {
  return (
    <label className={`vjs-fanous-cs-choice ${className}`} data-checked={checked ? '' : undefined} data-value={value}>
      <input type="radio" name={group} value={value} checked={checked} onChange={onPick} aria-describedby={describedBy} />
      {children}
    </label>
  );
}

function Segments<T extends string>({ id, options, value, names, onPick }: { id: string; options: readonly T[]; value: T; names: Record<string, string>; onPick: (value: T) => void }) {
  return (
    <div className="vjs-fanous-cs-segments" role="radiogroup" aria-labelledby={id}>
      {options.map((option) => (
        <Choice key={option} group={`${id}-segments`} value={option} checked={value === option} onPick={() => onPick(option)} className="vjs-fanous-cs-segment">
          <span>{names[option]}</span>
        </Choice>
      ))}
    </div>
  );
}

function Swatches({ id, label, value, names, onPick }: { id: string; label?: string; value: CaptionColor | undefined; names: Record<string, string>; onPick: (color: CaptionColor) => void }) {
  return (
    <div className="vjs-fanous-cs-grid" data-columns="4" role="radiogroup" {...(label ? { 'aria-label': label } : { 'aria-labelledby': id })}>
      {CAPTION_COLORS.map(([color, name]) => (
        <Choice key={color} group={`${id}-swatches`} value={color} checked={value === color} onPick={() => onPick(color)} className="vjs-fanous-cs-swatch">
          <span className="vjs-fanous-cs-dot" style={{ background: color }} aria-hidden="true" />
          <span className="vjs-fanous-cs-name">{names[name]}</span>
        </Choice>
      ))}
    </div>
  );
}

/** A font's name drawn in that font. Where the page's script shows little of it, letters of the other script too. */
function FontName({ font, name, lang }: { font: CaptionFont; name: string; lang: SupportedLanguage }) {
  const marks = font === VOWEL_MARKS_FONT;
  const face = marks ? VOWEL_MARKS_TILE : captionFace(font);
  return (
    <>
      <span className="vjs-fanous-cs-font-name" style={marks && lang !== 'ar' ? undefined : face}>{name}</span>
      {marks && <span className="vjs-fanous-cs-font-sample" lang="ar" dir="rtl" aria-hidden="true" style={face}>أَهْلًا</span>}
      {!marks && lang === 'ar' && <span className="vjs-fanous-cs-font-sample" lang="en" dir="ltr" aria-hidden="true" style={face}>Abc</span>}
    </>
  );
}

/** The sample caption, drawn as Video.js draws a cue. The vowel marks font draws Arabic, so its sample is Arabic. */
function Preview({ style, label, sample, lang }: { style: CaptionStyle; label: string; sample: { en: string; ar: string }; lang: SupportedLanguage }) {
  const look = captionLook(style);
  const marks = style.fontFamily === VOWEL_MARKS_FONT;
  const words: SupportedLanguage = marks ? 'ar' : lang;
  return (
    <div className="vjs-fanous-cs-preview" role="group" aria-label={label} data-testid="caption-style-preview">
      <Backdrop sun />
      <div className="vjs-fanous-cs-cue" lang={words} dir={words === 'ar' ? 'rtl' : 'ltr'} style={{ ...look.band, '--cs-size': style.fontPercent } as CSSProperties}>
        <div style={{ ...look.text, ...captionFace(style.fontFamily), ...(marks ? { display: 'inline-block' } : {}) }} data-testid="caption-style-sample">{sample[words]}</div>
      </div>
    </div>
  );
}

/** A still with bright and dark parts, so a missing background or edge shows what it does */
function Backdrop({ sun = false }: { sun?: boolean }) {
  const id = useId();
  return (
    <svg className="vjs-fanous-cs-backdrop" viewBox="0 0 320 140" preserveAspectRatio="xMidYMax slice" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}-sky`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2f6f9f" />
          <stop offset=".55" stopColor="#9cc3cf" />
          <stop offset="1" stopColor="#f6d9a8" />
        </linearGradient>
        <linearGradient id={`${id}-sand`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e9bd7c" />
          <stop offset="1" stopColor="#9a6234" />
        </linearGradient>
      </defs>
      <rect width="320" height="140" fill={`url(#${id}-sky)`} />
      {sun && <circle cx="190" cy="45" r="13" fill="#fff3d2" />}
      <path d="M0 88 52 58l30 20 44-34 46 38 40-22 52 30 56-20v70H0z" fill="#5d7f92" />
      <path d="M0 104c44-20 84-16 128-2s92 10 192-14v52H0z" fill={`url(#${id}-sand)`} />
      <path d="M0 124c60-16 118-12 172-3s98 7 148-5v24H0z" fill="#6f4324" />
    </svg>
  );
}
