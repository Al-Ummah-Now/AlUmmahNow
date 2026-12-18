// Channel design (wiki AUN-CHANNEL-DESIGN §5): a channel's one theme colour repaints the parts of a
// theme package that the theme paints with its primary family, per component and per mode, and
// every repainted colour is clamped to the theme builder's own contrast rules (contrastIssues).
// What comes out can never be less readable than the theme itself: a colour that can't be fixed
// leaves that mode on the theme's own colours.
//
// The header, drawer and menus are platform chrome (CD-D7): they are never repainted.
import { BASE } from './base.generated.ts';
import { compilePackage, heroInput, resolveColor, resolvedColors } from './compile.ts';
import { HERO_TEXT_MUTED_VAR, heroTextMuted } from './hero.ts';
import { contrastRatio } from './contrast.ts';
import { MODES, type ByMode, type Mode, type ThemePackage } from './types.ts';
import { contrastIssues } from './validate.ts';

export type ChannelModes = 'both' | 'light' | 'dark';
export const CHANNEL_MODES: readonly ChannelModes[] = ['both', 'light', 'dark'];

export const modesOf = (modes: ChannelModes): Mode[] => (modes === 'both' ? [...MODES] : [modes]);

/** The theme's colour roles a channel colour replaces. */
export const ACCENT_ROLES = [
  'primary', 'onPrimary', 'primaryHover', 'onPrimaryHover', 'primaryPressed', 'onPrimaryPressed',
  'primaryEdge', 'primarySheen', 'link', 'accent', 'focusRing', 'focusGlow',
] as const;
type AccentRole = (typeof ACCENT_ROLES)[number];

/** Component sections that are platform chrome and keep the theme's colours (CD-D7). */
export const CHROME_SECTIONS = new Set(['header', 'drawer', 'menu', 'sidebar', 'upload', 'footer']);
/**
 * Component parts that are the channel's accent by what they are (tabs, links, controls), whatever
 * colour the theme wrote there: the role they follow.
 */
const ACCENT_PARTS: Record<string, Record<string, AccentRole>> = {
  tabs: { activeText: 'link', indicator: 'primaryEdge' },
  link: { text: 'link' },
  player: { progress: 'primaryEdge' },
  input: { checkOn: 'primaryEdge', switchOn: 'primaryEdge', focusRing: 'focusRing' },
};

/** Compiled custom properties of the chrome: never part of a channel's tokens. */
const CHROME_VAR = /^--(fanous-c-(nav|drawer|menu|upload|footer)-|aun-header|fanous-header)/;

const HEX = /^#[0-9a-f]{6}$/;

// ---------------------------------------------------------------- OKLCH (Björn Ottosson's OKLab)

type Rgb = [number, number, number];
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function hexToRgb(hex: string): Rgb {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;
}
function rgbToHex(rgb: Rgb): string {
  return `#${rgb.map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('')}`;
}

export interface Oklch { l: number; c: number; h: number }

export function hexToOklch(hex: string): Oklch {
  const [r, g, b] = hexToRgb(hex).map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: L, c: Math.hypot(A, B), h: Math.atan2(B, A) };
}

function oklchToLinear({ l: L, c, h }: Oklch): Rgb {
  const A = c * Math.cos(h);
  const B = c * Math.sin(h);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (rgb: Rgb) => rgb.every((v) => v >= -1e-4 && v <= 1 + 1e-4);

/** OKLCH to #rrggbb, lowering chroma (never lightness or hue) until it fits sRGB. */
export function oklchToHex(color: Oklch): string {
  const l = Math.min(1, Math.max(0, color.l));
  let rgb = oklchToLinear({ ...color, l });
  if (!inGamut(rgb)) {
    let lo = 0;
    let hi = color.c;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklchToLinear({ l, c: mid, h: color.h }))) lo = mid;
      else hi = mid;
    }
    rgb = oklchToLinear({ l, c: lo, h: color.h });
  }
  return rgbToHex(rgb.map((v) => toGamma(Math.min(1, Math.max(0, v)))) as Rgb);
}

const shiftL = (hex: string, dl: number) => {
  const o = hexToOklch(hex);
  return oklchToHex({ ...o, l: o.l + dl });
};

const minRatio = (hex: string, against: readonly string[]) => Math.min(...against.map((b) => contrastRatio(hex, b)));

/**
 * The colour nearest to `hex` (in OKLCH lightness, keeping hue and as much chroma as fits) whose
 * contrast against every colour in `against` is at least `min`. Moves lightness in whichever
 * direction needs the smaller change; black or white, whichever is better, is the last resort.
 */
export function clampContrast(hex: string, against: readonly string[], min: number): string {
  if (!against.length || minRatio(hex, against) >= min) return hex;
  const o = hexToOklch(hex);
  const candidates: { hex: string; dl: number }[] = [];
  for (const end of [0, 1]) {
    const extreme = oklchToHex({ ...o, l: end });
    if (minRatio(extreme, against) < min) continue;
    let near = o.l;
    let far = end;
    for (let i = 0; i < 30; i++) {
      const mid = (near + far) / 2;
      if (minRatio(oklchToHex({ ...o, l: mid }), against) >= min) far = mid;
      else near = mid;
    }
    candidates.push({ hex: oklchToHex({ ...o, l: far }), dl: Math.abs(far - o.l) });
  }
  candidates.sort((a, b) => a.dl - b.dl);
  if (candidates[0]) return candidates[0].hex;
  return minRatio('#000000', against) >= minRatio('#ffffff', against) ? '#000000' : '#ffffff';
}

// ---------------------------------------------------------------- the repainted package

export interface AccentOptions {
  /** prefers-contrast: more: text needs 7:1 instead of 4.5:1 (CD-D6). */
  highContrast?: boolean;
}

export interface ContrastCheck { fg: string; bg: string; ratio: number; min: number }

