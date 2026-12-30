import { expect, type Page } from '@playwright/test';

/** `before`: React does not have the button (or box) yet. `gap`: it has, and the page's first effects have not run. */
export type Moment = 'before' | 'gap';

/** In the page: one press on the button (its test id or its text) or the box (its name) at that moment of the page's start. */
const watch = (moment: string, find: string) => {
  const w = window as unknown as { __pressed?: boolean; __aunButtonsBeforeHydration?: unknown };
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    const button = [...document.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type=checkbox]')].find((b) => b.dataset.testid === find || b.name === find || b.textContent === find);
    if (w.__aunButtonsBeforeHydration) {
      w.__pressed = false; // too late
      return;
    }
    const has = !!button && Object.keys(button).some((k) => k.startsWith('__reactProps$'));
    if (button && has === (moment === 'gap')) {
      w.__pressed = true;
      button.click();
      return;
    }
    port2.postMessage(0);
  };
  port2.postMessage(0);
};

/** Opens `path` in a new page with the button pressed at that moment (again while the moment was missed). */
export async function openPressedAt(page: Page, path: string, moment: Moment, find: string): Promise<Page> {
  const own = await page.context().newPage();
  await own.setViewportSize(page.viewportSize()!);
  await own.addInitScript({ content: `(${watch})(${JSON.stringify(moment)}, ${JSON.stringify(find)})` });
  await expect(async () => {
    await own.goto(path);
    await expect.poll(() => own.evaluate(() => (window as unknown as { __pressed?: boolean }).__pressed), { timeout: 5000 }).toBe(true);
  }).toPass({ timeout: 60_000 });
  return own;
}
