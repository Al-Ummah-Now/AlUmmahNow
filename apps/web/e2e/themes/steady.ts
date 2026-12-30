import { test, type Page } from '@playwright/test';
import { consentCookie } from '../test-utils/consent';
import { waitForApp } from './harness';

/** What the specs share that watch a page for movement under the person's finger (steady-taps, live-page-steady) */

/** From now on, how far the first of `selector` in the window is from where it was. Looked up in every frame: a placeholder gives way to the real thing */
export async function watch(page: Page, selector: string, where: 'in view' | 'anywhere' = 'in view') {
  await page.evaluate(([sel, place]) => {
    const w = window as unknown as { __off: number; __watch?: string; __frame: typeof requestAnimationFrame };
    const all = () => [...document.querySelectorAll(sel)];
    const index = all().findIndex((e) => { const r = e.getBoundingClientRect(); return r.height > 0 && (place === 'anywhere' || (r.top > 70 && r.top < innerHeight - 80)); });
    if (index < 0) throw new Error(`nothing of ${sel} ${place}`);
    const top = () => all()[index]?.getBoundingClientRect().top ?? Infinity;
    const at = top();
    const id = `${sel} ${performance.now()}`;
    w.__off = 0;
    w.__watch = id;
    const look = () => {
      if (w.__watch !== id) return;
      w.__off = Math.max(w.__off, Math.abs(top() - at));
      w.__frame(look);
    };
    look();
  }, [selector, where] as const);
}
export const movedBy = (page: Page) => page.evaluate(() => (window as unknown as { __off: number }).__off);

/** Answers are read in real time, the page's timers run on its own clock: both go on */
export async function tick(page: Page, tenths: number) {
  for (let i = 0; i < tenths; i += 1) {
    await page.waitForTimeout(100);
    await page.clock.runFor(100);
  }
}

/** Dark pictures for a person to look at, when STEADY_SHOTS names a folder */
export async function picture(page: Page, name: string) {
  if (process.env.STEADY_SHOTS) await page.screenshot({ path: `${process.env.STEADY_SHOTS}/${test.info().project.name}-${name}.png`, style: 'nextjs-portal { display: none }' });
}

/** Opens `path` in dark, its clock moved on by hand and its frames watched by the real one */
export async function openSteady(page: Page, path: string) {
  await page.context().addCookies([consentCookie(test.info().project.use.baseURL!)]);
  await page.addInitScript(() => {
    (window as unknown as { __frame: typeof requestAnimationFrame }).__frame = window.requestAnimationFrame.bind(window);
    try { localStorage.setItem('theme', 'dark'); } catch { /* storage blocked */ }
  });
  await page.clock.install();
  await page.goto(path, { timeout: 90_000 });
  await waitForApp(page);
  await tick(page, 20);
}
