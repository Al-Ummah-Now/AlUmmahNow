import { test, expect, type Page } from '@playwright/test';
import { applyTheme, LANGS, mockApi, MODES, signIn, THEMES } from './harness';

/**
 * THEME-ROUND: what is round stays round. The themes' card rule matches every box with "rounded" and a
 * surface colour in its classes, so it also gave round pictures and pills a card's square corners, gold
 * edge and glow (the profile picture stood in a dark square). On each page, in every theme, light and
 * dark: each element with `rounded-full` has a round shape, and no box with corners is drawn behind a
 * round picture. "My channels" also: the picture at the start side, the buttons of a row level.
 */
const MOCK_API = `http://127.0.0.1:${process.env.MOCK_API_PORT || 3158}`;

type Entry = { id: string; path: string; token: string; ready: string };
const PAGES: Entry[] = [
  { id: 'profile-photo', path: '/profile', token: 'round-photo', ready: '[data-testid=channel-card-avatar]' },
  { id: 'profile-letter', path: '/profile', token: 'round-letter', ready: '[data-testid=profile-avatar-initial]' },
  { id: 'profile-edit-photo', path: '/profile/edit', token: 'round-photo', ready: '[data-testid=profile-avatar-upload-change]' },
  { id: 'profile-edit-letter', path: '/profile/edit', token: 'round-letter', ready: '[data-testid=profile-avatar-upload-change]' },
  { id: 'public-photo', path: '/u/sara', token: 'round-photo', ready: '.pp-avatar' },
  { id: 'public-letter', path: '/u/plain', token: 'round-photo', ready: '.pp-avatar' },
  { id: 'channel', path: '/channels/c7', token: 'round-photo', ready: '[data-testid=channel-header]' },
  { id: 'studio-customisation', path: '/studio/c1/customisation/profile', token: 'round-photo', ready: '[data-testid^=channel-avatar-upload]' },
  { id: 'settings', path: '/settings/privacy', token: 'round-photo', ready: '#page-content .rounded-full.overflow-hidden img' },
];

/** What is not round, or stands in a box with corners, right now. */
const findSquares = (page: Page) => page.evaluate(() => {
  const found = new Set<string>();
  const name = (el: Element) => `${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? `[${el.getAttribute('data-testid')}]` : ''}.${String(el.getAttribute('class')).split(/\s+/).slice(0, 7).join('.')}`;
  const corners = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius'] as const;
  const isRound = (el: Element) => {
    // The layout size, which a transform or a scale does not change
    const { offsetWidth: w, offsetHeight: h } = el as HTMLElement;
    const style = getComputedStyle(el);
    return corners.every((c) => {
      const value = style[c].split(' ')[0];
      const px = value.endsWith('%') ? (parseFloat(value) / 100) * Math.min(w, h) : parseFloat(value);
      return px >= Math.min(w, h) / 2 - 0.5;
    });
  };
  const clear = (colour: string) => colour === 'transparent' || /,\s*0\)$|\/\s*0\)$/.test(colour);
  const paints = (el: Element) => {
    const s = getComputedStyle(el);
    const edge = (['Top', 'Right', 'Bottom', 'Left'] as const).some((k) => parseFloat(s[`border${k}Width`]) > 0 && s[`border${k}Style`] !== 'none' && !clear(s[`border${k}Color`]));
    return [edge && 'edge', !clear(s.backgroundColor) && 'colour', s.backgroundImage !== 'none' && 'background', s.boxShadow !== 'none' && 'shadow'].filter(Boolean).join('+');
  };
  let pictures = 0;
  for (const el of document.querySelectorAll<HTMLElement>('.rounded-full')) {
    const { offsetWidth: w, offsetHeight: h } = el;
    if (!w || !h || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if (!isRound(el)) found.add(`not round: ${name(el)} (${w}x${h}, radius ${getComputedStyle(el).borderTopLeftRadius})`);
    // A round picture (or its letter): as wide as high, and clipped to its circle or the image itself
    if (Math.abs(w - h) > 2 || w < 24 || !(el.tagName === 'IMG' || getComputedStyle(el).overflow === 'hidden')) continue;
    pictures++;
    // Whole: the fade of a cover once lay on the channel's picture where there was no cover
    for (const part of [el, ...el.querySelectorAll('img')]) if (getComputedStyle(part).maskImage !== 'none') found.add(`a round picture fades out: ${name(part)}`);
    for (let box = el.parentElement; box && box.offsetWidth <= w + 32 && box.offsetHeight <= h + 32; box = box.parentElement) {
      const paint = paints(box);
      if (paint && !isRound(box)) found.add(`square (${paint}) behind a round picture: ${name(box)} (${box.offsetWidth}x${box.offsetHeight})`);
    }
  }
  return { pictures, found: [...found] };
});

/** "My channels": each picture on its card's start side, and the buttons of the cards in one row on one line. */
const cardFaults = (page: Page) => page.evaluate(() => {
  const faults: string[] = [];
  const rtl = document.documentElement.dir === 'rtl';
  const rows = new Map<number, number[]>();
  for (const avatar of document.querySelectorAll('[data-testid=channel-card-avatar]')) {
    const cover = avatar.closest('[data-testid=channel-card-cover]')!.getBoundingClientRect();
    const a = avatar.getBoundingClientRect();
    const start = rtl ? cover.right - a.right : a.left - cover.left;
    if (start > 24) faults.push(`the picture is ${Math.round(start)}px from the card's start side`);
    const button = avatar.closest('[data-testid=channel-card-cover]')!.parentElement!.querySelector('[data-testid=channel-card-delete]')!.getBoundingClientRect();
    const top = Math.round(cover.top);
    rows.set(top, [...(rows.get(top) ?? []), Math.round(button.bottom)]);
  }
  for (const bottoms of rows.values()) if (Math.max(...bottoms) - Math.min(...bottoms) > 1) faults.push(`the buttons of one row end at ${bottoms.join(', ')}`);
  return faults;
});

for (const entry of PAGES) for (const lang of LANGS) {
  test(`${entry.id} ${lang}: round things are round in every theme`, async ({ page, context, baseURL }, info) => {
    test.setTimeout(240_000);
    await signIn(context, baseURL!, { channel: true, token: entry.token });
    await mockApi(page);
    // The pictures' host does not exist: the mock API draws them
    await page.route('https://img.example.test/**', async (route) => {
      const response = await route.fetch({ url: `${MOCK_API}/thumb/${new URL(route.request().url()).pathname.split('/').pop()}` });
      await route.fulfill({ response });
    });
    await page.goto(`/${lang}${entry.path}`);
    await expect(page.locator(entry.ready).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation-duration:0s!important;animation-delay:0s!important}' });

    const findings: string[] = [];
    for (const theme of THEMES) for (const mode of MODES) {
      await applyTheme(page, theme, mode);
      const { pictures, found } = await findSquares(page);
      expect(pictures, 'the page shows a round picture').toBeGreaterThan(0);
      findings.push(...found.map((f) => `${theme} ${mode}: ${f}`));
      if (process.env.ROUND_SHOTS && (mode === 'dark' || theme !== 'lantern')) {
        const name = `${info.project.name}-${entry.id}-${lang}-${theme}-${mode}`;
        await page.screenshot({ path: `${process.env.ROUND_SHOTS}/${name}.png`, fullPage: theme === 'lantern' });
      }
    }
    findings.push(...(await cardFaults(page)));
    expect(findings).toEqual([]);
  });
}