export interface ChannelAccent {
  /** Custom properties that differ from the theme's, per enabled mode (chrome excluded). */
  vars: Partial<ByMode<Record<string, string>>>;
  /** The few colours apps use (native screens, share cards), per enabled mode. */
  tokens: Partial<ByMode<AccentTokens>>;
  /** The checks behind those colours, for Studio's contrast preview. */
  checks: Partial<ByMode<ContrastCheck[]>>;
  /** Modes whose colours were moved for readability. */
  clamped: Mode[];
  /** Modes the channel colour could not be applied to (the theme's own colours are used). */
  fellBack: Mode[];
}

export interface AccentTokens {
  primary: string;
  onPrimary: string;
  link: string;
  indicator: string;
  focusRing: string;
  accent: string;
}

const roleKind = Object.fromEntries(BASE.roles.map((r) => [r.name, r.role])) as Record<string, string>;

function surfacesOf(colors: { roles: Record<string, string> }): string[] {
  return BASE.roles.filter((r) => r.role === 'surface').map((r) => colors.roles[r.name]);
}

/** The accent family for one mode, each colour clamped against what it is painted on. */
function deriveRoles(pkg: ThemePackage, mode: Mode, accent: string, opts: AccentOptions): Record<AccentRole, string> {
  const colors = resolvedColors(pkg)[mode];
  const surfaces = surfacesOf(colors);
  const textMin = opts.highContrast ? 7 : 4.5;
  // The built-in themes hold their primary buttons to 7:1 (validate.ts); channels do too
  const onMin = 7;
  const darkInk = colors.roles.background < colors.roles.textPrimary ? colors.roles.background : pkg.tokens.brand.night?.toLowerCase() ?? '#000000';
  const inks = ['#ffffff', HEX.test(darkInk) && contrastRatio(darkInk, '#ffffff') > 7 ? darkInk : '#09151e'];

  // The ink (white or the theme's darkest) that needs the smallest change to the fill, preferring
  // a fill that still stands out 3:1 from the page
  const fillWithInk = (fill: string) => {
    const l0 = hexToOklch(fill).l;
    const options = inks.map((ink) => {
      const moved = clampContrast(fill, [ink], onMin);
      return { fill: moved, ink, dl: Math.abs(hexToOklch(moved).l - l0), stands: minRatio(moved, surfaces) >= 3 };
    });
    options.sort((a, b) => Number(b.stands) - Number(a.stands) || a.dl - b.dl);
    return options[0];
  };
  const base = fillWithInk(accent);
  // Hover and pressed step away from the ink, so both keep (and gain) contrast with it
  const away = contrastRatio(base.ink, '#ffffff') > contrastRatio(base.ink, '#000000') ? 1 : -1;
  const hover = clampContrast(shiftL(base.fill, 0.05 * away), [base.ink], onMin);
  const pressed = clampContrast(shiftL(base.fill, 0.1 * away), [base.ink], onMin);
  const ui = clampContrast(accent, surfaces, 3);
  const text = clampContrast(accent, surfaces, textMin);
  return {
    primary: base.fill,
    onPrimary: base.ink,
    primaryHover: hover,
    onPrimaryHover: base.ink,
    primaryPressed: pressed,
    onPrimaryPressed: base.ink,
    primaryEdge: ui,
    primarySheen: shiftL(base.fill, 0.15),
    link: text,
    accent: text,
    focusRing: ui,
    focusGlow: ui,
  };
}

type Slot = { kind: 'role'; mode: Mode; name: string } | { kind: 'part'; mode: Mode; section: string; part: string };

/** Keys that would reach Object.prototype if a package named a section or part after them. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setSlot(pkg: ThemePackage, slot: Slot, value: string) {
  if (UNSAFE_KEYS.has(slot.kind === 'role' ? slot.name : slot.section) || (slot.kind === 'part' && UNSAFE_KEYS.has(slot.part))) return;
  if (slot.kind === 'role') pkg.tokens.color[slot.mode][slot.name] = value;
  else pkg.components[slot.section].colors![slot.mode][slot.part] = value;
}

/**
 * Compiled CSS without comments and without @media blocks (reduced motion and the like), in one
 * linear pass: no backtracking regex over library input.
 */
function stripCommentsAndMedia(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 2;
      continue;
    }
    if (css.startsWith('@media', i)) {
      const open = css.indexOf('{', i);
      if (open < 0) break;
      let depth = 1;
      let j = open + 1;
      while (j < css.length && depth > 0) {
        if (css.startsWith('/*', j)) {
          const end = css.indexOf('*/', j + 2);
          j = end < 0 ? css.length : end + 2;
          continue;
        }
        if (css[j] === '{') depth++;
        else if (css[j] === '}') depth--;
        j++;
      }
      i = j;
      continue;
    }
    out += css[i];
    i++;
  }
  return out;
}

/**
 * A copy of `pkg` with the channel colour applied to the enabled modes, and which colour slots it
 * repainted. Component colours painted with an accent role (by reference or the same colour) follow
 * the new role; chrome sections are left alone.
 */
export function accentPackage(pkg: ThemePackage, accent: string, modes: Mode[], opts: AccentOptions = {}) {
  const out = structuredClone(pkg);
  const repainted: Slot[] = [];
  const original = resolvedColors(pkg);
  for (const mode of modes) {
    if (mode !== 'light' && mode !== 'dark') continue;
    const derived = deriveRoles(pkg, mode, accent, opts);
    for (const role of ACCENT_ROLES) {
      out.tokens.color[mode][role] = derived[role];
      repainted.push({ kind: 'role', mode, name: role });
    }
    followRoles(pkg, out, mode, ACCENT_ROLES, original[mode].roles, repainted, ACCENT_PARTS);
  }
  return { pkg: out, repainted };
}

/**
 * Points the non-chrome component parts of `mode` that are painted with one of `roles` (by
 * reference, or with the same colour as the role had in `originalRoles`) at the role itself, so they
 * follow its new value. `named` parts follow a role by what they are, whatever the theme wrote there.
 */
