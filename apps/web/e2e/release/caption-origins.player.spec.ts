/**
 * The creator's captions and the machine's, side by side (AUN-CAPTIONS, "Two tracks per language"), on
 * the local stack.
 *
 * For each language a new creator has a video with a machine-translated English track (a draft,
 * published through the API). The Tools import's own call then adds an English file that differs: both
 * tracks stay, the creator's serves the plain URL, the watch page's caption menu lists "English" and
 * "English (auto-translated)" and each shows its own text. A second, different import changes nothing
 * viewers see: Studio shows it waiting, the creator uses it, makes the machine track the default and
 * deletes it. Sending the creator's own text again reports it unchanged.
 * Everything is this spec's own, removed by the data scope afterwards.
 *
 * CAPTION_ORIGINS_REVIEW_SHOTS=<dir> also writes the dark review pictures (desktop and phone).
 */
import { mkdir } from 'node:fs/promises';
import { expect, type Locator, type Page } from '@playwright/test';
import { test, ns } from './builders';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale } from './web-session';
import { confirmInApp, webConfirm } from './in-app-confirm';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

const LOCALES: Locale[] = ['en', 'ar'];
const LOCAL_CONTROL = process.env.LOCAL_STACK_CONTROL_URL || 'http://127.0.0.1:3190';
const INTERNAL_KEY = process.env.LOCAL_STACK_INTERNAL_API_KEY || 'local-stack-internal-key';
const SHOTS = process.env.CAPTION_ORIGINS_REVIEW_SHOTS;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };

const TEXT = {
  en: {
    creator: 'English', machine: 'English (auto-translated)',
    uploaded: 'Uploaded', translated: 'Auto-translated', pending: 'Imported English captions differ from yours',
  },
  ar: {
    creator: 'الإنجليزية', machine: 'الإنجليزية (ترجمة آلية)',
    uploaded: 'مرفوعة', translated: 'ترجمة آلية', pending: 'الإنجليزية',
  },
} as const;

const srt = (line: string) => `1\n00:00:00,000 --> 00:01:20,000\n${line}\n`;
const MACHINE_LINE = 'Welcome, this is the machine translation';
const IMPORTED_LINE = 'Welcome, these are the creator’s words';
const NEWER_LINE = 'Welcome, this is the corrected file';

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, animations: 'disabled' });
}

/** Opens the player's Settings → Captions, with the control bar kept up */
async function openCaptions(page: Page): Promise<Locator> {
  const menu = page.getByTestId('player-settings-menu');
  await expect(async () => {
    await page.evaluate(() => {
      const el = document.querySelector('.video-js');
      el?.classList.remove('vjs-user-inactive');
      el?.classList.add('vjs-user-active');
    });
    if (!(await menu.isVisible())) await page.locator('.video-js .vjs-fanous-settings').click({ timeout: 5000 });
    if ((await menu.getAttribute('data-panel')) !== 'captions') await menu.locator('[data-row="captions"]').click({ timeout: 5000 });
    await expect(menu).toHaveAttribute('data-panel', 'captions', { timeout: 2000 });
  }).toPass({ timeout: 60000, intervals: [1000] });
  return menu;
}

const option = (menu: Locator, label: string) => menu.locator('[role="menuitemradio"]').filter({ hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) });

async function playThenPause(page: Page): Promise<void> {
  await page.locator('.video-js .vjs-big-play-button').click();
  await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.video-js video')?.currentTime ?? 0) > 0.3, undefined, { timeout: 30000 });
  await page.evaluate(() => document.querySelector<HTMLVideoElement>('.video-js video')!.pause());
}

