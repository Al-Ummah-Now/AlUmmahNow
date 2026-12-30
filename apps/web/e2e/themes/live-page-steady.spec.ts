import { expect, test } from '@playwright/test';
import { LANGS, mockApi, signIn } from './harness';
import { movedBy, openSteady, picture, tick, watch } from './steady';

/**
 * The live page asks who is live every half minute. Nothing the person is about to tap moves then: not while it asks,
 * not when a stream starts or ends (hooks/useSteadyList.ts).
 */
const MOCK = `http://127.0.0.1:${process.env.MOCK_API_PORT || 3158}`;
const POLL = 31_000;
const stream = (id: string, scheduledInHours?: number) => ({
  id, title: `Lesson ${id}`, titleLocalized: { ar: 'درس الجمعة' }, channelId: 'c9', channelName: 'Masjid', channelNameLocalized: { ar: 'المسجد' }, kind: 'live', currentViewers: 0,
  ...(scheduledInHours === undefined
    ? { status: 'live', actualStartTime: '2026-12-01T10:00:00.000Z' }
    : { status: 'scheduled', scheduledStartTime: new Date(Date.now() + scheduledInHours * 3_600_000).toISOString() }),
});
const CARDS = '[data-testid="live-now-grid"] > *';
const UPCOMING = '[data-testid="live-upcoming"] h2';