function followRoles(
  pkg: ThemePackage, out: ThemePackage, mode: Mode, roles: readonly string[], originalRoles: Record<string, string>, repainted: Slot[],
  named: Record<string, Record<string, string>> = {},
) {
  const byColor = new Map<string, string>();
  for (const role of roles) if (!byColor.has(originalRoles[role])) byColor.set(originalRoles[role], role);
  for (const [section, body] of Object.entries(out.components)) {
    if (CHROME_SECTIONS.has(section) || UNSAFE_KEYS.has(section)) continue;
    const colors = body.colors?.[mode];
    if (!colors) continue;
    for (const [part, raw] of Object.entries(colors)) {
      if (UNSAFE_KEYS.has(part)) continue;
      const follows = named[section]?.[part];
      if (follows) {
        colors[part] = `{color.${follows}}`;
        repainted.push({ kind: 'part', mode, section, part });
        continue;
      }
      const ref = /^\{color\.([a-zA-Z0-9]+)\}$/.exec(raw);
      if (ref && roles.includes(ref[1])) {
        repainted.push({ kind: 'part', mode, section, part });
        continue;
      }
      if (ref) continue; // another role: the theme's own
      let resolved: string;
      try {
        resolved = /^\{brand\.([a-zA-Z0-9]+)\}$/.test(raw) ? pkg.tokens.brand[raw.slice(7, -1)].toLowerCase() : raw.toLowerCase();
      } catch {
        continue;
      }
      const role = byColor.get(resolved);
      if (!role) continue;
      colors[part] = `{color.${role}}`;
      repainted.push({ kind: 'part', mode, section, part });
    }
  }
}

const issueKey = (i: { path: string; params?: Record<string, unknown> }) => `${i.path}|${String(i.params?.background ?? '')}`;

/** Parses contrastIssues' path back into a slot. */
function slotOfPath(path: string): Slot | null {
  const role = /^tokens\.color\.(light|dark)\.([a-zA-Z0-9]+)$/.exec(path);
  if (role) return { kind: 'role', mode: role[1] as Mode, name: role[2] };
  const part = /^components\.([a-zA-Z0-9]+)\.colors\.(light|dark)\.([a-zA-Z0-9]+)$/.exec(path);
  if (part) return { kind: 'part', mode: part[2] as Mode, section: part[1], part: part[3] };
  return null;
}

/**
 * Fixes every contrast issue the repainting introduced (one the theme itself doesn't have) by
 * clamping the repainted colour against its background. Returns false when issues remain.
 */
function clampIssues(base: ThemePackage, pkg: ThemePackage, modes: Mode[], textFloor = 0): boolean {
  const known = new Set(contrastIssues(base, true).map(issueKey));
  const surfaceNames = BASE.roles.filter((r) => r.role === 'surface').map((r) => r.name);
  for (let round = 0; round < 8; round++) {
    const fresh = contrastIssues(pkg, true).filter((i) => !known.has(issueKey(i)) && modes.some((m) => i.path.includes(`.${m}.`)));
    if (!fresh.length) return true;
    const colors = resolvedColors(pkg);
    for (const issue of fresh) {
      const slot = slotOfPath(issue.path);
      const p = issue.params as { color: string; background: string; min: number } | undefined;
      if (!slot || !p) continue;
      const mode = slot.mode;
      const fg = slot.kind === 'role' ? colors[mode].roles[slot.name] : colors[mode].parts[p.color];
      const bg = colors[mode].roles[p.background] ?? colors[mode].parts[p.background];
      if (!fg || !bg) continue;
      // A text role keeps the floor it was derived to (7:1 with high contrast) on every surface, not
      // just the gate's 4.5:1 against the one background of this issue
      if (textFloor && slot.kind === 'role' && roleKind[slot.name] === 'text') {
        const against = [bg, ...surfaceNames.map((n) => colors[mode].roles[n])];
        const floored = clampContrast(fg, against, Math.max(p.min, textFloor));
        setSlot(pkg, slot, minRatio(floored, [bg]) >= p.min ? floored : clampContrast(fg, [bg], p.min));
        continue;
      }
      setSlot(pkg, slot, clampContrast(fg, [bg], p.min));
    }
  }
  return contrastIssues(pkg, true).every((i) => known.has(issueKey(i)) || !modes.some((m) => i.path.includes(`.${m}.`)));
}

/** Custom-property declarations of compiled CSS, by the mode their block applies to. */
function declarationsByMode(css: string): ByMode<Map<string, string>> {
  const out: ByMode<Map<string, string>> = { light: new Map(), dark: new Map() };
  const shared = new Map<string, string>();
  // Comments and media-conditioned rules (reduced motion) are not the theme's tokens
  const plain = stripCommentsAndMedia(css);
  const block = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = block.exec(plain); m; m = block.exec(plain)) {
    const selector = m[1].trim();
    if (selector.startsWith('@') || /\s\S/.test(selector.replace(/,\s*/g, ',').replace(/html\[data-theme='[^']+'\](\.dark|:not\(\.dark\))?/g, 'X'))) {
      // Rules for descendants (header controls, menus) are not tokens
      continue;
    }
    const target = selector.includes(':not(.dark)') ? out.light : selector.includes('.dark') ? out.dark : shared;
    for (const decl of m[2].split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) continue;
      const name = decl.slice(0, at).trim();
      if (!name.startsWith('--')) continue;
      target.set(name, decl.slice(at + 1).trim());
    }
  }
  for (const mode of MODES) for (const [k, v] of shared) if (!out[mode].has(k)) out[mode].set(k, v);
  return out;
}

const compileVars = (pkg: ThemePackage) => {
  const css = compilePackage(pkg).css;
  return declarationsByMode(css);
};

/**
 * With high contrast, secondary text on the hero reads at 7:1 (a compiled theme's is 4.5:1, hero.ts):
 * the channel's value wherever that differs from the theme's own.
 */
