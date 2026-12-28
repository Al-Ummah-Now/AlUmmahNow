import { test, expect, type Page } from '@playwright/test';
import { applyTheme, LANGS, mockApi, signIn, THEMES } from './harness';

/**
 * The shared header with larger text on a phone (docs/design/NAV.md "Larger text"), on real pages and in every
 * theme (their fonts differ in width). The bar keeps its size and has fewer things in it: nothing scrolls sideways,
 * nothing touches, the logo is whole, and every control is either in the bar or in the menu with its words, never in
 * both. At the normal text size nothing leaves the bar.
 *
 * Chrome takes the reader's text size as its own setting, which also moves the rem breakpoints. WebKit has no such
 * setting here, so it gets page zoom, which narrows the page by as much (down to 180 of its pixels).
 * HEADER_SHOTS=<folder> saves the pictures (CI keeps them as "header-pictures").
 */
const WIDTHS = [320, 344, 360, 390, 430, 600];
const TEXT = [100, 130, 150, 200];
const PAGES = [
  { name: 'home', path: '', signedIn: false },
  { name: 'watch', path: '/video/v1', signedIn: false },
  { name: 'home', path: '', signedIn: true },
  { name: 'watch', path: '/video/v1', signedIn: true },
  { name: 'studio', path: '/studio/c1/content', signedIn: true },
  // No tab bar and no drawer: the only page with a menu button of its own
  { name: 'editor', path: '/studio/c1/content/videos/v1/edit', signedIn: true },
];
const WORDS = {
  en: { search: 'Search', mode: /Switch to (light|dark) mode/, lang: 'Switch to Arabic: العربية', bell: /^Notifications/ },
  ar: { search: 'بحث', mode: /التبديل إلى الوضع/, lang: 'التبديل إلى الإنجليزية: English', bell: /^الإشعارات/ },
};

