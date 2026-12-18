import { expect, test, type Page } from '@playwright/test';
import { THEMES, LANGS, applyTheme, mockApi, signIn } from './harness';

/**
 * Studio › Customization › Design (wiki AUN-CHANNEL-DESIGN §9): review shots in every built-in site
 * theme, en and ar, desktop and phone. The design API is answered here (no network).
 *   SHOTS_DIR=... pnpm exec playwright test -c playwright.themes.config.ts channel-design-studio
 */
const SHOTS = process.env.SHOTS_DIR;
const THEME_LIST = [
  { ref: 'lantern@1.0.0', id: 'lantern', version: '1.0.0', name: { en: 'Lantern', ar: 'الفانوس' }, kind: 'base', builtIn: true, css: null },
  { ref: 'zujaj@1.0.0', id: 'zujaj', version: '1.0.0', name: { en: 'Zujaj', ar: 'زجاج' }, kind: 'look', builtIn: true, css: null },
  { ref: 'nahas@1.0.0', id: 'nahas', version: '1.0.0', name: { en: 'Nahas', ar: 'نحاس' }, kind: 'look', builtIn: true, css: null },
  { ref: 'fawanees@1.3.0', id: 'fawanees', version: '1.3.0', name: { en: 'Fawanees', ar: 'فوانيس' }, kind: 'event', builtIn: true, css: null },
];
const LONG_THEME = {
  ref: 'ramadan-nights-long@1.0.0', id: 'ramadan-nights-long', version: '1.0.0', kind: 'installed', builtIn: false, css: null,
  name: { en: 'Ramadan Nights with Lanterns Over the Old City Streets', ar: 'ليالي رمضان مع الفوانيس فوق شوارع المدينة القديمة' },
};
const DRAFT = { v: 1, themeRef: 'nahas@1.0.0', modes: 'both', accent: '#1f8a70', font: 'kufi', layout: null };
const PUBLISHED = {
  ...DRAFT, accent: '#c0392b', version: 3, publishedAt: '2026-12-04T09:30:00.000Z', publishedBy: 'theme-sweep-user', derivedFor: 'nahas@1.0.0',
  vars: {}, varsMore: {}, tokens: {}, checks: {}, clamped: [],
};
const HISTORY = [3, 2, 1].map((version) => ({ version, publishedAt: `2026-12-0${version + 1}T09:30:00.000Z`, publishedBy: 'theme-sweep-user' }));


/** A Home layout of the channel's own blocks (CD-6), with long text */
const style = (align: string, width: string, tone: string, space: string) => ({ align, width, tone, space });
const LAYOUT = [
  { kind: 'block', block: { id: 'hero-1', type: 'hero', appearance: style('center', 'full', 'night', 'l'), eyebrow: 'Weekly circle', title: 'Classical Islamic Studies Centre West: tajweed, fiqh and seerah for every level', subtitle: 'Live lessons every Thursday after Maghrib.', background: 'gradient', media_id: null, alt: '', height: 'm', buttons: [{ label: 'Join the next lesson', url: 'https://example.org/join', variant: 'primary' }] } },
  { kind: 'block', block: { id: 'quote-1', type: 'quote', appearance: style('start', 'content', 'none', 'm'), variant: 'quote', text: 'Seek knowledge from the cradle to the grave.', cite: 'A saying of the scholars' } },
  { kind: 'block', block: { id: 'faq-1', type: 'faq', appearance: style('start', 'content', 'none', 'm'), heading: 'Questions and answers', items: [{ q: 'Are the lessons free?', a: 'Yes, every lesson is free and recorded.' }, { q: 'Which language are they in?', a: 'English, with Arabic texts read and explained.' }] } },
  { kind: 'block', block: { id: 'stats-1', type: 'stats', appearance: style('center', 'wide', 'soft', 'm'), heading: '', variant: 'stats', items: [{ value: '120', label: 'Lessons', text: '', icon: '' }, { value: '8', label: 'Courses', text: '', icon: '' }, { value: '4', label: 'Teachers', text: '', icon: '' }] } },
  { kind: 'block', block: { id: 'cta-1', type: 'cta', appearance: style('start', 'content', 'accent', 'm'), heading: 'Support the centre', text: 'Your support keeps every lesson free.', label: 'Donate', url: 'https://example.org/donate', tone: 'primary' } },
];

