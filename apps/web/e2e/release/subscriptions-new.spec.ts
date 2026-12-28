/**
 * What is new from the channels a member subscribes to (Story 29.15, #375).
 *
 * For each language a new viewer subscribes to this spec's own channel; its creator then publishes a video.
 * The side menu marks the channel, All subscriptions finds it with the "New videos" filter and by its name,
 * and the Subscriptions page has the video and the marked channel in its row. Opening the channel clears the
 * mark, in the menu, in the row and on the page. The users, channel and videos are this spec's own, removed by the data scope afterwards.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './builders';
import { target } from './targets';
import { apiFetch, gotoSettled, type Locale, type WebUser } from './web-session';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

interface Listed { id: string; name: string; nameLocalized?: Record<string, string>; hasNew?: boolean }

async function listed(user: WebUser, channelId: string): Promise<Listed | undefined> {
  const res = await apiFetch(user, '/api/profile/subscriptions?page=1&pageSize=24&sort=activity');
  const body = (await res.json().catch(() => ({}))) as { data?: Listed[] };
  return body.data?.find((c) => c.id === channelId);
}

async function menuChannel(page: Page, channelId: string) {
  await page.getByTestId('nav-drawer-toggle').click();
  const channel = page.locator(`[data-testid="nav-subscription"][data-channel-id="${channelId}"]`);
  await expect(channel).toBeVisible({ timeout: 30000 });
  return channel;
}

for (const locale of ['en', 'ar'] as Locale[]) {
  test(`a subscribed channel's new video is marked until the channel is visited (${locale})`, async ({ browser, page, context, ownData }) => {
    test.setTimeout(300000);
    const creator = await ownData.createCreator(browser, `subnew-creator-${locale}`);
    const channelId = creator.channelIds[0];

    await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
    await page.setViewportSize({ width: 1280, height: 900 });
    const viewer = await ownData.createUser(page, `subnew-viewer-${locale}`, locale);
    const subscribed = await apiFetch(viewer, `/api/channels/${channelId}/subscriptions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notificationsEnabled: false }) });
    expect(subscribed.ok, `POST subscriptions answered ${subscribed.status}`).toBe(true);
    expect((await listed(viewer, channelId))?.hasNew, 'nothing is new right after subscribing').toBe(false);

    const video = await ownData.createVideo(creator.user, channelId);
    await expect.poll(async () => (await listed(viewer, channelId))?.hasNew, { timeout: 90000, intervals: [3000] }).toBe(true);
    const channel = (await listed(viewer, channelId))!;
    const name = channel.nameLocalized?.[locale]?.trim() || channel.name;

    await gotoSettled(page, `${target().web}/${locale}/subscriptions/manage`);
    const item = page.locator(`[data-testid="subscription-item"][data-channel-id="${channelId}"]`);
    await page.getByTestId('subscriptions-filter-new').click();
    await expect(item.getByTestId('subscription-new')).toBeVisible({ timeout: 30000 });
    await page.getByTestId('subscriptions-search').fill(name);
    await expect(item).toBeVisible({ timeout: 30000 });

    await gotoSettled(page, `${target().web}/${locale}/subscriptions`);
    await expect(page.getByTestId('video-card').filter({ hasText: video.title }).first()).toBeVisible({ timeout: 60000 });
    const tile = page.locator(`[data-testid="subscription-channel"][data-channel-id="${channelId}"]`);
    await expect(tile.locator('.sub-dot')).toBeVisible({ timeout: 30000 });
    const marked = await menuChannel(page, channelId);
    await expect(marked.locator('.sub-dot')).toBeVisible();

    // Opening the channel is the visit
    await marked.click();
    await expect(page.getByTestId('channel-header')).toBeVisible({ timeout: 30000 });
    await expect.poll(async () => (await listed(viewer, channelId))?.hasNew, { timeout: 30000 }).toBe(false);
    await expect((await menuChannel(page, channelId)).locator('.sub-dot')).toHaveCount(0);
    await gotoSettled(page, `${target().web}/${locale}/subscriptions`);
    await expect(tile).toBeVisible({ timeout: 30000 });
    await expect(tile.locator('.sub-dot')).toHaveCount(0);
  });
}