const measure = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const header = document.querySelector<HTMLElement>('.aun-header')!;
  const shown = (e: Element | null | undefined): e is HTMLElement => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const controls = { menu: '.aun-menu-btn', logo: '.aun-brand', search: '.aun-search-open', bell: '[data-testid="notification-bell"]', lang: '.aun-lang', mode: '.aun-mode', account: '.aun-acct-btn', signIn: '.aun-signin' };
  const bar = Object.entries(controls).flatMap(([name, selector]) => {
    const el = [...header.querySelectorAll(selector)].find(shown);
    if (!el) return [];
    const r = el.getBoundingClientRect();
    return [{ name, left: r.left, right: r.right, height: r.height, font: parseFloat(getComputedStyle(el).fontSize), cut: name !== 'logo' && name !== 'bell' && el.scrollWidth > el.clientWidth + 1 }];
  }).sort((a, b) => a.left - b.left);
  // A row that is out is display: none; one that is in has a size even while its drawer is closed
  const menu = ['search', 'mode', 'lang', 'bell'].filter((name) => shown(document.querySelector(`.aun-more-${name}:not(.aun-more-menu)`)));
  const mark = header.querySelector('.aun-brand-mark')!.getBoundingClientRect();
  const h = header.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  const wide = [...document.body.querySelectorAll<HTMLElement>('*')].filter((e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || (r.right <= width + 1 && r.left >= -1)) return false;
    for (let p: HTMLElement | null = e; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.position === 'fixed' || (p !== e && s.overflowX !== 'visible')) return false;
    }
    return true;
  });
  return {
    bar, menu, width, height: h.height, mark: mark.width, dot: shown(header.querySelector('.aun-menu-dot')), menuName: header.querySelector('.aun-menu-btn')?.getAttribute('aria-label') ?? '',
    sideways: document.documentElement.scrollWidth - width, wide: wide.slice(0, 3).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 50)}`), headerWide: wide.some((e) => header.contains(e)),
    rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
    tabs: [...document.querySelectorAll('.tabbar .tb')].filter(shown).map((e) => { const r = e.getBoundingClientRect(); return { name: e.textContent, left: r.left, right: r.right }; }),
  };
});

for (const text of TEXT) {
  for (const lang of LANGS) {
    for (const at of PAGES) {
      test(`header with text at ${text}%: ${at.name} ${at.signedIn ? 'signed in' : 'signed out'} ${lang}`, async ({ playwright, baseURL }, info) => {
        test.skip(!info.project.name.startsWith('phone'), 'phone layout');
        test.setTimeout(100_000);
        const zoom = info.project.name.includes('webkit');
        const { defaultBrowserType: _type, ...device } = playwright.devices[zoom ? 'iPhone 14' : 'Pixel 7'];
        const browser = await playwright[zoom ? 'webkit' : 'chromium'].launch({ args: zoom || text === 100 ? [] : [`--blink-settings=defaultFontSize=${Math.round((16 * text) / 100)}`] });
        try {
          const context = await browser.newContext({ ...device, deviceScaleFactor: zoom ? text / 100 : 1, reducedMotion: 'reduce', colorScheme: 'dark', baseURL });
          if (at.signedIn) await signIn(context, baseURL!, { channel: true });
          const page = await context.newPage();
          page.setDefaultTimeout(15_000);
          await mockApi(page);
          const size = (width: number) => ({ width: Math.round(zoom ? (width * 100) / text : width), height: Math.round(zoom ? (740 * 100) / text : 740) });
          const widths = WIDTHS.filter((w) => size(w).width >= 180);
          await page.setViewportSize(size(widths[0]));
          // The page loads in each theme, as it does for a reader: the tab strips measure their labels in its font
          await page.addInitScript(() => new MutationObserver((_, watch) => {
            if (!document.body) return;
            watch.disconnect();
            document.documentElement.dataset.theme = localStorage.getItem('header-text-theme') ?? 'fawanees';
          }).observe(document, { childList: true, subtree: true }));
          await page.goto(`/${lang}${at.path}`, { timeout: 90_000 });
          const problems = new Set<string>();
          for (const theme of THEMES) {
            await page.setViewportSize(size(widths[0]));
            await page.evaluate((t) => localStorage.setItem('header-text-theme', t), theme);
            await page.reload({ timeout: 90_000 });
            await applyTheme(page, theme, 'dark');
            if (at.signedIn) await expect(page.getByTestId('notification-badge'), 'the mock account has something new').toBeAttached();
            for (const width of widths) {
              await page.setViewportSize(size(width));
              const s = await measure(page);
              const say = (what: string) => problems.add(`${width}px ${theme}: ${what}`);
              const inBar = s.bar.map((b) => b.name);
              const rem = zoom ? 16 : Math.round((16 * text) / 100);
              expect(s.rem, 'the text size is the one under test').toBe(rem);
              // Zoomed further than 200% of a 640px page, other parts of a page may be wider; the bar never is
              if (s.sideways > 0 && (!zoom || s.headerWide)) say(`sideways ${s.sideways}px (${s.wide.join(', ')})`);
              if (Math.abs(s.mark - 2 * rem) > 0.5) say(`the logo is ${s.mark.toFixed(0)}px of ${2 * rem}`);
              if (Math.abs(s.height - 3.5 * rem) > 0.5) say(`the bar is ${s.height}px high`);
              for (const need of ['logo', at.signedIn ? 'account' : 'signIn']) if (!inBar.includes(need)) say(`no ${need}`);
              for (const name of ['search', 'mode', 'lang', ...(at.signedIn ? ['bell'] : [])]) {
                const places = Number(inBar.includes(name)) + Number(s.menu.includes(name));
                if (places !== 1) say(`${name} is in ${places} places`);
              }
              for (const tab of s.tabs) if (tab.left < -0.5 || tab.right > s.width + 0.5 || tab.right - tab.left < 24) say(`the tab "${tab.name}" is at ${tab.left.toFixed(0)} to ${tab.right.toFixed(0)}`);
              if (text === 100 && s.menu.length) say(`left the bar at the normal size: ${s.menu.join(', ')}`);
              if (inBar.includes('menu') !== (at.name === 'editor' && s.menu.length > 0)) say(`menu button in the bar: ${inBar.includes('menu')}`);
              // What the bell says while it is in the menu, on the button that opens it
              const says = s.menu.includes('bell');
              if (s.dot !== says || (inBar.includes('menu') && /2|٢/.test(s.menuName) !== says)) say(`unread dot ${s.dot}, "${s.menuName}"`);
              s.bar.forEach((b, i) => {
                if (b.left < -0.5 || b.right > s.width + 0.5) say(`${b.name} leaves the screen`);
                if (b.cut) say(`${b.name} is cut`);
                if (b.height < 40 || (b.right - b.left < 40 && s.width >= 20 * rem ? b.right - b.left < 36 : b.right - b.left < 40)) say(`${b.name} is ${(b.right - b.left).toFixed(0)}x${b.height.toFixed(0)}`);
                const full = s.width >= 20 * rem ? 13 : 0.9375 * rem;
                if ((b.name === 'signIn' || b.name === 'lang') && b.font < full - 0.5) {
                  // Only Sign in, alone with the logo (and the menu button), and only where the words at full size may not
                  // fit: up to 7.4 times their size wide, by the theme's and the device's font (aun-nav.css)
                  const beside = s.bar.find((other) => other.name === 'logo')!;
                  const room = (lang === 'ar' ? beside.left : s.width - beside.right) - 34;
                  if (b.name !== 'signIn' || lang !== 'ar' || s.bar.length > 3 || b.font < Math.min(13, 0.040625 * s.width) - 0.1 || 7.4 * full < room) say(`${b.name} text is ${b.font}px, ${room.toFixed(0)}px of room`);
                }
                const next = s.bar[i + 1];
                if (next && next.left - b.right < 3) say(`${b.name} and ${next.name} are ${(next.left - b.right).toFixed(1)}px apart`);
              });
              if (process.env.HEADER_SHOTS && theme === 'fawanees') await page.screenshot({ path: `${process.env.HEADER_SHOTS}/${zoom ? 'webkit-' : ''}${at.name}-${at.signedIn ? 'in' : 'out'}-${lang}-${width}-text${text}.png` });
            }
          }
          expect([...problems]).toEqual([]);

          // The menu, at the narrowest: every row on screen with its words, reached with the Tab key
          await applyTheme(page, 'fawanees', 'dark');
          await page.setViewportSize(size(widths[0]));
          const { menu } = await measure(page);
          if (!menu.length) return;
          const opener = at.name === 'editor' ? page.getByTestId('nav-drawer-toggle') : page.getByTestId('nav-more-tab');
          await opener.click();
          for (const name of menu as (keyof (typeof WORDS)['en'])[]) {
            const row = page.locator(`.aun-more-${name}:not(.aun-more-menu)`);
            await row.scrollIntoViewIfNeeded();
            await expect(row).toBeInViewport({ ratio: 0.9 });
            await expect(row).toHaveText(WORDS[lang][name]);
            expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(40);
          }
          if (process.env.HEADER_SHOTS) await page.screenshot({ path: `${process.env.HEADER_SHOTS}/${zoom ? 'webkit-' : ''}${at.name}-${at.signedIn ? 'in' : 'out'}-${lang}-${widths[0]}-text${text}-menu.png` });
          await page.locator('.aun-more-search').focus();
          for (const name of menu.slice(1)) {
            await page.keyboard.press(zoom ? 'Alt+Tab' : 'Tab');
            await expect(page.locator(`.aun-more-${name}:not(.aun-more-menu)`)).toBeFocused();
          }
          // Search from the menu opens the same sheet, ready to type
          await page.locator('.aun-more-search').click();
          await expect(page.getByTestId('header-search-sheet')).toBeVisible();
          await expect(page.getByTestId('header-search-sheet').getByRole('searchbox').or(page.getByTestId('header-search-sheet').getByRole('combobox'))).toBeFocused();
          // Escape closes the suggestions, then the sheet; the focus is back on the button that opens the menu
          await page.keyboard.press('Escape');
          await page.keyboard.press('Escape');
          await expect(page.getByTestId('header-search-sheet')).toBeHidden();
          await expect(opener).toBeFocused();
          await opener.click();
          await page.locator('.aun-more-mode').click();
          await expect(page.locator('html')).not.toHaveClass(/dark/);
          await page.locator('.aun-more-lang').click();
          await expect(page).toHaveURL(new RegExp(`/${lang === 'ar' ? 'en' : 'ar'}(/|$)`));
        } finally {
          // WebKit can hang here after a failure, and the failure would then read as a timeout
          await Promise.race([browser.close(), new Promise((done) => { setTimeout(done, 5_000); })]);
        }
      });
    }
  }
}