function heroMore(applied: ThemePackage, before: ByMode<Map<string, string>>, enabled: readonly Mode[], vars: ChannelAccent['vars'], opts: AccentOptions) {
  if (!opts.highContrast) return;
  const colors = resolvedColors(applied);
  for (const mode of enabled) {
    const value = heroTextMuted(heroInput(applied, mode, colors[mode].roles), 7);
    const own = { ...(vars[mode] ?? {}) };
    // The theme's own value already reads at 7:1: no channel value (not even the 4.5:1 one compiled for the design)
    if (value === before[mode]?.get(HERO_TEXT_MUTED_VAR)) delete own[HERO_TEXT_MUTED_VAR];
    else own[HERO_TEXT_MUTED_VAR] = value;
    vars[mode] = own;
  }
}

/**
 * The channel's theme colour on `pkg`, for the enabled modes: the custom properties to set on the
 * channel's content, the summary tokens and their checks. Every colour passes the same contrast
 * rules as a built-in theme. Null accent: the theme's own colours (empty vars).
 */
export function deriveChannelAccent(pkg: ThemePackage, accent: string | null, modes: ChannelModes, opts: AccentOptions = {}): ChannelAccent {
  const enabled = modesOf(modes);
  const result: ChannelAccent = { vars: {}, tokens: {}, checks: {}, clamped: [], fellBack: [] };
  const accentHex = accent && HEX.test(accent.toLowerCase()) ? accent.toLowerCase() : null;
  let applied: ThemePackage = pkg;
  if (accentHex) {
    const painted = accentPackage(pkg, accentHex, enabled, opts);
    const ok = clampIssues(pkg, painted.pkg, enabled);
    if (ok) applied = painted.pkg;
    else result.fellBack.push(...enabled);
  }
  const before = compileVars(pkg);
  const after = applied === pkg ? before : compileVars(applied);
  const colors = resolvedColors(applied);
  for (const mode of enabled) {
    const vars: Record<string, string> = {};
    for (const [name, value] of after[mode]) {
      if (CHROME_VAR.test(name) || before[mode].get(name) === value) continue;
      vars[name] = value;
    }
    result.vars[mode] = vars;
    heroMore(applied, before, [mode], result.vars, opts);
    const r = colors[mode].roles;
    const parts = colors[mode].parts;
    const surfaces = surfacesOf(colors[mode]);
    result.tokens[mode] = {
      primary: r.primary,
      onPrimary: r.onPrimary,
      link: r.link,
      indicator: parts['tabs.indicator'] ?? r.accent,
      focusRing: r.focusRing,
      accent: r.accent,
    };
    const textMin = opts.highContrast ? 7 : 4.5;
    const worst = (fg: string, min: number): ContrastCheck => {
      const named = BASE.roles.filter((x) => x.role === 'surface').map((x) => x.name);
      let pick: ContrastCheck = { fg, bg: named[0], ratio: Infinity, min };
      surfaces.forEach((s, i) => {
        const ratio = contrastRatio(r[fg] ?? fg, s);
        if (ratio < pick.ratio) pick = { fg, bg: named[i], ratio, min };
      });
      return pick;
    };
    result.checks[mode] = [
      { fg: 'onPrimary', bg: 'primary', ratio: contrastRatio(r.onPrimary, r.primary), min: 7 },
      worst('link', textMin),
      worst('accent', textMin),
      worst('focusRing', 3),
      worst('primaryEdge', 3),
      { fg: 'tabs.indicator', bg: 'tabs.bg', ratio: contrastRatio(parts['tabs.indicator'], parts['tabs.bg']), min: 3 },
    ];
    // The creator sees "Adjusted for readability" when what ships isn't the colour they picked
    if (accentHex && applied !== pkg && (r.link !== accentHex || r.primary !== accentHex)) result.clamped.push(mode);
  }
  return result;
}

/** Kinds of colour roles, for callers that label checks. */
export const accentRoleKind = (role: string) => roleKind[role];

/**
 * CSS for a channel's content: its accent variables per enabled mode under `scope`, the normal set
 * and the prefers-contrast: more set. Forced colours ignore author colours, so they need no rule.
 */
export function channelAccentCss(scope: string, modes: ChannelModes, normal: ChannelAccent['vars'], more?: ChannelAccent['vars']): string {
  const decls = (vars: Record<string, string> | undefined) =>
    Object.entries(vars ?? {})
      .filter(([k, v]) => /^--[a-z0-9-]+$/.test(k) && !/[;{}<>]/.test(v))
      .map(([k, v]) => `${k}:${v}`)
      .join(';');
  const blocks = (vars: ChannelAccent['vars']) =>
    modesOf(modes)
      .map((mode) => {
        const sel = modes === 'both' ? (mode === 'dark' ? `html.dark ${scope}` : `html:not(.dark) ${scope}`) : scope;
        const body = decls(vars[mode]);
        return body ? `${sel}{${body}}` : '';
      })
      .join('');
  const main = blocks(normal);
  const hc = more ? blocks(more) : '';
  if (!hc) return main;
  return `@media not (prefers-contrast: more){${main}}@media (prefers-contrast: more){${hc}}`;
}

// ---------------------------------------------------------------- the full channel design (v2)
//
// A channel may also choose its page's own colours per mode (background, cards, text, primary,
// secondary) and its feel (corners, surfaces). The same rule holds: every colour is clamped against
// what it is actually painted on, the theme builder's own contrast gate (contrastIssues) runs on the
// result, and a mode that can't be made readable keeps the theme's own colours. Chrome never changes.

/** One mode's chosen colours ('#rrggbb' or null: the theme's own). */
export interface ChannelPalette {
  background?: string | null;
  surface?: string | null;
  primary?: string | null;
  secondary?: string | null;
  text?: string | null;
}

export type ChannelCorners = 'sharp' | 'rounded' | 'pill';
export type ChannelSurfaces = 'solid' | 'tinted' | 'glass';

