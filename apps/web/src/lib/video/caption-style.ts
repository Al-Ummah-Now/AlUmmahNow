/**
 * Caption style: what a viewer can choose, and what each choice looks like (docs/specs/VIDEO-PLAYER.md
 * section 5, Caption style). The window is ours (components/VideoPlayer/CaptionStyleDialog.tsx); the
 * values are Video.js's own. Its TextTrackSettings component keeps them (in form fields that are never
 * shown), draws the captions with them and stores them on the device, so a choice saved by an earlier
 * version still loads. Vowel marks on Arabic captions are an option of ours beside those values, as in
 * the apps, with a key of its own (caption-font.ts draws them).
 *
 * `captionLook` gives the same CSS Video.js puts on a cue (text-track-display.js updateDisplayState),
 * for the samples in the window. e2e/player/caption-style.spec.ts holds the two together.
 */
import type { CSSProperties } from 'react';

/** Where Video.js keeps the choices on the device */
export const SAVED_STYLE_KEY = 'vjs-text-track-settings';

/** '1' while Arabic captions get vowel marks */
export const SAVED_VOWEL_MARKS_KEY = 'aun.player.caption-vowel-marks';

export const VOWEL_MARKS_FAMILY = 'Tashkeel Captions';

/** The eight colours Video.js offers, light to dark: each is red, green and blue fully on or off. */
const CHANNELS = {
  white: [1, 1, 1],
  yellow: [1, 1, 0],
  cyan: [0, 1, 1],
  green: [0, 1, 0],
  magenta: [1, 0, 1],
  red: [1, 0, 0],
  blue: [0, 0, 1],
  black: [0, 0, 0],
} as const;
export type CaptionColorName = keyof typeof CHANNELS;
type Digit<On> = On extends 1 ? 'F' : '0';
type ValueOf<C> = C extends readonly [infer R, infer G, infer B] ? `#${Digit<R>}${Digit<G>}${Digit<B>}` : never;
export type CaptionColor = ValueOf<(typeof CHANNELS)[CaptionColorName]>;

/** Video.js's option value for a colour, letter for letter: it matches them exactly */
const valueOf = <N extends CaptionColorName>(name: N) => `#${CHANNELS[name].map((on) => (on ? 'F' : '0')).join('')}` as ValueOf<(typeof CHANNELS)[N]>;
export const CAPTION_COLORS: readonly (readonly [CaptionColor, CaptionColorName])[] = (Object.keys(CHANNELS) as CaptionColorName[]).map((name) => [valueOf(name), name] as const);

export const CAPTION_SIZES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3, 4] as const;
export type CaptionSize = (typeof CAPTION_SIZES)[number];

export const CAPTION_FONTS = [
  'proportionalSansSerif',
  'proportionalSerif',
  'monospaceSansSerif',
  'monospaceSerif',
  'casual',
  'script',
  'small-caps',
] as const;
export type CaptionFont = (typeof CAPTION_FONTS)[number];

export const CAPTION_EDGES = ['none', 'uniform', 'dropshadow', 'raised', 'depressed'] as const;
export type CaptionEdge = (typeof CAPTION_EDGES)[number];

export const CAPTION_OPACITIES = ['0', '0.5', '1'] as const;
export type CaptionOpacity = (typeof CAPTION_OPACITIES)[number];
/** Video.js has no fully transparent text */
export const TEXT_OPACITIES = ['0.5', '1'] as const;

/** Every choice, under Video.js's names, and the vowel marks. "Window" is the band behind the whole caption. */
export interface CaptionStyle {
  fontPercent: CaptionSize;
  fontFamily: CaptionFont;
  /** Arabic captions are drawn with vowel marks, whatever the font */
  vowelMarks: boolean;
  color: CaptionColor;
  textOpacity: (typeof TEXT_OPACITIES)[number];
  backgroundColor: CaptionColor;
  backgroundOpacity: CaptionOpacity;
  edgeStyle: CaptionEdge;
  windowColor: CaptionColor;
  windowOpacity: CaptionOpacity;
}

