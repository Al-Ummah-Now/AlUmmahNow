import { test, expect } from '@playwright/test';
import { applyTheme, LANGS, MODES, mockApi, signIn, THEMES } from './harness';

/**
 * The shared header on the narrowest phones (docs/design/NAV.md "Header"): one line from 320px, every
 * control whole, inside the screen and clear of its neighbours. At 320px in Arabic, signed out, the
 * search button ran over the logo and the "English" button. The QA and STAGE badges are put in by the
 * test, as this server has no environment name. HEADER_SHOTS=<folder> saves the pictures.
 */
const WIDTHS = [320, 344, 360, 375, 390, 400, 414, 430];
const BADGES = ['', 'QA', 'STAGE'];
/** Less than the bar's own 4px between controls, more than a rounding error */
const MIN_GAP = 3;

for (const lang of LANGS) {
  for (const signedIn of [false, true]) {
    test(`header controls keep apart ${lang} ${signedIn ? 'signed in' : 'signed out'}`, async ({ page, context, baseURL }, info) => {
      test.skip(!info.project.name.startsWith('phone'), 'phone layout');
      test.setTimeout(240_000);
      if (signedIn) await signIn(context, baseURL!);
      await mockApi(page);
      await page.goto(`/${lang}`);
      const problems: string[] = [];
      for (const theme of THEMES) {
        for (const mode of MODES) {
          await applyTheme(page, theme, mode);
          for (const width of WIDTHS) {
            await page.setViewportSize({ width, height: 640 });
            for (const badge of BADGES) {
              const seen = await page.evaluate(async ({ badge, signedIn }) => {
                document.getElementById('test-env-badge')?.remove();
                if (badge) {
                  const el = Object.assign(document.createElement('span'), { id: 'test-env-badge', className: 'aun-env', textContent: badge });
                  document.querySelector('.aun-header .aun-brand')!.after(el);
                }
                await document.fonts.ready;
                await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
                const names = { menu: '.aun-menu-btn', logo: '.aun-brand', badge: '.aun-env', search: '.aun-search-open', bell: '[data-testid="notification-bell"]', language: '.aun-lang', mode: '.aun-mode', account: signedIn ? '.aun-acct-btn' : '.aun-signin' };
                const boxes = Object.entries(names).flatMap(([name, selector]) => {
                  const el = [...document.querySelectorAll<HTMLElement>(`.aun-header ${selector}`)].find((e) => e.getClientRects().length);
                  if (!el) return [];
                  const r = el.getBoundingClientRect();
                  return [{ name, left: r.left, right: r.right, width: r.width, height: r.height, cut: el.scrollWidth > el.clientWidth + 1 }];
                });
                return { boxes: boxes.sort((a, b) => a.left - b.left), sideways: document.documentElement.scrollWidth > innerWidth };
              }, { badge, signedIn });
              const at = `${theme} ${mode} ${width}px ${badge || 'no badge'}`;
              const names = seen.boxes.map((b) => b.name);
              for (const need of ['logo', 'search', 'language', 'mode', 'account']) if (!names.includes(need)) problems.push(`${at}: no ${need}`);
              if (seen.sideways) problems.push(`${at}: the page scrolls sideways`);
              for (const b of seen.boxes) {
                if (b.left < 0 || b.right > width) problems.push(`${at}: ${b.name} leaves the screen`);
                if (b.name === 'badge' || b.name === 'logo') continue;
                if (b.cut) problems.push(`${at}: ${b.name} is cut`);
                if (b.width < 36 || b.height < 40) problems.push(`${at}: ${b.name} is ${b.width.toFixed(0)}x${b.height.toFixed(0)}`);
              }
              // Below 400px the badge stands on the logo's corner on purpose; from there it is beside it
              const row = seen.boxes.filter((b) => b.name !== 'badge');
              const mark = seen.boxes.find((b) => b.name === 'badge');
              row.forEach((b, i) => {
                const next = row[i + 1];
                if (next && next.left - b.right < MIN_GAP) problems.push(`${at}: ${b.name} and ${next.name} are ${(next.left - b.right).toFixed(1)}px apart`);
                if (mark && (b.name !== 'logo' || width >= 400) && Math.min(b.right, mark.right) - Math.max(b.left, mark.left) > -MIN_GAP) problems.push(`${at}: the badge reaches ${b.name}`);
              });
              if (process.env.HEADER_SHOTS && badge !== 'QA') {
                await page.screenshot({ path: `${process.env.HEADER_SHOTS}/${mode}-${theme}-${lang}-${signedIn ? 'signed-in' : 'signed-out'}-${width}${badge ? '-stage' : ''}.png`, clip: { x: 0, y: 0, width, height: 72 } });
              }
            }
          }
        }
      }
      expect(problems).toEqual([]);
    });
  }
}
