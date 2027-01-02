import { expect, test, type Page } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { join } from 'node:path';
import { LANGS, THEMES, applyTheme, mockApi, ownKey, signIn, waitForApp } from './harness';
import { MOCK_API } from '../../playwright.themes.config';

/**
 * A channel page in a design v2 (wiki AUN-CHANNEL-DESIGN): its own palette, page look (corners,
 * glass cards), a background image per mode and Home image blocks, in every built-in theme, light
 * and dark, en and ar, desktop and phone. The page look and cards stay in the channel's content; the
 * header keeps the theme's (CD-D7). axe on the channel content. Each test seeds the design
 * of its own copy of the channel in the mock API.
 *   SHOTS_DIR=... pnpm exec playwright test -c playwright.themes.config.ts channel-design-v2-render
 */
const SHOTS = process.env.SHOTS_DIR;
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const VERSIONS: Record<string, string> = { lantern: '1.0.0', zujaj: '1.0.0', nahas: '1.0.0', fawanees: '1.3.0' };
type Mode = 'light' | 'dark';
type ByMode<T> = Partial<Record<Mode, T>>;
interface Derived { vars: ByMode<Record<string, string>>; tokens: ByMode<unknown>; checks: ByMode<unknown>; clamped: string[]; backdropOpacity: ByMode<number> }
interface ThemePackages {
  BUILT_IN_PACKAGES: Record<string, unknown>;
  deriveChannelDesign: (pkg: unknown, input: unknown, opts?: { highContrast?: boolean }) => Derived;
}
// ESM, built by the workflow first: loaded at run time (as channel-design-render.spec.ts does)
let tp: ThemePackages;
test.beforeAll(async () => {
  tp = await import(join(__dirname, '../../../../packages/theme-packages/dist/index.js'));
});

