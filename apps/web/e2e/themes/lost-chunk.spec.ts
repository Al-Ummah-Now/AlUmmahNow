import { expect, test, type Page } from '@playwright/test';
import { mockApi, signIn } from './harness';

/** Script files that do not arrive on the watch page (#2073). A file is found by its content. */
async function loseChunk(page: Page, marker: RegExp, times: number) {
  const seen: string[] = [];
  await page.route(/\/_next\/static\/chunks\/.*\.js/, async (route) => {
    const response = await route.fetch();
    if (!marker.test(await response.text())) return route.fulfill({ response });
    seen.push(route.request().url());
    return seen.length <= times ? route.abort('connectionreset') : route.fulfill({ response });
  });
  return seen;
}

async function openWatch(page: Page) {
  const loads: string[] = [];
  page.on('request', (r) => { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) loads.push(r.url()); });
  await page.goto('/en/video/v1');
  return loads;
}

/** The watch page itself */
const PAGE = /data-testid"?:\s*"watch-primary"/;
/** The Hijri date beside the video's date: a small extra every watch page loads on its own */
const HIJRI = /data-testid"?:\s*"hijri-date"/;

test.beforeEach(async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  await mockApi(page);
});

for (const [name, marker] of [['the page', PAGE], ['a small extra', HIJRI]] as const) test(`one lost request for ${name} is asked for again: no reload, no notice`, async ({ page }) => {
  const seen = await loseChunk(page, marker, 1);
  const loads = await openWatch(page);
  await expect.poll(() => seen.length).toBe(2);
  // Longer than the recovery's notice (1.5 s) before its reload
  await page.waitForTimeout(3000);
  expect(loads).toHaveLength(1);
  await expect(page.getByTestId('version-skew-notice')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('a small extra that never arrives is left out: the page stays', async ({ page }) => {
  const seen = await loseChunk(page, HIJRI, Infinity);
  const loads = await openWatch(page);
  await expect.poll(() => seen.length).toBe(3);
  await page.waitForTimeout(3000);
  expect(loads).toHaveLength(1);
  await expect(page.getByTestId('version-skew-notice')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('a page file that is really gone still starts the recovery: one reload, never a loop', async ({ page }) => {
  await loseChunk(page, PAGE, Infinity);
  const loads = await openWatch(page);
  await expect.poll(() => loads.length, { timeout: 30_000 }).toBe(2);
  // The second page fails the same way and stays: three tries (up to 4 s) and the notice's 1.5 s have passed
  await page.waitForTimeout(10_000);
  expect(loads).toHaveLength(2);
});
