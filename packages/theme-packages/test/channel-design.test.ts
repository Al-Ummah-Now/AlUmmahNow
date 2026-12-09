// Channel design v2 (wiki AUN-CHANNEL-DESIGN): a channel's full palette (page, cards, text, primary,
// secondary) and page look, on any built-in theme and mode, is never less readable than the theme.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPackageDir, BUILT_IN } from '../scripts/load.ts';
import {
  CORNER_VARS, SURFACE_VARS, contrastIssues, contrastRatio, deriveChannelAccent, deriveChannelDesign, modesOf, resolvedColors, type ChannelPalette, type ThemePackage,
} from '../src/index.ts';

const themes: ThemePackage[] = BUILT_IN.ids.map((id) => loadPackageDir(fileURLToPath(new URL(`../themes/${id}`, import.meta.url))).theme);
const issueKey = (i: { path: string; params?: Record<string, unknown> }) => `${i.path}|${String(i.params?.background ?? '')}`;

/** The theme with the derived custom properties written back, as the page would show it. */
function applied(theme: ThemePackage, vars: Record<'light' | 'dark', Record<string, string> | undefined>): ThemePackage {
  const out = structuredClone(theme);
  const camel = (s: string) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  for (const mode of ['light', 'dark'] as const) {
    for (const [k, v] of Object.entries(vars[mode] ?? {})) if (k.startsWith('--fanous-color-')) out.tokens.color[mode][camel(k.slice(15))] = v;
  }
  return out;
}

const PALETTES: { name: string; light: ChannelPalette; dark: ChannelPalette }[] = [
  { name: 'calm', light: { background: '#f4efe6', surface: '#ffffff', primary: '#1f8a70', secondary: '#c9a227', text: '#1d2a33' }, dark: { background: '#0e1a22', surface: '#16262f', primary: '#4fd1a5', secondary: '#c9a227', text: '#e8eef2' } },
  { name: 'only backgrounds', light: { background: '#fff4f4' }, dark: { background: '#1a0f1f' } },
  { name: 'unreadable picks', light: { background: '#777777', text: '#7a7a7a', primary: '#808080', secondary: '#7f7f7f' }, dark: { background: '#ffffff', surface: '#fefefe', text: '#ffffff', primary: '#ffffff' } },
  { name: 'only text', light: { text: '#ff0000' }, dark: { text: '#000000' } },
  { name: 'only surface', light: { surface: '#202020' }, dark: { surface: '#f0f0f0' } },
];

test('every palette on every theme and mode passes the theme gate, with readable checks', () => {
  for (const theme of themes) {
    const known = new Set(contrastIssues(theme, true).map(issueKey));
    for (const p of PALETTES) {
      for (const highContrast of [false, true]) {
        const r = deriveChannelDesign(theme, { modes: 'both', accent: '#e11d48', palette: { light: p.light, dark: p.dark } }, { highContrast });
        // Only a dark card on a light page (and the reverse) has no readable text at all
        if (p.name !== 'only surface') assert.deepEqual(r.fellBack, [], `${theme.id} ${p.name} hc=${highContrast}`);
        for (const mode of modesOf('both')) {
          if (r.fellBack.includes(mode)) continue;
          for (const c of r.checks[mode]!) assert.ok(c.ratio >= c.min - 1e-9 || (highContrast && c.min === 7 && c.ratio >= 4.5), `${theme.id} ${p.name} ${mode} hc=${highContrast} ${c.fg} on ${c.bg} ${c.ratio.toFixed(2)} < ${c.min}`);
          const t = r.tokens[mode]!;
          for (const bg of [t.background, t.surface]) assert.ok(contrastRatio(t.textPrimary, bg) >= 4.5, `${theme.id} ${p.name} ${mode} text ${t.textPrimary} on ${bg}`);
          assert.ok(contrastRatio(t.onPrimary, t.primary) >= 7, `${theme.id} ${p.name} ${mode} button`);
        }
        const fresh = contrastIssues(applied(theme, r.vars as never), true).filter((i) => !known.has(issueKey(i)) && i.path.startsWith('tokens.'));
        assert.deepEqual(fresh.map((i) => i.message), [], `${theme.id} ${p.name} hc=${highContrast}`);
      }
    }
  }
});

