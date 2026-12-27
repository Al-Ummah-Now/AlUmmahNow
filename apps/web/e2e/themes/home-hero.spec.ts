import { test, expect, type Page } from '@playwright/test';
import { applyTheme, LANGS, MODES, mockApi, signIn, THEMES } from './harness';

/**
 * THEME-HERO (#1556): the featured video's artwork on the home page is shown as it is in light mode.
 * The fade over its inner edge (`.home-hero-t::after`) blends the art into a dark panel; on a light
 * panel it washed the bottom ~40% (phone) or the inner edge (desktop) out to milky white, so light
 * mode has none.
 * The title wraps in balanced lines when it is in the page's language. In the other language its lines fill the box
 * instead (lib/format/titleWrap.ts), and it starts at the page's side, like the channel line under it. Either way no
 * single word is left alone on the last line.
 * Desktop and phone come from the config's projects (the phone fade is a different rule).
 */
for (const lang of LANGS) {
  test(`home hero ${lang}: no fade over the art in light mode, kept in dark`, async ({ page }) => {
    test.setTimeout(180_000);
    await mockApi(page);
    await page.goto(`/${lang}`);
    const thumb = page.getByTestId('hero-thumb');
    await expect(thumb).toBeVisible();
    const overlay = () => thumb.evaluate((el) => {
      const s = getComputedStyle(el, '::after');
      return { content: s.content, image: s.backgroundImage };
    });
    for (const theme of THEMES) {
      for (const mode of MODES) {
        await applyTheme(page, theme, mode);
        const after = await overlay();
        if (mode === 'light') {
          expect(after.content, `${theme} light`).toBe('none');
        } else {
          expect(after.content, `${theme} dark`).not.toBe('none');
          expect(after.image, `${theme} dark`).toContain('linear-gradient');
        }
      }
    }
  });
}

/** How far each line of the title starts from the page's side of the panel, and the words on each line */
const titleLines = (page: Page) => page.locator('.home-hero-b h2').evaluate((h2) => {
  const panel = h2.parentElement!;
  const [box, style] = [panel.getBoundingClientRect(), getComputedStyle(panel)];
  const rtl = document.documentElement.dir === 'rtl';
  const side = rtl ? box.right - parseFloat(style.paddingRight) : box.left + parseFloat(style.paddingLeft);
  const lines = new Map<number, { left: number; right: number; words: number }>();
  const text = h2.firstChild as Text;
  for (const { index, 0: word } of text.data.matchAll(/[^\s\u00a0]+/g)) {
    const range = document.createRange();
    range.setStart(text, index);
    range.setEnd(text, index + word.length);
    const r = range.getBoundingClientRect();
    const line = lines.get(Math.round(r.top)) ?? { left: r.left, right: r.right, words: 0 };
    lines.set(Math.round(r.top), { left: Math.min(line.left, r.left), right: Math.max(line.right, r.right), words: line.words + 1 });
  }
  return [...lines.values()].map((line) => ({ gap: rtl ? side - line.right : line.left - side, words: line.words }));
});

for (const lang of LANGS) {
  for (const titleLang of LANGS) {
    const own = lang === titleLang;
    test(`home hero ${lang}: a title in ${own ? "the page's language is balanced" : 'the other language fills its lines'}, at the page's side`, async ({ context, page, baseURL }) => {
      test.setTimeout(180_000);
      if (titleLang === 'ar') {
        await signIn(context, baseURL!);
        const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
        await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'hero-ar') }]);
      }
      await mockApi(page);
      await page.goto(`/${lang}`);
      const title = page.locator('.home-hero-b h2');
      await expect(title).toHaveText(titleLang === 'ar' ? /^شرح/ : /^An explanation/);
      await expect(title).toHaveCSS('text-wrap', own ? /balance/ : /^wrap/);
      await page.evaluate(() => document.fonts.ready);
      const lines = await titleLines(page);
      expect(lines.length, 'the title wraps').toBeGreaterThan(1);
      for (const [i, line] of lines.entries()) expect(line.gap, `line ${i + 1}: distance from the page's side`).toBeLessThan(3);
      expect(lines.at(-1)!.words, 'words on the last line').toBeGreaterThan(1);
    });
  }
}
