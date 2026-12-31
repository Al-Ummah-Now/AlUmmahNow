import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { PRODUCTION_URL } from '../../playwright.themes.config';
import { consentCookie } from '../test-utils/consent';
import { applyTheme, LANGS, mockApi, MODES, waitForApp } from './harness';

/**
 * The Apps page offers the apps that are in a public store (packages/tenancy `brand.stores`): on production, with the
 * downloads switch off too, and never elsewhere. STORE_SHOTS=<folder> keeps pictures of the real page.
 */
const SHOTS = process.env.STORE_SHOTS;
const PLAY = 'https://play.google.com/store/apps/details?id=net.alummahnow.app';
const NAME = { en: 'Get it on Google Play: Al Ummah Now', ar: 'احصل عليه من Google Play: الأمة الآن' };
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36';

async function open(page: Page, path: string) {
  await page.context().addCookies([consentCookie(PRODUCTION_URL)]);
  await mockApi(page);
  const answer = await page.goto(path);
  await waitForApp(page);
  return answer;
}

for (const lang of LANGS) {
  test(`${lang}: the Apps page links to the app's store page, by its name and by keyboard`, async ({ page }, info) => {
    await open(page, `${PRODUCTION_URL}/${lang}/apps`);
    const link = page.getByRole('link', { name: NAME[lang], exact: true });
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('href', `${PLAY}&hl=${lang}`);

    // Google's rules: the picture as it is, at least 28px high, a quarter of its height clear on every side
    const picture = await link.locator('img').evaluate((img: HTMLImageElement) => ({
      loaded: img.complete && img.naturalWidth > 0,
      shape: img.width / img.height / (img.naturalWidth / img.naturalHeight),
      height: img.height * (168 / 250), // the file has the badge inside its clear space
    }));
    expect(picture.loaded).toBe(true);
    expect(picture.shape).toBeCloseTo(1, 1);
    expect(picture.height).toBeGreaterThanOrEqual(28);

    await link.focus();
    // Safari's Tab goes to links only with Option
    const tab = info.project.name === 'phone-webkit' ? 'Alt+Tab' : 'Tab';
    await page.keyboard.press(`Shift+${tab}`);
    await expect(link).not.toBeFocused();
    await page.keyboard.press(tab);
    await expect(link).toBeFocused();

    const main = page.getByTestId('apps-download-page');
    await expect(main).not.toContainText(/soon|App Store|قريب/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const mode of MODES) {
      await applyTheme(page, 'fawanees', mode);
      const { violations } = await new AxeBuilder({ page }).include('[data-testid="apps-download-page"]').analyze();
      expect(violations.map((v) => v.id), mode).toEqual([]);
    }

    const ld = await page.locator('script[type="application/ld+json"]').allTextContents();
    expect(ld.join()).toContain(`"installUrl":"${PLAY}&hl=${lang}"`.replaceAll('&', '\\u0026'));

    if (SHOTS) {
      const size = info.project.name.startsWith('phone') ? 'phone' : 'desktop';
      await page.locator('h1').click();
      await page.screenshot({ path: `${SHOTS}/apps-${lang}-dark-${size}-${info.project.name}.png` });
    }
  });

  test(`${lang}: the menu leads to it`, async ({ page }, info) => {
    test.skip(info.project.name.startsWith('phone'), 'the same list, in the drawer');
    await open(page, `${PRODUCTION_URL}/${lang}`);
    await expect(page.getByTestId('nav-apps')).toHaveAttribute('href', `/${lang}/apps`);
  });
}

test.describe('an Android phone', () => {
  test.use({ userAgent: ANDROID });

  test('Google Play is the first thing offered', async ({ page }) => {
    await open(page, `${PRODUCTION_URL}/en/apps`);
    const first = page.getByTestId('apps-download-page').getByRole('link').first();
    await expect(first).toHaveAccessibleName(NAME.en);
    await expect(page.getByText('Mobile apps', { exact: true })).toHaveCount(0);
  });
});

test('outside production no store is claimed: no page, no link', async ({ page, request, baseURL }) => {
  expect((await request.get(`${baseURL}/en/apps`)).status()).toBe(404);
  await mockApi(page);
  await page.goto('/en');
  await waitForApp(page);
  await expect(page.getByTestId('nav-apps')).toHaveCount(0);
});