test('a readable palette is used as picked; an unreadable one is moved and marked', () => {
  const theme = themes.find((t) => t.id === 'fawanees')!;
  const calm = PALETTES[0];
  const r = deriveChannelDesign(theme, { modes: 'both', accent: null, palette: { light: calm.light, dark: calm.dark } });
  assert.deepEqual(r.fellBack, []);
  assert.equal(r.tokens.light!.background, '#f4efe6');
  assert.equal(r.tokens.light!.surface, '#ffffff');
  assert.equal(r.tokens.light!.textPrimary, '#1d2a33');
  assert.equal(r.tokens.dark!.background, '#0e1a22');
  assert.equal(r.vars.light!['--fanous-color-background'], '#f4efe6');
  assert.equal(r.vars.dark!['--fanous-color-surface'], '#16262f');

  const bad = deriveChannelDesign(theme, { modes: 'light', accent: null, palette: { light: PALETTES[2].light } });
  assert.deepEqual(bad.clamped, ['light']);
  assert.notEqual(bad.tokens.light!.textPrimary, '#7a7a7a');
});

test('a palette no text can be read on (a dark card on a light page) keeps the theme\'s own colours', () => {
  for (const theme of themes) {
    const r = deriveChannelDesign(theme, { modes: 'light', accent: null, palette: { light: { surface: '#202020' } } });
    assert.deepEqual(r.fellBack, ['light'], theme.id);
    assert.deepEqual(Object.keys(r.vars.light!).filter((k) => k.startsWith('--fanous-')), [], theme.id);
    assert.equal(r.tokens.light!.surface, resolvedColors(theme).light.roles.surface);
  }
});

test('the chrome never follows the palette, even where it names a page colour', () => {
  for (const theme of themes) {
    const r = deriveChannelDesign(theme, { modes: 'both', accent: null, palette: { light: { background: '#777777', text: '#7a7a7a' }, dark: { background: '#ffffff', surface: '#fefefe', text: '#ffffff' } } });
    assert.deepEqual(r.fellBack, [], theme.id);
    for (const mode of ['light', 'dark'] as const) for (const name of Object.keys(r.vars[mode]!)) assert.doesNotMatch(name, /^--fanous-c-(nav|drawer|menu|upload|footer)-/, `${theme.id} ${mode} ${name}`);
  }
});

test('only a background: cards, raised panels and the hero band are derived from it', () => {
  const theme = themes[0];
  const r = deriveChannelDesign(theme, { modes: 'dark', accent: null, palette: { dark: { background: '#1a0f1f' } } });
  const vars = r.vars.dark!;
  for (const name of ['--fanous-color-background', '--fanous-color-surface', '--fanous-color-surface-raised', '--fanous-color-hero-start', '--fanous-color-hero-end']) assert.ok(vars[name], name);
  assert.notEqual(vars['--fanous-color-surface'], resolvedColors(theme).dark.roles.surface);
});

test('the primary colour of a mode wins over the theme colour, and the chrome never changes', () => {
  for (const theme of themes) {
    const r = deriveChannelDesign(theme, { modes: 'both', accent: '#e11d48', palette: { dark: { primary: '#1f8a70', background: '#0b0b0b' } } });
    for (const mode of ['light', 'dark'] as const) {
      for (const name of Object.keys(r.vars[mode]!)) assert.doesNotMatch(name, /^--fanous-c-(nav|drawer|menu|upload|footer)-|^--aun-header/, `${theme.id} ${mode} ${name}`);
    }
    const light = deriveChannelAccent(theme, '#e11d48', 'both');
    assert.equal(r.tokens.light!.primary, light.tokens.light!.primary, `${theme.id}: light keeps the theme colour`);
    assert.notEqual(r.tokens.dark!.primary, light.tokens.dark!.primary, `${theme.id}: dark takes the palette's primary`);
  }
});

