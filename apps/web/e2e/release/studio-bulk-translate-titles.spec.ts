/**
 * Studio → Content → Videos → Edit → "Translate titles" (owner 2026-12-20: "I can't translate from
 * English to Arabic in bulk edit?"): each selected video's empty Arabic title is filled from its own
 * English one, reviewed and edited before anything is saved, applied through the bulk edit and undone.
 * A title that already has Arabic is left alone.
 */
import { expect } from '@playwright/test';
import { test } from './builders';
import { skipUntilStudioDeployed } from './studio';
import { target } from './targets';
import { apiFetch } from './web-session';

test.use({ trace: 'off', video: 'off' });

const titles = [
  { en: 'Explanation of the Book of Zakah' },
  { en: 'The manners of seeking knowledge' },
  { en: 'Questions about fasting', ar: 'أسئلة عن الصيام' },
];
const edited = 'شرح كتاب الزكاة';

test.describe('Studio bulk translate titles', () => {
  test.beforeEach(skipUntilStudioDeployed);

  for (const [locale, device] of [['en', 'desktop'], ['ar', 'phone']] as const) {
    test(`translates, reviews, applies and undoes (${locale}, ${device})`, async ({ browser, ownData }) => {
      test.setTimeout(180_000);
      const creator = await ownData.createCreator(browser, 'study-circle');
      const channelId = creator.channelIds[0]!;
      const videos = await Promise.all(titles.map(({ en }) => ownData.createVideo(creator.user, channelId, { title: en })));
      for (const [i, video] of videos.entries()) {
        const response = await apiFetch(creator.user, `/api/videos/${video.id}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', channelId }, body: JSON.stringify({ titleLocalized: titles[i] }),
        });
        expect(response.ok, await response.clone().text()).toBe(true);
      }
      const arabicOf = async (id: string) => {
        const video = (await (await apiFetch(creator.user, `/api/videos/${id}`, { headers: { channelId } })).json()) as { titleLocalized?: { ar?: string } };
        return video.titleLocalized?.ar ?? '';
      };

      const phone = device === 'phone';
      const context = await browser.newContext({
        storageState: creator.state,
        viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 960 },
        isMobile: phone && browser.browserType().name() !== 'firefox',
        hasTouch: phone,
      });
      try {
        await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
        const page = await context.newPage();
        await page.goto(`${target().web}/${locale}/studio/${channelId}/content/videos`);
        const rows = page.getByTestId('studio-video-row');
        await expect(rows).toHaveCount(3);
        for (const row of await rows.all()) await row.getByRole('checkbox').check();
        await page.getByTestId('studio-bulk-bar').getByTestId('studio-bulk-edit').click();

        const panel = page.getByTestId('bulk-edit-panel');
        await panel.getByTestId('bulk-edit-mode-translate').check({ force: true });
        await expect(panel.getByTestId('bulk-translate-eligible')).toHaveAttribute('data-count', '2');
        await panel.getByTestId('bulk-translate-start').click();

        // The one that has an Arabic title is not offered
        const review = panel.getByTestId('bulk-translate-row');
        await expect(review).toHaveCount(2);
        const first = panel.locator(`[data-testid="bulk-translate-row"][data-id="${videos[0]!.id}"]`);
        const second = panel.locator(`[data-testid="bulk-translate-row"][data-id="${videos[1]!.id}"]`);
        await expect(first.getByTestId('bulk-translate-title')).toHaveValue(/ترجمة تجريبية/, { timeout: 60_000 });
        await expect(second.getByTestId('bulk-translate-title')).toHaveValue(/ترجمة تجريبية/, { timeout: 60_000 });
        await expect(second.getByTestId('bulk-translate-source-title')).toHaveText(titles[1]!.en);
        await expect(second.getByTestId('bulk-translate-label')).toHaveText(locale === 'ar' ? 'ترجمة آلية' : 'Machine translation');
        const machine = await second.getByTestId('bulk-translate-title').inputValue();
        await first.getByTestId('bulk-translate-title').fill(edited);
        const apply = panel.getByTestId('bulk-translate-apply');
        await expect(apply).toHaveText(locale === 'ar' ? 'تطبيق على مرئيين' : 'Apply to 2 videos');
        await expect(apply).toBeInViewport({ ratio: 1 });
        expect(await arabicOf(videos[0]!.id), 'nothing is saved before Apply').toBe('');

        await apply.click();
        await expect(panel.getByTestId('bulk-edit-result')).toBeVisible({ timeout: 45_000 });
        expect(await Promise.all(videos.map((v) => arabicOf(v.id)))).toEqual([edited, machine, titles[2]!.ar]);

        await panel.getByTestId('bulk-edit-undo').click();
        await expect.poll(() => Promise.all(videos.map((v) => arabicOf(v.id))), { timeout: 45_000 }).toEqual(['', '', titles[2]!.ar]);
      } finally {
        await context.close();
      }
    });
  }
});
