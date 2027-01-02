import { devices, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { LANGS, applyTheme, mockApi, signIn, waitForApp, type Mode } from './harness';
import { movedBy, watch } from './steady';

/**
 * Direct ads (docs/features/ads.md): one card on Home and one on the video page, its label read first,
 * and nothing on the page moves when it comes or goes. ADS_SHOTS=<folder> keeps pictures.
 */
const SHOTS = process.env.ADS_SHOTS;
const WATCH = '/video/shape-wide';
/** What stands right under the card on a video's page: the related videos beside it, or the comments below it */
const UNDER = '[data-testid="watch-ad"] + *';
// An invented advertiser
const NAME = 'dalw.example';
const WORDS = {
  en: { label: 'Ad', region: `Ad from ${NAME}`, note: 'The wells are not there' },
  ar: { label: 'إعلان', region: `إعلان من ${NAME}`, note: 'هذه الآبار غير موجودة' },
} as const;
type Lang = keyof typeof WORDS;
const WELL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#f3cf94"/><path d="M0 470 Q320 330 700 450 T1280 400 V720 H0Z" fill="#b98a4e"/><rect y="590" width="1280" height="130" fill="#7c9a5c"/><rect x="410" y="450" width="380" height="170" rx="16" fill="#cbb894"/><ellipse cx="600" cy="455" rx="160" ry="24" fill="#2f6f8c"/><path d="M420 250h24v200h-24zM756 250h24v200h-24z" fill="#6d4526"/><path d="M380 250 600 130 820 250Z" fill="#8c4a30"/></svg>';

interface Setup { features?: boolean; path?: string; name?: string; /** The address of an ad that is a video */ video?: string; /** How late the first answer comes, in ms */ featuresAfter?: number; /** The video's details may come before it, as on a slow network */ detailsFirst?: boolean; /** The ads are answered once this is done */ adsAfter?: Promise<void> }

/** Opens a page as someone who may see ads, and counts how often the page asks for them */
async function open(context: BrowserContext, page: Page, baseURL: string, lang: Lang, { features = true, path = '', name = NAME, video, featuresAfter = 0, detailsFirst = false, adsAfter }: Setup = {}) {
  const asked: URL[] = [];
  const cors = { 'access-control-allow-origin': baseURL, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type, x-channel-id, x-viewer-blocks' };
  await signIn(context, baseURL, { token: 'home-shorts' });
  await mockApi(page);
  await page.route(/\/thumb\//, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#2c5f6b"/></svg>' }));
  await page.route('https://images.example.test/ads/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: WELL }));
  const late = (ms: number) => new Promise((done) => { setTimeout(done, ms); });
  let featuresIn = () => {};
  const featuresAnswered = new Promise<void>((done) => { featuresIn = done; });
  await page.route(/\/api\/me\/features(\?|$)/, async (route) => {
    await late(featuresAfter);
    await route.fulfill({ headers: cors, json: { success: true, features: { ads: features } } });
    featuresIn();
  });
  // Details that arrive before that answer: the card rightly waits while its place is in view. So they come after it.
  // They are asked for by a server action: a POST to the page's own address
  if (!detailsFirst) {
    await page.route(`**${WATCH}*`, async (route) => {
      if (route.request().method() === 'POST') await featuresAnswered.then(() => late(150));
      return route.fallback();
    });
  }
  await page.route(/\/api\/ads\?/, async (route) => {
    asked.push(new URL(route.request().url()));
    await adsAfter;
    const ad = {
      id: `adc_${'1'.repeat(32)}`, sponsor: { name, kind: 'sponsor' }, paidBy: null, headline: name, body: null, ...(video ? { video } : {}),
      image: { url: 'https://images.example.test/ads/well.svg', alt: name }, link: { url: 'https://dalw.example/wells', domain: 'dalw.example' },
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
  await expect(link).toContainText(NAME);
  expect((await page.getByTestId('ad-menu').boundingBox())!.height, 'a finger fits').toBeGreaterThanOrEqual(44);
  expect(await card(page).evaluate((e) => {
    const { left, top, width, height } = e.querySelector('.hc-picture')!.getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2)?.closest('a')?.getAttribute('data-testid');
  }), 'the picture is the link too').toBe('ad-link');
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
    await expect(about).toContainText(NAME);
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
      if (route.request().method() === 'GET') return route.fulfill({ json: { ads: true } });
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
    await page.getByTestId('ad-report-note').fill(WORDS[lang].note);
    await shots(page, `report-page-${info.project.name}-${lang}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling').toBe(true);
    await page.getByTestId('ad-report-send').click();
    await expect(page.getByTestId('ad-report-sent')).toBeVisible();
    expect(sent.map((s) => [s.entityType, s.reason, s.surface, s.details])).toEqual([['ad', 'misleading', 'home', ''], ['ad', 'other', 'watch', WORDS[lang].note]]);
  });
}

for (const lang of LANGS) {
  test(`${lang}: on a phone on its side the report fits, the person's check can be clicked, and the report is sent`, async ({ context, page, baseURL }, info) => {
    await page.setViewportSize({ width: 844, height: 390 });
    // Cloudflare asking for a click, as its real box does
    await page.addInitScript(() => {
      (window as unknown as { turnstile: unknown }).turnstile = {
        render(el: HTMLElement, opts: Record<string, (token?: string) => void>) {
          const box = document.createElement('button');
          box.textContent = 'I am a person';
          box.style.cssText = 'width:300px;height:65px;color:#111;background:#eee';
          box.addEventListener('click', () => opts.callback!('clicked'));
          el.appendChild(box);
          setTimeout(() => opts['before-interactive-callback']!(), 0);
          return 'w';
        },
        remove() {},
      };
    });
    await open(context, page, baseURL!, lang);
    const tokens: unknown[] = [];
    await page.route('**/api/report', (route) => {
      const { turnstileToken } = route.request().postDataJSON() as { turnstileToken?: string };
      tokens.push(turnstileToken ?? null);
      return turnstileToken ? route.fulfill({ status: 201, json: { ok: true } }) : route.fulfill({ status: 403, json: { error: 'human_check_required', siteKey: '0x1' } });
    });
    await expect(card(page)).toBeAttached();
    await card(page).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 100, behavior: 'instant' }));
    await page.getByTestId('ad-menu').click();
    await page.getByTestId('ad-report').click();
    const dialog = page.getByTestId('ad-report-dialog');
    await dialog.getByTestId('ad-report-other').check();
    await dialog.getByTestId('ad-report-note').fill(WORDS[lang].note);
    await page.waitForTimeout(300);
    const box = (await dialog.boundingBox())!;
    expect(box.y, 'its top is on the screen').toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, 'and its end').toBeLessThanOrEqual(390);
    await shots(page, `report-side-${info.project.name}-${lang}`);
    await dialog.getByTestId('ad-report-send').click();
    const check = dialog.getByRole('button', { name: 'I am a person' });
    await expect(check).toBeInViewport({ ratio: 1 });
    const [cancel, over] = [(await dialog.getByTestId('ad-report-cancel').boundingBox())!, (await check.boundingBox())!];
    expect(over.y, 'under the buttons, not over them').toBeGreaterThanOrEqual(cancel.y + cancel.height);
    await shots(page, `report-check-${info.project.name}-${lang}`);
    await check.click();
    await expect(dialog.getByTestId('ad-report-sent')).toBeVisible();
    expect(tokens).toEqual([null, 'clicked']);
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

/** A name is a domain, or an app's name of 80 letters at most */
const LONG_NAMES = { 'a long domain': 'donations.dalw-water-trust.example', 'the longest name': 'Dalw Trust for Wells and Water in far Villages '.repeat(2).slice(0, 80) };
const placeHeight = (page: Page) => page.getByTestId('ad-place').evaluate((e) => e.getBoundingClientRect().height);
for (const lang of LANGS) {
  for (const [name, text] of Object.entries(LONG_NAMES)) {
    test(`${lang}: the card is as high as the place kept for it at every width, with ${name}`, async ({ context, page, baseURL }, info) => {
      test.skip(info.project.name !== 'desktop', 'sets its own widths');
      test.setTimeout(120_000);
      const { adsAfter, answer } = held();
      await open(context, page, baseURL!, lang, { path: WATCH, name: text, adsAfter });
      const widths = [320, 360, 390, 480, 639, 640, 768, 1023, 1024, 1200, 1366, 1920];
      const at = async (width: number, height: () => Promise<number>) => {
        await page.setViewportSize({ width, height: 800 });
        // Between the two places (below the player, side column) the card is another one
        await expect.poll(() => page.locator('.ad-card').evaluate((e) => ((e as HTMLElement).dataset.side === 'true') === (innerWidth >= 1024))).toBe(true);
        return height();
      };
      const places: number[] = [];
      for (const width of widths) places.push(await at(width, () => placeHeight(page)));
      answer();
      await expect(card(page)).toBeAttached();
      for (const [n, width] of widths.entries()) {
        expect(await at(width, () => card(page).evaluate((e) => e.getBoundingClientRect().height)), `${width} px`).toBeCloseTo(places[n], 0);
        if (SHOTS && [320, 768, 1366].includes(width)) await card(page).screenshot({ path: `${SHOTS}/fits-${name.replaceAll(' ', '-')}-${width}-${lang}.png` });
      }
    });
  }

  for (const width of [1280, 820, 320]) {
    test(`${lang}: nothing moves when a card with a long name comes, ${width} px`, async ({ context, page, baseURL }, info) => {
      test.skip(info.project.name !== 'desktop', 'sets its own widths');
      await page.setViewportSize({ width, height: 800 });
      const { adsAfter, answer } = held();
      await open(context, page, baseURL!, lang, { path: WATCH, name: LONG_NAMES['the longest name'], adsAfter });
      await expect(page.getByTestId('ad-place')).toBeAttached();
      await watch(page, UNDER, 'anywhere');
      answer();
      await expect(card(page)).toBeAttached();
      expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
    });
  }
}

test('a video shows its still to who asked for less motion, and its address is not asked for', async ({ context, page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const video = 'https://images.example.test/ads/well.mp4';
  const asked: string[] = [];
  page.on('request', (request) => { if (request.url() === video) asked.push(video); });
  await open(context, page, baseURL!, 'en', { path: WATCH, video });
  const shown = page.getByTestId('ad-video');
  await shown.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.waitForTimeout(500);
  expect(await shown.evaluate((e: HTMLVideoElement) => [e.paused, e.muted, e.poster])).toEqual([true, true, 'https://images.example.test/ads/well.svg']);
  expect(asked).toEqual([]);
});

test('the text of the card follows the text size of the browser', async ({ context, page, baseURL }) => {
  await open(context, page, baseURL!, 'en', { path: WATCH });
  await expect(card(page)).toBeAttached();
  const sizes = () => card(page).evaluate((e) => ['.hc-label', '.hc-link'].map((q) => Number.parseFloat(getComputedStyle(e.querySelector(q)!).fontSize)));
  const before = await sizes();
  await page.evaluate(() => { document.documentElement.style.fontSize = '24px'; });
  (await sizes()).forEach((size, n) => expect(size).toBeCloseTo(before[n] * 1.5, 1));
});

for (const [name, path] of [['Home', ''], ['a video', WATCH]]) {
  for (const from of ['the menu', 'About this ad']) {
    test(`after Hide in ${from} the focus is in the page, and the page stays where it is: ${name}`, async ({ context, page, baseURL }) => {
      await open(context, page, baseURL!, 'en', { path });
      await expect(card(page)).toBeAttached();
      await card(page).evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - 300, behavior: 'instant' }));
      await page.getByTestId('ad-menu').click();
      if (from === 'About this ad') await page.getByTestId('ad-about').click();
      const before = await page.evaluate(() => scrollY);
      await page.getByTestId(from === 'the menu' ? 'ad-hide' : 'ad-about-hide').click();
      await expect(card(page)).toHaveCount(0);
      const focused = () => page.evaluate(() => document.activeElement?.tagName);
      await expect.poll(focused).toBe('MAIN');
      await page.waitForTimeout(300);
      expect(await focused(), 'nothing takes it back').toBe('MAIN');
      expect(Math.abs((await page.evaluate(() => scrollY)) - before), 'scrolled by').toBeLessThanOrEqual(1);
    });
  }
}

test('who gets no ad does not load the card, and its styles are there before it', async ({ context, page, baseURL }) => {
  const scripts: Promise<string>[] = [];
  const styles: string[] = [];
  page.on('response', (response) => {
    if (response.request().resourceType() === 'script') scripts.push(response.text().catch(() => ''));
  });
  page.on('request', (request) => { if (request.resourceType() === 'stylesheet') styles.push(request.url()); });
  const cardLoaded = async () => (await Promise.all(scripts)).some((code) => code.includes('ad-about-dialog'));
  await open(context, page, baseURL!, 'en', { features: false, path: WATCH });
  await page.waitForLoadState('networkidle');
  expect(await cardLoaded()).toBe(false);

  const { adsAfter, answer } = held();
  await open(context, page, baseURL!, 'en', { path: WATCH, adsAfter });
  await expect(page.getByTestId('ad-place')).toBeAttached();
  await page.waitForLoadState('load');
  // Next says a style file has loaded also when it has not. From here on none arrives, and the card must not need one
  await page.route('**/*.css*', (route) => route.abort());
  const before = styles.length;
  answer();
  await expect(card(page)).toBeAttached();
  expect(await cardLoaded()).toBe(true);
  expect(styles.slice(before)).toEqual([]);
  expect(await card(page).evaluate((e) => [getComputedStyle(e).display, getComputedStyle(e.querySelector('.hc-menu')!).position])).toEqual(['grid', 'absolute']);
});

test('on a video, an answer that comes after the rest of the page moves nothing', async ({ context, page, baseURL }) => {
  await open(context, page, baseURL!, 'en', { path: WATCH, featuresAfter: 2500, detailsFirst: true });
  await expect(page.getByTestId('watch-ad')).toBeAttached();
  await page.waitForTimeout(1000);
  await watch(page, UNDER, 'anywhere');
  await page.waitForTimeout(3000);
  expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
});

/** The counting messages the page sends. It sends none from an automated browser, so this one says it isn't */
async function counted(page: Page): Promise<string[]> {
  const events: string[] = [];
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }));
  await page.route(/\/api\/ads\/count$/, (route) => {
    events.push((route.request().postDataJSON() as { event: string }).event);
    return route.fulfill({ status: 204 });
  });
  return events;
}
const CARD_SECOND = 2500;
/** A video's page whose ad comes while `cover` is on, and after the count could have been sent */
async function coveredWatch(context: BrowserContext, page: Page, baseURL: string, cover: () => Promise<void>) {
  const events = await counted(page);
  const { adsAfter, answer } = held();
  await open(context, page, baseURL, 'en', { path: WATCH, adsAfter });
  await expect(page.getByTestId('ad-place')).toBeAttached();
  await page.getByTestId('watch-ad').evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await cover();
  answer();
  await expect(card(page)).toBeAttached();
  await page.waitForTimeout(CARD_SECOND);
  expect(await card(page).evaluate((e) => {
    const r = e.getBoundingClientRect();
    return (Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) / r.height;
  }), 'by its box alone the card is in view').toBeGreaterThan(0.5);
  expect(events, 'behind it').toEqual([]);
  return events;
}

