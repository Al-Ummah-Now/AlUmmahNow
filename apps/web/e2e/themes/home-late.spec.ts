import { expect, test, type Page } from '@playwright/test';
import { KEPT_PLACES, type KeptPlace } from '../../src/lib/home/kept-space';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

/** What Home learns after its first paint has its place from the start: nothing under it moves (hooks/useSteady.ts, lib/home/kept-space.ts). */
const PLACES = { heading: 'main h1.home-h', hero: 'main .home-hero', chips: '[data-testid="home-chips"]' };

/** Where each of `names` has stood, in every frame since the first paint */
async function record(page: Page, names: (keyof typeof PLACES)[]) {
  await page.addInitScript((places) => {
    const seen: Record<string, number[]> = Object.fromEntries(places.map(([name]) => [name, []]));
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const look = () => {
      for (const [name, selector] of places) {
        const item = document.querySelector(selector);
        if (!item?.getClientRects().length) continue;
        const top = Math.round(item.getBoundingClientRect().top + scrollY);
        if (Math.abs((seen[name].at(-1) ?? -9) - top) > 1) seen[name].push(top);
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, names.map((name) => [name, PLACES[name]] as const));
}
const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Record<string, number[]> }).__seen);

/** The first visit is over once the height is kept: that takes a painted frame, and a busy machine may paint none for a while */
const kept = (page: Page, place: KeptPlace) => expect.poll(() => page.evaluate((key) => localStorage.getItem(key), KEPT_PLACES[place].key), { message: 'the height is kept for the next visit' }).not.toBeNull();

