import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { LANGS, mockApi, signIn, waitForApp } from './harness';
import { MOCK_API } from '../../playwright.themes.config';

/**
 * A channel page in its published design (wiki AUN-CHANNEL-DESIGN §6): the channel's theme prevails
 * over the site's, a single mode over the viewer's, its colour on html, its fonts on its content;
 * the site's design again on the way out. Review shots in en and ar, desktop and 390 px, signed in.
 *   SHOTS_DIR=... pnpm exec playwright test -c playwright.themes.config.ts channel-design-render
 */
const SHOTS = process.env.SHOTS_DIR;
// The theme package is ESM (built by the workflow first): loaded at run time, as builder-preview.spec.ts does. A static
// import would be require()d by Playwright's loader and break that spec's own import in the same worker.
type ByMode = Partial<Record<'light' | 'dark', unknown>>;
interface ThemePackages {
  BUILT_IN_PACKAGES: Record<string, unknown>;
  deriveChannelAccent: (pkg: unknown, accent: string, modes: Modes, opts?: { highContrast?: boolean }) => { vars: ByMode; tokens: ByMode; checks: ByMode; clamped: string[] };
}
let tp: ThemePackages;
test.beforeAll(async () => {
  tp = await import(join(__dirname, '../../../../packages/theme-packages/dist/index.js'));
});
const VERSIONS: Record<string, string> = { lantern: '1.0.0', zujaj: '1.0.0', nahas: '1.0.0', fawanees: '1.3.0' };

type Modes = 'both' | 'light' | 'dark';
function design(theme: string, modes: Modes, accent: string | null, font: 'theme' | 'kufi' | 'naskh') {
  const pkg = tp.BUILT_IN_PACKAGES[theme];
  const normal = tp.deriveChannelAccent(pkg, accent ?? '#1f8a70', modes);
  const more = tp.deriveChannelAccent(pkg, accent ?? '#1f8a70', modes, { highContrast: true });
  const ref = `${theme}@${VERSIONS[theme]}`;
  return {
    v: 1, themeRef: ref, modes, accent, font, layout: null, version: 4, publishedAt: '2026-12-05T09:30:00.000Z', publishedBy: 'theme-sweep-user',
    derivedFor: ref, vars: normal.vars, varsMore: more.vars, tokens: normal.tokens, checks: normal.checks, clamped: normal.clamped,
  };
}

async function publish(page: Page, value: unknown) {
  const res = await page.request.post(`${MOCK_API}/__fixtures/design`, { data: value ?? '', headers: { connection: 'close' } });
  expect(res.status()).toBe(204);
}

/** The whole page at its natural layout: the viewport is made as tall as the content. */
async function shoot(page: Page, file: string, info: { outputPath(name: string): string }) {
  const original = page.viewportSize()!;
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: original.width, height: Math.min(Math.ceil(height), 4000) });
  await page.waitForTimeout(150);
  await page.screenshot({ path: SHOTS ? `${SHOTS}/${file}` : info.outputPath(file), animations: 'disabled', scale: 'css' });
  await page.setViewportSize(original);
}

/** The viewer's own stored mode, as next-themes keeps it */
async function viewerMode(page: Page, mode: 'light' | 'dark') {
  await page.addInitScript((m) => { try { localStorage.setItem('theme', m); } catch { /* blocked */ } }, mode);
}

async function open(page: Page, path: string) {
  await page.goto(path, { timeout: 90_000 });
  await waitForApp(page);
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
  await page.evaluate(() => document.fonts.ready);
}

async function reviewChecks(page: Page, lang: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'sideways scroll').toBe(true);
  await expect(page.getByRole('link', { name: /^(Sign in|تسجيل الدخول)$/ })).toHaveCount(0);
  if (lang === 'ar') {
    expect(await page.locator('#page-content').innerText()).not.toMatch(/فيديو/);
    expect(await page.getByTestId('channel-header').innerText()).not.toMatch(/[0-9]/);
  }
}

const html = (page: Page) => page.evaluate(() => {
  const h = document.documentElement;
  return { theme: h.dataset.theme, dark: h.classList.contains('dark'), accent: h.hasAttribute('data-channel-accent'), mode: h.dataset.channelMode ?? null };
});