test.describe(() => {
  // The mock server's video is at an address the site's policy does not allow, and WebKit plays it itself
  test.use({ bypassCSP: true });

  test('counting: a card in view is shown once', async ({ context, page, baseURL }) => {
    const events = await counted(page);
    await open(context, page, baseURL!, 'en', { path: WATCH });
    await expect(card(page)).toBeAttached();
    await card(page).evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await expect.poll(() => events).toEqual(['shown']);
    await page.waitForTimeout(CARD_SECOND);
    expect(events).toEqual(['shown']);
  });

  for (const way of ['the page', 'the iPhone'] as const) {
    test(`counting: behind the player in full screen of ${way} the card is not shown, and is once it is left`, async ({ browser, context: own, page: ownPage, baseURL }, info) => {
      test.skip(way === 'the iPhone' && info.project.name !== 'phone-webkit', 'Only an iPhone has one of its own');
      // An iPhone can't fill the screen with a part of the page; Safari on a Mac can
      const mac = way === 'the page' && info.project.name === 'phone-webkit';
      const context = mac ? await browser.newContext({ ...devices['Desktop Safari'], baseURL, bypassCSP: true, reducedMotion: 'reduce' }) : own;
      const page = mac ? await context.newPage() : ownPage;
      const fill = (on: boolean) => page.locator('.custom-video-player .video-js').first().evaluate(async (player, [full, iPhone]) => {
        if (iPhone) {
          // That player is not in this browser: its state and its signal are
          const video = player.querySelector('video')!;
          Object.defineProperty(video, 'webkitDisplayingFullscreen', { configurable: true, value: full });
          video.dispatchEvent(new Event(full ? 'webkitbeginfullscreen' : 'webkitendfullscreen'));
        } else if (!full) await document.exitFullscreen();
      }, [on, way === 'the iPhone'] as const);
      const events = await coveredWatch(context, page, baseURL!, async () => {
        if (way === 'the iPhone') return fill(true);
        await page.locator('.custom-video-player .vjs-fullscreen-control').first().evaluate((b: HTMLElement) => b.click());
        await expect(page.locator('.video-js.vjs-fullscreen')).toHaveCount(1);
      });
      await fill(false);
      await card(page).evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await expect.poll(() => events).toEqual(['shown']);
      if (mac) await context.close();
    });
  }

  test('counting: under an open dialog the card is not shown', async ({ context, page, baseURL }) => {
    const events = await coveredWatch(context, page, baseURL!, async () => {
      await page.locator('.custom-video-player .video-js').first().evaluate((e: HTMLElement) => e.focus({ preventScroll: true }));
      await page.keyboard.press('?');
      await expect(page.getByTestId('player-shortcuts-dialog')).toBeVisible();
    });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('player-shortcuts-dialog')).toHaveCount(0);
    await card(page).evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await expect.poll(() => events).toEqual(['shown']);
  });
});
