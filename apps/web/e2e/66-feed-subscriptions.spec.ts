import { test, expect } from './fixtures';
import { ANONYMOUS_STATE, AUTH_STATE, readAccount } from './test-utils/auth-state';
import { ownPublicVideos } from './test-utils/own-public-video';

/**
 * Subscription feed (/subscriptions) and subscription management (/subscriptions/manage).
 *
 * The multi-channel user subscribes (through the API, as its main channel) to
 * this file's own channel with its own public video (made in beforeAll, deleted
 * afterwards); every test removes the subscription again. Other specs don't use
 * this user's subscriptions.
 */

const API_URL = process.env.API_URL || 'https://videos.api.qa.alummahnow.net';

// One worker runs this file's tests in order, so its own data (beforeAll) is made once
test.describe.configure({ mode: 'default' });

const own = ownPublicVideos(test, 'feed');

function subscriber() {
  const account = readAccount('multi');
  const main = account.channels.find((c) => c.isMain) ?? account.channels[0];
  return {
    headers: { Authorization: `Bearer ${account.accessToken}`, channelId: main.id, 'Content-Type': 'application/json' },
  };
}

/** This file's own channel and its public video */
function ownChannel(): { id: string; videoTitle: string } {
  return { id: own.channelId(), videoTitle: own.videos()[0].title };
}

async function subscribe(channelId: string) {
  const res = await fetch(`${API_URL}/api/channels/${channelId}/subscriptions`, {
    method: 'POST',
    headers: subscriber().headers,
    body: JSON.stringify({ notificationsEnabled: false }),
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
}

async function unsubscribeQuietly(channelId: string) {
  await fetch(`${API_URL}/api/channels/${channelId}/subscriptions`, { method: 'DELETE', headers: subscriber().headers }).catch(() => undefined);
}

async function isSubscribed(channelId: string): Promise<boolean> {
  const res = await fetch(`${API_URL}/api/profile/subscriptions?page=1&pageSize=100`, { headers: subscriber().headers });
  const body = (await res.json()) as { data?: Array<{ id: string }> };
  return (body.data ?? []).some((c) => c.id === channelId);
}

test.describe('Feed and subscriptions - anonymous', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('FEED-001 /feed asks anonymous visitors to sign in', async ({ page }) => {
    await page.goto('/en/subscriptions');
    const prompt = page.getByTestId('sign-in-prompt');
    await expect(prompt.getByRole('heading', { level: 1, name: 'Subscriptions' })).toBeVisible();
    await expect(prompt.getByRole('button', { name: 'Sign In' })).toBeVisible();
  });

  test('SUBS-001 /subscriptions asks anonymous visitors to sign in (en + ar)', async ({ page }) => {
    await page.goto('/en/subscriptions/manage');
    await expect(page.getByTestId('sign-in-prompt').getByRole('heading', { name: 'All subscriptions' })).toBeVisible();
    await expect(page.getByText('Please log in to manage your subscriptions.')).toBeVisible();

    await page.goto('/ar/subscriptions/manage');
    const prompt = page.getByTestId('sign-in-prompt');
    await expect(prompt).toHaveAttribute('dir', 'rtl');
    await expect(prompt.getByRole('heading', { name: 'كل الاشتراكات' })).toBeVisible();
    await expect(prompt.getByRole('button', { name: 'تسجيل الدخول' })).toBeVisible();
  });
});

test.describe('Feed and subscriptions - no subscriptions', () => {
  test.use({ storageState: AUTH_STATE.none });

  test('FEED-002 empty feed explains how to fill it and links home', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/en/subscriptions');
    await expect(page.getByRole('heading', { level: 1, name: 'Subscriptions' })).toBeVisible();
    const empty = page.getByTestId('feed-empty');
    await expect(empty.getByRole('heading', { name: 'You are not subscribed to any channel yet' })).toBeVisible();
    await expect(page.getByTestId('subscription-channels')).toHaveCount(0);
    await expect(page.getByTestId('feed-last-updated')).toBeVisible();
    // Server/client time mismatch used to throw a hydration error (#418)
    expect(errors.filter((e) => /418|hydrat/i.test(e))).toEqual([]);
    await empty.getByRole('button', { name: 'Discover Channels' }).click();
    await expect(page).toHaveURL(/\/en\/?$/);
  });

  test('FEED-003 Arabic empty feed is RTL', async ({ page }) => {
    await page.goto('/ar/subscriptions');
    await expect(page.getByRole('heading', { level: 1, name: /^((تغذية|خلاصة) )?الاشتراكات$/ })).toBeVisible();
    await expect(page.getByTestId('feed-empty').getByRole('heading', { name: 'لم تشترك في أي قناة بعد' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'تحديث' })).toBeVisible();
  });

  test('SUBS-002 empty subscriptions list (en + ar)', async ({ page }) => {
    await page.goto('/en/subscriptions/manage');
    await expect(page.getByRole('heading', { level: 1, name: 'All subscriptions' })).toBeVisible();
    await expect(page.getByTestId('subscriptions-empty')).toContainText('No subscriptions yet');
    await expect(page.getByTestId('subscriptions-empty').getByRole('link', { name: 'Discover Channels' })).toHaveAttribute('href', '/en/channels');
    // Nothing to search, sort or count
    await expect(page.getByTestId('subscriptions-tools')).toHaveCount(0);
    await expect(page.getByTestId('subscriptions-total')).toHaveCount(0);

    await page.goto('/ar/subscriptions/manage');
    await expect(page.getByRole('heading', { level: 1, name: 'كل الاشتراكات' })).toBeVisible();
    await expect(page.getByTestId('subscriptions-empty')).toContainText('لا توجد اشتراكات بعد');
  });
});