// Single serial suite across both languages: all tests share mock-server's global DESIGN
// state for c2/c3, so en and ar must never run in parallel workers.
test.describe.serial('channel design', () => {
  test.afterAll(async ({ request }) => {
    await request.post(`${MOCK_API}/__fixtures/design`, { data: '', headers: { connection: 'close' } });
  });

for (const lang of LANGS) {
  test.describe(`channel design in ${lang}`, () => {
    test.beforeEach(async ({ context, page, baseURL }, info) => {
      if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
      await signIn(context, baseURL!, { channel: true });
      await mockApi(page);
      await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
    });

    test('each theme, both modes: the viewer picks the mode', async ({ page }, info) => {
      for (const theme of Object.keys(VERSIONS)) {
        await publish(page, design(theme, 'both', '#1f8a70', 'kufi'));
        for (const mode of theme === 'fawanees' ? (['dark', 'light'] as const) : (['dark'] as const)) {
          await viewerMode(page, mode);
          await open(page, `/${lang}/@lectures-design`);
          expect(await html(page)).toEqual({ theme, dark: mode === 'dark', accent: true, mode: 'both' });
          await reviewChecks(page, lang);
          await shoot(page, `channel-design-${theme}-both-${lang}-${info.project.name}-${mode}.png`, info);
        }
      }
    });

    test('light only prevails over a viewer in dark, with no flash on load', async ({ page }, info) => {
      await publish(page, design('nahas', 'light', '#c0392b', 'naskh'));
      await viewerMode(page, 'dark');
      // Before any script of ours runs after load: the first paint is already light
      await page.addInitScript(() => {
        document.addEventListener('DOMContentLoaded', () => {
          (window as unknown as { firstMode: string }).firstMode = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
        });
      });
      await open(page, `/${lang}/@lectures-design`);
      expect(await page.evaluate(() => (window as unknown as { firstMode: string }).firstMode)).toBe('light');
      expect(await html(page)).toEqual({ theme: 'nahas', dark: false, accent: true, mode: 'light' });
      // The viewer's stored choice is theirs still, and the header's control says why it does not toggle
      expect(await page.evaluate(() => localStorage.getItem('theme'))).toBe('dark');
      const toggle = page.getByTestId('theme-toggle');
      await expect(toggle).toHaveAttribute('aria-disabled', 'true');
      await expect(toggle).toHaveAttribute('aria-label', lang === 'ar' ? 'تُعرض هذه القناة بالوضع الفاتح فقط' : 'This channel is shown in light only');
      await toggle.click({ force: true });
      expect((await html(page)).dark).toBe(false);
      await reviewChecks(page, lang);
      await shoot(page, `channel-design-nahas-light-only-${lang}-${info.project.name}.png`, info);

      // Leaving the channel: the site's theme and the viewer's own mode again
      await page.locator('a[href$="/' + lang + '"], a[href="/' + lang + '/"]').first().click();
      await expect.poll(() => html(page)).toEqual({ theme: 'fawanees', dark: true, accent: false, mode: null });
      await expect(page.getByTestId('theme-toggle')).not.toHaveAttribute('aria-disabled', 'true');
    });

    test('dark only, a long name and handle', async ({ page }, info) => {
      await publish(page, design('zujaj', 'dark', '#ffd400', 'naskh'));
      await viewerMode(page, 'light');
      await open(page, `/${lang}/@classical-islamic-studies-centre-west`);
      expect(await html(page)).toEqual({ theme: 'zujaj', dark: true, accent: true, mode: 'dark' });
      await reviewChecks(page, lang);
      await shoot(page, `channel-design-zujaj-dark-only-long-${lang}-${info.project.name}.png`, info);
    });

    test('a published Home layout: the channel’s blocks in its theme', async ({ page }, info) => {
      const layout = [
        { kind: 'block', block: { id: 'hero-1', type: 'hero', appearance: { align: 'center', width: 'full', tone: 'night', space: 'l' }, eyebrow: lang === 'ar' ? 'حلقة أسبوعية' : 'Weekly circle', title: lang === 'ar' ? 'مركز الدراسات الإسلامية الكلاسيكية: التجويد والفقه والسيرة لكل المستويات' : 'Classical Islamic Studies Centre West: tajweed, fiqh and seerah for every level', subtitle: lang === 'ar' ? 'دروس مباشرة كل خميس بعد المغرب.' : 'Live lessons every Thursday after Maghrib.', background: 'gradient', media_id: null, alt: '', height: 'm', buttons: [{ label: lang === 'ar' ? 'انضم إلى الدرس القادم' : 'Join the next lesson', url: 'https://example.org/join', variant: 'primary' }] } },
        { kind: 'section', id: 's-1', sectionId: 'sec_gone' },
        { kind: 'block', block: { id: 'faq-1', type: 'faq', appearance: { align: 'start', width: 'content', tone: 'none', space: 'm' }, heading: lang === 'ar' ? 'أسئلة وأجوبة' : 'Questions and answers', items: [{ q: lang === 'ar' ? 'هل الدروس مجانية؟' : 'Are the lessons free?', a: lang === 'ar' ? 'نعم، كل الدروس مجانية ومسجلة.' : 'Yes, every lesson is free and recorded.' }] } },
        { kind: 'block', block: { id: 'cta-1', type: 'cta', appearance: { align: 'start', width: 'content', tone: 'accent', space: 'm' }, heading: lang === 'ar' ? 'ادعم المركز' : 'Support the centre', text: '', label: lang === 'ar' ? 'تبرع' : 'Donate', url: 'https://example.org/donate', tone: 'primary' } },
      ];
      await publish(page, { ...design('nahas', 'both', '#1f8a70', 'naskh'), layout });
      await viewerMode(page, 'dark');
      await open(page, `/${lang}/@lectures-design`);
      const blocks = page.getByTestId('channel-layout-blocks');
      // A run of blocks is one chunk; the missing section between them splits it and is left out
      await expect(blocks).toHaveCount(2);
      await expect(blocks.first().locator('.pb').first()).toBeVisible();
      await expect(page.getByRole('link', { name: lang === 'ar' ? 'تبرع' : 'Donate' })).toHaveAttribute('href', 'https://example.org/donate');
      // The channel header keeps the page's only h1
      await expect(page.locator('h1')).toHaveCount(1);
      await reviewChecks(page, lang);
      await shoot(page, `channel-design-layout-${lang}-${info.project.name}-nahas-dark.png`, info);
    });

    test('no design (the tier does not include it): the site design', async ({ page }, info) => {
      await publish(page, null);
      await viewerMode(page, 'dark');
      await open(page, `/${lang}/@lectures-design`);
      expect(await html(page)).toEqual({ theme: 'fawanees', dark: true, accent: false, mode: null });
      await reviewChecks(page, lang);
      await shoot(page, `channel-design-none-${lang}-${info.project.name}-fawanees-dark.png`, info);
    });
  });
}
});