// The channel's images: on our own image host (the page draws no other), answered here, never from the network
const IMAGE_HOST = 'https://images.alummahnow.net';
const MEDIA = {
  img_courtyard01: { url: `${IMAGE_HOST}/channel-design/c4/img_courtyard01.svg`, alt: 'The mosque courtyard at dusk', width: 1600, height: 900 },
  img_lantern0001: { url: `${IMAGE_HOST}/channel-design/c4/img_lantern0001.svg`, alt: 'A brass lantern', width: 800, height: 800 },
  img_pattern0001: { url: `${IMAGE_HOST}/channel-design/c4/img_pattern0001.svg`, alt: '', width: 400, height: 400 },
};
const svg = (hue: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="hsl(${hue} 60% 15%)"/><stop offset="1" stop-color="hsl(${hue + 40} 70% 85%)"/></linearGradient></defs><rect width="400" height="300" fill="url(#g)"/><circle cx="200" cy="150" r="80" fill="hsl(${hue} 80% 50%)"/></svg>`;

const style = (align: string, width: string, tone: string, space: string) => ({ align, width, tone, space });
function layout(lang: string) {
  const ar = lang === 'ar';
  return [
    { kind: 'block', block: { id: 'hero-1', type: 'hero', appearance: style('center', 'full', 'none', 'l'), eyebrow: '', title: ar ? 'حلقة العلم الأسبوعية' : 'The weekly circle of knowledge', subtitle: ar ? 'دروس كل خميس بعد المغرب.' : 'Lessons every Thursday after Maghrib.', background: 'image', media_id: 'img_courtyard01', alt: '', height: 'm', buttons: [] } },
    { kind: 'block', block: { id: 'columns-1', type: 'columns', appearance: style('start', 'wide', 'none', 'm'), text: ar ? 'نجتمع في صحن المسجد لنقرأ ونتدارس.' : 'We meet in the mosque courtyard to read and study together.', media_id: 'img_lantern0001', alt: '', caption: '', image_side: 'end' } },
    { kind: 'block', block: { id: 'gallery-1', type: 'gallery', appearance: style('start', 'wide', 'none', 'm'), columns: 3, items: [{ media_id: 'img_courtyard01', alt: ar ? 'صحن المسجد' : 'The courtyard', caption: '' }, { media_id: 'img_lantern0001', alt: '', caption: ar ? 'فانوس نحاسي' : 'A brass lantern' }, { media_id: 'img_gone000001', alt: 'Gone', caption: '' }] } },
    { kind: 'block', block: { id: 'image-1', type: 'image', appearance: style('center', 'content', 'none', 'm'), media_id: 'img_pattern0001', alt: ar ? 'نقش هندسي' : 'A geometric pattern', caption: '', size: 'content' } },
  ];
}

// Light: text strong enough for an image under it (publish lowers 30% to about 20%); dark keeps a faint one
const PALETTE = {
  light: { background: '#ffffff', surface: '#ffffff', primary: '#0f4a3a', text: '#000000' },
  dark: { background: '#0e1a22', surface: '#16262f', primary: '#5cc8a8', text: '#e9eef3' },
};

function design(theme: string, lang: string) {
  const pkg = tp.BUILT_IN_PACKAGES[theme];
  const backdrop = { light: { imageId: 'img_courtyard01', fit: 'cover', opacity: 0.3, position: 'center' }, dark: { imageId: 'img_pattern0001', fit: 'tile', opacity: 0.4, position: 'top' } };
  const input = { modes: 'both', accent: null, palette: PALETTE, style: { corners: 'pill', surfaces: 'glass' }, backdrop: { light: { opacity: 0.3 }, dark: { opacity: 0.4 } } };
  const normal = tp.deriveChannelDesign(pkg, input);
  const more = tp.deriveChannelDesign(pkg, input, { highContrast: true });
  const ref = `${theme}@${VERSIONS[theme]}`;
  const stored: Partial<Record<Mode, (typeof backdrop)[Mode]>> = {};
  for (const m of ['light', 'dark'] as const) {
    const opacity = normal.backdropOpacity[m];
    if (opacity) stored[m] = { ...backdrop[m], opacity };
  }
  return {
    v: 1, themeRef: ref, modes: 'both', accent: null, font: 'theme', layout: layout(lang), palette: PALETTE, style: { corners: 'pill', surfaces: 'glass' },
    // As the publish job stores it: the strength lowered where text needed it
    // (a mode whose text can't be readable over its image at any strength drops it, as publish does)
    backdrop: stored,
    media: MEDIA, version: 5, publishedAt: '2026-12-09T09:30:00.000Z', publishedBy: 'theme-sweep-user',
    derivedFor: ref, vars: normal.vars, varsMore: more.vars, tokens: normal.tokens, checks: normal.checks, clamped: normal.clamped,
  };
}

/** The test's own copy of the channel in the shared mock API: its design is no other test's */
let key = '';
test.beforeEach(() => { key = ownKey(); });

async function publish(page: Page, value: unknown) {
  const res = await page.request.post(`${MOCK_API}/__fixtures/design?key=${key}`, { data: value ?? '', headers: { connection: 'close' } });
  expect(res.status()).toBe(204);
}

async function shoot(page: Page, file: string, info: { outputPath(name: string): string }) {
  const original = page.viewportSize()!;
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: original.width, height: Math.min(Math.ceil(height), 4000) });
  await page.waitForTimeout(150);
  await page.screenshot({ path: SHOTS ? `${SHOTS}/${file}` : info.outputPath(file), animations: 'disabled', scale: 'css' });
  await page.setViewportSize(original);
}

/** The viewer's mode, switched as next-themes does (the channel shows both: the viewer picks) */
async function setMode(page: Page, mode: Mode) {
  await page.evaluate((m) => {
    const html = document.documentElement;
    html.classList.toggle('dark', m === 'dark');
    html.classList.toggle('light', m === 'light');
    html.style.colorScheme = m;
  }, mode);
  await page.waitForTimeout(50);
}

/**
 * The channel header's secondary text (handle, description) as drawn: one screenshot as is, one with the
 * text transparent; the strongest glyph pixels' ratio against the same pixels without the text. Sees the
 * hero gradient under the text (computed styles can't), so it checks what visitors get, not our maths.
 */
async function heroTextContrast(page: Page): Promise<{ id: string; ratio: number | null }[]> {
  const ids = ['channel-handle', 'channel-description'];
  await page.getByTestId('channel-header').scrollIntoViewIfNeeded();
  const boxes = await page.evaluate((testIds) => testIds.flatMap((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el || !el.textContent?.trim()) return [];
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    return [{ id, x: r.left, y: r.top, w: r.width, h: r.height }];
  }), ids);
  const quiet = '*,*::before,*::after{animation:none!important;transition:none!important}';
  await page.addStyleTag({ content: quiet });
  const shown = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
  const hide = await page.addStyleTag({ content: '[data-testid="channel-header"] *{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important}' });
  const hidden = await page.screenshot({ animations: 'disabled', caret: 'hide', scale: 'css' });
  await hide.evaluate((el) => (el as Element).remove());
  return page.evaluate(async ({ a, b, boxes }) => {
    const load = async (b64: string) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const x = c.getContext('2d', { willReadFrequently: true })!;
      x.drawImage(img, 0, 0);
      return x.getImageData(0, 0, c.width, c.height);
    };
    const [A, B] = await Promise.all([load(a), load(b)]);
    const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const lum = (d: Uint8ClampedArray, i: number) => 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]);
    return boxes.map((bx) => {
      const ratios: number[] = [];
      for (let y = Math.max(0, Math.floor(bx.y)); y < Math.min(A.height, Math.ceil(bx.y + bx.h)); y++) {
        for (let x = Math.max(0, Math.floor(bx.x)); x < Math.min(A.width, Math.ceil(bx.x + bx.w)); x++) {
          const i = (y * A.width + x) * 4;
          if (Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]) < 6) continue;
          const la = lum(A.data, i);
          const lb = lum(B.data, i);
          ratios.push((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05));
        }
      }
      if (!ratios.length) return { id: bx.id, ratio: null };
      ratios.sort((p, q) => q - p);
      // The glyphs' solid pixels (the strongest 5%), not their anti-aliased edges
      return { id: bx.id, ratio: Math.round(ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.05))] * 100) / 100 };
    });
  }, { a: shown.toString('base64'), b: hidden.toString('base64'), boxes });
}

async function expectHeroTextReadable(page: Page, label: string) {
  const measured = await heroTextContrast(page);
  expect(measured.map((m) => m.id), `${label}: handle and description shown`).toEqual(['channel-handle', 'channel-description']);
  for (const m of measured) expect(m.ratio ?? 0, `${label}: ${m.id} ${m.ratio}:1 on the header`).toBeGreaterThanOrEqual(4.5);
}

const varOf = (page: Page, selector: string, name: string) =>
  page.locator(selector).first().evaluate((el, n) => getComputedStyle(el).getPropertyValue(n).trim(), name);

test.describe('channel design v2', () => {
  for (const lang of LANGS) {
    test(`palette, page look, background image and image blocks in every theme and mode, in ${lang}`, async ({ context, page, baseURL }, info) => {
      test.setTimeout(240_000);
      if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
      await signIn(context, baseURL!, { channel: true });
      await mockApi(page);
      await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
      const requested: string[] = [];
      await page.route(`${IMAGE_HOST}/**`, (route) => {
        requested.push(route.request().url());
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(requested.length * 47) });
      });

      await page.addInitScript(() => { try { localStorage.setItem('theme', 'dark'); } catch { /* blocked */ } });
      for (const theme of THEMES) {
        const d = design(theme, lang);
        await publish(page, d);
        await page.goto(`/${lang}/@noor-designed--${key}`, { timeout: 90_000 });
        await waitForApp(page);
        await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
        await page.evaluate(() => document.fonts.ready);
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);

        // Image blocks: the channel's images by id, through the published snapshot; a gone one draws nothing
        const blocks = page.getByTestId('channel-layout-blocks');
        await expect(blocks.locator(`img[src="${MEDIA.img_lantern0001.url}"]`).first()).toBeVisible();
        await expect(blocks.locator(`img[src="${MEDIA.img_pattern0001.url}"]`)).toHaveAttribute('alt', lang === 'ar' ? 'نقش هندسي' : 'A geometric pattern');
        expect(await blocks.locator('img[src*="img_gone"]').count()).toBe(0);
        await expect(page.locator('h1')).toHaveCount(1);

        for (const mode of ['dark', 'light'] as const) {
          await setMode(page, mode);
          const vars = d.vars[mode]!;
          // Colours on html: the page's own background
          const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fanous-color-background').trim());
          expect(bg.toLowerCase()).toBe((d.tokens[mode] as { background: string }).background.toLowerCase());
          // The page look and the cards in the channel's content, never the shared header (CD-D7)
          expect(await varOf(page, '[data-testid="channel-header"]', '--aun-radius-card')).toBe(vars['--aun-radius-card']);
          expect(await varOf(page, '[data-testid="channel-header"]', '--aun-glass-surface')).toBe(vars['--aun-glass-surface']);
          // The shared header's theme control: outside the channel's content, the theme's own
          expect(await varOf(page, '[data-testid="theme-toggle"]', '--aun-radius-card')).not.toBe(vars['--aun-radius-card']);
          expect(await varOf(page, '[data-testid="theme-toggle"]', '--aun-glass-surface')).not.toBe(vars['--aun-glass-surface']);
          // The background image: drawn at the published strength, the theme's street hidden under it
          const layer = page.getByTestId('channel-image-backdrop');
          const shown = d.backdrop[mode];
          if (!shown) {
            // Not readable over this image in this mode: no image, the theme's own backdrop stays
            await expect(layer).toBeHidden();
          } else {
          await expect(layer).toBeVisible();
          const drawn = await layer.evaluate((el) => ({ opacity: Number(getComputedStyle(el).opacity), image: getComputedStyle(el).backgroundImage, size: getComputedStyle(el).backgroundSize }));
          expect(drawn.opacity).toBeCloseTo(shown.opacity, 3);
          expect(drawn.image).toContain(mode === 'light' ? 'img_courtyard01' : 'img_pattern0001');
          expect(drawn.size).toBe(mode === 'light' ? 'cover' : 'auto');
          expect(await page.locator('.theme-bg:not(.channel-image-backdrop)').evaluateAll((els) => els.every((e) => getComputedStyle(e).display === 'none'))).toBe(true);
          }
          // Fawanees' lantern street (painted on the page wrapper's ::before/::after): hidden under the image, kept without one
          if (theme === 'fawanees') {
            await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('fanous-street'))).toBe(true);
            const street = await page.locator('.demo-layer').first().evaluate((el) => [getComputedStyle(el, '::before').content, getComputedStyle(el, '::after').content]);
            if (shown) expect(street, `${mode}: street hidden under the image`).toEqual(['none', 'none']);
            else expect(street.every((c) => c !== 'none'), `${mode}: street kept`).toBe(true);
          }

          // The header's secondary text (handle, description) reads on the hero gradient the design paints
          await expectHeroTextReadable(page, `${theme} ${mode} ${lang}`);

          // No sideways scroll; Arabic words and digits in the channel's header
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'sideways scroll').toBe(true);
          if (lang === 'ar') {
            expect(await page.locator('#page-content').innerText()).not.toMatch(/فيديو/);
            expect(await page.getByTestId('channel-header').innerText()).not.toMatch(/[0-9]/);
          }
          const axe = await new AxeBuilder({ page }).include('[data-channel-design]').withTags(WCAG_TAGS).analyze();
          expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), `${theme} ${mode}`).toEqual([]);
          await shoot(page, `channel-design-v2-${theme}-${mode}-${lang}-${info.project.name}.png`, info);
        }
      }
      // Never fetched from anywhere but the published snapshot's URLs
      expect(requested.every((url) => url.startsWith(`${IMAGE_HOST}/channel-design/c4/`))).toBe(true);
    });
  }

  test('without a design, the header’s secondary text reads on every theme’s hero too', async ({ context, page, baseURL }, info) => {
    test.setTimeout(180_000);
    if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    await signIn(context, baseURL!, { channel: true });
    await mockApi(page);
    await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
    await publish(page, null);
    for (const lang of LANGS) {
      await page.goto(`/${lang}/@noor-designed--${key}`, { timeout: 90_000 });
      await waitForApp(page);
      await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
      await page.evaluate(() => document.fonts.ready);
      for (const theme of THEMES) {
        for (const mode of ['dark', 'light'] as const) {
          // The site's theme (no channel design): the page's own data-theme and mode
          await applyTheme(page, theme, mode);
          await expectHeroTextReadable(page, `no design ${theme} ${mode} ${lang}`);
        }
      }
    }
  });

  test('leaving the channel: the site’s design again, no image layer', async ({ context, page, baseURL }) => {
    await signIn(context, baseURL!, { channel: true });
    await mockApi(page);
    await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
    await page.route(`${IMAGE_HOST}/**`, (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(200) }));
    await publish(page, design('nahas', 'en'));
    // Dark: the mode this design's image is readable in
    await page.addInitScript(() => { try { localStorage.setItem('theme', 'dark'); } catch { /* blocked */ } });
    await page.goto(`/en/@noor-designed--${key}`, { timeout: 90_000 });
    await waitForApp(page);
    await expect(page.getByTestId('channel-image-backdrop')).toBeVisible();
    await page.locator('a[href$="/en"], a[href="/en/"]').first().click();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('fawanees');
    await expect(page.getByTestId('channel-image-backdrop')).toHaveCount(0);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--aun-channel-backdrop-opacity').trim())).toBe('');
  });
});