const CITY = { city: { id: '360630', name: 'Cairo', nameAr: 'القاهرة', country: 'EG', timeZone: 'Africa/Cairo', latitude: 30.0626, longitude: 31.2497 }, defaultMethod: 5 };
function times(month: string) {
  const [y, m] = month.split('-').map(Number);
  return Array.from({ length: new Date(Date.UTC(y, m, 0)).getUTCDate() }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, '0')}`;
    const at = (time: string) => `${date}T${time}:00.000Z`;
    return { date, times: { fajr: at('03:15'), sunrise: at('04:48'), dhuhr: at('09:54'), asr: at('12:42'), maghrib: at('15:00'), isha: at('16:23') }, hijri: { day: i + 1, month: 7, year: 1448 } };
  });
}

for (const lang of LANGS) {
  test(`the hero and the rails take the place kept for them, ${lang}`, async ({ context, page, baseURL }) => {
    await signIn(context, baseURL!, { token: 'late-home' });
    await mockApi(page);
    await record(page, ['hero']);
    await page.goto(`/${lang}`, { timeout: 90_000 });
    await waitForApp(page);
    // The person is quicker than the answers, and has scrolled to the videos
    await expect(page.getByTestId('home-rail')).toHaveCount(0);
    const off = page.evaluate(async (selector) => {
      const heading = document.querySelector(selector)!;
      window.scrollTo({ top: heading.getBoundingClientRect().top + scrollY - 300, behavior: 'instant' });
      const at = heading.getBoundingClientRect().top;
      let most = 0;
      // Until a second after the hero is there too: on a busy machine it is the last to come
      let end = performance.now() + 5000;
      const limit = performance.now() + 25_000;
      for (let hero = false; performance.now() < end;) {
        if (!hero) {
          hero = !!document.querySelector('[data-testid="hero-thumb"]');
          end = hero ? Math.max(end, performance.now() + 1000) : Math.max(end, Math.min(limit, performance.now() + 1000));
        }
        await new Promise((done) => { requestAnimationFrame(done); });
        most = Math.max(most, Math.abs(document.querySelector(selector)!.getBoundingClientRect().top - at));
      }
      return most;
    }, PLACES.heading);
    await expect(page.getByTestId('home-rail').first()).toBeAttached({ timeout: 20_000 });
    await expect(page.getByTestId('hero-thumb')).toBeAttached({ timeout: 20_000 });
    // Safari scrolls by whole pixels
    expect(await off, 'the videos under the hero and the rails').toBeLessThanOrEqual(1);
    const { hero } = await seen(page);
    expect(hero, `the hero: ${hero.join(', ')}`).toHaveLength(1);
  });

  test(`Explore comes with its featured video, ${lang}`, async ({ request }) => {
    // The first answer of a cold server may take longer than the page waits for it
    await expect.poll(async () => (await request.get(`/${lang}/explore`, { timeout: 90_000 })).text(), { timeout: 60_000 }).toMatch(/data-testid="explore-featured"/);
  });

  test(`the prayer strip has its place on the next visit, ${lang}`, async ({ page, baseURL }) => {
    await mockApi(page);
    let wait = 0;
    const cors = { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' };
    await page.route(/\/api\/me\/features/, (route) => route.fulfill({ headers: cors, json: { success: true, features: { prayerTimes: true } } }));
    await page.route(/\/api\/v1\/(prayer-cities\/lookup|prayer-times)/, async (route) => {
      await new Promise((done) => { setTimeout(done, wait); });
      const url = new URL(route.request().url());
      const month = url.searchParams.get('month');
      await route.fulfill({ headers: cors, json: { success: true, data: month ? { month, method: 5, asr: 'standard', days: times(month), credits: { provider: null, cities: {} } } : CITY } }).catch(() => {});
    });
    await page.addInitScript(() => {
      try { localStorage.setItem('aun:islamic:v1', JSON.stringify({ enabled: true, cityId: '360630' })); } catch { /* storage blocked */ }
    });
    await record(page, ['chips']);
    const strip = page.getByTestId('prayer-strip');
    await page.goto(`/${lang}`, { timeout: 90_000 });
    await expect(strip).toBeVisible({ timeout: 30_000 });
    await kept(page, 'strip');

    wait = 1500;
    await page.reload();
    await expect(strip).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(300);
    const { chips } = await seen(page);
    expect(chips, `what stands under it: ${chips.join(', ')}`).toHaveLength(1);
  });

  // The local API gives the server no list of categories, so the page starts without one in each of these
  for (const [name, answer] of [
    ['that come late', { status: 200, json: { success: true, result: { hidden: false, categories: [{ value: 'fiqh', label: { en: 'Fiqh', ar: 'الفقه' }, retired: false }] } } }],
    ['that cannot be read', { status: 503, json: { success: false } }],
  ] as const) {
    test(`the category chips ${name} have their place, ${lang}`, async ({ context, page, baseURL }) => {
      await signIn(context, baseURL!, { token: 'late-home' });
      await mockApi(page);
      let asked = false;
      await page.route(/\/api\/categories(\?|$)/, async (route) => {
        asked = true;
        await new Promise((done) => { setTimeout(done, 1000); });
        await route.fulfill({ ...answer, headers: { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' } }).catch(() => {});
      });
      await record(page, ['chips', 'hero']);
      await page.goto(`/${lang}`, { timeout: 90_000 });
      await expect(page.getByTestId('home-chips-place')).toBeAttached();
      await expect(page.getByTestId('home-chip-fiqh')).toBeAttached({ timeout: 30_000 });
      expect(asked).toBe(true);
      await expect(page.getByTestId('hero-thumb')).toBeAttached({ timeout: 20_000 });
      await page.waitForTimeout(300);
      const { chips, hero } = await seen(page);
      expect(chips, `the chips: ${chips.join(', ')}`).toHaveLength(1);
      expect(hero, `what stands under them: ${hero.join(', ')}`).toHaveLength(1);
    });
  }

  test(`in Ramadan the row of iftar and suhoor has its place on the next visit, ${lang}`, async ({ page, baseURL }) => {
    await mockApi(page);
    let wait = 0;
    const cors = { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' };
    await page.route(/\/api\/me\/features/, (route) => route.fulfill({ headers: cors, json: { success: true, features: { prayerTimes: true, hijriCalendar: true, ramadanMode: true } } }));
    await page.route(/\/api\/v1\/(prayer-cities\/lookup|prayer-times|hijri|islamic\/season)/, async (route) => {
      await new Promise((done) => { setTimeout(done, wait); });
      const url = new URL(route.request().url());
      const month = url.searchParams.get('month');
      const ramadan = month ? times(month).map((day) => ({ ...day, hijri: { ...day.hijri, month: 9 } })) : [];
      if (url.pathname.endsWith('/season')) return route.fulfill({ headers: cors, json: { success: true, data: { season: null } } }).catch(() => {});
      if (url.pathname.endsWith('/hijri')) return route.fulfill({ headers: cors, json: { success: true, data: { month, days: ramadan } } }).catch(() => {});
      await route.fulfill({ headers: cors, json: { success: true, data: month ? { month, method: 5, asr: 'standard', days: times(month), credits: { provider: null, cities: {} } } : CITY } }).catch(() => {});
    });
    await page.addInitScript(() => {
      try { localStorage.setItem('aun:islamic:v1', JSON.stringify({ enabled: true, cityId: '360630', ramadanMode: true })); } catch { /* storage blocked */ }
    });
    await record(page, ['heading']);
    const strip = page.getByTestId('ramadan-row');
    await page.goto(`/${lang}`, { timeout: 90_000 });
    await expect(strip).toBeVisible({ timeout: 30_000 });
    await kept(page, 'ramadan');

    wait = 1500;
    await page.reload();
    await expect(strip).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(300);
    const { heading } = await seen(page);
    expect(heading, `what stands under it: ${heading.join(', ')}`).toHaveLength(1);
  });
}
