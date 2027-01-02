import { devices, expect, test, type BrowserContext, type Page } from '@playwright/test';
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

interface Setup { features?: boolean; path?: string; headline?: string; name?: string; body?: string; domain?: string; /** How late the first answer comes, in ms */ featuresAfter?: number; /** The video's details may come before it, as on a slow network */ detailsFirst?: boolean; /** The ads are answered once this is done */ adsAfter?: Promise<void> }

/** Opens a page as someone who may see ads, and counts how often the page asks for them */
async function open(context: BrowserContext, page: Page, baseURL: string, lang: Lang, { features = true, path = '', headline = WORDS[lang].headline, name = WORDS[lang].name, body = WORDS[lang].body, domain = 'dalw.example', featuresAfter = 0, detailsFirst = false, adsAfter }: Setup = {}) {
  const asked: URL[] = [];
  const cors = { 'access-control-allow-origin': baseURL, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type, x-channel-id, x-viewer-blocks' };
  await signIn(context, baseURL, { token: 'home-shorts' });
  await mockApi(page);
  const words = WORDS[lang];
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
      id: `adc_${'1'.repeat(32)}`, sponsor: { name, kind: 'sponsor' }, paidBy: null, headline, body,
      image: { url: 'https://images.example.test/ads/well.svg', alt: words.alt }, link: { url: `https://${domain}/wells`, domain },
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
    await page.getByTestId('ad-report-note').fill(WORDS[lang].alt);
    await shots(page, `report-page-${info.project.name}-${lang}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling').toBe(true);
    await page.getByTestId('ad-report-send').click();
    await expect(page.getByTestId('ad-report-sent')).toBeVisible();
    expect(sent.map((s) => [s.entityType, s.reason, s.surface, s.details])).toEqual([['ad', 'misleading', 'home', ''], ['ad', 'other', 'watch', WORDS[lang].alt]]);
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
    await dialog.getByTestId('ad-report-note').fill(WORDS[lang].alt);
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

// A headline of 60 letters and a line of 120 are the longest an admin may enter; names and domains can be longer than these (TOO_LONG)
const LONG = {
  en: { headline: 'Warm winter clothes and blankets for far mountain villages.', name: 'Dalw Trust for Wells and Water' },
  ar: { headline: 'ملابس الشتاء والأغطية الدافئة للعائلات في القرى الجبلية البعيدة'.slice(0, 60), name: 'أمانة دلو لحفر الآبار وسقيا الماء' },
} as const;
const LONG_DOMAIN = 'donations.dalw-water-trust.example';
const TOO_LONG_DOMAIN = `${'very-'.repeat(7)}long-name.dalw-water-trust.example`;
/**
 * Every system has another font, and a wider one takes more lines. This one is a quarter wider than Arial everywhere:
 * systems do not have the same fonts, so the one that is there is measured (the long names at 100 px; `arial` is
 * their width in Arial) and sized to it.
 */
const SCRIPTS = [
  { family: 'WideLatin', from: ['Arial', 'Liberation Sans', 'DejaVu Sans'], text: LONG.en.name, arial: 1374.4 },
  { family: 'WideArabic', from: ['Arial', 'DejaVu Sans', 'Noto Sans Arabic'], text: LONG.ar.name, arial: 1016.7, range: 'U+0600-06FF,U+0750-077F,U+FB50-FDFF,U+FE70-FEFF' },
];
const widerThanArial = (page: Page) => page.evaluate(async (scripts) => {
  const faces: string[] = [];
  const measured: number[] = [];
  for (const { family, from, text, arial, range } of scripts) {
    const src = from.map((name) => `local("${name}")`).join(',');
    const width = async (name: string, sizeAdjust: string) => {
      const face = new FontFace(name, src, { sizeAdjust } as FontFaceDescriptors);
      document.fonts.add(await face.load());
      const canvas = document.createElement('canvas').getContext('2d')!;
      canvas.font = `100px ${name}`;
      return canvas.measureText(text).width;
    };
    const size = `${(125 * arial) / await width(`${family}Found`, '100%')}%`;
    measured.push(await width(`${family}Sized`, size) / arial);
    faces.push(`@font-face{font-family:Wide;src:${src};size-adjust:${size}${range ? `;unicode-range:${range}` : ''}}`);
  }
  return { css: `${faces.join('')} .ad-card,.ad-card *{font-family:Wide,sans-serif !important}`, measured };
}, SCRIPTS);
const TOO_LONG = 'texts longer than there is room for';
const TEXTS: Record<string, (lang: Lang) => Setup> = {
  'all texts long': (lang) => ({ ...LONG[lang], domain: LONG_DOMAIN }),
  'a long headline': (lang) => ({ headline: LONG[lang].headline }),
  [TOO_LONG]: (lang) => ({ ...LONG[lang], name: `${LONG[lang].name} ${LONG[lang].name} ${LONG[lang].name}`.slice(0, 80), domain: TOO_LONG_DOMAIN }),
  'a long name': (lang) => ({ name: LONG[lang].name }),
  'a headline of 40 letters': (lang) => ({ headline: LONG[lang].headline.slice(0, 40) }),
};
for (const lang of LANGS) {
  for (const [name, texts] of Object.entries(TEXTS)) {
    test(`${lang}: the card fits the space kept for it at every width, ${name}`, async ({ context, page, baseURL }, info) => {
      test.skip(info.project.name !== 'desktop', 'sets its own widths');
      test.setTimeout(120_000);
      const body = `${WORDS[lang].body} ${WORDS[lang].body} ${WORDS[lang].body}`.slice(0, 120);
      await open(context, page, baseURL!, lang, { path: WATCH, body, ...texts(lang) });
      await expect(card(page)).toBeAttached();
      const wrong: string[] = [];
      const { css, measured } = await widerThanArial(page);
      // Linux rounds each letter to whole pixels: 1.256 there
      for (const times of measured) expect(times, 'how wide the wide font is, next to Arial').toBeCloseTo(1.25, 1);
      for (const font of ['', css]) {
        if (font) {
          await page.addStyleTag({ content: font });
          expect(await page.evaluate(async (t) => (await document.fonts.load('16px Wide', t)).length, SCRIPTS.map((x) => x.text).join(' ')), 'the wide font is there').toBe(SCRIPTS.length);
        }
        for (const width of [320, 350, 360, 375, 390, 412, 480, 639, 640, 767, 768, 900, 1023, 1024, 1199, 1200, 1280, 1365, 1366, 1440, 1920]) {
          await page.setViewportSize({ width, height: 800 });
          // Between the two places (below the player, side column) the card is another one
          await expect.poll(() => card(page).evaluate((e) => ((e as HTMLElement).dataset.side === 'true') === (innerWidth >= 1024))).toBe(true);
          const found = await card(page).evaluate((e, { wide, wholeName }) => {
            const at = (q: string) => e.querySelector(q)?.getBoundingClientRect();
            const box = e.getBoundingClientRect();
            const [link, text] = [at('.hc-link')!, at('.hc-where > span')!];
            const line = e.querySelector<HTMLElement>('.hc-line')!;
            const room = e.querySelector('.hc-room')!;
            return [
              box.height > Number.parseFloat(getComputedStyle(e).minHeight) + 0.5 && `taller than its place: ${box.height}`,
              // It says who paid
              wholeName && e.querySelector('.hc-top')!.scrollHeight > e.querySelector('.hc-top')!.clientHeight + 2 && "a part of the sponsor's name is missing",
              link.bottom > box.bottom - 10 && 'the link is out of the card',
              text.bottom > link.bottom + 0.5 && 'the end of the domain is out of sight',
              !wide && text.top < at('.hc-where')!.top - 0.5 && 'the front of the domain is cut without a sign',
              at('.hc-title')!.bottom > link.top + 0.5 && 'the headline is under the link',
              line.getBoundingClientRect().height > room.getBoundingClientRect().height + 0.5 && "half a line of the sponsor's text",
            ].filter(Boolean);
          }, { wide: Boolean(font), wholeName: name !== TOO_LONG });
          if (found.length) wrong.push(`${width} px${font && ', wide font'}: ${found.join(', ')}`);
          if (SHOTS && [320, 390, 1280].includes(width)) await card(page).screenshot({ path: `${SHOTS}/fits-${name.replaceAll(' ', '-')}-${width}-${lang}${font && '-wide'}.png` });
        }
      }
      expect(wrong).toEqual([]);
    });
  }

  for (const width of [1280, 1030, 820, 360, 320]) {
    test(`${lang}: nothing moves when a card with long texts comes, ${width} px`, async ({ context, page, baseURL }, info) => {
      test.skip(info.project.name !== 'desktop', 'sets its own widths');
      await page.setViewportSize({ width, height: 800 });
      const { adsAfter, answer } = held();
      await open(context, page, baseURL!, lang, { path: WATCH, ...LONG[lang], domain: LONG_DOMAIN, adsAfter });
      await expect(page.getByTestId('ad-place')).toBeAttached();
      await watch(page, UNDER, 'anywhere');
      answer();
      await expect(card(page)).toBeAttached();
      expect(await movedBy(page), 'moved by').toBeLessThanOrEqual(1);
      await expect(page.getByTestId('ad-link')).toContainText('…ions.dalw-water-trust.example');
      expect(await page.locator('.hc-top').evaluate((e) => e.scrollHeight <= e.clientHeight + 2), 'the whole name').toBe(true);
    });
  }
}

test('the text of the card follows the text size of the browser', async ({ context, page, baseURL }) => {
  await open(context, page, baseURL!, 'en', { path: WATCH });
  await expect(card(page)).toBeAttached();
  const sizes = () => card(page).evaluate((e) => ['.hc-label', '.hc-who', '.hc-title', '.hc-line', '.hc-link'].map((q) => Number.parseFloat(getComputedStyle(e.querySelector(q)!).fontSize)));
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
  const cardLoaded = async () => (await Promise.all(scripts)).some((code) => code.includes('hc-picture'));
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
