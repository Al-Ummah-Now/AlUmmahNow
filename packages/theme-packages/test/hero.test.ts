// Secondary text on the hero (a channel's header: its handle and description) reads at 4.5:1 on every
// colour the hero's gradient shows, in every built-in theme and mode, with no channel design and with
// one (palette, theme colour), and at 7:1 with high contrast (hero.ts, #2435 review frames).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILT_IN_PACKAGES, compilePackage, contrastRatio, deriveChannelDesign, resolvedColors, type ThemePackage } from '../src/index.ts';
import { heroInput } from '../src/compile.ts';
import { HERO_TEXT_MUTED_VAR, heroColours, heroUnder, readableMuted } from '../src/hero.ts';

const MODES = ['light', 'dark'] as const;
const themes = Object.entries(BUILT_IN_PACKAGES) as [string, ThemePackage][];
const minRatio = (c: string, under: readonly string[]) => Math.min(...under.map((u) => contrastRatio(c, u)));
const camel = (kebab: string) => kebab.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** The compiled theme's value of a custom property in one mode (site-themes.css) */
function compiledVar(pkg: ThemePackage, mode: 'light' | 'dark', name: string): string {
  const css = compilePackage(pkg).tokens;
  const block = new RegExp(`${mode === 'dark' ? "\\.dark \\{" : ":not\\(\\.dark\\) \\{"}([^}]*)\\}`).exec(css)?.[1] ?? '';
  const value = new RegExp(`${name}: ([^;]+);`).exec(block)?.[1];
  assert.ok(value, `${pkg.id} ${mode}: ${name} compiled`);
  return value!;
}

test('the hero’s colours: gradient stops and points between, overlays composited over them', () => {
  const lookup = (ref: string) => ({ 'color.primary': '#ff0000', 'color.surface': '#000000' })[ref];
  const plain = heroColours('linear-gradient(120deg,{color.surface},#ffffff)', lookup, '#000000')!;
  assert.ok(plain.includes('#000000') && plain.includes('#ffffff') && plain.includes('#808080'), plain.join());
  // A 16% white sheen over black: #292929 where it is strongest, black where it has faded
  const sheen = heroColours('linear-gradient(135deg,color-mix(in srgb,white 16%,transparent),transparent 42%),linear-gradient({color.surface},{color.surface})', lookup, '#000000')!;
  assert.ok(sheen.includes('#292929') && sheen.includes('#000000'), sheen.join());
  // A radial glow of the primary at 34% over the surface
  const glow = heroColours('radial-gradient(50% 130% at 82% 0%,color-mix(in srgb,{color.primary} 34%,transparent),transparent 70%),linear-gradient({color.surface},{color.surface})', lookup, '#000000')!;
  assert.ok(glow.includes('#570000'), glow.join());
  // Not understood (an image): null, and the caller falls back to the page's surfaces
  assert.equal(heroColours('url(x.png)', lookup, '#000000'), null);
});

test('readableMuted keeps a colour that reads, and moves one that does not until it does', () => {
  assert.equal(readableMuted('#555555', '#000000', ['#ffffff']), '#555555');
  const moved = readableMuted('#777777', '#ffffff', ['#3a6b5c', '#1d3a33']);
  assert.ok(minRatio(moved, ['#3a6b5c', '#1d3a33']) >= 4.5, moved);
});

test('every built-in hero is read from its own gradient (never the fallback surfaces)', () => {
  for (const [id, pkg] of themes) {
    const colors = resolvedColors(pkg);
    for (const mode of MODES) {
      const input = heroInput(pkg, mode, colors[mode].roles);
      assert.ok(heroColours(input.background, input.lookup, colors[mode].roles.background), `${id} ${mode}: ${input.background}`);
    }
  }
});

test('without a channel design: the header’s secondary text reads at 4.5:1 on the hero, every theme and mode', () => {
  for (const [id, pkg] of themes) {
    const colors = resolvedColors(pkg);
    for (const mode of MODES) {
      const under = heroUnder(heroInput(pkg, mode, colors[mode].roles));
      const muted = compiledVar(pkg, mode, HERO_TEXT_MUTED_VAR);
      assert.ok(minRatio(muted, under) >= 4.5, `${id} ${mode}: ${muted} is ${minRatio(muted, under).toFixed(2)}:1 on the hero`);
    }
  }
});

// The review frames' design (dark: near-black page, bright primary), a light one, a vivid primary, and a theme colour alone
const DESIGNS = [
  { name: 'frames', accent: null, palette: { light: { background: '#fbf7ef', surface: '#ffffff', primary: '#0b4a38', text: '#000000' }, dark: { background: '#070d12', surface: '#101c24', primary: '#7fe0c0', text: '#ffffff' } } },
  { name: 'warm', accent: null, palette: { light: { background: '#f4efe6', surface: '#fffdf8', primary: '#1f6f5c', text: '#1d2a33' }, dark: { background: '#0e1a22', surface: '#16262f', primary: '#5cc8a8', text: '#e9eef3' } } },
  { name: 'vivid', accent: null, palette: { light: { primary: '#e11d48', secondary: '#7c3aed' }, dark: { primary: '#fb7185', background: '#1a0b12' } } },
  { name: 'accent only', accent: '#e11d48', palette: null },
] as const;

test('with a channel design: the header’s secondary text reads on the hero the design paints (4.5:1; 7:1 with high contrast)', () => {
  for (const [id, pkg] of themes) {
    const colors = resolvedColors(pkg);
    for (const design of DESIGNS) {
      for (const highContrast of [false, true]) {
        const d = deriveChannelDesign(pkg, { modes: 'both', accent: design.accent, palette: design.palette, style: { corners: 'rounded', surfaces: 'glass' }, backdrop: { light: { opacity: 0.3 }, dark: { opacity: 0.5 } } }, { highContrast });
        for (const mode of MODES) {
          if (d.fellBack.includes(mode)) continue;
          const vars = d.vars[mode] ?? {};
          // The page's roles as the design sets them (the theme's own where it doesn't)
          const roles: Record<string, string> = { ...colors[mode].roles };
          for (const [name, value] of Object.entries(vars)) {
            const m = /^--fanous-color-(.+)$/.exec(name);
            if (m) roles[camel(m[1])] = value;
          }
          const under = heroUnder(heroInput(pkg, mode, roles));
          const muted = vars[HERO_TEXT_MUTED_VAR] ?? compiledVar(pkg, mode, HERO_TEXT_MUTED_VAR);
          const min = highContrast ? 7 : 4.5;
          const ratio = minRatio(muted, under);
          // 7:1 where any colour can reach it on this hero; otherwise the strongest there is
          const best = Math.max(minRatio('#000000', under), minRatio('#ffffff', under));
          assert.ok(ratio >= Math.min(min, best) - 1e-9, `${id} ${design.name} ${mode} hc=${highContrast}: ${muted} is ${ratio.toFixed(2)}:1 on the hero`);
          assert.ok(ratio >= 4.5 - 1e-9, `${id} ${design.name} ${mode} hc=${highContrast}: at least 4.5:1 (${ratio.toFixed(2)})`);
        }
      }
    }
  }
});
