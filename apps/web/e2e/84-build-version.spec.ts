import { createServer } from 'node:http';
import { mkdtemp, rename, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { consentCookie } from './test-utils/consent';

test('offers a reload when a new version asset is deployed while the page is open', async ({ page, baseURL }) => {
  test.skip(process.env.E2E_ENV !== 'local' || !baseURL || !['localhost', '127.0.0.1'].includes(new URL(baseURL).hostname), 'Local endpoint deployment fixture');
  await page.context().addCookies([consentCookie(baseURL!)]);
  const baseline = await page.request.get('/api/build-version');
  expect(baseline.ok()).toBeTruthy();
  expect(baseline.headers()['cache-control']).toContain('no-store');
  const loaded = await baseline.json() as { version: string; commit: string };
  const directory = await mkdtemp(join(tmpdir(), 'aun-version-'));
  const liveFile = join(directory, 'build-version.json');
  const deploy = async (value: typeof loaded) => {
    const candidate = join(directory, 'candidate.json');
    await writeFile(candidate, JSON.stringify(value));
    await rename(candidate, liveFile);
  };
  const server = createServer(async (_, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(await readFile(liveFile));
  });
  try {
    await deploy(loaded);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The local version fixture has no port');
    await page.route('**/api/build-version', async (route) => {
      const response = await page.request.get(`http://127.0.0.1:${address.port}/build-version.json`);
      try { await route.fulfill({ response }); } finally { await response.dispose(); }
    });

    const onMount = page.waitForResponse('**/api/build-version');
    await page.goto('/en', { waitUntil: 'networkidle' });
    await onMount;
    const bar = page.getByRole('status').filter({ hasText: 'A new version of Al Ummah Now is ready.' });
    const before = page.waitForResponse('**/api/build-version');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await before;
    await expect(bar).toHaveCount(0);
    await deploy({ version: 'local-deployment-next', commit: 'local-commit-next' });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(bar).toBeVisible();
    await expect(bar.getByRole('link')).toHaveCount(0);
    await bar.getByRole('button', { name: 'Later' }).click();
    await expect(bar).toHaveCount(0);

    await deploy({ version: 'local-deployment-following', commit: 'local-commit-following' });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Later' }).click();

    await deploy({ version: 'local-deployment-chunks', commit: 'local-commit-chunks' });
    await page.evaluate(() => window.dispatchEvent(new ErrorEvent('error', { message: 'ChunkLoadError' })));
    await expect(bar).toBeVisible();
    const shots = process.env.RELEASE_NOTES_REVIEW_SHOTS;
    if (shots) {
      for (const [locale, viewport, theme] of [
        ['en', 'desktop', 'dark'], ['ar', 'desktop', 'dark'], ['en', 'phone', 'dark'],
        ['ar', 'phone', 'dark'], ['en', 'desktop', 'light'],
      ] as const) {
        const ar = locale === 'ar';
        const reload = page.getByRole('button', { name: ar ? 'أعِد التحميل' : 'Reload', exact: true });
        await page.setViewportSize(viewport === 'phone' ? { width: 390, height: 844 } : { width: 1440, height: 960 });
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        await page.goto('/' + locale, { waitUntil: 'networkidle' });
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(reload).toBeVisible();
        await page.screenshot({ path: join(shots, `AlUmmahNow-site-reload-${locale}-${viewport}-${theme}.png`), animations: 'disabled' });
        await page.evaluate(() => window.addEventListener('aun:reload-request', (event) => event.preventDefault(), { once: true }));
        await reload.click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await page.screenshot({ path: join(shots, `AlUmmahNow-site-reload-confirm-${locale}-${viewport}-${theme}.png`), animations: 'disabled' });
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
