// The hero surface (components.hero: a channel's header, the home hero) and the secondary text on it.
//
// The hero paints a theme's own gradient (materials: --m-hero), often with the primary colour mixed in
// (a glow, a tinted start), so it is not one of the page's surfaces the text roles are checked on. A
// channel's design changes those colours too. Secondary text there (a channel's handle, its description)
// uses --fanous-hero-text-muted: the theme's muted text where it already reads at 4.5:1 on every colour
// the hero can show, otherwise moved toward the primary text (then toward black or white) until it does.
import { contrastRatio } from './contrast.ts';

/** The custom property secondary text on the hero reads */
export const HERO_TEXT_MUTED_VAR = '--fanous-hero-text-muted';

type Rgba = [number, number, number, number];
const HEX6 = /^#[0-9a-f]{6}$/i;
const HEX8 = /^#[0-9a-f]{8}$/i;
const NAMED: Record<string, Rgba> = { white: [255, 255, 255, 1], black: [0, 0, 0, 1], transparent: [0, 0, 0, 0] };

/** Splits at `sep` outside parentheses. */
function splitTop(value: string, sep = ','): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === sep && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out.filter(Boolean);
}

const hexToRgba = (hex: string): Rgba => {
  const h = hex.toLowerCase();
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(1), n(3), n(5), HEX8.test(h) ? n(7) / 255 : 1];
};
const toHex = ([r, g, b]: Rgba) => `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;

/** `a` over `b`, as a browser composites (b opaque or not). */
function over(a: Rgba, b: Rgba): Rgba {
  const alpha = a[3] + b[3] * (1 - a[3]);
  if (alpha === 0) return [0, 0, 0, 0];
  const ch = (i: number) => (a[i] * a[3] + b[i] * b[3] * (1 - a[3])) / alpha;
  return [ch(0), ch(1), ch(2), alpha];
}

/** Premultiplied interpolation (a gradient between stops, color-mix in srgb). */
function mix(a: Rgba, b: Rgba, t: number): Rgba {
  const alpha = a[3] * t + b[3] * (1 - t);
  if (alpha === 0) return [0, 0, 0, 0];
  const ch = (i: number) => (a[i] * a[3] * t + b[i] * b[3] * (1 - t)) / alpha;
  return [ch(0), ch(1), ch(2), alpha];
}

type Lookup = (ref: string) => string | undefined;

/** One colour: #hex, a named colour, a {color.x} / {brand.x} reference, or color-mix(in srgb, …). Null: not a colour. */
function colour(expr: string, lookup: Lookup): Rgba | null {
  const e = expr.trim();
  const ref = /^\{((?:color|brand)\.[a-zA-Z0-9]+)\}$/.exec(e);
  if (ref) {
    const hex = lookup(ref[1]);
    return hex && (HEX6.test(hex) || HEX8.test(hex)) ? hexToRgba(hex) : null;
  }
  if (HEX6.test(e) || HEX8.test(e)) return hexToRgba(e);
  if (NAMED[e.toLowerCase()]) return NAMED[e.toLowerCase()];
  const m = /^color-mix\(\s*in\s+srgb\s*,([\s\S]*)\)$/i.exec(e);
  if (!m) return null;
  const parts = splitTop(m[1]);
  if (parts.length !== 2) return null;
  const parsed = parts.map((p) => {
    const pct = /\s(-?[0-9.]+)%$/.exec(p);
    return { c: colour(pct ? p.slice(0, pct.index) : p, lookup), pct: pct ? Number(pct[1]) / 100 : null };
  });
  const [a, b] = parsed;
  if (!a.c || !b.c) return null;
  const pa = a.pct ?? (b.pct === null ? 0.5 : 1 - b.pct);
  const pb = b.pct ?? 1 - pa;
  const total = pa + pb;
  if (total <= 0) return null;
  const mixed = mix(a.c, b.c, pa / total);
  // Percentages adding up to less than 100% leave the rest transparent
  return total < 1 ? [mixed[0], mixed[1], mixed[2], mixed[3] * total] : mixed;
}

/** A gradient stop's colour (its positions after it), or the whole layer as one colour. */
function stopColour(stop: string, lookup: Lookup): Rgba | null {
  const s = stop.trim();
  if (/^color-mix\(/i.test(s)) {
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0) return colour(s.slice(0, i + 1), lookup);
    }
    return null;
  }
  return colour(s.split(/\s+/)[0], lookup);
}

/** The colours one background layer shows, along its stops (with points between them). */
function layerColours(layer: string, lookup: Lookup): Rgba[] | null {
  const g = /^(?:repeating-)?(?:linear|radial|conic)-gradient\(([\s\S]*)\)$/i.exec(layer.trim());
  if (!g) {
    const c = colour(layer, lookup);
    return c ? [c] : null;
  }
  const stops = splitTop(g[1]).map((s) => stopColour(s, lookup)).filter((c): c is Rgba => c !== null);
  if (!stops.length) return null;
  const out: Rgba[] = [];
  for (let i = 0; i < stops.length; i++) {
    out.push(stops[i]);
    if (i + 1 < stops.length) for (const t of [0.75, 0.5, 0.25]) out.push(mix(stops[i], stops[i + 1], t));
  }
  return out;
}

/**
 * Every colour the hero background can show (#rrggbb): its bottom layer's stops over the page colour,
 * then each layer above composited over those (and not, where that layer is transparent). Null when the
 * value isn't one this understands (an image, var()): the caller falls back to the page's surfaces.
 */
export function heroColours(background: string | undefined, lookup: Lookup, page: string): string[] | null {
  if (!background) return null;
  const layers = splitTop(background).map((l) => layerColours(l, lookup));
  if (!layers.length || layers.some((l) => l === null)) return null;
  const base = hexToRgba(page);
  let shown: Rgba[] = layers[layers.length - 1]!.map((c) => over(c, base));
  for (let i = layers.length - 2; i >= 0; i--) {
    const next: Rgba[] = [];
    for (const under of shown) {
      next.push(under);
      for (const c of layers[i]!) next.push(over(c, under));
    }
    shown = next;
  }
  return [...new Set(shown.map(toHex))];
}

const minRatio = (hex: string, against: readonly string[]) => Math.min(...against.map((b) => contrastRatio(hex, b)));
const mixHex = (a: string, b: string, t: number) => toHex(mix(hexToRgba(a), hexToRgba(b), t));

/**
 * Secondary text that reads at `min` on every colour under it: `muted` where it does; otherwise moved
 * toward `strong` (the primary text) in small steps, then toward black or white, whichever reads better.
 */
export function readableMuted(muted: string, strong: string, under: readonly string[], min = 4.5): string {
  const ok = (c: string) => minRatio(c, under) >= min - 1e-9;
  if (ok(muted)) return muted;
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const c = mixHex(strong, muted, Math.min(1, t));
    if (ok(c)) return c;
  }
  const extreme = minRatio('#000000', under) >= minRatio('#ffffff', under) ? '#000000' : '#ffffff';
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const c = mixHex(extreme, strong, Math.min(1, t));
    if (ok(c)) return c;
  }
  return extreme;
}

export interface HeroInput {
  /** The hero background for this mode (components.hero.style, or lightStyle in light mode) */
  background: string | undefined;
  /** {color.x} / {brand.x} → #rrggbb for this mode */
  lookup: Lookup;
  roles: Readonly<Record<string, string>>;
}

/** The colours the hero shows for one mode: its gradient, or the page's surfaces when it can't be read. */
export function heroUnder({ background, lookup, roles }: HeroInput): string[] {
  return heroColours(background, lookup, roles.background) ?? [roles.surface, roles.surfaceRaised, roles.heroStart, roles.heroEnd].filter((c): c is string => !!c);
}

/** Secondary text on the hero for one mode (--fanous-hero-text-muted), at 4.5:1 (7:1 with high contrast). */
export function heroTextMuted(input: HeroInput, min = 4.5): string {
  return readableMuted(input.roles.textMuted, input.roles.textPrimary, heroUnder(input), min);
}