export interface ChannelDesignDeriveInput {
  modes: ChannelModes;
  accent: string | null;
  palette?: { light?: ChannelPalette | null; dark?: ChannelPalette | null } | null;
  style?: { corners?: ChannelCorners | null; surfaces?: ChannelSurfaces | null } | null;
  /** The page background image's strength per mode (0–1): clamped so text stays readable over it */
  backdrop?: { light?: { opacity: number } | null; dark?: { opacity: number } | null } | null;
}

export interface DesignTokens extends AccentTokens {
  background: string;
  surface: string;
  textPrimary: string;
  secondary: string;
}

export interface ChannelDesignDerived extends Omit<ChannelAccent, 'tokens'> {
  tokens: Partial<ByMode<DesignTokens>>;
  /**
   * The background image's strength per mode with a backdrop, lowered where needed so every text
   * colour stays 4.5:1 over the image's darkest and lightest areas; 0 = it can't be shown readably.
   * Also in vars as --aun-channel-backdrop-opacity.
   */
  backdropOpacity: Partial<ByMode<number>>;
}

/**
 * Corners: the radius scales the apps read (theme materials --r-*, theme tokens --fanous-radius-*,
 * the shared surfaces' --aun-radius-*: packages/fanous-tokens/surfaces/aun-surfaces.css). Menus
 * (--aun-radius-menu, --aun-radius-item) are shared with the header and stay the theme's (CD-D7);
 * --fanous-radius-full stays round (avatars).
 */
export const CORNER_VARS: Record<ChannelCorners, Record<string, string>> = {
  sharp: {
    '--r-sm': '2px', '--r-md': '4px', '--r-lg': '4px', '--r-xl': '6px', '--r-pill': '4px',
    '--fanous-radius-sm': '2px', '--fanous-radius-md': '4px', '--fanous-radius-lg': '4px', '--fanous-radius-xl': '6px',
    '--aun-radius-card': '4px', '--aun-radius-panel': '6px', '--aun-radius-button': '4px',
  },
  rounded: {
    '--r-sm': '6px', '--r-md': '10px', '--r-lg': '14px', '--r-xl': '20px', '--r-pill': '12px',
    '--fanous-radius-sm': '6px', '--fanous-radius-md': '10px', '--fanous-radius-lg': '14px', '--fanous-radius-xl': '20px',
    '--aun-radius-card': '16px', '--aun-radius-panel': '20px', '--aun-radius-button': '12px',
  },
  pill: {
    '--r-sm': '10px', '--r-md': '16px', '--r-lg': '22px', '--r-xl': '28px', '--r-pill': '999px',
    '--fanous-radius-sm': '10px', '--fanous-radius-md': '16px', '--fanous-radius-lg': '22px', '--fanous-radius-xl': '28px',
    '--aun-radius-card': '24px', '--aun-radius-panel': '28px', '--aun-radius-button': '999px',
  },
};

/**
 * Surfaces: the shared glass (aun-surfaces.css: --aun-glass-alpha, --aun-glass-blur; system.css maps
 * --m-blur and the cards' --m-card onto them). Tinted adds the checked tint per mode (tintedVars).
 */
export const SURFACE_VARS: Record<ChannelSurfaces, Record<string, string>> = {
  solid: { '--aun-glass-alpha': '100%', '--aun-glass-blur': 'none' },
  tinted: { '--aun-glass-alpha': '100%', '--aun-glass-blur': 'none' },
  glass: { '--aun-glass-alpha': '55%', '--aun-glass-blur': 'blur(20px) saturate(1.6)' },
};

const SURFACE_ROLES = BASE.roles.filter((r) => r.role === 'surface').map((r) => r.name);
const TEXT_ROLES = ['textPrimary', 'textSecondary', 'textMuted'] as const;
const PAGE_ROLES = [...SURFACE_ROLES, 'divider', 'outline'];

const isDark = (hex: string) => hexToOklch(hex).l < 0.5;
/** `hex` moved part of the way (t) toward `to` in OKLCH lightness, keeping its hue and chroma. */
const toward = (hex: string, to: string, t: number) => shiftL(hex, (hexToOklch(to).l - hexToOklch(hex).l) * t);

function mixHex(a: string, b: string, t: number): string {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex(x.map((v, i) => v * t + y[i] * (1 - t)) as Rgb);
}

const paletteHex = (v: unknown): string | null => (typeof v === 'string' && HEX.test(v.toLowerCase()) ? v.toLowerCase() : null);

function cleanPalette(p: ChannelPalette | null | undefined): Required<{ [K in keyof ChannelPalette]: string | null }> {
  return { background: paletteHex(p?.background), surface: paletteHex(p?.surface), primary: paletteHex(p?.primary), secondary: paletteHex(p?.secondary), text: paletteHex(p?.text) };
}

/** A fill and the ink (white or a dark ink) on it, the fill moved as little as needed for `min`. */
function fillAndInk(fill: string, darkInk: string, min: number): { fill: string; ink: string } {
  const l0 = hexToOklch(fill).l;
  return ['#ffffff', darkInk]
    .map((ink) => {
      const moved = clampContrast(fill, [ink], min);
      return { fill: moved, ink, dl: Math.abs(hexToOklch(moved).l - l0) };
    })
    .sort((a, b) => a.dl - b.dl)[0];
}

/**
 * One mode of `work` (a copy of `pkg`) repainted with the channel's palette and primary colour.
 * Returns false when there is nothing to change in this mode.
 */
