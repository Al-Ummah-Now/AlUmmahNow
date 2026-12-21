import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

/**
 * Owner rule (2026-12-20): "ON ALL PAGES, IF YOU HAVE SAVE UNDER A SECTION THEN THAT IS THE END OF THAT PAGE."
 * What breaks it on the page as the browser shows it, one line each: more than one Save (`data-save-bar`), or
 * text or a control below the Save. Messages (status, alert, live regions) and dialogs do not count. The web and
 * admin suites both walk their pages with it; `within: 'dialog'` asks the same of the open dialog (one item's editor); the unit tests (`scripts/ui/save-ends-page.cjs`) read the source.
 */
export async function belowSave(page: Page, within: 'page' | 'dialog' = 'page'): Promise<{ saves: number; problems: string[] }> {
  return page.evaluate((scope) => {
    const dialog = scope === 'dialog' ? [...document.querySelectorAll('dialog[open]')].at(-1) : undefined;
    if (scope === 'dialog' && !dialog) return { saves: 0, problems: ['no dialog is open'] };
    const root = dialog ?? document.querySelector('#main-content') ?? document.querySelector('main') ?? document.querySelector('#page-content') ?? document.body;
    const inOther = (el: Element) => {
      const other = el.closest('dialog, [role="dialog"]');
      return other !== null && other !== dialog;
    };
    const NOT_PAGE = '[role="status"], [role="alert"], [aria-live], [popover], [hidden], [aria-hidden="true"], script, style, .sr-only';
    const shown = (el: Element) => {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const box = el.getBoundingClientRect();
      return box.width > 1 && box.height > 1;
    };
    const bars = [...root.querySelectorAll('[data-save-bar]')].filter((el) => !inOther(el) && shown(el));
    const problems = bars.length > 1 ? [`${bars.length} Saves in one ${scope}`] : [];
    const bar = bars[0];
    if (!bar) return { saves: 0, problems };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (bar.contains(node) || !(bar.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const el = node instanceof Element ? node : node.parentElement;
      if (!el || inOther(el) || el.closest(NOT_PAGE) || !shown(el)) continue;
      const counts = node instanceof Element ? el.matches('a[href], button, input, select, textarea, img, video, canvas, table') : Boolean(node.textContent?.trim());
      if (counts) problems.push(`below Save: ${el.outerHTML.slice(0, 120)}`);
    }
    return { saves: bars.length, problems };
  }, within);
}

/** How far the page scrolls sideways, in px: the Save of a page wider than the screen can be out of sight. */
export const sideways = (page: Page): Promise<number> => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));

/** A frame of the whole page and one of its end, so a review sees that Save is the last thing there. */
export async function saveFrames(page: Page, directory: string, name: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  // Lists read after the page loads are in the frame too, not their "Loading…"
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(directory, `${name}-full.png`), fullPage: true, animations: 'disabled' });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(250); // the browser draws the newly shown part
  await page.screenshot({ path: join(directory, `${name}-end.png`), animations: 'disabled' });
}

/** A frame of the open dialog, scrolled to its end. */
export async function dialogFrame(page: Page, directory: string, name: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await page.locator('dialog[open]').last().evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await page.screenshot({ path: join(directory, `${name}-dialog-end.png`), animations: 'disabled' });
}
