/**
 * Categorical chart & spend palette contract (COST-CHART-COLORS):
 * Reads the actual CSS stylesheets (`site-themes.css`, `aun-charts.css`, `globals.css`)
 * and verifies every `--spend-*` and `--chart-*` token in every built-in theme (light & dark):
 * - >= 3:1 WCAG 2.1 contrast against the theme's card surface, raised surface, and tile surface
 * - Clearly distinct from every sibling series (CIEDE2000 in normal vision, deuteranopia & protanopia)
 * - Never a neutral grey or white (OKLCH chroma >= 0.085)
 * - Consistent OKLCH hue per series across every theme and mode (adjusting only lightness)
 * - Segmented bars carry a separator between adjacent non-zero segments
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import * as React from 'react';
import { renderStatic } from './support/render';
import { COST_ALERT_DEFAULTS } from '@al-ummah/shared-types';
import { createTranslator } from '../src/i18n/translate';
import { opsFormats } from '../src/app/(protected)/operations/model';
import type { CostsDashboard } from '../src/lib/api/costs-types';

const SITE_THEMES_CSS = readFileSync(new URL('../../web/src/theme/site-themes.css', import.meta.url), 'utf8');
const CHARTS_CSS = readFileSync(new URL('../../../packages/fanous-tokens/charts/aun-charts.css', import.meta.url), 'utf8');
const GLOBALS_CSS = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

const BUILTIN_THEMES = ['fawanees', 'lantern', 'zujaj', 'nahas'] as const;
const MODES = ['dark', 'light'] as const;
type ThemeId = (typeof BUILTIN_THEMES)[number];
type Mode = (typeof MODES)[number];

const SPEND_PARTS = [
  '--spend-cloudflare',
  '--spend-bunny',
  '--spend-containers',
  '--spend-ai',
  '--spend-resend',
  '--spend-plan',
  '--spend-fixed',
] as const;

const SPEND_ENVS = [
  '--spend-production',
  '--spend-stage',
  '--spend-qa',
  '--spend-bunny',
] as const;

const SPEND_TREND = [
  '--spend-production',
  '--spend-stage',
  '--spend-qa',
  '--spend-bunny',
  '--spend-containers',
  '--spend-ai',
  '--spend-resend',
  '--spend-plan',
  '--spend-fixed',
] as const;

const CHART_SERIES = ['--chart-1', '--chart-2'] as const;

const ALL_SERIES_TOKENS = [...new Set([...SPEND_PARTS, ...SPEND_TREND, ...CHART_SERIES])];

// --- Minimal CSS custom-property cascade resolver for html[data-theme][.dark] ---

interface CssRule {
  selectors: string[];
  decls: [string, string][];
}

function parseTopLevelRules(css: string): CssRule[] {
  const src = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import\s+[^;]+;/g, '');
  const rules: CssRule[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{', i);
    if (open < 0) break;
    const header = src.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (depth > 0 && j < src.length) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}') depth--;
      j++;
    }
    const body = src.slice(open + 1, j - 1);
    i = j;
    if (header.startsWith('@')) continue;
    const decls: [string, string][] = [];
    let paren = 0;
    let cur = '';
    const push = () => {
      const k = cur.indexOf(':');
      if (k > 0) {
        const prop = cur.slice(0, k).trim();
        const val = cur.slice(k + 1).trim();
        if (prop.startsWith('--')) decls.push([prop, val]);
      }
      cur = '';
    };
    for (const ch of body) {
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      if (ch === ';' && paren === 0) push();
      else cur += ch;
    }
    push();
    if (decls.length > 0) {
      rules.push({
        selectors: header.split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
        decls,
      });
    }
  }
  return rules;
}

/** Matches selectors targeting the root <html> element for a given (theme, mode) and returns specificity rank. */
function matchHtmlSelector(sel: string, theme: ThemeId, mode: Mode): number | null {
  // Ignore non-root selectors (descendants, classes like .cost-panel, .aun-menu, etc.)
  if (sel.includes(' ')) return null;
  if (sel === ':root') return 10;
  if (sel === '.dark') return mode === 'dark' ? 10 : null;
  if (sel === 'html.dark' || sel === ':root.dark') return mode === 'dark' ? 11 : null;
  if (sel === 'html:not(.dark)') return mode === 'light' ? 11 : null;
  const themeMatch = /^html\[data-theme='([^']+)'\](\.dark|:not\(\.dark\))?$/.exec(sel);
  if (themeMatch) {
    const [, id, suffix] = themeMatch;
    if (id !== theme) return null;
    if (!suffix) return 11;
    if (suffix === '.dark') return mode === 'dark' ? 21 : null;
    if (suffix === ':not(.dark)') return mode === 'light' ? 21 : null;
  }
  return null;
}