function paintMode(pkg: ThemePackage, work: ThemePackage, mode: Mode, p: ReturnType<typeof cleanPalette>, accent: string | null, opts: AccentOptions): boolean {
  const original = resolvedColors(pkg)[mode].roles;
  const textMin = opts.highContrast ? 7 : 4.5;
  const roles = work.tokens.color[mode];
  const repainted: Slot[] = [];
  const surfacesChanged = !!(p.background || p.surface);

  // The chrome keeps the theme's colours (CD-D7): its parts that name a page role are pinned to that
  // role's colour now, so they don't follow the channel's palette
  for (const section of CHROME_SECTIONS) {
    const colors = work.components[section]?.colors?.[mode];
    if (!colors) continue;
    for (const [part, raw] of Object.entries(colors)) {
      const ref = /^\{color\.([a-zA-Z0-9]+)\}$/.exec(raw);
      if (ref && !UNSAFE_KEYS.has(part) && original[ref[1]]) colors[part] = original[ref[1]];
    }
  }

  // Surfaces: the page and cards as chosen; the rest (cards with only a background, raised panels,
  // the hero band) harmonised from them
  const derivedSurfaces: string[] = [];
  if (surfacesChanged) {
    const background = p.background ?? original.background;
    const dark = isDark(background);
    const up = dark ? 1 : -1;
    roles.background = background;
    if (p.surface) roles.surface = p.surface;
    else if (p.background) {
      roles.surface = shiftL(background, dark ? 0.05 : 0.03);
      derivedSurfaces.push('surface');
    }
    const surface = resolveColor(work, mode, roles.surface);
    roles.surfaceRaised = shiftL(surface, dark ? 0.045 : -0.025);
    derivedSurfaces.push('surfaceRaised');
    if (p.background) {
      roles.heroStart = shiftL(background, 0.035 * up);
      roles.heroEnd = shiftL(background, 0.015 * up);
      derivedSurfaces.push('heroStart', 'heroEnd');
    }
    roles.divider = toward(surface, dark ? '#ffffff' : '#000000', 0.16);
    followRoles(pkg, work, mode, PAGE_ROLES, original, repainted);
  }

  // Text: the chosen colour, or the theme's, readable on every surface
  const surfaces = () => SURFACE_ROLES.map((r) => resolveColor(work, mode, roles[r]));
  if (p.text || surfacesChanged) {
    // Readable on what the creator chose (the derived surfaces then make room for it)
    const chosen = SURFACE_ROLES.filter((r) => !derivedSurfaces.includes(r)).map((r) => resolveColor(work, mode, roles[r]));
    const base = p.text ?? original.textPrimary;
    // A chosen text colour needs AA (7:1 with high contrast); one carried over from the theme aims for 7:1
    const aimed = clampContrast(base, chosen, p.text ? textMin : 7);
    roles.textPrimary = minRatio(aimed, chosen) >= textMin ? aimed : clampContrast(base, chosen, textMin);
    const page = resolveColor(work, mode, roles.background);
    roles.textSecondary = clampContrast(p.text ? toward(roles.textPrimary, page, 0.3) : original.textSecondary, chosen, textMin);
    roles.textMuted = clampContrast(p.text ? toward(roles.textPrimary, page, 0.45) : original.textMuted, chosen, textMin);
    const texts = [roles.textPrimary, roles.textSecondary, roles.textMuted];
    for (const r of derivedSurfaces) roles[r] = clampContrast(resolveColor(work, mode, roles[r]), texts, textMin);
    followRoles(pkg, work, mode, TEXT_ROLES, original, repainted);
    // The theme's other text and non-text roles, on the new surfaces
    const on = surfaces();
    if (surfacesChanged) {
      roles.outline = clampContrast(toward(resolveColor(work, mode, roles.surface), isDark(page) ? '#ffffff' : '#000000', 0.4), on, 3);
      for (const r of BASE.roles) {
        if ((TEXT_ROLES as readonly string[]).includes(r.name) || (ACCENT_ROLES as readonly string[]).includes(r.name)) continue;
        const current = resolveColor(work, mode, roles[r.name]);
        // successText, errorText…: the same floor as body text (7:1 with high contrast)
        if (r.role === 'text') roles[r.name] = clampContrast(current, on, textMin);
        else if (r.role === 'nontext') roles[r.name] = clampContrast(current, on, 3);
      }
    }
  }

  // Primary: the palette's (or the theme colour), against the surfaces it is really painted on
  const primary = p.primary ?? accent;
  const fails = () => {
    const on = surfaces();
    const c = resolvedColors(work)[mode].roles;
    return minRatio(c.link, on) < textMin || minRatio(c.accent, on) < textMin || minRatio(c.focusRing, on) < 3 || minRatio(c.primaryEdge, on) < 3;
  };
  const primaryFrom = primary ?? (surfacesChanged && fails() ? original.primary : null);
  if (primaryFrom) {
    const derived = deriveRoles(work, mode, primaryFrom, opts);
    for (const role of ACCENT_ROLES) roles[role] = derived[role];
    followRoles(pkg, work, mode, ACCENT_ROLES, original, repainted, ACCENT_PARTS);
  }

  // Secondary: a fill and its ink
  if (p.secondary) {
    const c = resolvedColors(work)[mode].roles;
    const darkInk = isDark(c.background) ? c.background : isDark(c.textPrimary) ? c.textPrimary : '#09151e';
    const pair = fillAndInk(p.secondary, contrastRatio(darkInk, '#ffffff') > 7 ? darkInk : '#09151e', textMin);
    roles.secondary = pair.fill;
    roles.onSecondary = pair.ink;
  }
  return surfacesChanged || !!p.text || !!primaryFrom || !!p.secondary;
}

/** Every text role (body, secondary, muted, link, accent, success, error): what must read on a card. */
const ALL_TEXT_ROLES = BASE.roles.filter((r) => r.role === 'text').map((r) => r.name);
const AA = 4.5;

/** `top` at `alpha` over `under` (sRGB), as a browser composites a translucent colour. */
const over = (top: string, under: string, alpha: number) => mixHex(top, under, alpha);

/**
 * The page under the cards: its background, and with a background image at `opacity` the image's
 * worst cases (its darkest and lightest areas over the page colour).
 */
const pageUnder = (background: string, opacity: number) =>
  opacity > 0 ? [background, over('#000000', background, opacity), over('#ffffff', background, opacity)] : [background];

/**
 * The strongest backdrop (≤ wanted, 2 decimals) that keeps every text colour at `min` on the page (4.5:1,
 * 7:1 with prefers-contrast: more); 0 when none does.
 */
