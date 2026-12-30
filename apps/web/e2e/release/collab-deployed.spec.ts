/**
 * Release regression: a collaboration on the deployed site (docs/features/collaborations.md): invited and declined,
 * invited again and accepted, then removed. What the local stack can't show: the credit reaching the deployed API's
 * caches and lists, and the notices sent after the answer. The whole journey in three browsers is collaborations.spec.ts.
 *
 * It uses one of the run's shared clips (run-videos.ts), so it uploads nothing. The invited channel is its own and is
 * deleted afterwards; the clip has no collaborator left when it ends.
 */
import { expect, type Page } from '@playwright/test';
import { test, type Creator } from './builders';
import { fetchRetry } from './net';
import { runOwner, runVideo, runVideos, sharedRunVideosOn } from './run-videos';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale } from './web-session';
import { watchUrl } from './videos';

// Signs a user up through the auth server: traces would hold the password and code
test.use({ trace: 'off', video: 'off' });

interface Credited {
  id: string;
  title: string;
  channelId: string;
  channelName?: string;
  collaborators?: Array<{ id: string; name: string }>;
}
type Caller = { accessToken: string };

const NOTICE = {
  invited: { en: 'Invitation to collaborate', ar: 'دعوة إلى التعاون' },
  removed: { en: 'Collaboration ended', ar: 'انتهى التعاون' },
} as const;
/** Lists and pages may be up to a minute old */
const SOON = { timeout: 120_000, intervals: [1000, 3000, 5000] };

const read = async <T>(path: string): Promise<T> => (await (await fetchRetry(`${target().api}${path}`, { cache: 'no-store' })).json()) as T;
const videoAnswer = (id: string) => read<Credited>(`/api/videos/${id}`);
const names = async (id: string) => ((await videoAnswer(id)).collaborators ?? []).map((c) => c.name);
async function onChannel(channelId: string, videoId: string): Promise<Credited | undefined> {
  const found = (value: unknown): Credited | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    if ((value as Credited).id === videoId && 'title' in value) return value as Credited;
    for (const child of Object.values(value)) {
      const hit = found(child);
      if (hit) return hit;
    }
    return undefined;
  };
  return found(await read(`/api/channels/${channelId}/videos?limit=50`));
}
const put = (body: unknown, channelId: string): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json', channelId }, body: JSON.stringify(body) });

/** The owner saves the video's collaborators: exactly these channels. */
async function saveCollaborators(owner: Caller, ownerChannel: string, videoId: string, channelIds: string[]): Promise<void> {
  const path = `/api/videos/${videoId}/collaborators`;
  const list = (await (await apiFetch(owner, path, { headers: { channelId: ownerChannel } })).json()) as { data: { revision: string } };
  const saved = await apiFetch(owner, path, put({ revision: list.data.revision, collaborators: channelIds.map((channelId) => ({ channelId })) }, ownerChannel));
  const text = await saved.text();
  expect(saved.status, text).toBe(200);
  expect((JSON.parse(text) as { data: { refused: unknown[] } }).data.refused).toEqual([]);
}

async function expectNotice(user: Caller, type: string, about: string): Promise<void> {
  await expect
    .poll(async () => {
      const body = (await (await apiFetch(user, '/api/notifications?limit=50')).json().catch(() => ({}))) as { result?: { items?: unknown[] } };
      return (body.result?.items ?? []).map((item) => JSON.stringify(item)).filter((item) => item.includes(type) && item.includes(about)).length;
    }, { ...SOON, message: `one ${type} notice` })
    .toBe(1);
}

async function expectNoticeShown(page: Page, locale: Locale, title: string, about: string): Promise<void> {
  await expect(async () => {
    await gotoSettled(page, `${target().web}/${locale}/notifications`);
    await expect(page.getByTestId('notification-item').filter({ hasText: title }).filter({ hasText: about }).first()).toBeVisible({ timeout: 5000 });
  }).toPass(SOON);
}