function resolveVarsFor(theme: ThemeId, mode: Mode): Map<string, string> {
  // Exact cascade order from apps/admin-web/src/app/globals.css
  const rules = [
    ...parseTopLevelRules(SITE_THEMES_CSS),
    ...parseTopLevelRules(CHARTS_CSS),
    ...parseTopLevelRules(GLOBALS_CSS),
  ];
  const entries: { spec: number; order: number; prop: string; val: string }[] = [];
  let order = 0;
  for (const rule of rules) {
    let bestSpec: number | null = null;
    for (const sel of rule.selectors) {
      const sp = matchHtmlSelector(sel, theme, mode);
      if (sp !== null && (bestSpec === null || sp > bestSpec)) bestSpec = sp;
    }
    if (bestSpec === null) continue;
    for (const [prop, val] of rule.decls) {
      entries.push({ spec: bestSpec, order: order++, prop, val });
    }
  }
  entries.sort((a, b) => a.spec - b.spec || a.order - b.order);
  const raw = new Map<string, string>();
  for (const e of entries) raw.set(e.prop, e.val);

  const resolve = (name: string, stack: string[] = []): string => {
    const v = raw.get(name);
    assert.ok(v !== undefined, `CSS custom property ${name} is undefined in ${theme}.${mode}`);
    const m = /^var\(\s*(--[a-z0-9-]+)\s*\)$/.exec(v);
    if (!m) return v;
    assert.ok(!stack.includes(m[1]), `CSS var cycle: ${[...stack, m[1]].join(' -> ')}`);
    return resolve(m[1], [...stack, name]);
  };

  const out = new Map<string, string>();
  for (const key of raw.keys()) {
    if (key.startsWith('--spend-') || key.startsWith('--chart-') || key.startsWith('--fanous-color-') || key === '--surface' || key === '--surface-2' || key === '--bg') {
      out.set(key, resolve(key));
    }
  }
  return out;
}

// --- Color science: WCAG 2.1 contrast, OKLCH, CIE Lab, CIEDE2000, Machado 2009 CVD ---

function hexToRgb(hex: string): [number, number, number] {
  assert.match(hex, /^#[0-9a-fA-F]{6}$/, `Expected #rrggbb hex color, got ${hex}`);
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linToSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055);

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function hexToOklch(hex: string): { L: number; C: number; H: number } {
  const [r, g, b] = hexToRgb(hex).map(srgbToLin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const b2 = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return { L, C: Math.hypot(a, b2), H: ((Math.atan2(b2, a) * 180) / Math.PI + 360) % 360 };
}

function hueDiff(a: number, b: number): number {
  const d = Math.abs(a - b);
  return d > 180 ? 360 - d : d;
}

function rgbToLab([r0, g0, b0]: [number, number, number]): [number, number, number] {
  const [r, g, b] = [srgbToLin(r0), srgbToLin(g0), srgbToLin(b0)];
  const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const Y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const Z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X);
  const fy = f(Y);
  const fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function ciede2000([L1, a1, b1]: [number, number, number], [L2, a2, b2]: [number, number, number]): number {
  const rad = Math.PI / 180;
  const deg = 180 / Math.PI;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Cbar ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = C1p === 0 ? 0 : ((Math.atan2(b1, a1p) * deg) + 360) % 360;
  const h2p = C2p === 0 ? 0 : ((Math.atan2(b2, a2p) * deg) + 360) % 360;
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    let diff = h2p - h1p;
    if (diff > 180) diff -= 360;
    else if (diff < -180) diff += 360;
    dhp = diff;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * rad);
  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let Hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    Hbarp = Math.abs(h1p - h2p) <= 180 ? (h1p + h2p) / 2 : (h1p + h2p + (h1p + h2p < 360 ? 360 : -360)) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos((Hbarp - 30) * rad) +
    0.24 * Math.cos(2 * Hbarp * rad) +
    0.32 * Math.cos((3 * Hbarp + 6) * rad) -
    0.20 * Math.cos((4 * Hbarp - 63) * rad);
  const dTheta = 30 * Math.exp(-(((Hbarp - 275) / 25) ** 2));
  const Cbarp7 = Cbarp ** 7;
  const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + 25 ** 7));
  const L50sq = (Lbarp - 50) ** 2;
  const SL = 1 + (0.015 * L50sq) / Math.sqrt(20 + L50sq);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(2 * dTheta * rad) * RC;
  return Math.sqrt((dLp / SL) ** 2 + (dCp / SC) ** 2 + (dHp / SH) ** 2 + RT * (dCp / SC) * (dHp / SH));
}

