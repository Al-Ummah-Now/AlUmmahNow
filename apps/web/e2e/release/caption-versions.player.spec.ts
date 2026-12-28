/**
 * Caption versions (AUN-940) on the local stack: every run is a version of its own and the creator
 * publishes one per language.
 *
 * For each language a new creator with caption minutes transcribes a video twice in Studio and gets two
 * versions. They publish the first, then the second: viewers have one Arabic track at each step, with
 * the published version's text, and the first stays in the list. A translation made from the second says
 * so and is a version of the other language. A run that fails says why and hides nothing; one at work
 * can be cancelled and leaves no version. A deleted version is gone, the published one can't be deleted,
 * and another video's id or another channel's owner gets nothing.
 *
 * The stack has no audio container, so the spec ends each transcription the way the processor does: the
 * version's text in the bucket, then the internal finish call. The translation runs in the processor with
 * the fixture translator. Everything is this spec's own, removed by the data scope afterwards.
 *
 * CAPTION_VERSIONS_REVIEW_SHOTS=<dir> also writes the review pictures (dark and light, phone and desktop).
 */
import { mkdir } from 'node:fs/promises';
import { expect, type Locator, type Page } from '@playwright/test';
import { test, ns } from './builders';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale, type WebUser } from './web-session';
import { confirmInApp, webConfirm } from './in-app-confirm';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

const LOCALES: Locale[] = ['en', 'ar'];
const LOCAL_CONTROL = process.env.LOCAL_STACK_CONTROL_URL || 'http://127.0.0.1:3190';
const INTERNAL_KEY = process.env.LOCAL_STACK_INTERNAL_API_KEY || 'local-stack-internal-key';
const SHOTS = process.env.CAPTION_VERSIONS_REVIEW_SHOTS;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
const FROM: Record<Locale, string> = { en: 'From Version 2 · Arabic', ar: 'من النسخة ٢، العربية' };
const ARABIC: Record<Locale, string> = { en: 'Arabic', ar: 'العربية' };

const FIRST = 'مرحبًا بكم في درس اليوم';
const SECOND = 'السلام عليكم، أهلًا بكم في درس اليوم';

interface Version { id: string; number: number; language: string; state: string; published: boolean; version: number; jobId?: string; sourceVersionId?: string }

async function stackSql(sql: string): Promise<void> {
  const res = await fetch(`${LOCAL_CONTROL}/__stack/d1/al-ummah-now-search`, { method: 'POST', body: sql });
  expect(res.ok, `local stack SQL: ${await res.clone().text()}`).toBe(true);
}

