import { expect, test } from '@playwright/test';
import { LANGS, mockApi, signIn } from './harness';

/** Choosing videos puts their count in the bar: its buttons are fitted to what is left at once, not a moment after they were seen. */
for (const lang of LANGS) {
  test(`Studio videos: choosing one leaves every button of the bar whole, in the same step, ${lang}`, async ({ context, page, baseURL }) => {
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    await page.goto(`/${lang}/studio/c1/content/videos`, { timeout: 90_000 });
    await expect(page.getByTestId('studio-video-row').first()).toBeVisible();
    await expect(page.getByTestId('studio-bulk-bar')).toBeVisible();
    // Narrow enough for all icons to fit until something is chosen
    const steps = await page.evaluate(async () => {
      const bar = document.querySelector<HTMLElement>('[data-testid="studio-bulk-bar"]')!;
      const shape = () => [...bar.querySelectorAll<HTMLElement>('button')].map((button) => `${button.dataset.testid}: ${Math.round(button.getBoundingClientRect().width)}`);
      const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 50)));
      const icons = bar.querySelector<HTMLElement>(':scope > div')!;
      const count = icons.querySelectorAll('button').length;
      bar.style.width = `${count * 48 + 12}px`;
      await frame();
      const before = shape();
      document.querySelector<HTMLInputElement>('[data-testid="studio-video-select"]')!.click();
      // React answers a click before the browser paints
      for (let i = 0; i < 20; i++) await null;
      const atOnce = shape();
      const wide = icons.scrollWidth - icons.clientWidth;
      await frame();
      await frame();
      return { before, atOnce, wide, later: shape() };
    });
    expect(steps.later, 'choosing a video changes which buttons fit').not.toEqual(steps.before);
    expect(steps.atOnce, 'nothing moves afterwards').toEqual(steps.later);
    expect(steps.atOnce.filter((button) => !button.endsWith(': 44')), 'every button is whole').toEqual([]);
    expect(steps.wide, 'and inside the bar').toBeLessThanOrEqual(0);
  });
}