/** Video.js's defaults, field by field: what captions look like until the viewer changes something */
export const USUAL_STYLE: CaptionStyle = {
  fontPercent: 1,
  fontFamily: 'proportionalSansSerif',
  vowelMarks: false,
  color: valueOf('white'),
  textOpacity: '1',
  backgroundColor: valueOf('black'),
  backgroundOpacity: '1',
  edgeStyle: 'none',
  windowColor: valueOf('black'),
  windowOpacity: '0',
};

const COLOR_VALUES = CAPTION_COLORS.map(([value]) => value);
const ALLOWED: { [K in keyof CaptionStyle]: readonly CaptionStyle[K][] } = {
  fontPercent: CAPTION_SIZES,
  fontFamily: CAPTION_FONTS,
  vowelMarks: [false, true],
  color: COLOR_VALUES,
  textOpacity: TEXT_OPACITIES,
  backgroundColor: COLOR_VALUES,
  backgroundOpacity: CAPTION_OPACITIES,
  edgeStyle: CAPTION_EDGES,
  windowColor: COLOR_VALUES,
  windowOpacity: CAPTION_OPACITIES,
};

/** Video.js's values with the vowel marks option, as a full style; what is missing or unknown is the usual. */
export function styleFromValues(values: Record<string, unknown> | null | undefined): CaptionStyle {
  const style = { ...USUAL_STYLE } as Record<string, unknown>;
  for (const key of Object.keys(ALLOWED) as (keyof CaptionStyle)[]) {
    if ((ALLOWED[key] as readonly unknown[]).includes(values?.[key])) style[key] = values![key];
  }
  return style as unknown as CaptionStyle;
}

/** The style as Video.js returns and stores it: without the vowel marks option, no edge and the 100% size. */
export function valuesFromStyle(style: CaptionStyle): Record<string, unknown> {
  const { edgeStyle, fontPercent, vowelMarks: _own, ...rest } = style;
  return { ...rest, ...(edgeStyle === 'none' ? {} : { edgeStyle }), ...(fontPercent === 1 ? {} : { fontPercent }) };
}

/** The part of Video.js's TextTrackSettings used here */
export interface CaptionSettingsStore {
  getValues(): Record<string, unknown>;
  setValues(values: Record<string, unknown>): void;
  setDefaults(): void;
  saveSettings(): void;
  updateDisplay(): void;
  /** Ours, beside Video.js's values (caption-font.ts reads the saved one when the player starts) */
  vowelMarks?: boolean;
}

export const captionStyleOf = (settings: CaptionSettingsStore): CaptionStyle => styleFromValues({ ...settings.getValues(), vowelMarks: settings.vowelMarks });

/** Shows the style on the video now and keeps it on the device. */
export function applyCaptionStyle(settings: CaptionSettingsStore, style: CaptionStyle): void {
  // setValues skips what is left out, so an edge or a size would stay: start from the defaults
  settings.setDefaults();
  settings.setValues(valuesFromStyle(style));
  settings.saveSettings();
  settings.vowelMarks = style.vowelMarks;
  saveVowelMarks(style.vowelMarks);
  settings.updateDisplay();
}

/* ---------- Ready-made looks ---------- */

type LookStyle = Omit<CaptionStyle, 'fontPercent' | 'fontFamily' | 'vowelMarks'>;
const usualLook: LookStyle = (({ fontPercent: _size, fontFamily: _font, vowelMarks: _marks, ...look }) => look)(USUAL_STYLE);

export const CAPTION_LOOKS = {
  usual: usualLook,
  contrast: { ...usualLook, color: valueOf('yellow') },
  soft: { ...usualLook, backgroundOpacity: '0.5' },
  // An outline keeps the words readable over a bright picture
  clear: { ...usualLook, backgroundOpacity: '0', edgeStyle: 'uniform' },
} as const satisfies Record<string, LookStyle>;
export type CaptionLookName = keyof typeof CAPTION_LOOKS;