test.describe('Feed and subscriptions - with a subscription', () => {
  test.use({ storageState: AUTH_STATE.multi });
  // The tests share the multi user's subscription to one channel
  test.describe.configure({ mode: 'serial' });

  let channel: { id: string; videoTitle: string };
  test.beforeAll(async () => {
    channel = ownChannel();
  });
  test.beforeEach(async () => {
    await subscribe(channel.id);
  });
  test.afterEach(async () => {
    await unsubscribeQuietly(channel.id);
  });
  test.afterAll(async () => {
    await unsubscribeQuietly(channel.id);
    expect(await isSubscribed(channel.id)).toBe(false);
  });

  test('FEED-010 the feed shows videos from the subscribed channel', async ({ page }) => {
    await page.goto('/en/subscriptions');
    const card = page.getByTestId('video-card').filter({ hasText: channel.videoTitle });
    await expect(card.first()).toBeVisible({ timeout: 60000 });
    await expect(card.first()).toHaveAttribute('href', /^\/en\/video\/[\w-]+$/);
    await expect(page.getByText(/^Showing \d+ videos/)).toBeVisible();
  });

  test('FEED-013 the subscribed channels are a row above the videos, and lead to all of them', async ({ page }) => {
    await page.goto('/en/subscriptions');
    const row = page.getByTestId('subscription-channels');
    const tile = row.locator(`[data-testid="subscription-channel"][data-channel-id="${channel.id}"]`);
    await expect(tile).toBeVisible({ timeout: 30000 });
    await expect(row.getByTestId('subscription-channels-count')).toHaveText(/^\d+ channels?$/);
    // By keyboard to the last item, which scrolls into view and opens the page with all of them
    const all = row.getByTestId('subscription-channels-all');
    await all.focus();
    await expect(all).toBeInViewport({ ratio: 1 });
    await all.press('Enter');
    await expect(page).toHaveURL(/\/en\/subscriptions\/manage$/);

    await page.goto('/ar/subscriptions');
    await expect(row.getByRole('heading', { level: 2 })).toHaveText('قنواتك');
    await tile.click();
    await expect(page.getByTestId('channel-header')).toBeVisible({ timeout: 30000 });
  });

  test('FEED-014 a failed list of channels is tried again, with the videos there', async ({ page }) => {
    const menu = /\/api\/profile\/subscriptions\/menu\?/;
    await page.route(menu, (route) => (route.request().method() === 'GET' ? route.fulfill({ status: 503, json: { success: false, error: 'index_unavailable' } }) : route.continue()));
    await page.goto('/en/subscriptions');
    const row = page.getByTestId('subscription-channels');
    await expect(row.getByRole('alert')).toContainText('Your channels could not be loaded.');
    await expect(page.getByTestId('video-card').first()).toBeVisible({ timeout: 60000 });
    await page.unroute(menu);
    await row.getByRole('button', { name: 'Try again' }).click();
    await expect(row.getByTestId('subscription-channel').first()).toBeVisible();
  });

  test('FEED-011 refresh reloads the feed', async ({ page }) => {
    await page.goto('/en/subscriptions');
    await expect(page.getByTestId('video-card').first()).toBeVisible({ timeout: 60000 });
    const refresh = page.getByRole('button', { name: 'Refresh' });
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await expect(page.getByTestId('video-card').first()).toBeVisible();
  });

  test('FEED-012 Arabic feed uses RTL cards', async ({ page }) => {
    await page.goto('/ar/subscriptions');
    const card = page.getByTestId('video-card').first();
    await expect(card).toBeVisible({ timeout: 60000 });
    await expect(card).toHaveAttribute('href', /^\/ar\/video\/[\w-]+$/);
  });

  test('SUBS-010 lists the subscribed channel and unsubscribes from it', async ({ page }) => {
    await page.goto('/en/subscriptions/manage');
    const item = page.locator(`[data-testid="subscription-item"][data-channel-id="${channel.id}"]`);
    await expect(item).toBeVisible();
    await expect(item.getByRole('heading')).not.toBeEmpty();
    const name = (await item.getByRole('heading').innerText()).trim();

    const unsubscribe = item.getByRole('button', { name: `Subscribed. Unsubscribe from ${name}` });
    await expect(unsubscribe).toBeVisible();
    await unsubscribe.click();
    await page.getByTestId('unsubscribe-dialog-confirm').click();
    await expect(item).toHaveCount(0);
    await expect.poll(() => isSubscribed(channel.id)).toBe(false);

    await page.getByTestId('unsubscribe-toast').getByRole('button', { name: 'Undo' }).click();
    await expect(item).toBeVisible();
    await expect.poll(() => isSubscribed(channel.id)).toBe(true);
  });

  test('SUBS-013 cards or rows: remembered, by keyboard, and the whole card opens the channel (en + ar)', async ({ page }) => {
    await page.goto('/en/subscriptions/manage');
    const list = page.getByTestId('subscriptions-list');
    await expect(list).toHaveAttribute('data-view', 'grid');
    const view = page.getByRole('group', { name: 'View' });
    await expect(view.getByRole('button', { name: 'Grid' })).toHaveAttribute('aria-pressed', 'true');
    await view.getByRole('button', { name: 'List' }).focus();
    await page.keyboard.press('Enter');
    await expect(list).toHaveAttribute('data-view', 'list');

    await page.goto('/ar/subscriptions/manage');
    await expect(list).toHaveAttribute('data-view', 'list');
    await page.getByRole('group', { name: 'طريقة العرض' }).getByRole('button', { name: 'شبكة' }).click();
    await expect(list).toHaveAttribute('data-view', 'grid');
    const card = list.locator(`[data-channel-id="${channel.id}"]`);
    // A corner of the card, away from the name and the picture
    await card.click({ position: { x: 8, y: 8 } });
    await expect(page.getByTestId('channel-header')).toBeVisible({ timeout: 30000 });
  });

  test('SUBS-011 Arabic list labels the unsubscribe button', async ({ page }) => {
    await page.goto('/ar/subscriptions/manage');
    const item = page.locator(`[data-testid="subscription-item"][data-channel-id="${channel.id}"]`);
    await expect(item).toBeVisible();
    await expect(item.getByRole('button', { name: /^مشترك\. إلغاء الاشتراك في / })).toBeVisible();
    await expect(page.getByTestId('subscriptions-total')).toHaveText(/قناة|قناتان|قنوات/);
  });

  test('SUBS-012 the unsubscribe button keeps an accessible name on phones', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'Text label is visible on wider screens');
    await page.goto('/en/subscriptions/manage');
    const item = page.locator(`[data-testid="subscription-item"][data-channel-id="${channel.id}"]`);
    await page.getByRole('group', { name: 'View' }).getByRole('button', { name: 'List' }).click();
    const button = item.getByRole('button', { name: /^Subscribed\. Unsubscribe from / });
    await expect(button).toBeVisible();
    await expect(button.getByText('Subscribed', { exact: true })).toBeHidden();
  });
});

test.describe('Old feed address', () => {
  test.use({ storageState: ANONYMOUS_STATE });

  test('FEED-020 /feed redirects to /subscriptions', async ({ page }) => {
    await page.goto('/en/feed');
    await expect(page).toHaveURL(/\/en\/subscriptions$/);
  });
});
