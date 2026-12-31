/**
 * A press on a button counts also when the button's icon, picture or placeholder is replaced while the finger is on it: the
 * play button of the listen bar at the end of a recording, the bell when the channel's level arrives, the account button when the
 * name arrives. A browser makes a click only of a press and a release on the same element, so one on an icon that is gone by
 * then did nothing. Here every button on the page has its icon replaced in the middle of a press.
 */
import { expect, test, type ElementHandle } from '@playwright/test';
import { mockApi, signIn, waitForApp } from './harness';

const PAGES = [
  { path: '' },
  // Its rows come with the list, and move what is below the bar
  { path: '/studio/c1/content/videos', ready: 'studio-video-row' },
  { path: '/settings' },
  { path: '/channels' },
];

for (const { path, ready } of PAGES) {
  test(`every button with an icon keeps its press: ${path || '/'}`, async ({ page, context, baseURL }) => {
    await signIn(context, baseURL!, { channel: true });
    await mockApi(page);
    await page.goto(`/en${path}`);
    await waitForApp(page);
    await expect(page.locator('[data-testid="nav-menu-trigger"]:visible').first()).toBeVisible();
    if (ready) await expect(page.getByTestId(ready).first()).toBeVisible();

    // The presses reach no button: what a click would do is not the point here
    await page.evaluate(() => {
      const clicks: Element[] = [];
      Object.assign(window, { clicks });
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        window.addEventListener(type, (event) => {
          event.stopImmediatePropagation();
          event.preventDefault();
          if (type === 'click') clicks.push((event.target as Element).closest('button')!);
        }, { capture: true });
      }
    });
    const buttons = await page.locator('button:visible:not([disabled])').elementHandles() as ElementHandle<HTMLButtonElement>[];
    const lost: string[] = [];
    let pressed = 0;
    for (const button of buttons) {
      // Where its icon is, if that is on screen and nothing lies over it
      const at = await button.evaluate((el) => {
        const part = [...el.querySelectorAll('svg, .aun-avatar')].find((p) => p.getBoundingClientRect().width > 0);
        if (!part) return null;
        const box = part.getBoundingClientRect();
        const spot = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const top = document.elementFromPoint(spot.x, spot.y);
        return top && el.contains(top) ? { ...spot, name: el.getAttribute('aria-label') || el.textContent!.trim().slice(0, 40) } : null;
      });
      if (!at) continue;
      pressed += 1;
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      const parts = await button.evaluateHandle((el) => [...el.querySelectorAll('svg, .aun-avatar')].map((old) => {
        const drawn = old.cloneNode(true) as Element;
        old.replaceWith(drawn);
        return { old, drawn };
      }));
      await page.mouse.up();
      const kept = await button.evaluate((el, replaced) => {
        for (const { old, drawn } of replaced) drawn.replaceWith(old); // React's own nodes again
        const clicks = (window as unknown as { clicks: Element[] }).clicks;
        return clicks.splice(0).includes(el);
      }, parts);
      if (!kept) lost.push(at.name);
    }
    expect(pressed, 'buttons with an icon on the page').toBeGreaterThan(1);
    expect(lost, 'buttons whose press was lost').toEqual([]);
  });
}

test('the account button keeps its press when the name takes the place of its placeholder', async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
  await page.setViewportSize({ width: 1280, height: 800 }); // the name is in the bar from 768px
  await page.goto('/en');
  await waitForApp(page);
  const button = page.locator('[data-testid="nav-menu-trigger"]:visible').first();
  const slot = button.getByTestId('nav-trigger-name');
  // The placeholder as UnifiedNavigation draws it, in the name's place
  const name = await slot.evaluateHandle((el) => {
    const shown = el.firstElementChild!;
    const placeholder = document.createElement('span');
    placeholder.dataset.skeleton = '';
    placeholder.style.cssText = 'display:inline-block;width:6rem;height:1rem';
    shown.replaceWith(placeholder);
    return shown;
  });
  const box = (await slot.locator('[data-skeleton]').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await slot.evaluate((el, shown) => el.firstElementChild!.replaceWith(shown), name);
  await page.mouse.up();
  await expect(page.getByTestId('nav-menu')).toBeVisible();
});
