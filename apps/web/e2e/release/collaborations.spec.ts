/**
 * Release regression: a collaboration from the invitation to its end (docs/features/collaborations.md), en and ar,
 * in Chrome, Firefox and WebKit.
 *
 * Two creators and a viewer who follows both. The first creator uploads a private video, finds the other channel
 * in the Collaborators field of the video's edit page and saves; the other accepts in Studio › Content ›
 * Collaborations. The video goes public: the watch page and its card name both channels, both channel pages show
 * it, the viewer's feed holds it once and one notice came. The other channel then leaves: its name is off the
 * watch page and the video is off its page, and stays on its own channel's page and in the feed.
 *
 * Everything is this spec's own, removed by the data scope afterwards.
 */
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { ns, test, type Creator } from './builders';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale, type WebUser } from './web-session';
import { watchUrl } from './videos';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off', video: 'off' });

const SAVED: Record<Locale, RegExp> = { en: /no longer on/, ar: /لم تعد قناتك على/ };
const NAMED: Record<Locale, RegExp> = { en: /is now named on/, ar: /ظهر اسم قناتك على/ };

async function pageOf(browser: Browser, creator: Creator): Promise<Page> {
  const context = await browser.newContext({ storageState: creator.state, viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
  return context.newPage();
}

const card = (page: Page, videoId: string): Locator => page.locator(`[data-testid="video-card"][data-video-id="${videoId}"]:visible`);

/** Opened again until the server has it: list caches live for up to a minute (rule 9) */
async function until(page: Page, url: string, check: () => Promise<void>): Promise<void> {
  await expect(async () => {
    await gotoSettled(page, url);
    await check();
  }).toPass({ timeout: 120_000, intervals: [1000, 3000, 5000] });
}

async function newVideoNotices(viewer: WebUser, videoId: string): Promise<number> {
  const body = (await (await apiFetch(viewer, '/api/notifications?limit=50')).json().catch(() => ({}))) as { result?: { items?: unknown[] } };
  return (body.result?.items ?? []).filter((item) => JSON.stringify(item).includes(videoId)).length;
}

async function feedCount(viewer: WebUser, videoId: string): Promise<number> {
  const body = (await (await apiFetch(viewer, '/api/profile/subscriptions/feed?limit=50')).json().catch(() => ({}))) as { data?: Array<{ id: string }> };
  return (body.data ?? []).filter((video) => video.id === videoId).length;
}

test.describe('Release: channel collaborations', () => {
  for (const locale of ['en', 'ar'] as const) {
    test(`invite, accept, watch, both channel pages, one feed entry, one notice, leave (${locale})`, async ({ browser, ownData }) => {
      test.setTimeout(480_000);
      const [owner, guest, viewer] = [
        await ownData.createCreator(browser, `collab-a-${locale}`),
        await ownData.createCreator(browser, `collab-b-${locale}`),
        await ownData.createCreator(browser, `collab-v-${locale}`),
      ];
      const [ownerChannel, guestChannel] = [owner.channelIds[0]!, guest.channelIds[0]!];
      const nameOf = async (id: string) => ((await (await fetch(`${target().api}/api/channels/${id}`)).json()) as { name: string }).name;
      const [ownerName, guestName] = [await nameOf(ownerChannel), await nameOf(guestChannel)];
      for (const id of [ownerChannel, guestChannel]) expect((await apiFetch(viewer.user, `/api/channels/${id}/subscriptions`, { method: 'POST' })).status, 'the viewer follows both').toBeLessThan(300);
      const video = await ownData.createVideo(owner.user, ownerChannel, { title: `Together ${ns()} ${Date.now().toString(36)}`, isPublic: false, waitReady: false });

      const ownerPage = await pageOf(browser, owner);
      const guestPage = await pageOf(browser, guest);
      const viewerPage = await pageOf(browser, viewer);
      const studio = (channelId: string, path: string) => `${target().web}/${locale}/studio/${channelId}/content/${path}`;
      const channelVideos = (id: string) => `${target().web}/${locale}/channels/${id}?tab=videos`;
      try {
        // Invite: the search finds the channel, Save sends the invitation
        await gotoSettled(ownerPage, studio(ownerChannel, `videos/${video.id}/edit`));
        const field = ownerPage.getByTestId('collaborators-field');
        const search = field.getByRole('combobox');
        const option = ownerPage.getByRole('option').filter({ hasText: guestName });
        await expect(async () => {
          // The channel index catches up with a new channel in a moment
          await search.fill('');
          await search.fill(guestName);
          await expect(option).toBeVisible({ timeout: 5000 });
        }).toPass({ timeout: 90_000 });
        await option.click();
        const row = field.getByTestId('collab-row');
        await expect(row).toHaveAttribute('data-state', 'new');
        await ownerPage.getByTestId('video-edit-save').locator('visible=true').first().click();
        await expectInvited(ownerPage, studio(ownerChannel, `videos/${video.id}/edit`), row);

        // Accept, in Studio's Collaborations tab
        await gotoSettled(guestPage, studio(guestChannel, 'collaborations'));
        const invitation = guestPage.getByTestId('collaboration').filter({ hasText: video.title });
        await expect(invitation).toContainText(ownerName);
        await invitation.getByTestId('collab-accept').click();
        await expect(guestPage.getByRole('status').filter({ hasText: NAMED[locale] })).toBeVisible({ timeout: 30_000 });
        await expect(invitation).toHaveCount(0);

        // Nobody sees a private video; then it goes public
        expect((await fetch(`${target().api}/api/videos/${video.id}`)).status).not.toBe(200);
        const published = await apiFetch(owner.user, `/api/videos/${video.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', channelId: ownerChannel }, body: JSON.stringify({ isPublic: true }) });
        expect(published.status, await published.text()).toBe(200);
        // Ready is what an anonymous visitor sees, so it can be asked only now
        await ownData.waitReady(video.id, video.title);

        // The watch page names both, and the sheet offers each
        const credit = viewerPage.getByTestId('watch-credit');
        await until(viewerPage, watchUrl(video.id, locale), async () => {
          await expect(credit).toContainText(ownerName, { timeout: 5000 });
          await expect(credit).toContainText(guestName, { timeout: 5000 });
        });
        await credit.click();
        await expect(viewerPage.getByTestId('collab-sheet').getByTestId('collab-channel')).toHaveCount(2);
        await expect(viewerPage.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');

        // Both channel pages show it, under both names
        for (const id of [ownerChannel, guestChannel]) {
          await until(viewerPage, channelVideos(id), async () => {
            await expect(card(viewerPage, video.id)).toHaveCount(1, { timeout: 5000 });
            await expect(card(viewerPage, video.id).getByTestId('channel-names')).toContainText(guestName, { timeout: 5000 });
          });
        }

        // Following both channels: once in the feed, and one notice
        await expect.poll(() => feedCount(viewer.user, video.id), { timeout: 60_000 }).toBe(1);
        await until(viewerPage, `${target().web}/${locale}/subscriptions`, () => expect(card(viewerPage, video.id)).toHaveCount(1, { timeout: 5000 }));
        await expect.poll(() => newVideoNotices(viewer.user, video.id), { timeout: 120_000, intervals: [2000] }).toBe(1);

        // Leave, from Joined videos, after the dialog
        await gotoSettled(guestPage, studio(guestChannel, 'collaborations?view=joined'));
        await invitation.getByTestId('collab-leave').click();
        await guestPage.getByTestId('collab-leave-dialog-confirm').click();
        await expect(guestPage.getByRole('status').filter({ hasText: SAVED[locale] })).toBeVisible({ timeout: 30_000 });

        // Gone wherever it was; the video stays with its own channel
        await until(viewerPage, watchUrl(video.id, locale), async () => {
          await expect(viewerPage.getByTestId('watch-channel')).toContainText(ownerName, { timeout: 5000 });
          await expect(viewerPage.getByTestId('watch-channel')).not.toContainText(guestName, { timeout: 5000 });
        });
        await expect(credit).toHaveCount(0);
        await until(viewerPage, channelVideos(guestChannel), () => expect(card(viewerPage, video.id)).toHaveCount(0, { timeout: 5000 }));
        await until(viewerPage, channelVideos(ownerChannel), () => expect(card(viewerPage, video.id)).toHaveCount(1, { timeout: 5000 }));
        expect(await feedCount(viewer.user, video.id), 'still once in the feed').toBe(1);
        // The second fan-out, had there been one, is long over
        expect(await newVideoNotices(viewer.user, video.id), 'still one notice').toBe(1);
      } finally {
        for (const page of [ownerPage, guestPage, viewerPage]) await page.context().close();
      }
    });
  }
});

/** Saved, and read back from the server: the invitation waits for its answer. */
async function expectInvited(page: Page, url: string, row: Locator): Promise<void> {
  await expect(page.getByTestId('video-edit-success')).toBeVisible({ timeout: 30_000 });
  await gotoSettled(page, url);
  await expect(row).toHaveAttribute('data-state', 'waiting', { timeout: 30_000 });
}
