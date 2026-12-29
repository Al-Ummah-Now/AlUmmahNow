import { createHash, randomBytes } from 'node:crypto';
import { AR_TRANSLATIONS as ar, EN_TRANSLATIONS as en } from '@al-ummah/shared-types';
import { expect, test, type Page } from '@playwright/test';
import { applyTheme, computedTextContrast, measureText, MODES, signIn, THEMES, waitForApp } from './harness';
import { FAIR, KB, startUploadServer, useUploadServer, VERY_SLOW, type Line, type UploadServer } from './upload-server';

/** Uploads on very slow and broken internet (AUN-959): the real page, a real slow line, a server that keeps every byte. */
test.describe.configure({ mode: 'default' });
// The upload server has its own port, which the page's policy does not know
test.use({ bypassCSP: true, timezoneId: 'America/Los_Angeles' });

const texts = en.uploadStatus.line;
const videoFile = (name: string, bytes: number) => ({ name, mimeType: 'video/mp4', buffer: randomBytes(bytes) });
const shaOf = (file: { buffer: Buffer }) => createHash('sha256').update(file.buffer).digest('hex');
const row = (page: Page, name = '') => page.getByTestId('batch-file').filter({ hasText: name });
const line = (page: Page, name = '') => row(page, name).getByTestId('batch-file-row');

let server: UploadServer;
// What the server saw belongs to a failed test: which piece was sent when, and how much of it came
test.afterEach(async ({ page: _page }, info) => {
  if (info.status !== info.expectedStatus && server) await info.attach('requests', { body: server.log.map((l) => `${l.at.toFixed(1)}s ${l.method} ${l.offset ?? '-'} +${l.bytes} ${l.status}`).join('\n'), contentType: 'text/plain' });
  await server?.close();
});

async function open(page: Page, baseURL: string, shape: Line, opts: { cutMode?: 'reset' | 'silent'; keepsNothing?: boolean; lang?: 'en' | 'ar' } = {}) {
  server = await startUploadServer(shape, opts);
  await signIn(page.context(), baseURL, { channel: true, token: 'c1-owner' });
  await goToUploads(page, opts.lang);
}
async function goToUploads(page: Page, lang: 'en' | 'ar' = 'en') {
  await useUploadServer(page, server);
  await page.goto(`/${lang}/upload`);
  await waitForApp(page);
  await page.getByTestId('upload-mode-batch').click();
}
async function add(page: Page, files: ReturnType<typeof videoFile>[]) {
  await page.getByTestId('batch-file-input').setInputFiles(files);
  await expect(page.getByTestId('batch-file')).toHaveCount(files.length);
}
const start = (page: Page) => page.getByTestId('batch-start').click();
const stored = (bytes: number) => expect.poll(() => [...server.uploads.values()].reduce((sum, u) => sum + u.stored, 0), { timeout: 60_000, intervals: [100] }).toBeGreaterThan(bytes);
const creates = () => server.log.filter((l) => l.method === 'POST').length;

test('15 kB a second and a line that breaks inside every piece: it finishes, says it is slow, and sends nothing twice', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'slow-line', 'minutes long; the engine is the same on a phone');
  test.setTimeout(300_000);
  await open(page, baseURL!, { ...VERY_SLOW, cut: [12_000, 30_000] });
  const file = videoFile('lesson.mp4', 1500 * KB);
  await add(page, [file]);
  await start(page);
  await expect(line(page)).toHaveAttribute('data-state', 'uploading', { timeout: 30_000 });
  await expect(line(page)).toHaveAttribute('data-state', 'slow', { timeout: 110_000 });
  await expect(row(page).getByTestId('batch-file-more')).toHaveText(texts.slow);
  await expect(line(page)).toHaveAttribute('data-state', 'done', { timeout: 200_000 });
  expect(server.sha(server.only())).toBe(shaOf(file));
  expect(creates()).toBe(1);
  expect(server.videos).toHaveLength(1);
  // The line broke many times; what had arrived was never sent again
  expect(server.received()).toBe(file.buffer.length);
  expect(server.log.filter((l) => l.method === 'PATCH').length).toBeGreaterThan(3);
});

