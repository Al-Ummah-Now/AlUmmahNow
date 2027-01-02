import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { LANGS, applyTheme, mockApi, signIn, waitForApp, type Mode } from './harness';
import { movedBy, watch } from './steady';

/**
 * Our own ads (wiki AUN-ADS §3, docs/features/ads.md): one card on Home and one on the video page, its label read first,
 * and nothing on the page moves when it comes or goes. ADS_SHOTS=<folder> keeps pictures.
 */
const SHOTS = process.env.ADS_SHOTS;
const WATCH = '/video/shape-wide';
/** What stands right under the card on a video's page: the related videos beside it, or the comments below it */
const UNDER = '[data-testid="watch-ad"] + *';
// An invented sponsor
const WORDS = {
  en: { name: 'Dalw Water Trust', headline: 'Clean water for 12 villages this winter', body: 'Dalw drills and repairs wells, and publishes what each one cost.', alt: 'A stone well between low hills', label: 'Ad', region: 'Ad from Dalw Water Trust' },
  ar: { name: 'أمانة دلو للمياه', headline: 'ماء نظيف لاثنتي عشرة قرية هذا الشتاء', body: 'تحفر دلو الآبار وتصلحها، وتنشر كلفة كل بئر.', alt: 'بئر حجرية بين تلال منخفضة', label: 'إعلان', region: 'إعلان من أمانة دلو للمياه' },
} as const;
type Lang = keyof typeof WORDS;
const WELL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#f3cf94"/><path d="M0 470 Q320 330 700 450 T1280 400 V720 H0Z" fill="#b98a4e"/><rect y="590" width="1280" height="130" fill="#7c9a5c"/><rect x="410" y="450" width="380" height="170" rx="16" fill="#cbb894"/><ellipse cx="600" cy="455" rx="160" ry="24" fill="#2f6f8c"/><path d="M420 250h24v200h-24zM756 250h24v200h-24z" fill="#6d4526"/><path d="M380 250 600 130 820 250Z" fill="#8c4a30"/></svg>';

interface Setup { features?: boolean; path?: string; headline?: string; /** How late the first answer comes, in ms */ featuresAfter?: number; /** The ads are answered once this is done */ adsAfter?: Promise<void> }

