/**
 * Studio → Content → Videos → Edit → Change Title → "Translate from the other language" (owner
 * 2026-12-20: "I can't translate from English to Arabic in bulk edit?"): each selected video's empty
 * Arabic title is filled from its own English one, reviewed and edited in the rename preview before
 * anything is saved, applied through the bulk edit and undone. A title that already has Arabic is left
 * alone. Then "Swap English and Arabic": only the title typed into the wrong field is found, moved and
 * moved back by Undo.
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
  // Typed into the wrong field
  { en: 'فضل الصدقة' },
];
const edited = 'شرح كتاب الزكاة';

test.describe('Studio bulk translate and swap titles', () => {
  test.beforeEach(skipUntilStudioDeployed);

  for (const [locale, device] of [['en', 'desktop'], ['ar', 'phone']] as const) {
    test(`translates and swaps titles, each reviewed, applied and undone (${locale}, ${device})`, async ({ browser, ownData }) => {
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
      const titlesOf = async (id: string) => {
        const video = (await (await apiFetch(creator.user, `/api/videos/${id}`, { headers: { channelId } })).json()) as { titleLocalized?: { en?: string; ar?: string } };
        return { en: video.titleLocalized?.en ?? '', ar: video.titleLocalized?.ar ?? '' };
      };
      const arabicTitles = () => Promise.all(videos.map(async (v) => (await titlesOf(v.id)).ar));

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
        await expect(rows).toHaveCount(4);
        for (const row of await rows.all()) await row.getByRole('checkbox').check();
        await page.getByTestId('studio-bulk-bar').getByTestId('studio-bulk-edit').click();

        const panel = page.getByTestId('bulk-edit-panel');
        const preview = (id: string) => panel.locator(`[data-testid="bulk-edit-preview-row"][data-id="${id}"]`);
        const apply = async () => {
          await panel.getByTestId('bulk-edit-review').click();
          await panel.getByTestId('bulk-edit-apply').click();
          await expect(panel.getByTestId('bulk-edit-result')).toBeVisible({ timeout: 45_000 });
        };
        await panel.getByTestId('bulk-edit-tick-title').check();
        await panel.getByTestId('rename-lang-ar').setChecked(true);
        await panel.getByTestId('rename-lang-en').setChecked(false);
        await panel.getByTestId('rename-mode-translate-ar').check();
        await expect(panel.getByTestId('bulk-translate-title-ar-eligible')).toHaveAttribute('data-count', '2');
        await panel.getByTestId('bulk-translate-title-ar-start').click();

        const [first, second] = [preview(videos[0]!.id), preview(videos[1]!.id)];
        const machine = second.getByTestId('bulk-edit-preview-translation');
        await expect(first.getByTestId('bulk-edit-preview-translation')).toHaveValue(/ترجمة تجريبية/, { timeout: 60_000 });
        await expect(machine).toHaveValue(/ترجمة تجريبية/, { timeout: 60_000 });
        await expect(second.getByTestId('bulk-edit-preview-source')).toHaveText(titles[1]!.en);
        await expect(second.getByTestId('bulk-edit-preview-label')).toHaveText(locale === 'ar' ? 'ترجمة آلية' : 'Machine translation');
        // The one that has an Arabic title is not translated
        await expect(preview(videos[2]!.id).getByTestId('bulk-edit-preview-translation')).toHaveCount(0);
        const translated = await machine.inputValue();
        await first.getByTestId('bulk-edit-preview-translation').fill(edited);
        await expect(panel.getByTestId('bulk-edit-preview-summary')).toHaveAttribute('data-videos', '2');
        expect(await arabicTitles(), 'nothing is saved before Apply').toEqual(['', '', titles[2]!.ar, '']);

        await apply();
        expect(await arabicTitles()).toEqual([edited, translated, titles[2]!.ar, '']);
        await panel.getByTestId('bulk-edit-undo').click();
        await expect.poll(arabicTitles, { timeout: 45_000 }).toEqual(['', '', titles[2]!.ar, '']);

        // The title typed into the wrong field: found, moved, and moved back
        await panel.getByTestId('bulk-edit-done').click();
        for (const row of await rows.all()) await row.getByRole('checkbox').setChecked(true);
        await page.getByTestId('studio-bulk-bar').getByTestId('studio-bulk-edit').click();
        await panel.getByTestId('bulk-edit-tick-title').check();
        await expect(panel.getByTestId('bulk-edit-suggest-swap-title')).toHaveAttribute('data-count', '1');
        await panel.getByTestId(`rename-mode-swap-${locale}`).check();
        await expect(preview(videos[3]!.id)).toHaveAttribute('data-excluded', 'false');
        for (const video of videos.slice(0, 3)) await expect(preview(video.id)).toHaveAttribute('data-excluded', 'true');
        await apply();
        expect(await titlesOf(videos[3]!.id)).toEqual({ en: '', ar: titles[3]!.en });
        expect(await titlesOf(videos[2]!.id)).toEqual(titles[2]);
        await panel.getByTestId('bulk-edit-undo').click();
        await expect.poll(() => titlesOf(videos[3]!.id), { timeout: 45_000 }).toEqual({ en: titles[3]!.en, ar: '' });
      } finally {
        await context.close();
      }
    });
  }
});
