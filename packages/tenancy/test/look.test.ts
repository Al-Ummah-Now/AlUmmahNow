/** The brand's look on pages served outside its site (a paused brand's page) follows the site it stands for. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { AL_UMMAH_NOW_MARK } from '../src/marks.ts';
import { getTenant } from '../src/registry.ts';

const root = new URL('../../../', import.meta.url);
const tokens = readFileSync(new URL('packages/fanous-tokens/generated/fawanees/web/tokens.css', root), 'utf8');

/** A token's value in the dark block (first) and the light one (second) of the generated CSS. */
function token(name: string): { dark: string; light: string } {
  const values = [...tokens.matchAll(new RegExp(`--fanous-color-${name}:\\s*(#[0-9a-f]+);`, 'gi'))].map((m) => m[1].toLowerCase());
  assert.equal(values.length, 2, name);
  return { dark: values[0], light: values[1] };
}

describe("Al Ummah Now's look", () => {
  const look = getTenant('default').brand.look!;

  it('has the colours of the site\'s default theme, Fawanees', () => {
    const registry = JSON.parse(readFileSync(new URL('packages/fanous-tokens/themes/registry.json', root), 'utf8'));
    assert.equal(registry.default, 'fawanees');
    for (const [key, name] of [['background', 'background'], ['text', 'text-primary'], ['accent', 'accent']] as const) {
      const value = token(name);
      assert.equal(look.colors.light[key], value.light, `light ${key}`);
      assert.equal(look.colors.dark[key], value.dark, `dark ${key}`);
    }
  });

  it('carries the mark the site shows', () => {
    assert.equal(AL_UMMAH_NOW_MARK, `data:image/webp;base64,${readFileSync(new URL('apps/web/public/brand/logo-96.webp', root)).toString('base64')}`);
    assert.equal(look.inlineMark, AL_UMMAH_NOW_MARK);
  });
});

describe("a paused Al Ummah Now's page", () => {
  it('shows the mark and the fonts, and fetches nothing', async () => {
    const { pausedResponse } = await import('../src/worker/paused-page.ts');
    const tenant = { ...getTenant('default'), status: 'paused' as const };
    for (const [lang, font] of [['en', "'Inter', 'Noto Kufi Arabic',system-ui"], ['ar', "'Noto Kufi Arabic', 'Inter',system-ui"]]) {
      const res = pausedResponse(new Request(`https://videos.alummahnow.net/${lang}`, { headers: { Accept: 'text/html' } }), tenant);
      const html = await res.text();
      assert.equal(res.status, 503);
      assert.match(res.headers.get('Content-Security-Policy')!, /default-src 'none'.*img-src data:/);
      assert.ok(html.includes(`<img src="${AL_UMMAH_NOW_MARK}"`), lang);
      assert.ok(html.includes(font), lang);
      assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\/|url\(/);
    }
  });
});