type Scene = { name: string; view: Record<string, unknown> };
const SCENES: Scene[] = [
  { name: 'editor', view: { entitled: true, upgrade: 'closed', draft: DRAFT, draftEtag: 'e1', published: PUBLISHED, job: null, history: HISTORY, themes: THEME_LIST } },
  { name: 'dark-only-long-names', view: { entitled: true, upgrade: 'closed', draft: { ...DRAFT, themeRef: null, modes: 'dark', accent: '#ffd400', font: 'naskh' }, draftEtag: 'e1', published: null, job: null, history: [], themes: [...THEME_LIST, LONG_THEME] } },
  { name: 'layout', view: { entitled: true, upgrade: 'closed', draft: { ...DRAFT, layout: LAYOUT }, draftEtag: 'e1', published: PUBLISHED, job: null, history: HISTORY, themes: THEME_LIST } },
  { name: 'upsell-request', view: { entitled: false, upgrade: 'request', draft: DRAFT, draftEtag: null, published: null, job: null, history: [], themes: THEME_LIST } },
];

/** The whole page at its natural layout: the viewport is made as tall as the content (sticky bars stay at the bottom). */
async function shoot(page: Page, path: string) {
  const original = page.viewportSize()!;
  const width = original.width;
  const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll('main, [data-studio-scroll], .overflow-y-auto')].map((e) => (e as HTMLElement).scrollHeight + (e as HTMLElement).getBoundingClientRect().top)));
  await page.setViewportSize({ width, height: Math.min(Math.ceil(height), 6000) });
  await page.waitForTimeout(100);
  await page.screenshot({ path, animations: 'disabled', scale: 'css' });
  await page.setViewportSize(original);
}

async function answerDesign(page: Page, baseURL: string, view: Record<string, unknown>) {
  const headers = { 'access-control-allow-origin': baseURL, 'access-control-allow-headers': 'authorization, channelid, content-type', 'access-control-allow-methods': 'GET, PUT, POST, OPTIONS' };
  await page.route('**/api/auth/token', (route) => route.fulfill({ json: { accessToken: 'c1-owner', channelId: 'c1' } }));
  await page.route('**/api/studio/brand-kit', (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers })
    : route.fulfill({ headers, json: { success: true, data: { kit: { name: {}, colors: { primary: '#1F8A70', secondary: '#C0392B', text: '#111111', background: '#ffffff' }, lowerThird: { style: 'bar', position: 'start' }, watermark: 'none' }, canEdit: true } } }));
  await page.route('**/api/channels/c1/design/**', (route) => route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers })
    : route.fulfill({ headers, json: { success: true, result: view } }));
}

for (const lang of LANGS) {
  for (const scene of SCENES) {
    test(`Studio design ${scene.name} in ${lang}`, async ({ context, page, baseURL }, info) => {
      // The review width for phones is 390 px
      if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
      await signIn(context, baseURL!, { channel: true });
      const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
      await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-owner') }]);
      await mockApi(page);
      await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
      await answerDesign(page, baseURL!, scene.view);
      await page.goto(`/${lang}/studio/c1/customisation/design`, { timeout: 90_000 });
      const root = page.getByTestId(scene.view.entitled ? 'studio-design' : 'design-upsell');
      await expect(root).toBeVisible({ timeout: 60_000 });
      if (scene.view.entitled) await expect(page.getByTestId('design-preview-dark')).toBeVisible({ timeout: 30_000 });
      // Checks the reviewers ask for: no sideways scroll, no "Sign in" behind Studio, Arabic words and digits
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      await expect(page.getByRole('link', { name: /^(Sign in|تسجيل الدخول)$/ })).toHaveCount(0);
      if (lang === 'ar') {
        expect(await page.locator('main').innerText()).not.toMatch(/فيديو|[0-9]/);
      }
      await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
      await page.evaluate(() => document.fonts.ready);
      if (scene.name === 'layout') {
        // The list, the hero open for editing, the preview's Home entries
        await expect(page.getByTestId('design-layout-entry')).toHaveCount(LAYOUT.length);
        // Studio scrolls in its own frame: the layout group itself must fit the screen
        expect(await page.getByTestId('design-layout').evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth + 1 && el.getBoundingClientRect().left >= -1)).toBe(true);
        await page.getByTestId('design-layout-edit').first().click();
        await expect(page.getByTestId('design-layout-fields')).toBeVisible();
        await expect(page.getByTestId('design-preview-home-dark')).toBeVisible();
      }
      const themes = scene.name === 'editor' ? THEMES : (['fawanees'] as const);
      for (const theme of themes) {
        await applyTheme(page, theme, 'dark');
        const file = `studio-design-${scene.name}-${lang}-${info.project.name}-${theme}-dark.png`;
        await shoot(page, SHOTS ? `${SHOTS}/${file}` : info.outputPath(file));
      }
      if (scene.name === 'editor') {
        await applyTheme(page, 'fawanees', 'light');
        const file = `studio-design-${scene.name}-${lang}-${info.project.name}-fawanees-light.png`;
        await shoot(page, SHOTS ? `${SHOTS}/${file}` : info.outputPath(file));
      }
    });
  }
}