function readableOpacity(background: string, texts: readonly string[], wanted: number, min = AA): number {
  const ok = (o: number) => texts.every((t) => minRatio(t, pageUnder(background, o)) >= min);
  if (ok(wanted)) return Math.round(wanted * 100) / 100;
  let lo = 0;
  let hi = wanted;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid;
    else hi = mid;
  }
  const o = Math.floor(lo * 100) / 100;
  return o >= 0.05 ? o : 0;
}

export interface CardColors {
  /** The custom properties the apps' cards, chips and panels paint (aun-surfaces.css) */
  vars: Record<string, string>;
  /** Every colour a card or panel can really show (translucent ones over every page colour) */
  shown: string[];
}

/**
 * The cards (--aun-glass-surface, -lite, -panel, which web cards paint: system.css --m-card) for one
 * mode, from the page's own surfaces so they are the colours text was checked against:
 * - solid: the surface and raised colours, opaque;
 * - tinted: those with a hint of the primary colour, as much as every text colour allows;
 * - glass: translucent over the page (and its background image), as clear as every text colour allows.
 */
export function cardColors(roles: Record<string, string>, kind: ChannelSurfaces, under: readonly string[], opts: AccentOptions = {}): CardColors {
  const textMin = opts.highContrast ? 7 : AA;
  const texts = ALL_TEXT_ROLES.map((n) => roles[n]).filter(Boolean);
  // What a text colour must reach on a card: the floor, or what it already has on the opaque surface
  const need = (base: string) => texts.map((t) => Math.min(textMin, contrastRatio(t, base)));
  const reads = (base: string, colours: readonly string[]) => {
    const n = need(base);
    return texts.every((t, i) => colours.every((c) => contrastRatio(t, c) >= n[i] - 1e-9));
  };
  if (kind === 'tinted') {
    const tint = (base: string, max: number) => {
      for (let pct = max; pct > 0; pct -= 2) {
        const hex = mixHex(roles.primary, base, pct / 100);
        if (reads(base, [hex])) return hex;
      }
      return base;
    };
    const card = tint(roles.surface, 10);
    const panel = tint(roles.surfaceRaised, 6);
    return { vars: { '--aun-glass-surface': card, '--aun-glass-lite-surface': card, '--aun-glass-panel-surface': panel }, shown: [card, panel] };
  }
  if (kind === 'glass') {
    const clear = (base: string, start: number) => {
      for (let a = start; a < 1; a += 0.04) {
        const alpha = Math.round(a * 100) / 100;
        const shown = under.map((u) => over(base, u, alpha));
        if (reads(base, shown)) return { value: `color-mix(in srgb, ${base} ${Math.round(alpha * 100)}%, transparent)`, shown };
      }
      return { value: base, shown: [base] };
    };
    const card = clear(roles.surface, 0.72);
    const lite = clear(roles.surface, 0.85);
    const panel = clear(roles.surfaceRaised, 0.92);
    return {
      vars: { '--aun-glass-surface': card.value, '--aun-glass-lite-surface': lite.value, '--aun-glass-panel-surface': panel.value },
      shown: [...card.shown, ...lite.shown, ...panel.shown],
    };
  }
  return { vars: { '--aun-glass-surface': roles.surface, '--aun-glass-lite-surface': roles.surface, '--aun-glass-panel-surface': roles.surfaceRaised }, shown: [roles.surface, roles.surfaceRaised] };
}

/**
 * The channel's full design on `pkg`, for the enabled modes: its palette (background, cards, text,
 * primary, secondary), its theme colour, and its page look (corners, surfaces). Every colour passes
 * the same contrast rules as a built-in theme; a mode that can't be made readable keeps the theme's
 * own colours (fellBack). Without a palette, the colours are exactly deriveChannelAccent's.
 */