const internal = (path: string, body: unknown) =>
  fetch(`${target().api}/internal/captions/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': INTERNAL_KEY }, body: JSON.stringify(body) });

/** One screen in both themes and both sizes, with `focus` near the top. */
async function pictures(page: Page, name: string, focus: Locator): Promise<void> {
  if (!SHOTS) return;
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [size, viewport] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
      await page.setViewportSize(viewport);
      await focus.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.evaluate(() => window.scrollBy(0, -120));
      await page.screenshot({ path: `${SHOTS}/${name}-${scheme}-${size}.png`, animations: 'disabled' });
    }
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize(DESKTOP);
}

test.describe('caption versions', () => {
  for (const locale of LOCALES) {
    test(`two transcriptions are two versions, viewers see the published one (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(300000);
      if (SHOTS) await mkdir(SHOTS, { recursive: true });
      const creator = await ownData.createCreator(browser, `cvr-${locale}`);
      const channelId = creator.channelIds[0]!;
      const owner = creator.user.userId.replace(/[^A-Za-z0-9_:-]/g, '');
      const grant = `e2e-${owner}-${Date.now()}`;
      await stackSql(`INSERT INTO caption_minute_grants (id, user_id, minutes, scope, period, reason, created_by, created_at) VALUES ('${grant}', '${owner}', 60, 'until_used', NULL, 'e2e ${ns()}', 'e2e', '${new Date().toISOString()}')`);
      const video = await ownData.createVideo(creator.user, channelId, { title: `Patience and gratitude ${ns()} ${Date.now().toString(36)}` });

      const versions = async (as: Pick<WebUser, 'accessToken'> = creator.user, id = video.id): Promise<{ status: number; list: Version[] }> => {
        const res = await apiFetch(as as WebUser, `/api/videos/${id}/captions/versions`, { headers: { channelId } });
        return { status: res.status, list: ((await res.json().catch(() => ({}))) as { data?: { versions?: Version[] } }).data?.versions ?? [] };
      };
      const running = async (language: string) => {
        let found: Version | undefined;
        await expect(async () => {
          found = (await versions()).list.find((v) => v.language === language && v.state === 'in_progress');
          expect(found?.jobId).toBeTruthy();
        }).toPass({ timeout: 30000 });
        return found as Version & { jobId: string };
      };
      /** Ends a transcription as the processor does. */
      const finish = async (v: Version & { jobId: string }, text: string) => {
        const now = new Date().toISOString();
        const stored = await fetch(`${LOCAL_CONTROL}/__stack/r2/subtitles/${video.id}/versions/${v.language}/${v.id}.json`, {
          method: 'PUT',
          body: JSON.stringify({
            v: 1, versionId: v.id, videoId: video.id, language: v.language, version: 1, kind: 'source', origin: 'transcription', edited: false,
            machine: { provider: 'fixture', jobId: v.jobId },
            cues: [
              { id: 'c1', startMs: 0, endMs: 60000, segments: [{ type: 'speech', text }] },
              { id: 'c2', startMs: 60000, endMs: 80000, segments: [{ type: 'speech', text: 'جزاكم الله خيرًا' }] },
            ],
            createdAt: now, updatedAt: now, updatedBy: creator.user.userId,
          }),
        });
        expect(stored.ok, `version text: ${await stored.text()}`).toBe(true);
        const done = await internal(`jobs/${v.jobId}/finish`, { outcome: 'ready', minutesUsed: 1 });
        expect(done.status, `finish: ${await done.clone().text()}`).toBe(200);
      };
      const served = async () => (await fetch(`${target().api}/api/videos/${video.id}/subtitles/ar`)).text();
      const tracks = async () => ((await (await fetch(`${target().api}/api/videos/${video.id}/subtitles`)).json()) as { data?: { tracks?: Array<{ language: string }> } }).data?.tracks?.map((t) => t.language) ?? [];

      const context = await browser.newContext({ storageState: creator.state, colorScheme: 'dark', viewport: DESKTOP });
      const page = await context.newPage();
      const panel = page.getByTestId('caption-versions');
      const row = (language: string, number: number) => panel.locator(`[data-testid="caption-language"][data-language="${language}"]`).locator(`[data-testid="caption-version"][data-number="${number}"]`);
      const transcribe = async () => {
        await panel.getByTestId('caption-transcribe').getByRole('combobox').selectOption('ar');
        await panel.getByTestId('caption-transcribe-action').click();
        await confirmInApp(page, webConfirm('confirm-dialog'));
      };
      try {
        // Keeps the cookie notice out of the pictures and off the player
        await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web }]);
        await gotoSettled(page, `${target().web}/${locale}/studio/video/${video.id}/edit`);
        await expect(panel.getByTestId('caption-transcribe-cost')).toBeVisible({ timeout: 60000 });

        // Twice the same language: two versions, nothing asked and nothing replaced
        await transcribe();
        await expect(row('ar', 1)).toHaveAttribute('data-state', 'in_progress', { timeout: 30000 });
        await finish(await running('ar'), FIRST);
        await expect(row('ar', 1)).toHaveAttribute('data-state', 'unpublished', { timeout: 30000 });
        expect(await tracks(), 'nothing is published by itself').toEqual([]);
        await transcribe();
        await expect(row('ar', 2)).toHaveAttribute('data-state', 'in_progress', { timeout: 30000 });
        await finish(await running('ar'), SECOND);
        await expect(row('ar', 2)).toHaveAttribute('data-state', 'unpublished', { timeout: 30000 });
        await expect(row('ar', 1)).toHaveAttribute('data-state', 'unpublished');

        // One, then the other: viewers have one track, with that version's text
        await row('ar', 1).getByTestId('caption-version-publish').click();
        await expect(row('ar', 1)).toHaveAttribute('data-state', 'published', { timeout: 30000 });
        await expect.poll(served, { timeout: 20000 }).toContain(FIRST);
        expect(await tracks()).toEqual(['ar']);
        await row('ar', 2).getByTestId('caption-version-publish').click();
        await expect(row('ar', 2)).toHaveAttribute('data-state', 'published', { timeout: 30000 });
        await expect(row('ar', 1)).toHaveAttribute('data-state', 'unpublished');
        await expect.poll(served, { timeout: 20000 }).toContain(SECOND);
        expect(await served()).not.toContain(FIRST);
        expect(await tracks()).toEqual(['ar']);

        // A translation of the second is a version of its own language, and says where it came from
        await row('ar', 2).getByTestId('caption-version-translate').click();
        const form = page.getByTestId('caption-translate');
        await form.getByTestId('caption-translate-lang-en').check({ force: true });
        await expect(form.getByTestId('caption-translate-cost')).toBeVisible();
        await form.getByTestId('caption-translate-action').click();
        await confirmInApp(page, webConfirm('confirm-dialog'));
        await expect(row('en', 1)).toHaveAttribute('data-state', 'unpublished', { timeout: 120000 });
        await expect(row('en', 1).getByTestId('caption-version-source')).toHaveText(FROM[locale]);
        await pictures(page, `${locale}-translation-from-a-version`, panel.locator('[data-testid="caption-language"][data-language="en"]'));

        // One fails, one is at work: both beside the good ones, and viewers keep theirs
        await transcribe();
        await expect(row('ar', 3)).toHaveAttribute('data-state', 'in_progress', { timeout: 30000 });
        const failing = await running('ar');
        const failed = await internal(`jobs/${failing.jobId}/finish`, { outcome: 'failed', error: 'no_speech' });
        expect(failed.status, await failed.clone().text()).toBe(200);
        await expect(row('ar', 3)).toHaveAttribute('data-state', 'failed', { timeout: 30000 });
        await expect(row('ar', 3).getByTestId('caption-version-reason')).toBeVisible();
        await row('ar', 3).getByTestId('caption-version-retry').click();
        await confirmInApp(page, webConfirm('confirm-dialog'));
        await expect(row('ar', 4)).toHaveAttribute('data-state', 'in_progress', { timeout: 30000 });
        await expect(row('ar', 3)).toHaveAttribute('data-state', 'failed');
        await expect(row('ar', 2)).toHaveAttribute('data-state', 'published');
        expect(await served()).toContain(SECOND);
        const arabic = panel.locator('[data-testid="caption-language"][data-language="ar"]');
        await pictures(page, `${locale}-running-and-failed`, arabic);
        await expect(row('ar', 1)).toBeVisible();
        // With three newer good ones, the oldest is behind "Show all", as is the failed run
        await finish(await running('ar'), SECOND);
        await expect(row('ar', 4)).toHaveAttribute('data-state', 'unpublished', { timeout: 30000 });
        await transcribe();
        await expect(row('ar', 5)).toHaveAttribute('data-state', 'in_progress', { timeout: 30000 });
        await finish(await running('ar'), SECOND);
        await expect(row('ar', 5)).toHaveAttribute('data-state', 'unpublished', { timeout: 30000 });
        await expect(row('ar', 1)).toHaveCount(0);
        await expect(row('ar', 3)).toHaveCount(0);
        await arabic.getByTestId('caption-language-all').click();
        await expect(row('ar', 1)).toBeVisible();
        await pictures(page, `${locale}-all-versions`, arabic);
        await transcribe();
        await expect(row('ar', 6)).toHaveAttribute('data-state', 'in_progress', { timeout: 30000 });
        await row('ar', 6).getByTestId('caption-version-cancel').click();
        await confirmInApp(page, webConfirm('confirm-dialog'));
        await expect(row('ar', 6)).toHaveCount(0, { timeout: 30000 });

        // Deleting asks first; the published one can't be deleted
        const before = (await versions()).list;
        const [first, second] = [1, 2].map((n) => before.find((v) => v.language === 'ar' && v.number === n)!);
        if (!(await row('ar', 1).isVisible())) await arabic.getByTestId('caption-language-all').click();
        await row('ar', 1).getByTestId('caption-version-more').click();
        await page.getByTestId('caption-version-delete').click();
        await expect(page.getByTestId('confirm-dialog')).toBeVisible();
        if (SHOTS)
          for (const scheme of ['dark', 'light'] as const) {
            await page.emulateMedia({ colorScheme: scheme });
            for (const [size, viewport] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
              await page.setViewportSize(viewport);
              await page.screenshot({ path: `${SHOTS}/${locale}-delete-${scheme}-${size}.png`, animations: 'disabled' });
            }
          }
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.setViewportSize(DESKTOP);
        await confirmInApp(page, webConfirm('confirm-dialog'));
        await expect(row('ar', 1)).toHaveCount(0, { timeout: 30000 });
        const refused = await apiFetch(creator.user, `/api/videos/${video.id}/captions/versions/${second!.id}`, { method: 'DELETE', headers: { channelId } });
        expect(refused.status).toBe(409);
        expect((await versions()).list.map((v) => v.id)).not.toContain(first!.id);

        // Not through another video, not for somebody else, not for a viewer
        const translation = before.find((v) => v.language === 'en')!;
        const other = await ownData.createVideo(creator.user, channelId, { title: `Another talk ${ns()} ${Date.now().toString(36)}` });
        expect((await apiFetch(creator.user, `/api/videos/${other.id}/captions/versions/${second!.id}`, { headers: { channelId } })).status).toBe(404);
        const outsider = await ownData.createCreator(browser, `cvo-${locale}`);
        expect((await apiFetch(outsider.user, `/api/videos/${video.id}/captions/versions/${second!.id}`)).status).toBe(403);
        for (const path of [`captions/versions/${translation.id}`, `captions/versions/${translation.id}/download?format=vtt`]) {
          expect((await fetch(`${target().api}/api/videos/${video.id}/${path}`)).status, path).toBe(401);
        }
        expect((await fetch(`${target().api}/api/videos/${video.id}/subtitles/en`)).status, 'an unpublished language').toBe(404);

        // The player offers the one Arabic track
        await gotoSettled(page, `${target().web}/${locale}/video/${video.id}`);
        await page.locator('.video-js .vjs-big-play-button').click();
        await page.waitForFunction(() => (document.querySelector<HTMLVideoElement>('.video-js video')?.currentTime ?? 0) > 0.3, undefined, { timeout: 30000 });
        await page.evaluate(() => document.querySelector<HTMLVideoElement>('.video-js video')!.pause());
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
        await expect(menu.locator('[role="menuitemradio"]').filter({ hasText: ARABIC[locale] })).toHaveCount(1);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${locale}-player-one-track-dark-desktop.png`, animations: 'disabled' });
      } finally {
        await context.close();
      }
    });
  }
});
