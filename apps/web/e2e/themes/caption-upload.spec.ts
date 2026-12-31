import { expect, test, type Locator } from '@playwright/test';
import { LANGS, mockApi, signIn, waitForApp } from './harness';

const TEXT = {
  en: { all: 'Before you can upload: Choose a language · Choose a caption file', language: 'Choose a language', tag: 'Type a language tag, like ar or ar-EG', why: 'There are no captions in this file. It has to be SRT, VTT or SBV.', file: 'Choose another caption file', before: 'Before you can upload:', other: 'Other language' },
  ar: { all: 'قبل الرفع: اختر لغة · اختر ملف ترجمة', language: 'اختر لغة', tag: 'اكتب رمز اللغة، مثل ar أو ar-EG', why: 'لا توجد ترجمة في هذا الملف. يجب أن يكون بصيغة SRT أو VTT أو SBV.', file: 'اختر ملف ترجمة آخر', before: 'قبل الرفع:', other: 'لغة أخرى' },
};
const file = (text: string) => ({ name: 'lecture.vtt', mimeType: 'text/vtt', buffer: Buffer.from(text) });

/** While the captions' Upload is disabled, the dialog says what it waits for: beside the field, above the button, and aloud */
for (const lang of LANGS) {
  test(`a disabled caption Upload says what is missing, ${lang}`, async ({ context, page, baseURL }, info) => {
    const text = TEXT[lang];
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    await page.goto(`/${lang}/studio/c1/content/videos/v1/edit`, { timeout: 90_000 });
    await waitForApp(page);
    await page.getByTestId('subtitle-add').click();
    const dialog = page.getByRole('dialog');
    const upload = dialog.getByTestId('subtitle-upload-submit');
    const missing = dialog.getByTestId('subtitle-upload-missing');
    const announced = dialog.getByTestId('subtitle-upload-missing-announced');
    const picture = async (name: string) => {
      await missing.or(upload).first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`caption-upload-${info.project.name}-${lang}-${name}.png`), animations: 'disabled' });
    };

    await expect(upload).toBeDisabled();
    await expect(missing).toHaveText(text.all);
    await expect(upload).toHaveAccessibleDescription(text.all);
    await expect(announced).toHaveText(text.all);
    await picture('1-untouched');

    await dialog.getByTestId('subtitle-file-input').setInputFiles(file('WEBVTT\n\n00:00.000 --> 00:01.000\nالسلام عليكم'));
    await expect(dialog.getByTestId('subtitle-language-missing')).toHaveText(text.language);
    await expect(missing).toHaveText(`${text.before} ${text.language}`);
    await expect(announced).toHaveText(`${text.before} ${text.language}`);
    await picture('2-language');

    await dialog.getByTestId('subtitle-language').click();
    await page.getByRole('option', { name: text.other }).click();
    await expect(dialog.getByTestId('subtitle-language-missing')).toHaveText(text.tag);
    await expect(upload).toBeDisabled();
    await picture('3-tag');
    await dialog.locator('#subtitle-language-tag').fill('ar_EG');
    await expect(upload).toBeEnabled();
    await expect(missing).toHaveCount(0);
    await expect(announced).toBeEmpty();
    await picture('4-ready');

    await dialog.getByTestId('subtitle-file-input').setInputFiles(file('no captions here'));
    await expect(dialog.getByTestId('subtitle-upload-error')).toHaveText(text.why);
    await expect(missing).toHaveText(`${text.before} ${text.file}`);
    await expect(upload).toBeDisabled();
    await picture('5-file');
  });
}

/**
 * "Other language" leads to its tag. The list used to give the focus back to its button a moment after it closed; on a
 * busy machine that came after the tag had the focus, and what was typed was lost. Here that moment is half a second.
 */
for (const lang of LANGS) {
  test(`a language tag typed right after "Other language" is not lost, ${lang}`, async ({ context, page, baseURL }) => {
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    await page.goto(`/${lang}/studio/c1/content/videos/v1/edit`, { timeout: 90_000 });
    await waitForApp(page);
    await page.getByTestId('subtitle-add').click();
    await page.getByTestId('subtitle-language').click();
    await page.evaluate(() => {
      const usual = window.setTimeout;
      window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) => usual(run, ms || 500, ...rest)) as typeof window.setTimeout;
    });
    await page.getByRole('option', { name: TEXT[lang].other }).click();
    const tag = page.locator('#subtitle-language-tag');
    await tag.focus();
    await page.keyboard.type('ar_EG', { delay: 200 });
    await expect(tag).toHaveValue('ar_EG');
    await expect(tag).toBeFocused();
  });
}

/** Where each time of a range is drawn, from the left */
const times = (range: Locator) => range.evaluate((el) => {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const lefts: number[] = [];
  while (walker.nextNode()) {
    if (!/[\d٠-٩]/.test(walker.currentNode.textContent ?? '')) continue;
    const part = document.createRange();
    part.selectNodeContents(walker.currentNode);
    lefts.push(Math.round(part.getBoundingClientRect().left));
  }
  return lefts;
});

for (const lang of LANGS) {
  test(`the preview's times read from start to end, and each label keeps off its field, ${lang}`, async ({ context, page, baseURL }, info) => {
    await signIn(context, baseURL!, { channel: true, token: 'c1-credits' });
    await mockApi(page);
    await page.goto(`/${lang}/studio/c1/content/videos/v1/edit`, { timeout: 90_000 });
    await waitForApp(page);
    const picture = (name: string) => page.screenshot({ path: info.outputPath(`caption-upload-${info.project.name}-${lang}-${name}.png`), animations: 'disabled' });

    await page.getByTestId('subtitle-add').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByTestId('subtitle-file-input').setInputFiles(file('WEBVTT\n\n00:00.000 --> 00:01.000\nالسلام عليكم'));
    await dialog.getByTestId('subtitle-language').click();
    await page.getByRole('option', { name: TEXT[lang].other }).click();
    await expect(dialog.locator('#subtitle-language-tag')).toBeFocused();
    await dialog.locator('#subtitle-language-tag').scrollIntoViewIfNeeded();
    await picture('6-label');
    const gaps = await dialog.evaluate((el) => ['language', 'subtitle-language-tag'].map((id) => {
      const words = document.createRange();
      words.selectNodeContents(el.querySelector(`label[for="${id}"]`)!);
      return Math.round(el.querySelector(`#${id}`)!.getBoundingClientRect().top - words.getBoundingClientRect().bottom);
    }));
    expect(gaps[1], 'the tag as far from its label as the language').toBe(gaps[0]);
    expect(gaps[1], 'and clear of the focus ring').toBeGreaterThanOrEqual(5);

    const range = dialog.getByTestId('subtitle-preview-range').first();
    await range.scrollIntoViewIfNeeded();
    await picture('7-range');
    const [start, end] = await times(range);
    expect(start, 'a caption starts at the left').toBeLessThan(end!);
  });
}