test('a server that keeps nothing of a broken piece: the pieces fit the time between breaks, so little is sent twice', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'slow-line', 'minutes long; the engine is the same on a phone');
  test.setTimeout(300_000);
  await open(page, baseURL!, { up: 1_600_000, down: 4_000_000, delay: 100, cut: [5_000, 20_000] }, { keepsNothing: true });
  const file = videoFile('lesson.mp4', 12_000 * KB);
  await add(page, [file]);
  await start(page);
  await expect(line(page)).toHaveAttribute('data-state', 'done', { timeout: 200_000 });
  expect(server.sha(server.only())).toBe(shaOf(file));
  expect(creates()).toBe(1);
  expect(server.received() / file.buffer.length).toBeLessThan(1.3);
});

test('offline: the row says so and keeps its share; back online it goes on by itself, at once', async ({ page, baseURL }) => {
  await open(page, baseURL!, FAIR);
  const file = videoFile('lesson.mp4', 6000 * KB);
  await add(page, [file]);
  await start(page);
  await stored(1500 * KB);
  server.line.setOnline(false);
  await page.context().setOffline(true);
  await expect(line(page)).toHaveAttribute('data-state', 'offline', { timeout: 30_000 });
  await expect(row(page).getByTestId('batch-file-status')).toHaveText(texts.offline);
  await expect(row(page).getByTestId('batch-file-more')).toHaveText(/\d+%/);
  const kept = server.only().stored;
  await page.waitForTimeout(8_000);
  server.line.setOnline(true);
  await page.context().setOffline(false);
  await expect.poll(() => server.only().stored, { timeout: 8_000 }).toBeGreaterThan(kept);
  await expect(line(page)).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  expect(server.received()).toBe(file.buffer.length);
  expect(server.sha(server.only())).toBe(shaOf(file));
  expect(creates()).toBe(1);
});

test('a connection that dies without a word is noticed, and the upload goes on', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'slow-line', 'minutes long; the engine is the same on a phone');
  test.setTimeout(300_000);
  await open(page, baseURL!, FAIR, { cutMode: 'silent' });
  const file = videoFile('lesson.mp4', 8000 * KB);
  await add(page, [file]);
  await start(page);
  await stored(1500 * KB);
  server.line.cut();
  await expect(line(page)).toHaveAttribute('data-state', 'done', { timeout: 200_000 });
  expect(server.sha(server.only())).toBe(shaOf(file));
  expect(server.received()).toBe(file.buffer.length);
  expect(creates()).toBe(1);
});

test('the server has less than was sent: it goes on from there, in the same upload, and says no error', async ({ page, baseURL }) => {
  await open(page, baseURL!, FAIR);
  const file = videoFile('lesson.mp4', 6000 * KB);
  await add(page, [file]);
  await start(page);
  await stored(3000 * KB);
  const upload = server.only();
  await server.lose(upload, 1000 * KB);
  await expect(line(page)).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  expect(server.only()).toBe(upload);
  expect(server.sha(upload)).toBe(shaOf(file));
  expect(server.log.filter((l) => l.method === 'PATCH').map((l) => l.offset)).toContain(1000 * KB);
  await expect(page.getByTestId('upload-page-error')).toHaveCount(0);
});

