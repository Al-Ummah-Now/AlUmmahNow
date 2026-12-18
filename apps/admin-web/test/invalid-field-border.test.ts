/**
 * A refused field's border (WCAG 1.4.11, non-text contrast >= 3:1): every field with aria-invalid="true"
 * gets the shared --invalid-border, which is the danger colour in light and the theme's light error text
 * in dark (the dark error fill, #b00020, is under 2:1 on a dark field). With keyboard focus the red stays
 * inside the field and the focus ring is drawn outside it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fieldInvalidClass } from '../src/components/ui';

const SITE_THEMES_CSS = readFileSync(new URL('../../web/src/theme/site-themes.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const GLOBALS_CSS = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const THEMES = ['fawanees', 'lantern', 'zujaj', 'nahas'] as const;
type Mode = 'dark' | 'light';

/** The body of the top-level rule whose selector list includes `selector` exactly */
function block(css: string, selector: string): string {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    // the selector list follows the last statement (an @import ends with ';')
    const header = m[1].split(';').pop() ?? '';
    if (header.trim() === selector || header.split(',').map((s) => s.trim()).includes(selector)) return m[2];
  }
  assert.fail(`no rule for ${selector}`);
}

function token(body: string, name: string): string {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(body);
  assert.ok(m, `${name} missing`);
  return m[1].trim();
}

function themeVar(theme: string, mode: Mode, name: string): string {
  const sel = mode === 'dark' ? `html[data-theme='${theme}'].dark` : `html[data-theme='${theme}']:not(.dark)`;
  return token(block(SITE_THEMES_CSS, sel), name);
}

function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** --invalid-border resolved to a fanous token name, per mode (from globals.css :root and html.dark) */
function invalidToken(mode: Mode): string {
  const root = block(GLOBALS_CSS, ':root');
  const value = mode === 'dark' ? token(block(GLOBALS_CSS, 'html.dark'), '--invalid-border') : token(root, '--invalid-border');
  const own = /^var\((--[a-z-]+)\)$/.exec(value)?.[1];
  assert.ok(own, value);
  if (own.startsWith('--fanous-')) return own;
  const next = /^var\((--fanous-[a-z-]+)\)$/.exec(token(root, own))?.[1];
  assert.ok(next, `${own} should be a theme token`);
  return next;
}

describe('invalid field border', () => {
  it('is the error fill in light and the error text in dark', () => {
    assert.equal(invalidToken('light'), '--fanous-color-error-fill');
    assert.equal(invalidToken('dark'), '--fanous-color-error-text');
  });

  for (const theme of THEMES) {
    for (const mode of ['dark', 'light'] as const) {
      it(`is >= 3:1 against the card and the field in ${theme} ${mode}`, () => {
        const border = themeVar(theme, mode, invalidToken(mode));
        for (const bg of ['--fanous-color-surface', '--fanous-color-surface-raised']) {
          const ratio = contrast(border, themeVar(theme, mode, bg));
          assert.ok(ratio >= 3, `${theme} ${mode}: ${border} on ${bg} is ${ratio.toFixed(2)}:1`);
        }
      });
    }
  }

  it('every aria-invalid field gets it, and focus keeps the red inside with the ring outside', () => {
    const rule = block(GLOBALS_CSS, ":is(input, textarea, select, button)[aria-invalid='true']");
    assert.match(rule, /border-color:\s*var\(--invalid-border\)/);
    assert.match(rule, /box-shadow:\s*inset 0 0 0 1px var\(--invalid-border\)/);
    const focused = block(GLOBALS_CSS, ":is(input, textarea, select, button)[aria-invalid='true']:focus-visible");
    assert.match(focused, /box-shadow:\s*inset 0 0 0 1px var\(--invalid-border\),\s*0 0 0 2px var\(--focus\)/);
    assert.match(GLOBALS_CSS, /--color-invalid-border:\s*var\(--invalid-border\)/);
  });

  it('the class for a refused field uses the same token', () => {
    assert.deepEqual(fieldInvalidClass.split(' '), ['border-invalid-border', 'ring-1', 'ring-invalid-border']);
  });
});