// Machado et al. (2009) severity 1.0 dichromacy matrices in linear sRGB
const CVD_MATRICES = {
  deuteranopia: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.011820, 0.042940, 0.968881],
  ],
  protanopia: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
} as const;

type Vision = 'normal' | 'deuteranopia' | 'protanopia';

function simulateLab(hex: string, vision: Vision): [number, number, number] {
  const rgb = hexToRgb(hex);
  if (vision === 'normal') return rgbToLab(rgb);
  const [r, g, b] = rgb.map(srgbToLin);
  const m = CVD_MATRICES[vision];
  const sim: [number, number, number] = [
    linToSrgb(Math.min(1, Math.max(0, m[0][0] * r + m[0][1] * g + m[0][2] * b))),
    linToSrgb(Math.min(1, Math.max(0, m[1][0] * r + m[1][1] * g + m[1][2] * b))),
    linToSrgb(Math.min(1, Math.max(0, m[2][0] * r + m[2][1] * g + m[2][2] * b))),
  ];
  return rgbToLab(sim);
}

function minPairwiseDeltaE(tokens: readonly string[], vars: Map<string, string>, vision: Vision): { min: number; pair: string } {
  let min = Infinity;
  let pair = '';
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < tokens.length; j++) {
      const a = tokens[i]!;
      const b = tokens[j]!;
      const d = ciede2000(simulateLab(vars.get(a)!, vision), simulateLab(vars.get(b)!, vision));
      if (d < min) {
        min = d;
        pair = `${a} (${vars.get(a)}) vs ${b} (${vars.get(b)})`;
      }
    }
  }
  return { min, pair };
}

describe('Chart and spend palette contrast & distinctness across every admin theme', () => {
  for (const theme of BUILTIN_THEMES) {
    for (const mode of MODES) {
      it(`${theme} (${mode}): every --spend-* and --chart-* colour meets >= 3:1 against card, raised, and tile surfaces`, () => {
        const vars = resolveVarsFor(theme, mode);
        const surfaces: [string, string][] = [
          ['--surface', vars.get('--surface')!],
          ['--surface-2', vars.get('--surface-2')!],
          ['--bg', vars.get('--bg')!],
        ];
        for (const token of ALL_SERIES_TOKENS) {
          const hex = vars.get(token)!;
          for (const [surfaceName, bgHex] of surfaces) {
            const ratio = contrastRatio(hex, bgHex);
            assert.ok(
              ratio >= 3.0,
              `${theme}.${mode} ${token} (${hex}) on ${surfaceName} (${bgHex}) has contrast ${ratio.toFixed(2)}:1 (< 3.0:1)`,
            );
          }
        }
      });

      it(`${theme} (${mode}): no series colour is neutral grey or white`, () => {
        const vars = resolveVarsFor(theme, mode);
        for (const token of ALL_SERIES_TOKENS) {
          const hex = vars.get(token)!;
          const { L, C } = hexToOklch(hex);
          assert.ok(C >= 0.085, `${theme}.${mode} ${token} (${hex}) is too neutral/grey (OKLCH chroma ${C.toFixed(3)} < 0.085)`);
          assert.ok(L <= 0.95, `${theme}.${mode} ${token} (${hex}) is too close to white (OKLCH lightness ${L.toFixed(2)} > 0.95)`);
        }
      });

      it(`${theme} (${mode}): 7 spend parts are distinct in normal vision, deuteranopia, and protanopia (CIEDE2000)`, () => {
        const vars = resolveVarsFor(theme, mode);
        const normal = minPairwiseDeltaE(SPEND_PARTS, vars, 'normal');
        const deutan = minPairwiseDeltaE(SPEND_PARTS, vars, 'deuteranopia');
        const protan = minPairwiseDeltaE(SPEND_PARTS, vars, 'protanopia');
        assert.ok(normal.min >= 15, `${theme}.${mode} 7-part normal min ΔE00 ${normal.min.toFixed(2)} < 15 (${normal.pair})`);
        assert.ok(deutan.min >= 8, `${theme}.${mode} 7-part deuteranopia min ΔE00 ${deutan.min.toFixed(2)} < 8 (${deutan.pair})`);
        assert.ok(protan.min >= 8, `${theme}.${mode} 7-part protanopia min ΔE00 ${protan.min.toFixed(2)} < 8 (${protan.pair})`);
      });

      it(`${theme} (${mode}): 4 envs, 9 trend series, and 2-series --chart-* pair stay perceptually distinct`, () => {
        const vars = resolveVarsFor(theme, mode);
        const envs = minPairwiseDeltaE(SPEND_ENVS, vars, 'normal');
        const trend = minPairwiseDeltaE(SPEND_TREND, vars, 'normal');
        assert.ok(envs.min >= 14, `${theme}.${mode} envs normal min ΔE00 ${envs.min.toFixed(2)} < 14 (${envs.pair})`);
        assert.ok(trend.min >= 13, `${theme}.${mode} trend normal min ΔE00 ${trend.min.toFixed(2)} < 13 (${trend.pair})`);

        for (const vision of ['normal', 'deuteranopia', 'protanopia'] as const) {
          const chart = minPairwiseDeltaE(CHART_SERIES, vars, vision);
          assert.ok(chart.min >= 35, `${theme}.${mode} --chart-1 vs --chart-2 ${vision} ΔE00 ${chart.min.toFixed(2)} < 35 (${chart.pair})`);
        }
      });
    }
  }

  it('every series token keeps its OKLCH hue across all themes and light/dark modes', () => {
    const baseline = resolveVarsFor('fawanees', 'dark');
    for (const token of ALL_SERIES_TOKENS) {
      const baseHue = hexToOklch(baseline.get(token)!).H;
      for (const theme of BUILTIN_THEMES) {
        for (const mode of MODES) {
          const vars = resolveVarsFor(theme, mode);
          const h = hexToOklch(vars.get(token)!).H;
          const drift = hueDiff(baseHue, h);
          assert.ok(
            drift <= 2.0,
            `${token} hue drifted ${drift.toFixed(2)}° in ${theme}.${mode} (${h.toFixed(1)}° vs ${baseHue.toFixed(1)}°)`,
          );
        }
      }
    }
  });
});

