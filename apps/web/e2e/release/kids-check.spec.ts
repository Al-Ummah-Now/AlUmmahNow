/**
 * Videos for kids are checked before the kids category shows them (owner 2026-12-23), on the local stack:
 * - a creator's public videos in the kids category stay out of it until they are found suitable, and stay on their
 *   channel and watch page meanwhile;
 * - one the check clears (it has captions our own speech-to-text wrote) appears; one it refuses does not, and Studio says why (en + ar) and lets the creator ask for
 *   another look; one it cannot be sure about (no captions) waits for a person;
 * - a person confirms that one in the admin's Kids check, and it appears; an edit takes it out again;
 * - the creator's own token cannot reach the staff's decision.
 * The model is not called: the processor answers "[e2e-kids:<name>]" in a title from its test hook. Its own channel and
 * videos, deleted afterwards; the kids category itself is only read.
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import { expect, type Page } from '@playwright/test';
import { workerAdminPage } from './admin-session';
import { ns, onLocalStack, test } from './builders';
import { CONTROL } from './media-providers';
import { target } from './targets';
import { apiFetch, type WebUser } from './web-session';

const KIDS = 'islamic_kids';
const THUMBNAIL = readFileSync(path.join(__dirname, '..', 'test-fixtures', 'e2e-thumbnail.jpg'));
const CAPTIONS = 'WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nLet us count the stars.\n\n00:00:50.000 --> 00:00:58.000\nOne, two, three. Good night.\n';
// Queue batching, the job, then the lists' short edge cache
const LANDS = { timeout: 120_000, intervals: [1_000, 2_000, 5_000] };

test.use({ trace: 'off', video: 'off' });

test.describe('Kids category check', () => {
  test.skip(!onLocalStack(), 'Uses the loopback stack: its answers come from the test hook');

  test('hidden from the kids category until found suitable; Studio says why; a person decides', async ({ browser, ownData }) => {
    test.setTimeout(420_000);
    const creator = await ownData.createCreator(browser, `kids-${ns()}`);
    const channel = creator.channelIds[0]!;
    const stamp = Date.now().toString(36);
    const send = async (path: string, form: FormData) => {
      const res = await apiFetch(creator.user, path, { method: 'POST', headers: { channelId: channel }, body: form });
      expect(res.status, `${path}: ${await res.text()}`).toBeLessThan(300);
    };
    // `readable`: its own thumbnail (the check reads pictures from the platform's hosts only) and captions to the clip's end,
    // recorded as speech-to-text's: the stack has none, and a channel's own captions always wait for a person
    const make = async (name: string, hook: string, readable: boolean) => {
      const video = await ownData.createVideo(creator.user, channel, { clip: 'landscape90', title: `${name} ${ns()} ${stamp} [e2e-kids:${hook}]` });
      if (readable) {
        const picture = new FormData();
        picture.append('file', new Blob([THUMBNAIL], { type: 'image/jpeg' }), 'thumbnail.jpg');
        await send(`/api/videos/${video.id}/thumbnail`, picture);
        const track = new FormData();
        track.append('file', new Blob([CAPTIONS], { type: 'text/vtt' }), 'en.vtt');
        track.append('language', 'en');
        track.append('label', 'English');
        track.append('isDefault', 'true');
        await send(`/api/videos/${video.id}/subtitles`, track);
        const record = `${CONTROL}/__stack/r2/videos/${encodeURIComponent(video.id)}`;
        const stored = (await (await fetch(record)).json()) as { subtitles: object[] };
        expect(stored.subtitles).toHaveLength(1);
        expect((await fetch(record, { method: 'PUT', body: JSON.stringify({ ...stored, subtitles: stored.subtitles.map((t) => ({ ...t, origin: 'machine' })) }) })).ok).toBe(true);
      }
      return video;
    };
    const clear = await make('Counting stars', 'clear', true);
    const refused = await make('The night battle', 'not_suitable', false);
    const unsure = await make('A quiet garden', 'clear', false);
    const edit = async (user: WebUser, id: string, body: Record<string, unknown>) => {
      const res = await apiFetch(user, `/api/videos/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', channelId: channel }, body: JSON.stringify(body) });
      expect(res.status, await res.text()).toBe(200);
    };
    for (const v of [clear, refused, unsure]) await edit(creator.user, v.id, { category: KIDS });

    const check = async (id: string) =>
      ((await (await apiFetch(creator.user, `/api/videos/${id}/kids-check`, { headers: { channelId: channel } })).json()) as { result?: { state: string } }).result?.state;
    await expect.poll(() => check(clear.id), LANDS).toBe('shown');
    await expect.poll(() => check(refused.id), LANDS).toBe('not_shown');

    const visitor = await browser.newContext();
    const staff = await (await workerAdminPage()).context().newPage();
    const studio = await browser.newContext({ storageState: creator.state });
    try {
      const page = await visitor.newPage();
      const card = (p: Page, id: string) => p.locator(`a[href*="/video/${id}"]`).first();
      const kidsPages = ['/en/search?type=video&category=', '/ar/search?type=video&category=', '/en?category='].map((path) => `${target().web}${path}${KIDS}`);

      // The cleared one is in every kids place, the other two in none
      for (const url of kidsPages) {
        await expect(async () => {
          await page.goto(url);
          await expect(card(page, clear.id)).toBeVisible({ timeout: 5_000 });
        }).toPass(LANDS);
        await expect(card(page, refused.id)).toHaveCount(0);
        await expect(card(page, unsure.id)).toHaveCount(0);
      }
      // Everywhere else they stay
      await page.goto(`${target().web}/en/channels/${channel}`);
      await expect(card(page, refused.id)).toBeVisible();
      expect((await fetch(`${target().api}/api/videos/${refused.id}`)).status).toBe(200);

      // Studio: why, and one way to ask
      const editor = await studio.newPage();
      await editor.goto(`${target().web}/en/studio/${channel}/content/videos/${refused.id}/edit`);
      const notice = editor.getByTestId('video-edit-kids-check');
      await expect(notice).toHaveAttribute('data-state', 'not_shown');
      await expect(notice).toContainText('Not shown in the kids category');
      await expect(notice.getByTestId('video-edit-kids-reason').first()).toBeVisible();
      await notice.getByTestId('video-edit-kids-ask').click();
      await expect(notice.getByTestId('video-edit-kids-asked')).toBeVisible();
      await expect(notice.getByTestId('video-edit-kids-ask')).toHaveCount(0);
      await editor.goto(`${target().web}/ar/studio/${channel}/content/videos/${unsure.id}/edit`);
      await expect(notice).toHaveAttribute('data-state', 'checking');
      await expect(notice).toContainText('يُفحص الآن لتصنيف الأطفال');

      // A creator is no reviewer
      const own = await fetch(`${target().adminApi}/api/review/kids/${unsure.id}/decision`, {
        method: 'POST', headers: { Authorization: `Bearer ${creator.user.accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ suitable: true, contentKey: 'x' }),
      });
      expect([401, 403]).toContain(own.status);

      // A person: both wait for one, the asked one says so
      await staff.goto(`${target().adminWeb}/moderation/review/kids?category=${KIDS}&limit=100`);
      const row = (id: string) => staff.locator(`[data-testid="kids-row"][data-video-id="${id}"]`);
      await expect(row(refused.id).getByTestId('kids-row-asked')).toBeVisible();
      await expect(row(unsure.id)).toHaveAttribute('data-state', 'needs_person');
      await expect(row(clear.id)).toHaveCount(0);
      await row(unsure.id).getByTestId('kids-row-open').click();
      await expect(staff.getByTestId('kids-reasons').locator('[data-code="no_transcript"]')).toBeVisible();
      await staff.getByTestId('kids-suitable').click();
      await expect.poll(() => check(unsure.id), LANDS).toBe('shown');
      await expect(async () => {
        await page.goto(kidsPages[0]!);
        await expect(card(page, unsure.id)).toBeVisible({ timeout: 5_000 });
      }).toPass(LANDS);

      // An edit is new content: out at once, and a person decides again (still no captions)
      await edit(creator.user, unsure.id, { title: `Changed ${ns()} ${stamp} [e2e-kids:clear]` });
      await expect.poll(() => check(unsure.id), LANDS).toBe('checking');
      await expect(async () => {
        await page.goto(kidsPages[0]!);
        await expect(card(page, clear.id)).toBeVisible({ timeout: 5_000 });
        await expect(card(page, unsure.id)).toHaveCount(0);
      }).toPass(LANDS);
    } finally {
      await studio.close();
      await staff.close();
      await visitor.close();
    }
  });
});
