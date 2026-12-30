import { expect, test, type Page } from '@playwright/test';
import { LANGS, mockApi, waitForApp } from './harness';

/**
 * A stream that starts or ends while a page is open never moves what the person is about to tap (hooks/useSteady.ts):
 * the live row waits while its place is in view, and once scrolled past it comes and goes without a pixel of movement.
 */
const STREAM = { id: 's1', title: 'Friday lesson', titleLocalized: { ar: 'درس الجمعة' }, channelId: 'c9', channelName: 'Masjid', channelNameLocalized: { ar: 'المسجد' }, status: 'live', kind: 'live', actualStartTime: '2026-12-01T10:00:00.000Z', currentViewers: 0 };
/** One more than the page's own half minute (lib/live/on-air.ts) */
const NEXT_POLL = 31_000;
/** The page is scrolled by whole pixels in Safari, and what came or went above the view is a fraction off that */
const ROUNDING = 1;

async function onAir(page: Page) {
  const now = { live: false, asked: 0 };
  await page.route(/\/api\/live-streams\?/, async (route) => {
    const headers = { 'access-control-allow-origin': route.request().headers().origin ?? '*', 'access-control-allow-credentials': 'true' };
    now.asked += 1;
    await route.fulfill({ headers, json: { success: true, result: { data: now.live ? [STREAM] : [], cursor: '' } } });
  });
  return now;
}

/** From now on, how far the first of `selector` in the window is from where it was. Looked up in every frame: a placeholder gives way to the real thing */
async function watch(page: Page, selector: string, where: 'in view' | 'anywhere' = 'in view') {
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
const movedBy = (page: Page) => page.evaluate(() => (window as unknown as { __off: number }).__off);

/** Answers are read in real time, the page's timers run on its own clock: both go on */
async function tick(page: Page, tenths: number) {
  for (let i = 0; i < tenths; i += 1) {
    await page.waitForTimeout(100);
    await page.clock.runFor(100);
  }
}

/** The page asks again who is live, and has drawn the answer */
async function nextAnswer(page: Page, now: { asked: number }) {
  const before = now.asked;
  await page.clock.fastForward(NEXT_POLL);
  await expect.poll(() => now.asked).toBeGreaterThan(before);
  await tick(page, 10);
}
const scrollTo = async (page: Page, top: number) => {
  await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), top);
  await tick(page, 5);
};

/** Dark pictures for a person to look at, when STEADY_SHOTS names a folder */
async function picture(page: Page, name: string) {
  if (process.env.STEADY_SHOTS) await page.screenshot({ path: `${process.env.STEADY_SHOTS}/${test.info().project.name}-${name}.png` });
}

/** The page open with no one on air, its clock moved on by hand and its frames watched by the real one */
async function open(page: Page, path: string) {
  await mockApi(page);
  const now = await onAir(page);
  await page.addInitScript(() => {
    (window as unknown as { __frame: typeof requestAnimationFrame }).__frame = window.requestAnimationFrame.bind(window);
    try { localStorage.setItem('theme', 'dark'); } catch { /* storage blocked */ }
  });
  await page.clock.install();
  await page.goto(path, { timeout: 90_000 });
  await waitForApp(page);
  await tick(page, 20);
  return now;
}

for (const lang of LANGS) {
  test(`a stream that starts or ends never moves Home under the finger, ${lang}`, async ({ page }) => {
    const now = await open(page, `/${lang}`);
    const row = page.getByTestId('home-live-now');
    const cards = '[data-testid="video-grid"] .video-card';
    // What stands right under the row's place
    const hero = 'main .home-hero';
    await expect(page.locator(cards).first()).toBeAttached();

    // At the top, the row's place in view
    await watch(page, hero);
    now.live = true;
    await nextAnswer(page, now);
    expect(await movedBy(page), 'a stream starts').toBeLessThan(1);
    await expect(row).toHaveCount(0);

    // Further down it comes, and nothing in view moves
    await page.locator(cards).nth(2).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 200, behavior: 'instant' }));
    await watch(page, cards);
    await tick(page, 5);
    await expect(row).toHaveCount(1);
    expect(await movedBy(page), 'the row comes above the view').toBeLessThanOrEqual(ROUNDING);

    // It ends while they are still there: gone, and nothing moves
    now.live = false;
    await nextAnswer(page, now);
    await expect(row).toHaveCount(0);
    expect(await movedBy(page), 'the row goes above the view').toBeLessThanOrEqual(ROUNDING);

    // Back at the top it is there without a reload, and stays while it is looked at
    now.live = true;
    await nextAnswer(page, now);
    await expect(row).toHaveCount(1);
    await scrollTo(page, 0);
    await expect(row).toBeVisible();
    await picture(page, `${lang}-live`);
    // The row may fill the rest of the window: what stands under it can start below the edge
    await watch(page, hero, 'anywhere');
    now.live = false;
    await nextAnswer(page, now);
    expect(await movedBy(page), 'a stream ends').toBeLessThan(1);
    // Its card is gone at once, and the space it leaves says why
    await expect(row).toHaveCount(0);
    await expect(page.getByTestId('live-over')).toHaveText(lang === 'ar' ? 'انتهى البث المباشر.' : 'The live stream is over.');
    await picture(page, `${lang}-over`);
  });

  test(`a stream that starts shows at the end of a page too short to scroll, ${lang}`, async ({ page }) => {
    // Nothing found: the page has no list to scroll past
    await page.route(/\/api\/search/, (route) => route.fulfill({ headers: { 'access-control-allow-origin': route.request().headers().origin ?? '*', 'access-control-allow-credentials': 'true' }, json: { success: true, result: { results: [], total: 0 }, data: [], results: [] } }));
    const now = await open(page, `/${lang}/search?q=zzz`);
    await expect(page.getByTestId('search-empty')).toBeVisible();
    await watch(page, '[data-testid="search-page"] h2');
    now.live = true;
    await nextAnswer(page, now);
    await expect(page.getByTestId('search-live-now')).toHaveCount(1);
    // The page no longer says that nothing was found
    await expect(page.getByTestId('search-empty')).toHaveCount(0);
    await expect(page.locator('[data-testid="search-page"] h2').first()).toHaveText(lang === 'ar' ? 'تم العثور على نتيجة واحدة' : 'Found 1 result');
    expect(await movedBy(page), 'a stream starts').toBeLessThan(1);
    await picture(page, `${lang}-search`);
  });
}
