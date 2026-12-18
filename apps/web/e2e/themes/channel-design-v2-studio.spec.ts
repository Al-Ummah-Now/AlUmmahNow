import { expect, test, type Page, type Route } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { LANGS, MODES, THEMES, applyTheme, mockApi, signIn } from './harness';

/**
 * Studio › Customization › Design, design v2 (wiki AUN-CHANNEL-DESIGN): the page look, the colour
 * palette with its live readability, the background image and the channel's image library (upload
 * with alt text, review states, delete after a confirm), in every built-in theme, light and dark, en
 * and ar, desktop and 390 px. axe on the Design tab and the dialogs. The design API is answered here
 * per test (its own in-memory library), so nothing is left behind.
 *   SHOTS_DIR=... pnpm exec playwright test -c playwright.themes.config.ts channel-design-v2-studio
 */
const SHOTS = process.env.SHOTS_DIR;
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const THEME_LIST = [
  { ref: 'lantern@1.0.0', id: 'lantern', version: '1.0.0', name: { en: 'Lantern', ar: 'الفانوس' }, kind: 'base', builtIn: true, css: null },
  { ref: 'zujaj@1.0.0', id: 'zujaj', version: '1.0.0', name: { en: 'Zujaj', ar: 'زجاج' }, kind: 'look', builtIn: true, css: null },
  { ref: 'nahas@1.0.0', id: 'nahas', version: '1.0.0', name: { en: 'Nahas', ar: 'نحاس' }, kind: 'look', builtIn: true, css: null },
  { ref: 'fawanees@1.3.0', id: 'fawanees', version: '1.3.0', name: { en: 'Fawanees', ar: 'فوانيس' }, kind: 'event', builtIn: true, css: null },
];
const IMAGE_HOST = 'https://images.alummahnow.net';
const image = (id: string, alt: string, status: 'approved' | 'pending' | 'rejected') => ({
  id, url: `${IMAGE_HOST}/channel-design/c1/${id}.svg`, alt, contentType: 'image/svg+xml', bytes: 2048, width: 400, height: 300, status, createdAt: '2026-12-09T09:00:00.000Z',
});
const svg = (hue: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="hsl(${hue} 55% 35%)"/><circle cx="200" cy="150" r="70" fill="hsl(${hue + 60} 70% 70%)"/></svg>`;
// A 1×1 PNG: what the person uploads
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function draftOf(lang: string) {
  return {
    v: 1, themeRef: 'nahas@1.0.0', modes: 'both', accent: '#1f8a70', font: 'theme',
    layout: [
      { kind: 'block', block: { id: 'image-1', type: 'image', appearance: { align: 'center', width: 'content', tone: 'none', space: 'm' }, media_id: 'img_courtyard01', alt: '', caption: lang === 'ar' ? 'بعد المغرب' : 'After Maghrib', size: 'content' } },
    ],
    palette: { light: { background: '#f4efe6', surface: '#fffdf8' }, dark: { background: '#0e1a22', text: '#e9eef3' } },
    style: { corners: 'rounded', surfaces: 'tinted' },
    backdrop: { light: { imageId: 'img_courtyard01', fit: 'cover', opacity: 0.3, position: 'center' } },
  };
}

/** The design API for channel c1, with its own image library (fresh per test) */
async function answerDesign(page: Page, baseURL: string, lang: string) {
  const headers = { 'access-control-allow-origin': baseURL, 'access-control-allow-headers': 'authorization, channelid, content-type', 'access-control-allow-methods': 'GET, PUT, POST, DELETE, OPTIONS' };
  const ar = lang === 'ar';
  const images = [
    image('img_courtyard01', ar ? 'صحن المسجد عند الغروب' : 'The mosque courtyard at dusk', 'approved'),
    image('img_lantern0001', ar ? 'فانوس نحاسي' : 'A brass lantern', 'pending'),
    image('img_refused0001', '', 'rejected'),
  ];
  let draft = draftOf(lang);
  let uploads = 0;
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, headers, json: body });
  await page.route('**/api/auth/token', (route) => route.fulfill({ json: { accessToken: 'c1-owner', channelId: 'c1' } }));
  await page.route('**/api/studio/brand-kit', (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers })
    : json(route, { success: true, data: { kit: { name: {}, colors: { primary: '#1F8A70', secondary: '#C0392B', text: '#111111', background: '#ffffff' }, lowerThird: { style: 'bar', position: 'start' }, watermark: 'none' }, canEdit: true } }));
  await page.route(`${IMAGE_HOST}/**`, (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(route.request().url().length * 7) }));
  await page.route('**/api/channels/c1/design/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path.endsWith('/design/images') && req.method() === 'GET') return json(route, { success: true, result: { images } });
    if (path.endsWith('/design/images') && req.method() === 'POST') {
      uploads += 1;
      const added = image(`img_upload_${String(uploads).padStart(4, '0')}`, ar ? 'لوحة الخط' : 'A calligraphy panel', 'pending');
      images.push(added);
      return json(route, { success: true, result: { image: added } }, 201);
    }
    const del = /\/design\/images\/([^/]+)$/.exec(path);
    if (del && req.method() === 'DELETE') {
      const at = images.findIndex((i) => i.id === decodeURIComponent(del[1]));
      if (at < 0) return json(route, { success: false, error: 'channel_design_image_not_found' }, 404);
      images.splice(at, 1);
      return json(route, { success: true, result: { deleted: del[1] } });
    }
    if (path.endsWith('/design/draft') && req.method() === 'PUT') {
      draft = (req.postDataJSON() as { draft: typeof draft }).draft;
      return json(route, { success: true, result: { draft, etag: `e${Date.now()}` } });
    }
    return json(route, { success: true, result: { entitled: true, upgrade: 'closed', draft, draftEtag: 'e1', published: null, job: null, history: [], themes: THEME_LIST, images } });
  });
  return { images: () => images, draft: () => draft };
}