test('page closed: the upload is listed again, another file is refused, the same file goes on from what the server has', async ({ page, baseURL }) => {
  await open(page, baseURL!, FAIR);
  const file = videoFile('Tafsir lesson.mp4', 6000 * KB);
  await add(page, [file]);
  await start(page);
  await stored(1500 * KB);
  const context = page.context();
  await page.close();
  const again = await context.newPage();
  await goToUploads(again);
  const left = again.getByTestId('unfinished-row');
  await expect(left).toHaveCount(1);
  await expect(left).toHaveAttribute('data-state', 'pageClosed');
  await expect(left.getByTestId('unfinished-name')).toHaveText('Tafsir lesson');
  const kept = server.only().stored;
  expect(kept).toBeGreaterThan(1500 * KB);
  await expect(left.getByTestId('unfinished-status')).toContainText(`${Math.floor((kept / file.buffer.length) * 100)}%`);

  const choose = async (chosen: typeof file) => {
    const [chooser] = await Promise.all([again.waitForEvent('filechooser'), left.getByTestId('unfinished-choose').click()]);
    await chooser.setFiles(chosen);
  };
  await choose({ ...file, buffer: randomBytes(file.buffer.length) });
  await expect(left.getByTestId('unfinished-more')).toHaveText(texts.otherFile);
  // The same file under another name is still the same file
  await choose({ ...file, name: 'renamed.mp4' });
  await expect(left).toHaveCount(0);
  await expect(line(again)).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  expect(server.received()).toBe(file.buffer.length);
  expect(server.sha(server.only())).toBe(shaOf(file));
  expect(server.videos).toHaveLength(1);
});

test('a slow line sends one video at a time, the other waits its turn', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'slow-line', 'a minute long; the engine is the same on a phone');
  test.setTimeout(240_000);
  await open(page, baseURL!, VERY_SLOW);
  await add(page, [videoFile('A.mp4', 900 * KB), videoFile('B.mp4', 300 * KB)]);
  await start(page);
  await expect(page.locator('[data-testid="batch-file-row"][data-state="turn"]')).toHaveCount(1, { timeout: 60_000 });
  await expect(line(page).filter({ hasText: texts.turn })).toHaveCount(1);
  await expect(page.locator('[data-testid="batch-file-row"][data-state="done"]')).toHaveCount(2, { timeout: 200_000 });
  expect(server.received()).toBe(1200 * KB);
});

test('signed out in the middle: the row asks to sign in, and goes on by itself afterwards', async ({ page, baseURL }) => {
  await open(page, baseURL!, FAIR);
  const file = videoFile('lesson.mp4', 6000 * KB);
  await add(page, [file]);
  await start(page);
  await stored(1500 * KB);
  let signedOut = true;
  await page.route('**/api/auth/token', (route) => (signedOut ? route.fulfill({ json: { accessToken: null, channelId: null } }) : route.continue()));
  server.answers.unauthorised = true;
  server.line.cut();
  await expect(line(page)).toHaveAttribute('data-state', 'signIn', { timeout: 60_000 });
  await expect(row(page).getByTestId('batch-file-signIn')).toBeVisible();
  signedOut = false;
  server.answers.unauthorised = false;
  await expect(line(page)).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  expect(server.received()).toBe(file.buffer.length);
});

test('the last day is said on a paused upload when it is near, as the same day everywhere, and not when nothing is removed', async ({ page, baseURL }) => {
  await open(page, baseURL!, FAIR);
  const day = await page.evaluate(() => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + 1)).toISOString().slice(0, 10); });
  await add(page, [videoFile('lesson.mp4', 8000 * KB)]);
  await start(page);
  await stored(500 * KB);
  await row(page).getByTestId('batch-file-pause').click();
  await expect(line(page)).toHaveAttribute('data-state', 'paused');
  await row(page).getByTestId('batch-file-resume').click();
  server.answers.finishBy = day;
  await row(page).getByTestId('batch-file-pause').click();
  await expect(line(page)).toHaveAttribute('data-state', 'finishBy');
  const said = new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
  await expect(row(page).getByTestId('batch-file-status')).toHaveText(texts.finishBy.replace('{date}', said));
});

test('a deleted video is said in a sentence, never uploaded again, and has nothing left to fill in', async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  await open(page, baseURL!, FAIR);
  await add(page, [videoFile('lesson.mp4', 6000 * KB)]);
  await start(page);
  await stored(1000 * KB);
  server.answers.deleted = true;
  server.line.cut();
  await expect(line(page)).toHaveAttribute('data-state', 'deleted', { timeout: 90_000 });
  await expect(row(page).getByTestId('batch-file-status')).toHaveText(texts.deleted);
  expect(server.videos).toHaveLength(1);
  await expect(row(page).locator('input, select, textarea')).toHaveCount(0);
  await expect(row(page).getByRole('button')).toHaveText([texts.remove]);
  await expect(page.getByTestId('batch-select-all')).toHaveCount(0);
});

