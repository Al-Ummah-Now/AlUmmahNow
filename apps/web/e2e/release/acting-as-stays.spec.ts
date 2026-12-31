/**
 * Who a person acts as (their own profile, or one channel) changes only when they change it, or when
 * their access to that channel really ended (owner report 2026-12-31: "selected entity keeps changing
 * on its own"). What the header shows is what a comment is sent as, in every open tab and in Studio.
 *
 * The creator, channels, video and comments are this spec's own, removed by the data scope.
 */
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { test, ns } from './builders';
import { target } from './targets';
import { watchUrl } from './videos';
import { apiFetch, gotoSettled, menuTrigger, openMenuUntil, type WebUser } from './web-session';

// Signs users up through the auth server: traces would hold the password and code
test.use({ trace: 'off' });

const home = () => `${target().web}/en`;

async function answerConsent(context: BrowserContext): Promise<void> {
  await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
}

/** The channel the site's session acts as; null for the own profile. */
function sessionChannel(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const { session } = (await (await fetch('/api/session', { cache: 'no-store' })).json()) as { session: { user: { channel: { id: string } | null } } | null };
    return session ? session.user.channel?.id ?? null : 'signed out';
  });
}

/** The header and the session agree on who the page acts as. */
async function expectActingAs(page: Page, channel: { id: string; name: string } | null): Promise<void> {
  const name = page.getByTestId('nav-trigger-name').first();
  await expect(name).toHaveAttribute('data-identity', channel ? 'channel' : 'personal', { timeout: 30000 });
  if (channel) await expect(name).toContainText(channel.name);
  expect(await sessionChannel(page)).toBe(channel?.id ?? null);
}