test('a collaboration on the deployed site: decline, accept, both channels, the limits, remove, notices (en and ar)', async ({ browser, ownData }, testInfo) => {
  // Waits for the shared clip's encode, as the other specs of the encode part do
  test.setTimeout(20 * 60_000);
  let ownerChannel: string;
  let owner: () => Promise<Caller>;
  let video: { id: string; title: string };
  // --repeat-each runs the repeats side by side: only the first has the shared clip, the others their own
  if (sharedRunVideosOn() && testInfo.repeatEachIndex === 0) {
    video = await runVideo('landscape40');
    ownerChannel = runVideos()!.channelId;
    owner = async () => (await runOwner())!;
  } else {
    const creator = await ownData.createCreator(browser, 'collab-owner');
    ownerChannel = creator.channelIds[0]!;
    owner = async () => creator.user;
    video = await ownData.createVideo(creator.user, ownerChannel, { clip: 'landscape40' });
  }
  const guest: Creator = await ownData.createCreator(browser, 'collab-guest');
  const guestChannel = guest.channelIds[0]!;
  const nameOf = async (id: string) => (await read<{ name: string }>(`/api/channels/${id}`)).name;
  const [ownerName, guestName] = [await nameOf(ownerChannel), await nameOf(guestChannel)];

  const context = await browser.newContext({ storageState: guest.state, viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
  const page = await context.newPage();
  const invitation = page.getByTestId('collaboration').filter({ hasText: video.title });
  const openInvitation = async (locale: Locale) => {
    await gotoSettled(page, `${target().web}/${locale}/studio/${guestChannel}/content/collaborations`);
    await expect(invitation).toContainText(ownerName);
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
  };
  try {
    await test.step('invited, and declined in English', async () => {
      await saveCollaborators(await owner(), ownerChannel, video.id, [guestChannel]);
      await expectNotice(guest.user, 'collaborationInvited', video.title);
      expect(await names(video.id), 'a waiting invitation is not public').toEqual([]);
      for (const locale of ['en', 'ar'] as const) await expectNoticeShown(page, locale, NOTICE.invited[locale], video.title);
      await openInvitation('en');
      await invitation.getByTestId('collab-decline').click();
      await page.getByTestId('collab-decline-confirm').click();
      await expect(invitation).toHaveCount(0);
      await expectNotice(await owner(), 'collaborationDeclined', guestName);
      expect(await names(video.id)).toEqual([]);
    });

    await test.step('invited again, and accepted in Arabic', async () => {
      await saveCollaborators(await owner(), ownerChannel, video.id, [guestChannel]);
      await openInvitation('ar');
      await invitation.getByTestId('collab-accept').click();
      await expect(invitation).toHaveCount(0);
      await expectNotice(await owner(), 'collaborationAccepted', guestName);
    });

    await test.step('on both channels, under both names', async () => {
      await expect.poll(() => names(video.id), SOON).toEqual([guestName]);
      for (const id of [ownerChannel, guestChannel]) {
        await expect.poll(async () => (await onChannel(id, video.id))?.collaborators?.map((c) => c.name), { ...SOON, message: `on the channel ${id}` }).toEqual([guestName]);
      }
      for (const locale of ['en', 'ar'] as const) {
        await expect(async () => {
          await gotoSettled(page, watchUrl(video.id, locale));
          await expect(page.getByTestId('watch-credit')).toContainText(ownerName, { timeout: 5000 });
          await expect(page.getByTestId('watch-credit')).toContainText(guestName, { timeout: 5000 });
        }).toPass(SOON);
        await expect(async () => {
          await gotoSettled(page, `${target().web}/${locale}/channels/${guestChannel}?tab=videos`);
          await expect(page.locator(`[data-testid="video-card"][data-video-id="${video.id}"]:visible`).getByTestId('channel-names')).toContainText(guestName, { timeout: 5000 });
        }).toPass(SOON);
      }
    });

    await test.step('an app that does not know the field reads the owner channel alone', async () => {
      for (const answer of [await videoAnswer(video.id), (await onChannel(guestChannel, video.id))!]) {
        const { collaborators, ...known } = answer;
        expect(collaborators).toHaveLength(1);
        expect(known.channelId).toBe(ownerChannel);
        expect(known.channelName).toBe(ownerName);
        expect(JSON.stringify(known)).not.toContain(guestName);
        expect(JSON.stringify(known)).not.toContain(guestChannel);
      }
    });

    await test.step('the collaborator can change nothing on the video', async () => {
      const path = `/api/videos/${video.id}`;
      for (const channelId of [guestChannel, ownerChannel]) {
        expect([403, 404], 'edit').toContain((await apiFetch(guest.user, path, put({ title: 'Changed by a collaborator' }, channelId))).status);
        expect([403, 404], 'collaborators').toContain((await apiFetch(guest.user, `${path}/collaborators`, put({ revision: 'x', collaborators: [] }, channelId))).status);
        expect([403, 404], 'delete').toContain((await apiFetch(guest.user, path, { method: 'DELETE', headers: { channelId } })).status);
      }
      expect((await videoAnswer(video.id)).title).toBe(video.title);
    });

    await test.step('removed: gone from the video and the channel, and told', async () => {
      await saveCollaborators(await owner(), ownerChannel, video.id, []);
      await expect.poll(async () => 'collaborators' in (await videoAnswer(video.id)), SOON).toBe(false);
      await expect.poll(async () => !!(await onChannel(guestChannel, video.id)), SOON).toBe(false);
      expect(await onChannel(ownerChannel, video.id), 'still on its own channel').toBeTruthy();
      await expectNotice(guest.user, 'collaborationRemoved', video.title);
      for (const locale of ['en', 'ar'] as const) await expectNoticeShown(page, locale, NOTICE.removed[locale], video.title);
    });
  } finally {
    await context.close();
    // The clip is the run's: nobody stays on it, also when a step above failed
    await saveCollaborators(await owner(), ownerChannel, video.id, []).catch((error: Error) => console.warn(`[collab-deployed] collaborators not cleared: ${error.message.slice(0, 200)}`));
  }
});