export function deriveChannelDesign(pkg: ThemePackage, input: ChannelDesignDeriveInput, opts: AccentOptions = {}): ChannelDesignDerived {
  const enabled = modesOf(input.modes);
  const accentHex = input.accent && HEX.test(input.accent.toLowerCase()) ? input.accent.toLowerCase() : null;
  const palettes = { light: cleanPalette(input.palette?.light), dark: cleanPalette(input.palette?.dark) };
  const anyPalette = enabled.some((m) => Object.values(palettes[m]).some(Boolean));

  let result: ChannelAccent;
  // Without a palette the page colours are the theme's (a theme colour never moves them)
  let applied: ThemePackage = pkg;
  if (!anyPalette) {
    result = deriveChannelAccent(pkg, accentHex, input.modes, opts);
  } else {
    result = { vars: {}, tokens: {}, checks: {}, clamped: [], fellBack: [] };
    const work = structuredClone(pkg);
    for (const mode of enabled) {
      const snapshot = { color: structuredClone(work.tokens.color[mode]), parts: Object.fromEntries(Object.entries(work.components).map(([k, v]) => [k, structuredClone(v.colors?.[mode])])) };
      const changed = paintMode(pkg, work, mode, palettes[mode], accentHex, opts);
      if (changed && !clampIssues(pkg, work, [mode], opts.highContrast ? 7 : 4.5)) {
        // This mode can't be made readable: the theme's own colours
        work.tokens.color[mode] = snapshot.color;
        for (const [k, v] of Object.entries(snapshot.parts)) if (v && work.components[k]?.colors) work.components[k].colors![mode] = v;
        result.fellBack.push(mode);
      }
    }
    applied = work;
    const before = compileVars(pkg);
    const after = compileVars(work);
    const colors = resolvedColors(work);
    const original = resolvedColors(pkg);
    for (const mode of enabled) {
      const vars: Record<string, string> = {};
      for (const [name, value] of after[mode]) if (!CHROME_VAR.test(name) && before[mode].get(name) !== value) vars[name] = value;
      result.vars[mode] = vars;
      heroMore(applied, before, [mode], result.vars, opts);
      result.checks[mode] = checksFor(colors[mode], opts);
      const r = colors[mode].roles;
      const p = palettes[mode];
      const chosenPrimary = p.primary ?? accentHex;
      const moved =
        (p.background && r.background !== p.background) || (p.surface && r.surface !== p.surface) || (p.text && r.textPrimary !== p.text) ||
        (p.secondary && r.secondary !== p.secondary) || (chosenPrimary && (r.link !== chosenPrimary || r.primary !== chosenPrimary)) ||
        // The theme's own primary had to move to stay readable on the new surfaces
        (!chosenPrimary && (p.background || p.surface) && r.primary !== original[mode].roles.primary);
      if (moved && !result.fellBack.includes(mode)) result.clamped.push(mode);
    }
  }

  // Tokens, with the page colours
  const colors = resolvedColors(applied);
  const tokens: ChannelDesignDerived['tokens'] = {};
  for (const mode of enabled) {
    const r = colors[mode].roles;
    tokens[mode] = { ...(result.tokens[mode] ?? baseTokens(colors[mode])), background: r.background, surface: r.surface, textPrimary: r.textPrimary, secondary: r.secondary };
  }

  // Page look and cards. Web cards paint the shared glass (--aun-glass-surface…), not the theme's
  // surface role: once the page has colours, a look or an image of its own, the cards are given
  // colours from the page's surfaces, checked with every text colour over everything under them
  const corners = input.style?.corners && CORNER_VARS[input.style.corners] ? input.style.corners : null;
  const surfaceStyle = input.style?.surfaces && SURFACE_VARS[input.style.surfaces] ? input.style.surfaces : null;
  const backdropOpacity: ChannelDesignDerived['backdropOpacity'] = {};
  for (const mode of enabled) {
    const vars = { ...(result.vars[mode] ?? {}) };
    if (corners) Object.assign(vars, CORNER_VARS[corners]);
    // The colours the page really shows in this mode (the theme colour moves link, accent and primary)
    const t = tokens[mode]!;
    const roles: Record<string, string> = { ...colors[mode].roles, primary: t.primary, link: t.link, accent: t.accent };
    const texts = ALL_TEXT_ROLES.map((n) => roles[n]);
    const wanted = input.backdrop?.[mode]?.opacity;
    let opacity = 0;
    if (typeof wanted === 'number' && wanted > 0) {
      opacity = readableOpacity(roles.background, texts, Math.min(1, wanted), opts.highContrast ? 7 : AA);
      backdropOpacity[mode] = opacity;
      vars['--aun-channel-backdrop-opacity'] = String(opacity);
      if (Math.abs(opacity - wanted) > 0.005 && !result.clamped.includes(mode)) result.clamped.push(mode);
    }
    const p = palettes[mode];
    // Any page colour of its own (text and link colours are checked against these cards too), an image
    // or a look: a theme colour alone (v1) keeps the theme's cards
    const ownCards = Object.values(p).some(Boolean) || typeof wanted === 'number' || !!surfaceStyle;
    if (ownCards) {
      const kind = surfaceStyle ?? 'solid';
      const cards = cardColors(roles, kind, pageUnder(roles.background, opacity), opts);
      Object.assign(vars, SURFACE_VARS[kind], cards.vars);
      const textMin = opts.highContrast ? 7 : AA;
      const worst = (fg: string): ContrastCheck => {
        // The floor, or what the text already has on the opaque surfaces the cards are made from
        const floor = Math.min(textMin, contrastRatio(roles[fg], roles.surface), contrastRatio(roles[fg], roles.surfaceRaised));
        let pick: ContrastCheck = { fg, bg: 'card', ratio: Infinity, min: floor };
        for (const c of cards.shown) {
          const ratio = contrastRatio(roles[fg], c);
          if (ratio < pick.ratio) pick = { ...pick, ratio };
        }
        return pick;
      };
      result.checks[mode] = [...(result.checks[mode] ?? []), ...ALL_TEXT_ROLES.map(worst)];
    }
    if (opacity > 0) {
      const page = pageUnder(roles.background, opacity);
      result.checks[mode] = [
        ...(result.checks[mode] ?? []),
        ...ALL_TEXT_ROLES.map((fg): ContrastCheck => ({ fg, bg: 'backdrop', ratio: minRatio(roles[fg], page), min: opts.highContrast ? 7 : AA })),
      ];
    }
    result.vars[mode] = vars;
  }
  return { ...result, tokens, backdropOpacity };
}

function baseTokens(c: { roles: Record<string, string>; parts: Record<string, string> }): AccentTokens {
  const r = c.roles;
  return { primary: r.primary, onPrimary: r.onPrimary, link: r.link, indicator: c.parts['tabs.indicator'] ?? r.accent, focusRing: r.focusRing, accent: r.accent };
}

/** The checks Studio shows: text and the primary family on every surface, the button, the tabs. */
function checksFor(c: { roles: Record<string, string>; parts: Record<string, string> }, opts: AccentOptions): ContrastCheck[] {
  const r = c.roles;
  const textMin = opts.highContrast ? 7 : 4.5;
  const worst = (fg: string, min: number): ContrastCheck => {
    let pick: ContrastCheck = { fg, bg: SURFACE_ROLES[0], ratio: Infinity, min };
    for (const bg of SURFACE_ROLES) {
      const ratio = contrastRatio(r[fg], r[bg]);
      if (ratio < pick.ratio) pick = { fg, bg, ratio, min };
    }
    return pick;
  };
  return [
    worst('textPrimary', textMin),
    { fg: 'onPrimary', bg: 'primary', ratio: contrastRatio(r.onPrimary, r.primary), min: 7 },
    worst('link', textMin),
    worst('accent', textMin),
    worst('focusRing', 3),
    worst('primaryEdge', 3),
    { fg: 'onSecondary', bg: 'secondary', ratio: contrastRatio(r.onSecondary, r.secondary), min: AA_TEXT_MIN },
    { fg: 'tabs.indicator', bg: 'tabs.bg', ratio: contrastRatio(c.parts['tabs.indicator'], c.parts['tabs.bg']), min: 3 },
  ];
}

const AA_TEXT_MIN = 4.5;