describe('Segmented bars and admin charts wire the categorical palette tokens', () => {
  let BudgetSection: typeof import('../src/app/(protected)/costs/sections').BudgetSection;
  let EnvsPanel: typeof import('../src/app/(protected)/costs/sections').EnvsPanel;
  let TrendPanel: typeof import('../src/app/(protected)/costs/sections').TrendPanel;
  let ProviderLineChart: typeof import('../src/components/live/ProviderLineChart').ProviderLineChart;
  let HourlyChart: typeof import('../src/app/(protected)/errors/ui').HourlyChart;
  let Sparkline: typeof import('../src/app/(protected)/errors/ui').Sparkline;

  before(async () => {
    (globalThis as unknown as { React: typeof React }).React = React;
    ({ BudgetSection, EnvsPanel, TrendPanel } = await import('../src/app/(protected)/costs/sections'));
    ({ ProviderLineChart } = await import('../src/components/live/ProviderLineChart'));
    ({ HourlyChart, Sparkline } = await import('../src/app/(protected)/errors/ui'));
  });

  const sampleDashboard = (): CostsDashboard => ({
    dataAsOf: '2026-12-06T00:00:00Z',
    canManage: true,
    collector: { tokenSource: 'admin', at: '2026-12-06T00:00:00Z', lastJobFailures: [], analytics: { state: 'ok', via: 'run', at: '2026-12-06T00:00:00Z' } },
    connections: [],
    settings: { ...COST_ALERT_DEFAULTS, budgetUsd: 200 },
    me: { kinds: [], locale: 'en', email: null },
    budget: {
      month: '2026-12',
      mtd: 75,
      projected: 110,
      capUsd: 200,
      share: 0.375,
      projectedShare: 0.55,
      level: 'ok',
      projectedLevel: 'ok',
      levels: [0.5, 0.8, 1],
      parts: {
        cloudflare: { mtd: 25, projected: 40 },
        bunny: { mtd: 10, projected: 15 },
        containers: { mtd: 20, projected: 30 },
        ai: { mtd: 5, projected: 8 },
        resend: { mtd: 0, projected: 0 },
        plan: { mtd: 5, projected: 5 },
        fixed: { mtd: 10, projected: 10 },
      },
    },
    forecast: { trailing: 110, linear: 105 },
    idle: {
      monthlyUsd: 35,
      targetUsd: 50,
      byEnv: { production: 10, stage: 5, qa: 5 },
      parts: { cloudflare: 20, bunny: 0, containers: 0, ai: 0, plan: 5, fixed: 10 },
      top: [],
      days: [],
    },
    alerts: [],
    products: [],
    sources: { bunny: 'billing', containers: 'billing', resend: 'none' },
    envs: { production: 15, stage: 6, qa: 4, account: 10 },
    trend: { days: ['2026-12-05', '2026-12-06'], values: [12, 15], series: [] },
    movers: { up: [], down: [] },
    spikes: [],
    drivers: [],
    cloudflare: { billedMtd: 25, billedProjected: 40, listMtd: 28, lines: [] },
    fixed: { items: [], mtd: 10, projected: 10 },
  });

  it('PartsBar and EnvsPanel use segmented bars with separators and omit zero-value segments', () => {
    const t = createTranslator('en');
    const f = opsFormats('en');
    const d = sampleDashboard();

    const budgetHtml = renderStatic(React.createElement(BudgetSection, { d, t, f }));
    const partsBarMatch = /data-testid="costs-parts-bar"[^>]*>([\s\S]*?)<\/div>/.exec(budgetHtml);
    assert.ok(partsBarMatch, 'PartsBar should render costs-parts-bar');
    assert.match(budgetHtml, /class="[^"]*cost-bar-segmented[^"]*"[^>]*data-testid="costs-parts-bar"/);
    // 6 non-zero parts (resend is 0 and omitted so no phantom separator appears)
    assert.equal(partsBarMatch[1]!.match(/<span /g)?.length, 6);
    assert.ok(!partsBarMatch[1]!.includes('--spend-resend'));
    assert.ok(partsBarMatch[1]!.includes('--spend-containers'));
    assert.ok(partsBarMatch[1]!.includes('--spend-plan'));

    const envsHtml = renderStatic(React.createElement(EnvsPanel, { d, t, f }));
    const envsBarMatch = /data-testid="costs-envs-bar"[^>]*>([\s\S]*?)<\/div>/.exec(envsHtml);
    assert.ok(envsBarMatch, 'EnvsPanel should render costs-envs-bar');
    assert.match(envsHtml, /class="[^"]*cost-bar-segmented[^"]*"[^>]*data-testid="costs-envs-bar"/);
    assert.equal(envsBarMatch[1]!.match(/<span /g)?.length, 4);
  });

  it('TrendPanel fallback, ProviderLineChart, HourlyChart, and Sparkline use --chart-* tokens instead of low-contrast --accent', () => {
    const t = createTranslator('en');
    const f = opsFormats('en');
    const trendHtml = renderStatic(React.createElement(TrendPanel, { d: sampleDashboard(), t, f, locale: 'en', now: Date.UTC(2026, 11, 6) }));
    assert.ok(trendHtml.includes('var(--chart-1)'), 'TrendPanel fallback total should use var(--chart-1)');
    assert.ok(!trendHtml.includes('var(--accent)'), 'TrendPanel fallback total must not use low-contrast var(--accent)');

    const liveHtml = renderStatic(
      React.createElement(ProviderLineChart, {
        days: ['2026-12-05', '2026-12-06'],
        series: [
          { provider: 'bunny', values: [10, 20] },
          { provider: 'selfhosted', values: [5, 15] },
        ],
        label: 'Streams',
        format: String,
        dayLabel: (x) => x,
        providerLabel: (p) => p,
        tableLabel: 'Table',
        dayHeading: 'Day',
        emptyText: 'Empty',
        testId: 'live-chart',
        rtl: false,
        help: 'live-streaming.compare-chart',
        legendHelp: 'live-streaming.providers-colours',
      }),
    );
    assert.ok(liveHtml.includes('stroke-chart-1') && liveHtml.includes('stroke-chart-2'));
    assert.ok(liveHtml.includes('bg-chart-1') && liveHtml.includes('bg-chart-2'));

    const sparkHtml = renderStatic(React.createElement(Sparkline, { values: [1, 3, 2], label: 'Trend' }));
    assert.ok(sparkHtml.includes('text-chart-1'));

    const hourlyHtml = renderStatic(
      React.createElement(HourlyChart, {
        hours: [{ hour: '2026-12-06T00:00:00Z', occurrences: 5 }],
        label: 'Hourly',
        locale: 'en',
        hourLabel: () => '00:00',
        tableLabel: 'Table',
        hourHeading: 'Hour',
        countHeading: 'Count',
        emptyText: 'Empty',
      }),
    );
    assert.ok(hourlyHtml.includes('bg-chart-1'));
  });
});
