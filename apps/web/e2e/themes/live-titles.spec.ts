import { expect, test, type Locator, type Page } from '@playwright/test';
import { LANGS, applyTheme, mockApi, signIn } from './harness';

/**
 * Live titles written in the other language start where the page's lines do: the live watch page, Studio › Live's
 * list, a premiere's page and the video chosen for one. The live API is answered here. SHOTS_DIR keeps the pictures.
 */
const SHOTS = process.env.SHOTS_DIR;
/** The other language's title on each page, long enough to wrap on a phone */
const OTHER = {
  en: { title: 'خطبة الجمعة من المسجد الجامع في المدينة مع كلمة قصيرة بعد الصلاة', description: 'يبدأ البث قبل الأذان بعشر دقائق.' },
  ar: { title: 'Friday khutbah from the central mosque, with a short talk after the prayer', description: 'The stream starts ten minutes before the adhan.' },
} as const;
const OWN = { en: 'Evening gathering', ar: 'لقاء المساء' } as const;
const AT = '2030-01-04T12:00:00.000Z';

async function answerLive(page: Page, baseURL: string, lang: 'en' | 'ar') {
  const headers = { 'access-control-allow-origin': baseURL, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type, x-channel-id', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  const row = (id: string, title: string, over: object = {}) => ({ id, title, description: OTHER[lang].description, channelId: 'c1', status: 'scheduled', kind: 'live', scheduledStartTime: AT, dateCreated: AT, ...over });
  const rows = [row('s1', OTHER[lang].title), row('s2', OWN[lang]), row('p1', OTHER[lang].title, { kind: 'premiere', premiereVideoId: 'v1' })];
  await page.route('**/api/auth/token', (route) => route.fulfill({ json: { accessToken: 'c1-premieres', channelId: 'c1' } }));
  await page.route('**/api/session/cookie-size', (route) => route.fulfill({ status: 204 }));
  await page.route(/\/api\/channels\/c1\/content\?/, (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const drafts = new URL(route.request().url()).searchParams.get('status') === 'drafts';
    return route.fulfill({ headers, json: { success: true, result: { items: !drafts ? [] : [{ id: 'v1', title: OTHER[lang].title, status: 'draft', isPublic: false, duration: 600, width: 1920, height: 1080, dateCreated: AT }], cursor: null } } });
  });
  await page.route(/\/api\/live-streams(\/|\?|$)/, (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const stream = rows.find((r) => pathname.includes(`/live-streams/${r.id}`));
    const result = !stream ? { data: rows }
      : pathname.endsWith('/state') ? { streamId: stream.id, sessionId: null, status: stream.status, sessionStatus: null, kind: stream.kind, receiving: false, playbackUrl: null, vodUrl: null, startedAt: null, endedAt: null, bitrateKbps: null, scheduledStartTime: AT, provider: null, qoe: { sampleRate: 0 } }
      : { stream };
    return route.fulfill({ headers, json: { success: true, result } });
  });
}

/** How far each line of the text starts from the page's start edge of its own box. */
const startGap = (el: Locator) => el.evaluate((node) => {
  const range = document.createRange();
  range.selectNodeContents(node);
  const box = node.getBoundingClientRect();
  const lines = [...range.getClientRects()].filter((r) => r.width > 1);
  const tops = [...new Set(lines.map((r) => Math.round(r.top)))];
  const rtl = document.documentElement.dir === 'rtl';
  return Math.max(...tops.map((top) => {
    const line = lines.filter((r) => Math.round(r.top) === top);
    return rtl ? box.right - Math.max(...line.map((r) => r.right)) : Math.min(...line.map((r) => r.left)) - box.left;
  }));
});

for (const lang of LANGS) {
  test(`Live titles start at the page's side in ${lang}`, async ({ context, page, baseURL }, info) => {
    if (info.project.name === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    await signIn(context, baseURL!, { channel: true });
    const cookie = (await context.cookies()).find(({ name }) => name === 'al_ummah_session')!;
    await context.addCookies([{ ...cookie, value: cookie.value.replace('local-sweep-token', 'c1-premieres') }]);
    await mockApi(page);
    await answerLive(page, baseURL!, lang);
    const shoot = async (name: string) => {
      const file = `${name}-${lang}-${info.project.name}-dark.png`;
      await page.screenshot({ path: SHOTS ? `${SHOTS}/${file}` : info.outputPath(file), animations: 'disabled', scale: 'css', style: 'nextjs-portal{display:none}' });
    };
    const check = async (name: string, path: string, texts: () => Locator[]) => {
      await page.goto(path, { timeout: 90_000 });
      await expect(texts()[0]!).toBeVisible({ timeout: 60_000 });
      await applyTheme(page, 'fawanees', 'dark');
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(600);
      await shoot(name);
      for (const text of texts()) expect.soft(await startGap(text), `${name}: ${await text.innerText()}`).toBeLessThan(2);
    };
    await check('watch', `/${lang}/live/s1`, () => [page.getByTestId('live-watch-title'), page.getByText(OTHER[lang].description)]);
    await check('studio-list', `/${lang}/studio/c1/content/live`, () => [page.getByTestId('studio-live-row').first().getByText(OTHER[lang].title), page.getByTestId('studio-live-row').nth(1).getByText(OWN[lang])]);
    // Choosing the video of a new premiere
    await page.getByTestId('studio-live-kind-premiere').click();
    await page.getByTestId('studio-premiere-video').getByRole('combobox').or(page.locator('input[id$="-video"]')).first().click();
    await page.getByRole('option').first().click();
    const chosen = page.getByTestId('studio-premiere-chosen');
    await expect(chosen).toBeVisible();
    await chosen.scrollIntoViewIfNeeded();
    await shoot('studio-premiere-form');
    expect.soft(await startGap(chosen), 'the chosen video').toBeLessThan(2);
    await check('studio-premiere', `/${lang}/studio/c1/content/live/p1`, () => [page.getByTestId('studio-premiere').getByRole('heading', { level: 1 })]);
  });
}
