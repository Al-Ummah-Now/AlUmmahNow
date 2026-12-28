import { expect, test, type Page } from '@playwright/test';
import { LANGS, mockApi, signIn } from './harness';

/**
 * The tag field's suggestions never move the page (docs/features/25-tag-suggestions.md): from the first paint they have
 * the height of one group, whatever the server answers and however long it takes, on phone and desktop, in English and Arabic.
 */
const CHANNEL = ['Fiqh', 'سيرة', 'Tafsir', 'رمضان', 'Hadith', 'الزكاة', 'Community', 'Family'];
const VIDEO = ['Fasting', 'Taqwa', 'الصبر', 'Night prayer', 'الصدقة'];
const list = (tags: string[], source: string) => tags.map((tag) => ({ tag, language: /[\u0600-\u06ff]/.test(tag) ? 'ar' : 'en', source }));
const ANSWERS = [
  { name: 'fast', wait: 20, channel: CHANNEL, video: VIDEO },
  { name: 'slow', wait: 2500, channel: CHANNEL, video: VIDEO },
  { name: 'video only', wait: 200, channel: [], video: VIDEO },
  { name: 'nothing', wait: 200, channel: [], video: [] },
];

async function answer(page: Page, { wait, channel, video }: (typeof ANSWERS)[number]) {
  await page.route(/\/api\/channels\/[^/]+\/tag-suggestions/, async (route) => {
    const request = route.request();
    const headers = { 'access-control-allow-origin': request.headers().origin ?? '*', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, channelid, content-type, x-channel-id', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    await new Promise((done) => { setTimeout(done, wait); });
    const data = request.method() === 'POST' ? { status: 'done', suggestions: list(video, 'title') } : { suggestions: list(channel, 'channel') };
    return route.fulfill({ headers, json: { success: true, data } }).catch(() => {});
  });
}

/** Dark pictures of each state for a person to look at, when TAG_SHOTS names a folder */
async function picture(page: Page, name: string) {
  if (!process.env.TAG_SHOTS) return;
  const field = page.getByTestId('video-edit-tags-field');
  await field.screenshot({ path: `${process.env.TAG_SHOTS}/${test.info().project.name}-${name.replaceAll(' ', '-')}.png` });
}

for (const lang of LANGS) {
  for (const answers of ANSWERS) {
    test(`tag suggestions never move the page: ${answers.name}, ${lang}`, async ({ context, page, baseURL }) => {
      await signIn(context, baseURL!, { channel: true });
      await mockApi(page);
      // The video's side panels (share kit, audio tracks, kids check) have nothing here: the mock server answers them with a list of videos, which is not their shape
      await page.route(/\/api\/(videos\/v1\/.|social\/channel\/)/, (route) => route.fulfill({ status: 404, headers: { 'access-control-allow-origin': baseURL!, 'access-control-allow-credentials': 'true' }, json: { success: false } }));
      await answer(page, answers);
      await page.addInitScript(() => {
        try { localStorage.setItem('theme', 'dark'); } catch { /* storage blocked */ }
        const seen: string[] = [];
        (window as unknown as { __tags: string[] }).__tags = seen;
        const look = () => {
          const field = document.querySelector('[data-testid="video-edit-tags-field"]');
          // Its height, and where the next field stands under it
          const now = field && `${field.getBoundingClientRect().height.toFixed(1)}/${(field.nextElementSibling!.getBoundingClientRect().top - field.getBoundingClientRect().top).toFixed(1)}`;
          if (now && seen.at(-1) !== now) seen.push(now);
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });
      await page.goto(`/${lang}/studio/c1/content/videos/v1/edit`, { timeout: 90_000 });
      const suggestions = page.getByTestId('video-edit-tags-suggestions');
      const channel = page.getByTestId('video-edit-tags-channel-tags-item');
      const video = page.getByTestId('video-edit-tags-from-video-item');
      if (answers.name === 'slow') {
        await expect(suggestions.getByText(lang === 'ar' ? 'جارٍ البحث عن المزيد…' : 'Looking for more…')).toBeVisible();
        await picture(page, `${lang} waiting`);
      }
      if (answers.channel.length) await expect(channel).toHaveCount(CHANNEL.length);
      else if (answers.video.length) await expect(video).toHaveCount(VIDEO.length);
      else await expect(page.getByTestId('video-edit-tags-later')).toBeVisible();
      // The video's answer comes after a pause of its own
      await page.waitForTimeout(1500 + 2 * answers.wait);
      expect(await page.evaluate(() => (window as unknown as { __tags: string[] }).__tags), 'one height and place, from the first paint on').toHaveLength(1);
      await picture(page, `${lang} ${answers.name}`);
      if (!answers.video.length) return;

      // One line shows; the rest is out of the Tab order until it is opened
      const box = (await suggestions.boundingBox())!;
      for (const item of await suggestions.locator('.tag-offer').all()) {
        if (await item.isVisible()) expect((await item.boundingBox())!.y).toBeLessThan(box.y + box.height);
      }
      // "Show more" is there exactly while something waits behind it: on desktop the video's five tags fit the line
      const inSight = (await Promise.all((await suggestions.locator('.tag-offer').all()).map((item) => item.isVisible()))).filter(Boolean).length;
      const waits = inSight < answers.channel.length + answers.video.length;
      const more = suggestions.getByRole('button', { name: lang === 'ar' ? 'عرض المزيد' : 'Show more' });
      await expect(more).toHaveCount(waits ? 1 : 0);
      if (waits) await more.click();
      if (answers.channel.length) await expect(channel).toHaveCount(CHANNEL.length);
      await expect(video).toHaveCount(VIDEO.length);
      for (const item of await suggestions.locator('.tag-offer').all()) await expect(item).toBeVisible();
      await picture(page, `${lang} ${answers.name} opened`);
    });
  }
}
