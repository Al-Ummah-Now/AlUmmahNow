import { expect, test, type Page } from '@playwright/test';
import { consentCookie } from '../test-utils/consent';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/**
 * A channel's name on a phone breaks between words, never inside one: what stands beside it goes under it instead. Only a
 * word wider than the page's own width may break. CHANNEL_NAME_SHOTS=<folder> keeps pictures.
 */
const SHOTS = process.env.CHANNEL_NAME_SHOTS;
const NAMES = ['plain', 'words', 'word'] as const;
/** Who is looking: their token in mock-server.mjs */
const WHO = { visitor: null, subscriber: 'subscriber', manager: 'name-manager', owner: 'member' };

/** The name's broken words (with whether the whole width could hold them), and what sticks out of the header */
const look = (page: Page) => page.evaluate(() => {
  const header = document.querySelector<HTMLElement>('[data-testid=channel-header]')!;
  const name = header.querySelector<HTMLElement>('[data-testid=channel-header-name]')!;
  const column = header.querySelector<HTMLElement>('.container')!;
  const style = getComputedStyle(column);
  const [start, end] = [column.getBoundingClientRect().left + parseFloat(style.paddingLeft), column.getBoundingClientRect().right - parseFloat(style.paddingRight)];
  const room = end - start;
  const ruler = document.createElement('span');
  ruler.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
  name.append(ruler);
  const text = name.firstChild as Text;
  const broken = [...text.data.matchAll(/\S+/g)].flatMap(({ 0: word, index }) => {
    const range = document.createRange();
    range.setStart(text, index);
    range.setEnd(text, index + word.length);
    const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    ruler.textContent = word;
    return lines > 1 ? [{ word, fits: ruler.getBoundingClientRect().width <= room }] : [];
  });
  ruler.remove();
  const out = [...header.querySelectorAll<HTMLElement>('h1,button,a,p')].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 1 && (r.left < start - 1 || r.right > end + 1);
  }).map((e) => e.dataset.testid ?? e.tagName);
  const top = (id: string) => header.querySelector(`[data-testid=${id}]`)?.getBoundingClientRect().top;
  const colour = (id: string) => getComputedStyle(header.querySelector(`[data-testid=${id}]`)!).color;
  return { broken, out, handleQuiet: colour('channel-handle') !== colour('channel-header-name'), beside: top('channel-subscribe-button') === undefined ? null : top('channel-subscribe-button')! < name.getBoundingClientRect().bottom };
});

for (const lang of LANGS) {
  for (const [who, token] of Object.entries(WHO)) {
    test(`${lang}: no word of a channel's name is broken for a ${who}`, async ({ context, page, baseURL }, info) => {
      test.skip(!info.project.name.startsWith('phone'), 'the name has little room on phones only');
      if (token) await signIn(context, baseURL!, { token, helps: who === 'manager' ? NAMES.map((n) => `name-${n}`) : [] });
      else await context.addCookies([consentCookie(baseURL!)]);
      await mockApi(page);
      for (const name of NAMES) {
        await page.goto(`/${lang}/@name-${name}${who === 'owner' ? '-mine' : ''}`);
        await waitForApp(page);
        if (who === 'manager' || who === 'owner') await expect(page.getByTestId('channel-owner-actions')).toBeVisible();
        else await expect(page.getByTestId('channel-subscribe-button')).toBeEnabled();
        await page.setViewportSize({ width: 412, height: 1700 });
        await page.evaluate(() => scrollTo(0, 0));
        for (const size of ['100%', '200%']) {
          await page.evaluate((s) => { document.documentElement.style.fontSize = s; }, size);
          for (const width of [320, 360, 412]) {
            await page.setViewportSize({ width, height: 1700 });
            const at = `${name}, ${width}px, text ${size}`;
            const { broken, out } = await look(page);
            expect.soft(broken.filter((b) => b.fits), `${at}: broken with room for it`).toEqual([]);
            if (name !== 'word' && size === '100%') expect.soft(broken, at).toEqual([]);
            expect.soft(out, `${at}: outside the header's column`).toEqual([]);
            if (SHOTS) await page.evaluate(() => scrollTo(0, 0));
            if (SHOTS) await page.getByTestId('channel-header').screenshot({ path: `${SHOTS}/${lang}-${who}-${name}-${width}-${parseInt(size)}.png` });
          }
        }
        // With room, all is beside the name as before
        await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
        await page.setViewportSize({ width: 1280, height: 1700 });
        const wide = await look(page);
        expect.soft(wide.beside, `${name}, wide`).not.toBe(false);
        expect.soft(wide.handleQuiet, `${name}: the themes' colours`).toBe(true);
        if (SHOTS) await page.evaluate(() => scrollTo(0, 0));
        if (SHOTS) await page.getByTestId('channel-header').screenshot({ path: `${SHOTS}/${lang}-${who}-${name}-1280-100.png` });
      }
    });
  }
}
