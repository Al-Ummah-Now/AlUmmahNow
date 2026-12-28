/**
 * An imported caption file beside machine captions (AUN-CAPTIONS, caption versions), on the local stack.
 *
 * For each language a new creator has a video with a machine-translated English version, published
 * through the API. The Tools import's own call then adds an English file that differs: it is a version
 * of its own and viewers keep what they see, until the creator publishes it in Studio. The watch page's
 * caption menu always lists one English track, named after what it is. A second, different import
 * changes nothing viewers see: Studio shows it waiting and the creator uses it, which is one more
 * version. The machine's can be published again.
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
    imported: 'Imported file', pending: 'Imported English captions differ from yours',
  },
  ar: {
    creator: 'الإنجليزية', machine: 'الإنجليزية (ترجمة آلية)',
    imported: 'ملف مستورد', pending: 'الإنجليزية',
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

test.describe('imported captions', () => {
  for (const locale of LOCALES) {
    test(`an import is a version beside the machine's; viewers see the published one (${locale})`, async ({ browser, ownData }) => {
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
      const served = async () => (await fetch(`${target().api}/api/videos/${video.id}/subtitles/en`)).text();

      expect(await importCaptions(IMPORTED_LINE)).toMatchObject({ outcome: 'added', machineTrackKept: true });
      expect(await served(), 'viewers keep what they see').toContain(MACHINE_LINE);

      const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', viewport: DESKTOP });
      const page = await context.newPage();
      try {
        // Keeps the cookie notice out of the pictures and off the player
        await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);

        const version = (number: number) => page.locator(`[data-testid="caption-language"][data-language="en"] [data-testid="caption-version"][data-number="${number}"]`);
        const pending = page.getByTestId('caption-import-pending');
        const shownText = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.vjs-text-track-display, .vjs-text-track-cue')].map((el) => el.textContent).join(' '));
        /** The watch page's menu has one English track, `label`, which shows `line`. */
        const watch = async (label: string, line: string, name: string) => {
          await gotoSettled(page, `${target().web}/${locale}/video/${video.id}`);
          await playThenPause(page);
          let menu = await openCaptions(page);
          await expect(menu.locator('[role="menuitemradio"]').filter({ hasText: text.creator })).toHaveCount(1);
          await option(menu, label).click();
          await expect.poll(shownText, { timeout: 20000 }).toContain(line);
          menu = await openCaptions(page);
          await expect(option(menu, label)).toHaveAttribute('aria-checked', 'true');
          await shot(page, `player-captions-${name}-${locale}-desktop`);
        };
        await watch(text.machine, MACHINE_LINE, 'machine');

        // Studio: the import is Version 2, and publishing it is what changes viewers' captions
        await gotoSettled(page, `${target().web}/${locale}/studio/video/${video.id}/edit`);
        await expect(version(1)).toHaveAttribute('data-state', 'published', { timeout: 60000 });
        await expect(version(2)).toHaveAttribute('data-state', 'unpublished');
        await expect(version(2)).toContainText(text.imported);
        await version(2).getByTestId('caption-version-publish').click();
        await expect(version(2)).toHaveAttribute('data-state', 'published', { timeout: 30000 });
        await expect(version(1)).toHaveAttribute('data-state', 'unpublished');
        await expect.poll(() => served(), { timeout: 20000 }).toContain(IMPORTED_LINE);
        expect(await importCaptions(IMPORTED_LINE)).toMatchObject({ outcome: 'unchanged' });
        await watch(text.creator, IMPORTED_LINE, 'imported');

        // The creator's own file differs now: theirs stays until they decide
        expect(await importCaptions(NEWER_LINE)).toMatchObject({ outcome: 'differs', pending: true });
        expect(await served()).toContain(IMPORTED_LINE);
        await gotoSettled(page, `${target().web}/${locale}/studio/video/${video.id}/edit`);
        await expect(pending).toContainText(text.pending, { timeout: 60000 });
        for (const [name, viewport] of [['phone', PHONE], ['desktop', DESKTOP]] as const) {
          await page.setViewportSize(viewport);
          await pending.evaluate((el) => el.scrollIntoView({ block: 'start' }));
          await page.evaluate(() => window.scrollBy(0, -140));
          await shot(page, `studio-captions-${locale}-${name}`);
        }
        await pending.getByTestId('caption-import-use').click();
        await confirmInApp(page, webConfirm('confirm-dialog'));
        await expect(pending).toHaveCount(0);
        await expect(version(3)).toHaveAttribute('data-state', 'published', { timeout: 30000 });
        await expect.poll(() => served(), { timeout: 20000 }).toContain(NEWER_LINE);

        // The machine's is still there to go back to
        await version(1).getByTestId('caption-version-publish').click();
        await expect(version(1)).toHaveAttribute('data-state', 'published', { timeout: 30000 });
        await expect.poll(() => served(), { timeout: 20000 }).toContain(MACHINE_LINE);
        await expect(version(3)).toHaveAttribute('data-state', 'unpublished');
      } finally {
        await context.close();
      }
    });
  }
});
