/** The website's tag field (docs/features/25-tag-suggestions.md), on the Studio video editor. */
import { expect, type Page } from '@playwright/test';
import { test } from './builders';
import { skipUntilStudioDeployed } from './studio';
import { target } from './targets';
import { apiFetch, expectHydrated, type WebUser } from './web-session';

// Sign-in pages carry the test password: never record them.
test.use({ trace: 'off', video: 'off' });

const LONG = 'a talk about the etiquette of seeking knowledge and its people';
/** As long as a tag can be: wider than a phone's form */
const LONGEST = 'The etiquette of seeking knowledge and its people';

/** Pastes as a person does: through the field's own paste event. */
async function paste(page: Page, text: string): Promise<void> {
  await page.getByTestId('video-edit-tags').focus();
  await page.getByTestId('video-edit-tags').evaluate((el, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    // Firefox makes an empty clipboard for an event built by a page
    if (!event.clipboardData?.getData('text')) Object.defineProperty(event, 'clipboardData', { value: data });
    el.dispatchEvent(event);
  }, text);
}

async function setTags(user: WebUser, channelId: string, videoId: string, tags: string[]): Promise<void> {
  const res = await apiFetch(user, `/api/videos/${videoId}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', channelId }, body: JSON.stringify({ tags }),
  });
  expect(res.ok, await res.clone().text()).toBe(true);
}

test.describe('Release: tag field', () => {
  test.beforeEach(skipUntilStudioDeployed);

  for (const [locale, width] of [['en', 1280], ['ar', 390]] as const) {
    test(`pasted lists, hashtags, long tags, suggestions and the other language (${locale}, ${width} px)`, async ({ browser, ownData }) => {
      test.setTimeout(180_000);
      const ar = locale === 'ar';
      const creator = await ownData.createCreator(browser, `studio-tag-box-${locale}`);
      const channelId = creator.channelIds[0]!;
      const [video, other] = await Promise.all([
        ownData.createVideo(creator.user, channelId, { title: 'Zakat of trade goods [e2e-tags:Nisab of gold|﴿ٱللَّهُ ٱلصَّمَدُ﴾]' }),
        ownData.createVideo(creator.user, channelId, { title: 'Another talk' }),
      ]);
      await setTags(creator.user, channelId, other.id, ['Kitab circle', LONGEST]);
      // The channel's own tags are read from the index, which the queue fills
      await expect.poll(async () => {
        const res = await apiFetch(creator.user, `/api/channels/${channelId}/tag-suggestions?q=kit`, { headers: { channelId } });
        return ((await res.json()) as { data?: { suggestions?: Array<{ tag: string }> } }).data?.suggestions?.map((s) => s.tag);
      }, { timeout: 60_000 }).toContain('Kitab circle');

      const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', viewport: { width, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos/${video.id}/edit`);
        const consent = page.getByTestId('consent-banner');
        if (await consent.isVisible()) await consent.getByRole('button', { name: ar ? 'رفض الكل' : 'Reject all' }).click();
        const box = page.getByTestId('video-edit-tags');
        const chips = page.getByTestId('video-edit-tags-tag');
        await expectHydrated(box);

        // One focus ring, around the whole box
        await box.focus();
        await expect(box).toHaveCSS('outline-style', 'none');

        // Nothing typed: the channel's most used tags are chips under the box, and no list covers the form
        await box.click();
        const own = page.getByTestId('video-edit-tags-channel-tags-item').filter({ hasText: 'Kitab circle' });
        await expect(own).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole('option')).toHaveCount(0);
        await expect(box).toHaveAttribute('aria-expanded', 'false');

        // A pasted list, with hashtags and Arabic: tags at once
        await paste(page, '#fiqh_basics #Seerah, Friday talk،درس الفجر');
        await expect(chips).toHaveText(['fiqh basics', 'Seerah', 'Friday talk', 'درس الفجر']);
        await expect(box).toHaveValue('');

        // Too long: it stays with the reason, the others are added, and Save waits for it
        await paste(page, `patience, ${LONG}`);
        await expect(chips).toHaveCount(5);
        await expect(box).toHaveValue(LONG);
        await expect(page.getByTestId('video-edit-tags-problem')).toContainText(ar ? '٥٠ حرفًا على الأكثر' : '50 characters at most');
        await page.getByTestId('video-edit-save').click();
        await expect(page.getByTestId('video-edit-tags-problem')).toBeVisible();
        await expect(box).toHaveValue(LONG);
        await box.fill('');
        await expect(page.getByTestId('video-edit-tags-problem')).toHaveCount(0);

        // Suggestions: the channel's own tag, then a term from the glossary
        await box.fill('kit');
        // English or Arabic, what is typed starts beside the tags, on the page's side; the list opens under the box
        const option = page.getByRole('option').filter({ hasText: 'Kitab circle' });
        await expect(option).toBeVisible();
        for (const typed of ['fas', 'صي']) {
          await box.fill(typed);
          await expect(box).toHaveCSS('text-align', ar ? 'right' : 'left');
          await expect(box).toHaveCSS('direction', typed === 'fas' ? 'ltr' : 'rtl');
        }
        await box.fill('kit');
        await expect(option).toBeVisible();
        const [field, list] = await Promise.all([box.boundingBox(), option.boundingBox()]);
        expect(list!.y).toBeGreaterThan(field!.y);
        await page.getByRole('option').filter({ hasText: 'Kitab circle' }).click();
        await box.fill('fasti');
        await page.getByRole('option').filter({ hasText: /^Fasting$/ }).click();
        await expect(chips.filter({ hasText: 'Kitab circle' })).toBeVisible();

        // From this video: matched in the title, then what the queued step adds; one tap adds
        const fromVideo = page.getByTestId('video-edit-tags-from-video-item');
        await expect(fromVideo.filter({ hasText: 'Zakat' })).toBeVisible({ timeout: 20_000 });
        await expect(fromVideo.filter({ hasText: 'Nisab of gold' })).toBeVisible({ timeout: 60_000 });
        await expect(fromVideo.filter({ hasText: /[ٱأإا]لصمد/ })).toHaveCount(0);
        await fromVideo.filter({ hasText: 'Nisab of gold' }).getByRole('button', { name: ar ? 'إضافة الوسم Nisab of gold, من العنوان' : 'Add tag Nisab of gold, From the title' }).click();
        await expect(chips.filter({ hasText: 'Nisab of gold' })).toBeVisible();
        await expect(fromVideo.filter({ hasText: 'Nisab of gold' })).toHaveCount(0);

        // The other language: offered, and added by a tap only
        const offer = page.getByTestId('video-edit-tags-other-language-item').filter({ hasText: 'صيام' });
        await expect(offer).toBeVisible({ timeout: 20_000 });
        await expect(offer).toContainText(ar ? 'العربية' : 'Arabic');
        await expect(chips.filter({ hasText: 'صيام' })).toHaveCount(0);
        await offer.getByRole('button', { name: ar ? /^إضافة الوسم صيام/ : /^Add tag صيام/ }).click();
        await expect(chips.filter({ hasText: 'صيام' })).toBeVisible();
        await expect(offer).toHaveCount(0);

        // Its button removes a tag; Backspace in the empty box the last one; what is left typed is saved
        await chips.filter({ hasText: 'patience' }).getByRole('button').click();
        await expect(chips.filter({ hasText: 'patience' })).toHaveCount(0);
        await box.fill('mistake,');
        await expect(chips.last()).toHaveText('mistake');
        await box.press('Backspace');
        await expect(chips.filter({ hasText: 'mistake' })).toHaveCount(0);
        await box.fill('left in the box');
        // The page never scrolls sideways
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
        await page.getByTestId('video-edit-save').click();
        await expect.poll(async () => {
          const res = await apiFetch(creator.user, `/api/videos/${video.id}`, { headers: { channelId } });
          return ((await res.json()) as { tags?: string[] }).tags;
        }, { timeout: 30_000 }).toEqual(['fiqh basics', 'Seerah', 'Friday talk', 'درس الفجر', 'Kitab circle', 'Fasting', 'Nisab of gold', 'صيام', 'left in the box']);

        // Saving goes back to the video list. Leaving before that move ends is refused in WebKit
        await page.waitForURL((url) => url.pathname.endsWith(`/studio/${channelId}/content/videos`), { timeout: 30_000 });

        // The new stream's form is a grid: the channel's longest tag is cut to fit, the form keeps its width
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/live`);
        // In use, the field shows every suggestion, not one line of them
        await page.getByTestId('studio-live-tags').focus();
        const longest = page.getByTestId('studio-live-tags-channel-tags-item').filter({ hasText: LONGEST });
        await expect(longest).toBeVisible({ timeout: 20_000 });
        const [form, chip] = await Promise.all([page.getByTestId('studio-live-form').boundingBox(), longest.boundingBox()]);
        expect(chip!.x).toBeGreaterThanOrEqual(form!.x);
        expect(chip!.x + chip!.width).toBeLessThanOrEqual(form!.x + form!.width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    });
  }
});