/** The ready-made look a style is, whatever its size and font. A colour nobody can see does not count. */
export function lookOf(style: CaptionStyle): CaptionLookName | undefined {
  const same = (look: LookStyle) =>
    (Object.keys(look) as (keyof LookStyle)[]).every((key) => {
      if (key === 'backgroundColor' && style.backgroundOpacity === '0') return true;
      if (key === 'windowColor' && style.windowOpacity === '0') return true;
      return look[key] === style[key];
    });
  return (Object.keys(CAPTION_LOOKS) as CaptionLookName[]).find((name) => same(CAPTION_LOOKS[name]));
}

/* ---------- What a style looks like ---------- */

const FACES: Record<CaptionFont, CSSProperties> = {
  proportionalSansSerif: { fontFamily: 'sans-serif' },
  proportionalSerif: { fontFamily: 'serif' },
  monospaceSansSerif: { fontFamily: '"Andale Mono", "Lucida Console", monospace' },
  monospaceSerif: { fontFamily: '"Courier New", monospace' },
  casual: { fontFamily: '"Comic Sans MS", Impact, fantasy' },
  script: { fontFamily: '"Monotype Corsiva", cursive' },
  'small-caps': { fontFamily: 'sans-serif', fontVariant: 'small-caps' },
};
export const captionFace = (font: CaptionFont): CSSProperties => FACES[font];
export const VOWEL_MARKS_FACE: CSSProperties = { fontFamily: `'${VOWEL_MARKS_FAMILY}', sans-serif` };

/** Video.js's two greys for the edges */
const grey = (level: number) => `rgb(${level}, ${level}, ${level})`;
const DARK = grey(0x22);
const LIGHT = grey(0xcc);
const EDGE_SHADOWS: Record<CaptionEdge, string | undefined> = {
  none: undefined,
  dropshadow: `2px 2px 3px ${DARK}, 2px 2px 4px ${DARK}, 2px 2px 5px ${DARK}`,
  raised: `1px 1px ${DARK}, 2px 2px ${DARK}, 3px 3px ${DARK}`,
  depressed: `1px 1px ${LIGHT}, 0 1px ${LIGHT}, -1px -1px ${DARK}, 0 -1px ${DARK}`,
  uniform: `0 0 4px ${DARK}, 0 0 4px ${DARK}, 0 0 4px ${DARK}, 0 0 4px ${DARK}`,
};

const rgba = (color: CaptionColor, opacity: string): string => {
  const [r, g, b] = [...color.slice(1)].map((digit) => parseInt(digit + digit, 16));
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
};

/** The CSS of a cue in this style: the band across the video, and the words on it. */
export function captionLook(style: LookStyle): { band: CSSProperties; text: CSSProperties } {
  return {
    band: { backgroundColor: rgba(style.windowColor, style.windowOpacity) },
    text: {
      color: rgba(style.color, style.textOpacity),
      backgroundColor: rgba(style.backgroundColor, style.backgroundOpacity),
      textShadow: EDGE_SHADOWS[style.edgeStyle],
    },
  };
}

/* ---------- The vowel marks option on the device ---------- */

function savedValues(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SAVED_STYLE_KEY) ?? '{}');
    return saved && typeof saved === 'object' ? { ...saved } : {};
  } catch {
    return {};
  }
}

/** What an earlier version saved as the font when vowel marks were one of the fonts */
const EARLIER_FONT = 'vowel-marks';

/** The saved option. The earlier version's font counts too, and as the newest: saving here removes it. */
export function savedVowelMarks(): boolean {
  if (savedValues().fontFamily === EARLIER_FONT) return true;
  try {
    return window.localStorage.getItem(SAVED_VOWEL_MARKS_KEY) === '1';
  } catch {
    return false;
  }
}

/** Keeps the option, and leaves the font and the other choices as they are. */
export function saveVowelMarks(on: boolean): void {
  const { fontFamily, ...others } = savedValues();
  try {
    if (on) window.localStorage.setItem(SAVED_VOWEL_MARKS_KEY, '1');
    else window.localStorage.removeItem(SAVED_VOWEL_MARKS_KEY);
    if (fontFamily === EARLIER_FONT) window.localStorage.setItem(SAVED_STYLE_KEY, JSON.stringify(others));
  } catch {
    // Storage blocked: the choice lasts until the page closes
  }
}