async function shoot(page: Page, file: string, info: { outputPath(name: string): string }) {
  const original = page.viewportSize()!;
  const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, [data-studio-scroll], .overflow-y-auto')].map((e) => (e as HTMLElement).scrollHeight + (e as HTMLElement).getBoundingClientRect().top)));
  await page.setViewportSize({ width: original.width, height: Math.min(Math.ceil(height), 7000) });
  await page.waitForTimeout(100);
  await page.screenshot({ path: SHOTS ? `${SHOTS}/${file}` : info.outputPath(file), animations: 'disabled', scale: 'css' });
  await page.setViewportSize(original);
}

async function axe(page: Page, include: string, label: string) {
  const result = await new AxeBuilder({ page }).include(include).withTags(WCAG_TAGS).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), label).toEqual([]);
}

for (const lang of LANGS) {
  test(`Studio design v2 in ${lang}: look, palette, background image and image library`, async ({ context, page, baseURL }, info) => {
    test.setTimeout(240_000);
    if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    await signIn(context, baseURL!, { channel: true });
    const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
    await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-owner') }]);
    await mockApi(page);
    await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
    const api = await answerDesign(page, baseURL!, lang);
    await page.goto(`/${lang}/studio/c1/customisation/design`, { timeout: 90_000 });
    await expect(page.getByTestId('studio-design')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('design-readout-light')).toBeVisible({ timeout: 30_000 });
    await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });

    // The library: count, review states, the image the design uses; a rejected image is never shown
    await expect(page.getByTestId('design-image')).toHaveCount(3);
    await expect(page.locator('[data-testid="design-image"][data-status="rejected"] img')).toHaveCount(0);
    await expect(page.getByTestId('design-image-in-use')).toHaveCount(1);
    // Readability, live: every row passes
    for (const row of await page.getByTestId('design-readout-light').locator('[data-pass]').all()) await expect(row).toHaveAttribute('data-pass', 'true');

    // In every theme, light and dark: no sideways scroll, Arabic words and digits, axe clean
    for (const theme of THEMES) {
      for (const mode of MODES) {
        await applyTheme(page, theme, mode);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${theme} ${mode} sideways scroll`).toBe(true);
        expect(await page.getByTestId('design-backdrop').evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth + 1 && el.getBoundingClientRect().left >= -1)).toBe(true);
        if (lang === 'ar') expect(await page.locator('main').innerText()).not.toMatch(/فيديو|[0-9]/);
        await axe(page, '[data-testid="studio-design"]', `${theme} ${mode}`);
        await shoot(page, `studio-design-v2-${lang}-${info.project.name}-${theme}-${mode}.png`, info);
      }
    }
    await applyTheme(page, 'fawanees', 'dark');

    // Upload with its alt text: added as pending
    await page.getByTestId('design-images-file').setInputFiles({ name: 'calligraphy.png', mimeType: 'image/png', buffer: PNG });
    await page.getByTestId('design-images-alt').fill(lang === 'ar' ? 'لوحة الخط' : 'A calligraphy panel');
    await page.getByTestId('design-images-submit').click();
    await expect(page.getByTestId('design-image')).toHaveCount(4);
    await expect(page.getByTestId('design-images-status')).toHaveText(lang === 'ar' ? 'رُفعت الصورة.' : 'Image uploaded.');

    // The dark background from the library: rejected images are not offered
    await page.getByTestId('design-backdrop-dark-image-choose').click();
    const picker = page.getByTestId('design-image-picker');
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('radio')).toHaveCount(3);
    await axe(page, '[data-testid="design-image-picker"]', 'picker');
    await shoot(page, `studio-design-v2-picker-${lang}-${info.project.name}.png`, info);
    await picker.getByRole('radio', { name: lang === 'ar' ? /فانوس نحاسي/ : /A brass lantern/ }).check({ force: true });
    await page.getByTestId('design-image-picker-choose').click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByTestId('design-backdrop-dark-pending')).toBeVisible();
    await expect.poll(() => (api.draft().backdrop as Record<string, { imageId: string }>).dark?.imageId, { timeout: 10_000 }).toBe('img_lantern0001');

    // Delete asks first (it is permanent); Cancel keeps it, Delete removes it and the draft stops naming it
    const courtyard = page.getByTestId('design-image').filter({ hasText: lang === 'ar' ? 'صحن المسجد' : 'The mosque courtyard' });
    await courtyard.getByTestId('design-image-delete').click();
    const dialog = page.getByTestId('design-image-delete-dialog');
    await expect(dialog).toBeVisible();
    await axe(page, '[data-testid="design-image-delete-dialog"]', 'delete dialog');
    await shoot(page, `studio-design-v2-delete-${lang}-${info.project.name}.png`, info);
    await page.getByTestId('design-image-delete-dialog-cancel').click();
    await expect(page.getByTestId('design-image')).toHaveCount(4);
    await courtyard.getByTestId('design-image-delete').click();
    await page.getByTestId('design-image-delete-dialog-confirm').click();
    await expect(page.getByTestId('design-image')).toHaveCount(3);
    expect(api.images().some((i) => i.id === 'img_courtyard01')).toBe(false);
    await expect.poll(() => JSON.stringify(api.draft()).includes('img_courtyard01'), { timeout: 10_000 }).toBe(false);
  });
}