/** Opens a page as someone who may see ads, and counts how often the page asks for them */
async function open(context: BrowserContext, page: Page, baseURL: string, lang: Lang, { features = true, path = '', headline = WORDS[lang].headline, featuresAfter = 0, adsAfter }: Setup = {}) {
  const asked: URL[] = [];
  const cors = { 'access-control-allow-origin': baseURL, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type, x-channel-id, x-viewer-blocks' };
  await signIn(context, baseURL, { token: 'home-shorts' });
  await mockApi(page);
  const words = WORDS[lang];
  await page.route(/\/thumb\//, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#2c5f6b"/></svg>' }));
  await page.route('https://images.example.test/ads/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: WELL }));
  const late = (ms: number) => new Promise((done) => { setTimeout(done, ms); });
  await page.route(/\/api\/me\/features(\?|$)/, async (route) => {
    await late(featuresAfter);
    return route.fulfill({ headers: cors, json: { success: true, features: { ads: features } } });
  });
  await page.route(/\/api\/ads\?/, async (route) => {
    asked.push(new URL(route.request().url()));
    await adsAfter;
    const ad = {
      id: `adc_${'1'.repeat(32)}`, sponsor: { name: words.name, kind: 'sponsor' }, paidBy: null, headline, body: words.body,
      image: { url: 'https://images.example.test/ads/well.svg', alt: words.alt }, link: { url: 'https://dalw.example/wells', domain: 'dalw.example' },
      weight: 1, startsAt: '2020-01-01T05:00:00.000Z', endsAt: '2099-01-01T05:00:00.000Z',
    };
    return route.fulfill({ headers: cors, json: { success: true, version: 1, ads: [ad] } });
  });
  await page.addInitScript(() => { (window as unknown as { __frame: typeof requestAnimationFrame }).__frame = window.requestAnimationFrame.bind(window); });
  await page.goto(`/${lang}${path}`, { timeout: 90_000 });
  await waitForApp(page);
  return asked;
}

/** Holds the ads back until `answer` is called: however slow the machine is, the empty space can be looked at first */
function held() {
  let answer = () => {};
  const adsAfter = new Promise<void>((done) => { answer = done; });
  return { adsAfter, answer: () => answer() };
}

const card = (page: Page) => page.getByTestId('ad-card');

async function shots(page: Page, name: string) {
  if (!SHOTS) return;
  for (const mode of ['light', 'dark'] as Mode[]) {
    await applyTheme(page, 'fawanees', mode);
    await page.screenshot({ path: `${SHOTS}/${name}-${mode}.png` });
  }
}

/** The label, whole and readable, before everything else in the card; nothing wider than the page */
async function looksRight(page: Page, lang: Lang) {
  await expect(card(page)).toHaveCount(1);
  await expect(page.getByRole('complementary', { name: WORDS[lang].region })).toBeVisible();
  await expect(page.getByTestId('ad-label')).toHaveText(WORDS[lang].label);
  await expect(page.getByTestId('ad-label')).toBeVisible();
  expect(await card(page).evaluate((e) => (e.textContent ?? '').trim())).toMatch(new RegExp(`^${WORDS[lang].label}`));
  const link = page.getByTestId('ad-link');
  await expect(link).toHaveAttribute('rel', /sponsored/);
  await expect(link).toContainText('dalw.example');
  for (const target of [link, page.getByTestId('ad-menu')]) expect((await target.boundingBox())!.height, 'a finger fits').toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling').toBe(true);
}

for (const lang of LANGS) {
  test(`${lang}: Home has one card, after the Shorts row, and nothing moves`, async ({ context, page, baseURL }, info) => {
    const asked = await open(context, page, baseURL!, lang);
    await watch(page, '[data-testid="home-rails"] h2, main h1, main h2', 'anywhere');
    await expect(card(page)).toBeAttached();
    expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
    expect(asked.map((url) => url.search)).toEqual([`?surface=home&platform=web&lang=${lang}`]);
    const after = await page.evaluate(() => {
      const [row, ad] = ['home-shorts', 'ad-card'].map((id) => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect());
      return ad.top - row.bottom;
    });
    expect(after, 'under the Shorts row').toBeGreaterThanOrEqual(0);
    await card(page).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 300, behavior: 'instant' }));
    await looksRight(page, lang);
    await shots(page, `home-${info.project.name}-${lang}`);
  });

  test(`${lang}: the video page has one card, and the space is there before it`, async ({ context, page, baseURL }, info) => {
    const { adsAfter, answer } = held();
    const asked = await open(context, page, baseURL!, lang, { path: WATCH, adsAfter });
    await expect(page.getByTestId('ad-place')).toBeAttached();
    await watch(page, UNDER, 'anywhere');
    answer();
    await expect(card(page)).toBeAttached();
    expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
    expect(asked.map((url) => url.search)).toEqual([`?surface=watch&platform=web&lang=${lang}`]);
    await card(page).scrollIntoViewIfNeeded();
    await looksRight(page, lang);
    await shots(page, `watch-${info.project.name}-${lang}`);
  });

  test(`${lang}: About this ad, and Hide this ad`, async ({ context, page, baseURL }, info) => {
    await open(context, page, baseURL!, lang);
    await expect(card(page)).toBeAttached();
    await card(page).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 300, behavior: 'instant' }));
    await page.getByTestId('ad-menu').click();
    await page.getByTestId('ad-about').click();
    const about = page.getByTestId('ad-about-dialog');
    await expect(about).toContainText(WORDS[lang].name);
    await shots(page, `about-${info.project.name}-${lang}`);
    await about.getByTestId('ad-about-hide').click();
    await expect(card(page)).toHaveCount(0);
    await expect(about).toHaveCount(0);
    await page.reload();
    await waitForApp(page);
    await page.waitForLoadState('networkidle');
    await expect(card(page), 'still hidden after a reload').toHaveCount(0);
  });

  test(`${lang}: Report this ad, from the card and on the page the apps open`, async ({ context, page, baseURL }, info) => {
    await open(context, page, baseURL!, lang);
    const sent: Record<string, string>[] = [];
    await page.route('**/api/report', (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { ok: true } });
    });
    await expect(card(page)).toBeAttached();
    await card(page).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 300, behavior: 'instant' }));
    await page.getByTestId('ad-menu').click();
    await page.getByTestId('ad-report').click();
    const dialog = page.getByTestId('ad-report-dialog');
    await dialog.getByTestId('ad-report-misleading').check();
    await shots(page, `report-${info.project.name}-${lang}`);
    for (const row of await dialog.locator('fieldset label').all()) expect((await row.boundingBox())!.height, 'a finger fits').toBeGreaterThanOrEqual(44);
    await dialog.getByTestId('ad-report-send').click();
    await expect(dialog.getByRole('status')).toBeFocused();
    await dialog.getByTestId('ad-report-hide').click();
    await expect(card(page)).toHaveCount(0);

    await page.goto(`/${lang}/report?type=ad&id=adc_${'1'.repeat(32)}&surface=watch`);
    await waitForApp(page);
    await page.getByTestId('ad-report-other').check();
    await page.getByTestId('ad-report-note').fill(WORDS[lang].alt);
    await shots(page, `report-page-${info.project.name}-${lang}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling').toBe(true);
    await page.getByTestId('ad-report-send').click();
    await expect(page.getByTestId('ad-report-sent')).toBeVisible();
    expect(sent.map((s) => [s.entityType, s.reason, s.surface, s.details])).toEqual([['ad', 'misleading', 'home', ''], ['ad', 'other', 'watch', WORDS[lang].alt]]);
  });
}

const NONE: { name: string; setup: Setup }[] = [
  { name: 'the switch is off, or the person pays', setup: { features: false } },
  { name: 'the switch is off, or the person pays, on a video', setup: { features: false, path: WATCH } },
  { name: 'this video has none beside it', setup: { path: '/video/shape-square' } },
  { name: 'Home is open inside our app', setup: { path: '?inapp=1' } },
  { name: 'a video is open inside our app', setup: { path: `${WATCH}?inapp=1` } },
  { name: 'a Short is open', setup: { path: '/shorts/short-2' } },
];
for (const { name, setup } of NONE) {
  test(`no card and no question when ${name}`, async ({ context, page, baseURL }) => {
    const asked = await open(context, page, baseURL!, 'en', setup);
    await page.waitForLoadState('load');
    await page.waitForTimeout(3000);
    expect(asked).toHaveLength(0);
    await expect(page.locator('[data-testid="ad-card"], [data-testid="ad-place"]')).toHaveCount(0);
  });
}

// 60 letters, the longest an admin may enter
const LONG = { en: 'Warm winter clothes and blankets for far mountain villages.', ar: 'ملابس الشتاء والأغطية الدافئة للعائلات في القرى الجبلية البعيدة' } as const;
for (const lang of LANGS) {
  for (const width of [1030, 820, 360]) {
    test(`${lang}: the longest headline fits the space kept for it, ${width} px`, async ({ context, page, baseURL }, info) => {
      test.skip(info.project.name !== 'desktop', 'sets its own widths');
      await page.setViewportSize({ width, height: 800 });
      const { adsAfter, answer } = held();
      await open(context, page, baseURL!, lang, { path: WATCH, headline: LONG[lang].slice(0, 60), adsAfter });
      await expect(page.getByTestId('ad-place')).toBeAttached();
      await watch(page, UNDER, 'anywhere');
      answer();
      await expect(card(page)).toBeAttached();
      expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
      if (SHOTS) await card(page).screenshot({ path: `${SHOTS}/long-${width}-${lang}.png` });
    });
  }
}

test('on a video, an answer that comes after the rest of the page moves nothing', async ({ context, page, baseURL }) => {
  await open(context, page, baseURL!, 'en', { path: WATCH, featuresAfter: 2500 });
  await expect(page.getByTestId('watch-ad')).toBeAttached();
  await page.waitForTimeout(1000);
  await watch(page, UNDER, 'anywhere');
  await page.waitForTimeout(3000);
  expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
});