for (const lang of LANGS) {
  test(`streams that start or end never move the live page under the finger, ${lang}`, async ({ context, page, baseURL }) => {
    const token = `live-${lang}-${test.info().project.name}-${test.info().retry}-${Date.now()}`;
    let live = ['a', 'b', 'c'];
    const answer = (scheduled = [stream('u1', 5), stream('u2', 6)]) =>
      page.request.post(`${MOCK}/__fixtures/live?token=${token}`, { data: { live: live.map((id) => stream(id)), scheduled } });
    const next = async (ids: string[]) => {
      live = ids;
      await answer();
      await page.clock.fastForward(POLL);
      await tick(page, 15);
    };
    await answer();
    await signIn(context, baseURL!, { token });
    await mockApi(page);
    await page.route(/\/api\/me\/features/, (route) => route.fulfill({
      headers: { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' },
      json: { success: true, features: { live: true, livePremieres: true } },
    }));
    await openSteady(page, `/${lang}/live`);
    const cards = page.locator(CARDS);
    await expect(cards).toHaveCount(3);
    await expect(page.locator(UPCOMING)).toBeAttached();

    // The page asks again and learns nothing new
    await watch(page, CARDS);
    await next(['a', 'b', 'c']);
    expect(await movedBy(page), 'the page asks again').toBeLessThan(1);

    // The newest comes first in the answer, and last on the page: in the list, or at the end of a wide page, where
    // what is to come is in view under the list
    const phone = page.viewportSize()!.width < 640;
    await next(['d', 'a', 'b', 'c']);
    expect(await movedBy(page), 'a stream starts').toBeLessThan(1);
    await expect(cards).toHaveCount(phone ? 4 : 3);
    await expect(page.getByTestId('live-late').getByText(lang === 'ar' ? 'درس الجمعة' : 'Lesson d')).toHaveCount(phone ? 0 : 1);

    // The first ends: its card is gone, its place stays and says so
    await watch(page, CARDS, 'anywhere');
    const title = cards.nth(1);
    const top = (await title.boundingBox())!.y;
    await next(['d', 'b', 'c']);
    expect(Math.abs((await title.boundingBox())!.y - top), 'a stream ends').toBeLessThan(1);
    await expect(cards.first()).toHaveText(lang === 'ar' ? 'انتهى البث المباشر.' : 'The live stream is over.');
    await picture(page, `${lang}-live-page-over`);

    // The wide page is too short to scroll past the first row
    if (!phone) return;
    // Scrolled past it, its place is closed and nothing in view moves
    await cards.nth(2).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 200, behavior: 'instant' }));
    const third = cards.filter({ hasNot: page.getByTestId('live-over') }).nth(1);
    const before = (await third.boundingBox())!.y;
    await tick(page, 5);
    await expect(cards).toHaveCount(3);
    expect(Math.abs((await third.boundingBox())!.y - before), 'its place is closed, but for the whole pixel Safari rounds a scroll to').toBeLessThanOrEqual(1);
  });

  test(`a stream that starts never moves what is to come, ${lang}`, async ({ context, page, baseURL }) => {
    const token = `live-short-${lang}-${test.info().project.name}-${test.info().retry}-${Date.now()}`;
    const answer = (ids: string[]) => page.request.post(`${MOCK}/__fixtures/live?token=${token}`, { data: { live: ids.map((id) => stream(id)), scheduled: [stream('u1', 5)] } });
    await answer(['a']);
    await signIn(context, baseURL!, { token });
    await mockApi(page);
    await page.route(/\/api\/me\/features/, (route) => route.fulfill({
      headers: { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' },
      json: { success: true, features: { live: true, livePremieres: true } },
    }));
    await openSteady(page, `/${lang}/live`);
    await expect(page.locator(UPCOMING)).toBeAttached();
    await page.locator(UPCOMING).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 300, behavior: 'instant' }));
    await tick(page, 5);
    await watch(page, UPCOMING);
    await answer(['b', 'a']);
    await page.clock.fastForward(POLL);
    await tick(page, 15);
    expect(await movedBy(page)).toBeLessThan(1);
    // It is there without a reload, under the rest
    await expect(page.getByTestId('live-late')).toContainText(lang === 'ar' ? 'درس الجمعة' : 'Lesson b');
    await page.getByTestId('live-late').evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await picture(page, `${lang}-live-page-late`);
  });

  test(`a stream that starts or ends never moves a channel's Live tab, ${lang}`, async ({ context, page, baseURL }) => {
    const token = `live-tab-${lang}-${test.info().project.name}-${test.info().retry}-${Date.now()}`;
    const answer = (live: string[]) => page.request.post(`${MOCK}/__fixtures/live?token=${token}`, {
      data: { live: live.map((id) => stream(id)), ended: ['p1', 'p2', 'p3'].map((id) => ({ ...stream(id), status: 'ended' })) },
    });
    const next = async (live: string[]) => {
      await answer(live);
      await page.clock.fastForward(POLL);
      await tick(page, 20);
    };
    await answer(['a']);
    await signIn(context, baseURL!, { token });
    await mockApi(page);
    await openSteady(page, `/${lang}/channels/c7?tab=live`);
    const cards = '[data-testid="channel-live-grid"] > *';
    await expect(page.locator(cards)).toHaveCount(4);
    await page.locator(cards).nth(2).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 200, behavior: 'instant' }));
    await tick(page, 5);

    await watch(page, cards);
    await next(['b', 'a']);
    expect(await movedBy(page), 'a stream starts').toBeLessThan(1);
    await expect(page.locator(cards)).toHaveCount(5);

    // The one that ends is above the view: its place is closed. Safari rounds a scroll to whole pixels.
    // On a wide page the row it stands in is still in view: it leaves its place, and says so
    const phone = page.viewportSize()!.width < 640;
    const past = page.locator(cards).filter({ hasText: lang === 'ar' ? 'درس الجمعة' : 'Lesson p2' }).nth(lang === 'ar' ? 2 : 0);
    const top = (await past.boundingBox())!.y;
    await next(['b']);
    await expect(page.locator(cards)).toHaveCount(phone ? 4 : 5);
    await expect(page.getByTestId('live-over')).toHaveCount(phone ? 0 : 1);
    const now = page.locator(cards).filter({ hasText: lang === 'ar' ? 'درس الجمعة' : 'Lesson p2' }).nth(lang === 'ar' ? 1 : 0);
    expect(Math.abs((await now.boundingBox())!.y - top), 'a stream ends').toBeLessThanOrEqual(1);
    if (!phone) return;

    // One that ends in view leaves its place, and says so
    await page.locator(cards).last().evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await tick(page, 5);
    await next([]);
    await expect(page.getByTestId('live-over')).toBeInViewport();
    await picture(page, `${lang}-live-tab-over`);
  });
}