/** The page has compared its channel list with the live one, and saved any difference in the session. */
async function openAndSettle(page: Page, url: string): Promise<void> {
  const live = page.waitForResponse((r) => r.url().includes('/api/channels/access') && r.request().method() === 'GET', { timeout: 45000 });
  await gotoSettled(page, url);
  await live;
  await expect(menuTrigger(page)).toBeVisible({ timeout: 30000 });
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/** Chooses who to act as in the account menu, as a person does. */
async function choose(page: Page, channelId: string | null): Promise<void> {
  const option = channelId
    ? page.locator(`[data-testid="nav-channel-option"][data-channel-id="${channelId}"]:visible`)
    : page.locator('[data-testid="nav-channel-option-none"]:visible');
  await expect(async () => {
    if (!(await option.isVisible())) {
      await openMenuUntil(page, page.locator('[data-testid="nav-switch-channel"]:visible').first(), 15000);
      await page.locator('[data-testid="nav-switch-channel"]:visible').first().click({ timeout: 5000 });
    }
    await expect(option).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45000 });
  await option.click();
  await expect.poll(() => sessionChannel(page), { timeout: 30000 }).toBe(channelId);
}

/** Writes a comment on the open watch page; returns the channel the API stored it under. */
async function comment(page: Page, user: WebUser, videoId: string, as: 'member' | 'channel'): Promise<string | null> {
  const text = `Acting as ${ns()} ${Date.now().toString(36)}`;
  const section = page.getByTestId('comments-section');
  await expect(section.getByTestId('comment-identity')).toHaveAttribute('data-as', as, { timeout: 30000 });
  await expect(async () => {
    await section.getByTestId('comment-input').fill(text);
    await expect(section.getByTestId('comment-submit')).toBeEnabled({ timeout: 2000 });
  }).toPass({ timeout: 30000 });
  await section.getByTestId('comment-submit').click();
  await expect(section.getByTestId('comment').filter({ hasText: text }).first()).toBeVisible({ timeout: 30000 });
  const body = (await (await apiFetch(user, `/api/videos/${videoId}/comments?limit=50`)).json()) as { result: { comments: Array<{ text: string; channelId: string | null }> } };
  const stored = body.result.comments.find((c) => c.text === text);
  expect(stored, 'the comment is not stored').toBeTruthy();
  return stored!.channelId;
}

async function names(user: WebUser): Promise<Map<string, string>> {
  const body = (await (await apiFetch(user, '/api/channels/access')).json()) as { data: Array<{ id: string; name: string }> };
  return new Map(body.data.map((c) => [c.id, c.name]));
}

test.describe('who a person acts as stays as they chose', () => {
  test('ACTING-01 the own profile stays when the channel list changes, on every page, and is what a comment is sent as', async ({ browser, ownData }) => {
    test.setTimeout(300000);
    const creator = await ownData.createCreator(browser, 'acting-own', { channels: 2 });
    const video = await ownData.createVideo(creator.user, creator.channelIds[0]);
    const context = await browser.newContext({ storageState: creator.state });
    try {
      await answerConsent(context);
      const page = await context.newPage();
      await openAndSettle(page, home());
      await choose(page, null);
      await expectActingAs(page, null);

      // The list changes behind the page: a channel made on another device
      await ownData.createChannel(creator.user, { name: `Acting new ${ns()} ${Date.now().toString(36)}` });
      await openAndSettle(page, home());
      await expectActingAs(page, null);
      await openAndSettle(page, `${target().web}/en/upload`);
      await expectActingAs(page, null);
      await openAndSettle(page, watchUrl(video.id, 'en'));
      await expectActingAs(page, null);
      expect(await comment(page, creator.user, video.id, 'member'), 'sent as the person').toBeNull();
      await page.reload();
      await expectActingAs(page, null);
    } finally {
      await context.close();
    }
  });

  test('ACTING-02 a switch in one tab is shown and sent in the others, Studio included', async ({ browser, ownData }) => {
    test.setTimeout(300000);
    const creator = await ownData.createCreator(browser, 'acting-tabs', { channels: 2 });
    const [mainId, secondId] = creator.channelIds;
    const named = await names(creator.user);
    const second = { id: secondId, name: named.get(secondId)! };
    const video = await ownData.createVideo(creator.user, mainId);
    const context = await browser.newContext({ storageState: creator.state });
    try {
      await answerConsent(context);
      const watching = await context.newPage();
      await openAndSettle(watching, watchUrl(video.id, 'en'));
      const other = await context.newPage();
      await openAndSettle(other, home());
      await choose(other, secondId);
      await expectActingAs(other, second);

      await expectActingAs(watching, second);
      expect(await comment(watching, creator.user, video.id, 'channel'), 'sent as the channel shown').toBe(secondId);

      // Opening a channel's Studio by its address chooses nothing; its switcher does, everywhere
      await gotoSettled(other, `${target().web}/en/studio/${mainId}/dashboard`);
      await expect(other.getByTestId('studio-channel-header')).toBeVisible({ timeout: 45000 });
      await expectActingAs(watching, second);
      await expect(async () => {
        const item = other.getByRole('menuitem').filter({ hasText: second.name });
        if (!(await item.isVisible())) await other.getByTestId('studio-switcher').click({ timeout: 5000 });
        await expect(item).toBeVisible({ timeout: 3000 });
        await item.click();
        await expect(other).toHaveURL(new RegExp(`/studio/${secondId}/`), { timeout: 20000 });
      }).toPass({ timeout: 60000 });
      await expectActingAs(watching, second);
      expect(await sessionChannel(other)).toBe(secondId);
    } finally {
      await context.close();
    }
  });

  test('ACTING-03 a list that misses the channel changes nothing; losing the channel falls back to the own profile and says so', async ({ browser, ownData }) => {
    test.setTimeout(300000);
    const creator = await ownData.createCreator(browser, 'acting-lost', { channels: 2 });
    const [mainId, secondId] = creator.channelIds;
    const second = { id: secondId, name: (await names(creator.user)).get(secondId)! };
    const context = await browser.newContext({ storageState: creator.state });
    try {
      await answerConsent(context);
      const page = await context.newPage();
      await openAndSettle(page, home());
      await choose(page, secondId);

      // One answer without the channel
      await page.route('**/api/channels/access*', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        const body = (await response.json()) as { data: Array<{ id: string }> };
        await route.fulfill({ response, json: { ...body, data: body.data.filter((c) => c.id !== secondId) } });
      });
      await openAndSettle(page, home());
      await expectActingAs(page, second);
      await expect(page.getByTestId('lost-channel-notice')).toHaveCount(0);
      await page.unroute('**/api/channels/access*');

      const deleted = await apiFetch(creator.user, `/api/channels/${secondId}`, { method: 'DELETE' });
      expect(deleted.status).toBeLessThan(300);
      await openAndSettle(page, home());
      const notice = page.getByTestId('lost-channel-notice');
      await expect(notice).toContainText(second.name, { timeout: 30000 });
      await expectActingAs(page, null);
      await notice.getByTestId('lost-channel-ok').click();
      await expect(notice).toHaveCount(0, { timeout: 30000 });
      await openAndSettle(page, home());
      await expect(page.getByTestId('lost-channel-notice')).toHaveCount(0);
      await expectActingAs(page, null);
      expect(await sessionChannel(page)).not.toBe(mainId);
    } finally {
      await context.close();
    }
  });
});
