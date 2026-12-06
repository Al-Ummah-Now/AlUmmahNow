// Channel design (wiki AUN-CHANNEL-DESIGN §5): a channel's one theme colour repaints the parts of a
// theme package that the theme paints with its primary family, per component and per mode, and
// every repainted colour is clamped to the theme builder's own contrast rules (contrastIssues).
// What comes out can never be less readable than the theme itself: a colour that can't be fixed
// leaves that mode on the theme's own colours.
//
// The header, drawer and menus are platform chrome (CD-D7): they are never repainted.
import { BASE } from './base.generated.ts';
import { compilePackage, resolvedColors } from './compile.ts';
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
    const byColor = new Map<string, AccentRole>();
    for (const role of ACCENT_ROLES) if (!byColor.has(original[mode].roles[role])) byColor.set(original[mode].roles[role], role);
    for (const [section, body] of Object.entries(out.components)) {
      if (CHROME_SECTIONS.has(section) || UNSAFE_KEYS.has(section)) continue;
      const colors = body.colors?.[mode];
      if (!colors) continue;
      for (const [part, raw] of Object.entries(colors)) {
        if (UNSAFE_KEYS.has(part)) continue;
        const named = ACCENT_PARTS[section]?.[part];
        if (named) {
          colors[part] = `{color.${named}}`;
          repainted.push({ kind: 'part', mode, section, part });
          continue;
        }
        const ref = /^\{color\.([a-zA-Z0-9]+)\}$/.exec(raw);
        if (ref && (ACCENT_ROLES as readonly string[]).includes(ref[1])) {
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
  return { pkg: out, repainted };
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
function clampIssues(base: ThemePackage, pkg: ThemePackage, modes: Mode[]): boolean {
  const known = new Set(contrastIssues(base, true).map(issueKey));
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