test('a video that is too long says so, not that it is too large', async ({ page, baseURL }) => {
  await open(page, baseURL!, FAIR);
  server.answers.refusal = { status: 413, body: { success: false, code: 'upload_too_large', problem: 'video_too_long', error: 'x' } };
  await add(page, [videoFile('lesson.mp4', 100 * KB)]);
  await expect(line(page)).toHaveAttribute('data-state', 'long');
  await expect(row(page).getByTestId('batch-file-status')).toHaveText(texts.long);
  await expect(row(page).getByTestId('batch-file-more')).toHaveText(texts.longDo);
});

for (const lang of ['en', 'ar'] as const) {
  test(`the rows are readable in every theme, and their buttons are large enough (${lang})`, async ({ page, baseURL }) => {
    test.setTimeout(240_000);
    await open(page, baseURL!, FAIR, { lang });
    server.answers.refusal = { status: 429, body: { success: false, code: 'upload_limit', retryAfter: 7200, error: 'x' } };
    await add(page, [videoFile('first.mp4', 8000 * KB)]);
    server.answers.refusal = undefined;
    await page.getByTestId('batch-file-input').setInputFiles([videoFile('second.mp4', 8000 * KB)]);
    await expect(page.getByTestId('batch-file')).toHaveCount(2);
    await start(page);
    await stored(500 * KB);
    const all = (lang === 'ar' ? ar : en).batch;
    await expect(page.getByTestId('batch-pause-all').getByText(all.pauseAll)).toBeVisible();
    await row(page, 'second').getByTestId('batch-file-pause').click();
    const line = (lang === 'ar' ? ar : en).uploadStatus.line;
    await expect(row(page, 'first').getByTestId('batch-file-status')).toHaveText(line.plan);
    const phone = page.viewportSize()!.width < 640;
    // The buttons for the whole queue say what they do, on a phone too, and look like the rows' own
    const forAll = [['resume-all', all.resumeAll], ['retry-failed', all.retryFailed], ['cancel-all', all.cancelAll]];
    for (const [id, text] of forAll) await expect(page.getByTestId(`batch-${id}`)).toHaveText(text);
    const looks = (selector: string) => page.locator(selector).evaluateAll((all) => all.map((el) => {
      const s = getComputedStyle(el);
      return [el.getBoundingClientRect().height, s.borderRadius, s.borderWidth, s.borderColor, s.fontSize, s.fontWeight, s.backgroundColor].join(' ');
    }));
    const [own] = await looks('.upq-actions .b-secondary');
    expect(new Set(await looks('.upq-all button'))).toEqual(new Set([own]));
    for (const button of await page.locator(':is(.upq-actions, .upq-all) button').all()) {
      const box = (await button.boundingBox())!;
      expect(box.height, await button.innerText()).toBeGreaterThanOrEqual(phone ? 44 : 36);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    for (const theme of THEMES) for (const mode of MODES) {
      await applyTheme(page, theme, mode);
      await page.getByTestId('batch-queue').scrollIntoViewIfNeeded();
      const weak = [...(await measureText(page, '.upq-all')), ...(await measureText(page, '.upq-list'))].filter((t) => t.ratio < 4.5);
      expect(weak, `${theme} ${mode}`).toEqual([]);
      // The ring shows for the keyboard: a key first, then each button
      await page.keyboard.press('Tab');
      for (const [id] of forAll) {
        const button = page.getByTestId(`batch-${id}`);
        await button.focus();
        await expect(button).toHaveCSS('outline-style', 'solid');
        await expect(button).toHaveCSS('outline-width', '2px');
        expect((await computedTextContrast(page, `[data-testid="batch-${id}"]`, 'outlineColor')).ratio, `${theme} ${mode} ${id}`).toBeGreaterThanOrEqual(3);
      }
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    }
  });
}