test.describe('captions by origin', () => {
  for (const locale of LOCALES) {
    test(`an import is added beside the machine track; viewers and Studio see both (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(300000);
      if (SHOTS) await mkdir(SHOTS, { recursive: true });
      const text = TEXT[locale];
      const creator = await ownData.createCreator(browser, `cor-${locale}`);
      const channelId = creator.channelIds[0]!;
      const video = await ownData.createVideo(creator.user, channelId, { title: `Caption origins ${ns()} ${Date.now().toString(36)}` });

      // The machine track: an English translation draft, published as Studio does
      const now = new Date().toISOString();
      const seeded = await fetch(`${LOCAL_CONTROL}/__stack/r2/subtitles/${video.id}/drafts/en.json`, {
        method: 'PUT',
        body: JSON.stringify({
          v: 1, videoId: video.id, language: 'en', version: 1, kind: 'translation', origin: 'translation', sourceLanguage: 'ar', edited: false,
          machine: { provider: 'fixture' },
          cues: [{ id: 'c1', startMs: 0, endMs: 80000, segments: [{ type: 'speech', text: MACHINE_LINE }] }],
          createdAt: now, updatedAt: now, updatedBy: creator.user.userId,
        }),
      });
      expect(seeded.ok, `seed draft: ${await seeded.text()}`).toBe(true);
      const published = await apiFetch(creator.user, `/api/videos/${video.id}/captions/drafts/en/publish`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', channelId }, body: JSON.stringify({ baseVersion: 1 }),
      });
      expect(published.status, `publish: ${await published.clone().text()}`).toBe(200);

      const asDefault = await apiFetch(creator.user, `/api/videos/${video.id}/subtitles/en/default`, { method: 'PUT', headers: { channelId } });
      expect(asDefault.status, `default: ${await asDefault.clone().text()}`).toBe(200);

      // What AUN Tools sends for a file whose video is already on the site (admin-api passes it on)
      const importCaptions = async (line: string): Promise<{ outcome: string; machineTrackKept?: true; pending?: true }> => {
        const res = await fetch(`${target().api}/internal/admin/import/videos/${video.id}/existing-sidecar`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': INTERNAL_KEY, 'X-Admin-Actor': creator.user.userId },
          body: JSON.stringify({ operationId: crypto.randomUUID().replaceAll('-', ''), channelId, captions: [{ language: 'en', content: srt(line) }] }),
        });
        const body = await res.text();
        expect(res.status, `import: ${body}`).toBe(200);
        return (JSON.parse(body) as { result: { outcome: string } }).result;
      };
      const served = async (query = '') => (await fetch(`${target().api}/api/videos/${video.id}/subtitles/en${query}`)).text();

      expect(await importCaptions(IMPORTED_LINE)).toMatchObject({ outcome: 'added', machineTrackKept: true });
      expect(await served(), 'the plain URL serves the creator\'s').toContain(IMPORTED_LINE);
      expect(await served('?track=machine')).toContain(MACHINE_LINE);
      expect(await importCaptions(IMPORTED_LINE)).toMatchObject({ outcome: 'unchanged' });
      // The creator's own file differs now: theirs stays until they decide
      expect(await importCaptions(NEWER_LINE)).toMatchObject({ outcome: 'differs', pending: true });
      expect(await served()).toContain(IMPORTED_LINE);

      const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', viewport: DESKTOP });
      const page = await context.newPage();
      try {
        // Keeps the cookie notice out of the pictures and off the player
        await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);

        // The caption menu lists both; each shows its own text
        await gotoSettled(page, `${target().web}/${locale}/video/${video.id}`);
        await playThenPause(page);
        let menu = await openCaptions(page);
        await expect(option(menu, text.creator)).toBeVisible();
        await expect(option(menu, text.machine)).toBeVisible();
        await option(menu, text.machine).click();
        const shownText = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.vjs-text-track-display, .vjs-text-track-cue')].map((el) => el.textContent).join(' '));
        await expect.poll(shownText, { timeout: 20000 }).toContain(MACHINE_LINE);
        menu = await openCaptions(page);
        await expect(option(menu, text.machine)).toHaveAttribute('aria-checked', 'true');
        await expect(option(menu, text.creator)).toHaveAttribute('aria-checked', 'false');
        await shot(page, `player-captions-${locale}-desktop`);
        await option(menu, text.creator).click();
        await expect.poll(shownText, { timeout: 20000 }).toContain(IMPORTED_LINE);
        await openCaptions(page);
        await page.setViewportSize(PHONE);
        await openCaptions(page);
        await shot(page, `player-captions-${locale}-phone`);
        await page.setViewportSize(DESKTOP);

        // Studio: both tracks with their origin, and the import waiting
        await gotoSettled(page, `${target().web}/${locale}/studio/video/${video.id}/edit`);
        const track = (source: 'creator' | 'machine') => page.locator(`[data-testid="subtitle-track"][data-language="en"][data-source="${source}"]`);
        const pending = page.getByTestId('caption-import-pending');
        await expect(track('creator').getByTestId('subtitle-origin')).toHaveText(text.uploaded, { timeout: 60000 });
        await expect(track('machine').getByTestId('subtitle-origin')).toHaveText(text.translated);
        // Added beside the default machine track, the creator's took the default over
        await expect(track('creator')).toHaveAttribute('data-default', 'true');
        await expect(pending).toContainText(text.pending);
        for (const [name, viewport] of [['phone', PHONE], ['desktop', DESKTOP]] as const) {
          await page.setViewportSize(viewport);
          await pending.evaluate((el) => el.scrollIntoView({ block: 'start' }));
          await page.evaluate(() => window.scrollBy(0, -140));
          await shot(page, `studio-captions-${locale}-${name}`);
        }

        // Use the imported file: the creator's track changes, the machine's stays
        await pending.getByTestId('caption-import-use').click();
        await confirmInApp(page, webConfirm('confirm-dialog'));
        await expect(pending).toHaveCount(0);
        await expect.poll(() => served(), { timeout: 20000 }).toContain(NEWER_LINE);
        expect(await served('?track=machine')).toContain(MACHINE_LINE);

        // Either can be the default, and either can go
        await track('machine').getByTestId('subtitle-set-default').click();
        await expect(track('machine')).toHaveAttribute('data-default', 'true');
        await expect(track('creator')).toHaveAttribute('data-default', 'false');
        await track('machine').getByTestId('subtitle-delete').click();
        // Keyboard activation: the alert dialog's entry animation can keep a pointer click "unstable"
        await page.getByTestId('subtitle-delete-confirm').press('Enter');
        await expect(track('machine')).toHaveCount(0);
        await expect(track('creator')).toHaveAttribute('data-default', 'true');
        expect(await served()).toContain(NEWER_LINE);
      } finally {
        await context.close();
      }
    });
  }
});
