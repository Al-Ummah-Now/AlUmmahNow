// Channel design (wiki AUN-CHANNEL-DESIGN §5): any colour a creator picks, on any built-in theme and
// mode, comes out as readable as the theme itself (the builder's own contrast gate).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPackageDir, BUILT_IN } from '../scripts/load.ts';
import {
  accentPackage, channelAccentCss, clampContrast, contrastIssues, contrastRatio, deriveChannelAccent, hexToOklch, modesOf, oklchToHex,
  resolvedColors, type ThemePackage,
} from '../src/index.ts';

const themes: ThemePackage[] = BUILT_IN.ids.map((id) => loadPackageDir(fileURLToPath(new URL(`../themes/${id}`, import.meta.url))).theme);

/** A sweep of hues at several lightness and chroma levels, plus the extremes. */
function sweep(): string[] {
  const out = ['#000000', '#ffffff', '#808080', '#ffff00', '#00ffff', '#ff00ff', '#ffa037', '#f4ae3a'];
  for (let h = 0; h < 360; h += 30) for (const l of [0.25, 0.5, 0.75, 0.92]) for (const c of [0.05, 0.15]) out.push(oklchToHex({ l, c, h: (h * Math.PI) / 180 }));
  return out;
}

const issueKey = (i: { path: string; params?: Record<string, unknown> }) => `${i.path}|${String(i.params?.background ?? '')}`;

test('every swept colour, on every theme and mode, adds no contrast issue', () => {
  const colors = sweep();
  for (const theme of themes) {
    for (const accent of colors) {
      for (const modes of ['both', 'light', 'dark'] as const) {
        const r = deriveChannelAccent(theme, accent, modes);
        assert.deepEqual(r.fellBack, [], `${theme.id} ${accent} ${modes} fell back`);
        for (const mode of modesOf(modes)) {
          for (const c of r.checks[mode]!) assert.ok(c.ratio >= c.min - 1e-9, `${theme.id} ${accent} ${mode} ${c.fg} on ${c.bg} ${c.ratio.toFixed(2)} < ${c.min}`);
          const t = r.tokens[mode]!;
          assert.ok(contrastRatio(t.onPrimary, t.primary) >= 7, `${theme.id} ${accent} ${mode} button text`);
        }
      }
    }
  }
});

test('the repainted package passes the theme gate wherever the theme does', () => {
  for (const theme of themes) {
    const known = new Set(contrastIssues(theme, true).map(issueKey));
    for (const accent of ['#1f8a70', '#e11d48', '#ffff00', '#000000', '#ffffff']) {
      const r = deriveChannelAccent(theme, accent, 'both');
      assert.deepEqual(r.fellBack, []);
      assert.ok(Object.keys(r.vars.dark!).length > 0, `${theme.id} ${accent}: some dark tokens change`);
      // accentPackage alone may leave issues; deriveChannelAccent clamps them: check the clamped result
      const painted = accentPackage(theme, accent, ['light', 'dark']).pkg;
      for (const mode of ['light', 'dark'] as const) for (const [k, v] of Object.entries(r.vars[mode]!)) if (k.startsWith('--fanous-color-')) painted.tokens.color[mode][k.slice(15).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
      const fresh = contrastIssues(painted, true).filter((i) => !known.has(issueKey(i)) && i.path.startsWith('tokens.'));
      assert.deepEqual(fresh.map((i) => i.message), [], `${theme.id} ${accent}`);
    }
  }
});

test('the header, drawer, menus and upload button never change', () => {
  for (const theme of themes) {
    const r = deriveChannelAccent(theme, '#1f8a70', 'both');
    for (const mode of ['light', 'dark'] as const) {
      for (const name of Object.keys(r.vars[mode]!)) assert.doesNotMatch(name, /^--fanous-c-(nav|drawer|menu|upload|footer)-/, `${theme.id} ${mode} ${name}`);
    }
  }
});

test('tabs, links, the primary button and focus rings follow the colour', () => {
  const r = deriveChannelAccent(themes.find((t) => t.id === 'fawanees')!, '#1f8a70', 'both');
  for (const mode of ['light', 'dark'] as const) {
    const vars = r.vars[mode]!;
    for (const name of ['--fanous-c-tabs-indicator', '--fanous-c-tabs-active-text', '--fanous-c-button-primary-bg', '--fanous-c-link-text', '--fanous-color-focus-ring']) assert.ok(vars[name], `${mode} ${name}`);
    // Green stays green: the hue is kept
    const hue = (hexToOklch(vars['--fanous-c-button-primary-bg']).h * 180) / Math.PI;
    assert.ok(hue > 120 && hue < 200, `${mode} hue ${hue}`);
  }
});

test('a readable colour is used as picked, an unreadable one is moved and marked', () => {
  const fawanees = themes.find((t) => t.id === 'fawanees')!;
  const dark = resolvedColors(fawanees).dark.roles;
  const r = deriveChannelAccent(fawanees, '#ffff00', 'dark');
  assert.equal(r.tokens.dark!.link, '#ffff00');
  assert.ok(contrastRatio('#ffff00', dark.background) >= 4.5);
  const moved = deriveChannelAccent(fawanees, '#000000', 'dark');
  assert.deepEqual(moved.clamped, ['dark']);
  assert.notEqual(moved.tokens.dark!.link, '#000000');
});

test('no colour: the theme as it is', () => {
  const r = deriveChannelAccent(themes[0], null, 'both');
  assert.deepEqual(r.vars, { light: {}, dark: {} });
});

test('only the enabled modes are derived', () => {
  const r = deriveChannelAccent(themes[0], '#1f8a70', 'light');
  assert.deepEqual(Object.keys(r.vars), ['light']);
});

test('high contrast holds text to 7:1, or as close as the theme\'s surfaces allow', () => {
  for (const theme of themes) {
    const r = deriveChannelAccent(theme, '#1f8a70', 'both', { highContrast: true });
    for (const mode of ['light', 'dark'] as const) {
      const roles = resolvedColors(theme)[mode].roles;
      for (const c of r.checks[mode]!.filter((x) => x.fg === 'link')) {
        const best = Math.max(contrastRatio('#ffffff', roles[c.bg]), contrastRatio('#000000', roles[c.bg]));
        assert.ok(c.ratio >= Math.min(7, best) - 1e-9, `${theme.id} ${mode} ${c.ratio}`);
        assert.ok(c.ratio >= 4.5, `${theme.id} ${mode} ${c.ratio}`);
      }
    }
  }
});

test('clampContrast keeps a passing colour and moves a failing one the shorter way', () => {
  assert.equal(clampContrast('#000000', ['#ffffff'], 4.5), '#000000');
  const moved = clampContrast('#777777', ['#ffffff'], 7);
  assert.ok(contrastRatio(moved, '#ffffff') >= 7);
  assert.ok(hexToOklch(moved).l < hexToOklch('#777777').l);
});

test('CSS: per mode under the scope, both contrast settings, nothing unsafe', () => {
  const css = channelAccentCss('[data-channel-design]', 'both', { light: { '--a': '#111111' }, dark: { '--a': '#eeeeee', '--bad': 'red;}body{x:y' } }, { light: { '--a': '#000000' }, dark: {} });
  assert.match(css, /@media not \(prefers-contrast: more\)\{html:not\(\.dark\) \[data-channel-design\]\{--a:#111111\}html\.dark \[data-channel-design\]\{--a:#eeeeee\}\}/);
  assert.doesNotMatch(css, /body/);
  assert.equal(channelAccentCss('[x]', 'dark', { dark: { '--a': '#123456' } }), '[x]{--a:#123456}');
});