test('without a palette: exactly the theme colour (v1), plus the page tokens', () => {
  for (const theme of themes) {
    for (const accent of [null, '#1f8a70']) {
      const v1 = deriveChannelAccent(theme, accent, 'both');
      const v2 = deriveChannelDesign(theme, { modes: 'both', accent, palette: null, style: null });
      assert.deepEqual(v2.vars, v1.vars);
      assert.deepEqual(v2.checks, v1.checks);
      assert.deepEqual(v2.clamped, v1.clamped);
      const roles = resolvedColors(theme).light.roles;
      assert.deepEqual({ ...v2.tokens.light, background: undefined, surface: undefined, textPrimary: undefined, secondary: undefined }, { ...v1.tokens.light, background: undefined, surface: undefined, textPrimary: undefined, secondary: undefined });
      assert.equal(v2.tokens.light!.background, roles.background);
      assert.equal(v2.tokens.light!.textPrimary, roles.textPrimary);
    }
  }
});

test('page look: corners and surfaces become the stylesheets\' own custom properties', () => {
  const theme = themes[0];
  const r = deriveChannelDesign(theme, { modes: 'both', accent: null, style: { corners: 'pill', surfaces: 'glass' } });
  for (const mode of ['light', 'dark'] as const) {
    assert.equal(r.vars[mode]!['--aun-radius-button'], '999px');
    assert.equal(r.vars[mode]!['--r-pill'], '999px');
    assert.equal(r.vars[mode]!['--aun-glass-blur'], SURFACE_VARS.glass['--aun-glass-blur']);
    // Menus are shared with the header: they keep the theme's shape
    assert.equal(r.vars[mode]!['--aun-radius-menu'], undefined);
  }
  const sharp = deriveChannelDesign(theme, { modes: 'light', accent: null, style: { corners: 'sharp' } });
  assert.deepEqual(sharp.vars.light, CORNER_VARS.sharp);
});

test('tinted surfaces keep every text colour readable', () => {
  for (const theme of themes) {
    for (const highContrast of [false, true]) {
      const r = deriveChannelDesign(theme, { modes: 'both', accent: '#e11d48', style: { surfaces: 'tinted' } }, { highContrast });
      for (const mode of ['light', 'dark'] as const) {
        const roles = resolvedColors(theme)[mode].roles;
        const card = r.vars[mode]!['--aun-glass-surface'];
        assert.match(card, /^#[0-9a-f]{6}$/);
        for (const t of [roles.textPrimary, roles.textSecondary, roles.textMuted]) {
          const before = contrastRatio(t, roles.surface);
          assert.ok(contrastRatio(t, card) >= Math.min(before, highContrast ? 7 : 4.5) - 1e-9, `${theme.id} ${mode} ${t} on ${card}`);
        }
      }
    }
  }
});

test('the referenced stylesheet variables exist', async () => {
  const { readFileSync } = await import('node:fs');
  const surfaces = readFileSync(fileURLToPath(new URL('../../fanous-tokens/surfaces/aun-surfaces.css', import.meta.url)), 'utf8');
  const materials = readFileSync(fileURLToPath(new URL('../../../apps/web/src/theme/materials.css', import.meta.url)), 'utf8');
  const compiled = readFileSync(fileURLToPath(new URL('../src/compile.ts', import.meta.url)), 'utf8');
  for (const name of new Set([...Object.values(CORNER_VARS).flatMap(Object.keys), ...Object.values(SURFACE_VARS).flatMap(Object.keys), '--aun-glass-surface', '--aun-glass-lite-surface', '--aun-glass-panel-surface'])) {
    const where = name.startsWith('--fanous-radius-') ? compiled.includes('--fanous-radius-') : name.startsWith('--r-') ? materials.includes(`${name}:`) : surfaces.includes(`${name}:`);
    assert.ok(where, name);
  }
});
