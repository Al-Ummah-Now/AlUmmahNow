/**
 * A channel's live streams on its page: they never showed there (the page listed videos marked live, and
 * going live marks none). A stream goes on air the way an encoder puts it there (live-push.ts) while a
 * visitor has the channel page open: the live-now card and the Live tab come without a reload, and go
 * when the stream ends. Own data: a run account with its channel and streams, removed afterwards.
 */
import { expect, type Browser, type Page } from '@playwright/test';
import { ns, test } from './builders';
import { clearStream, createLiveStream, endStream, goOnAir } from './live-push';
import { settleSession } from './studio';
import { target } from './targets';
import { apiFetch, expectHydrated, menuTrigger, openMenuUntil, type WebUser } from './web-session';

test.use({ trace: 'off', video: 'off' });

/** One poll of the open page (30 s) and the reads after it */
const SHOWN_WITHIN = 45_000;

const consent = () => ({ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' as const });

async function visitor(browser: Browser, options: Parameters<Browser['newContext']>[0] = {}): Promise<Page> {
  const context = await browser.newContext(options);
  await context.addCookies([consent()]);
  return context.newPage();
}

const list = async (channelId: string, user?: WebUser) => {
  const url = `/api/channels/${channelId}/live`;
  const res = user ? await apiFetch(user, url) : await fetch(`${target().api}${url}`);
  expect(res.status, 'GET live list').toBe(200);
  return ((await res.json()) as { data: { id: string; liveStream: { status: string } }[] }).data;
};

test.describe('Release: live streams on the channel page', () => {
  test.setTimeout(240_000);

  test('a visitor sees a stream start and end on the open channel page', async ({ page, browser, ownData }) => {
    const owner = await ownData.createUser(page, 'rel-channel-live');
    // Two on air at once, the private one and the public one
    await ownData.grantCreator(owner, 'unlimited');
    const channelId = await ownData.createChannel(owner);
    const streams: string[] = [];
    const create = async (input: Parameters<typeof createLiveStream>[2]) => {
      const id = await createLiveStream(owner, channelId, input);
      streams.push(id);
      return id;
    };
    const watcher = await visitor(browser);
    try {
      // Neither is anything for a visitor: one is private, one never got a time
      const hidden = await create({ title: `Private ${ns()}`, isPrivate: true });
      const stream = await create({ title: `On air ${ns()}` });
      expect(await list(channelId)).toEqual([]);

      await watcher.goto(`${target().web}/en/channels/${channelId}`);
      const tab = watcher.getByTestId('tab-live');
      const card = watcher.getByTestId('channel-live-now');
      await expect(watcher.getByTestId('tab-home')).toBeVisible();
      await expect(tab).toHaveCount(0);
      await expect(card).toHaveCount(0);

      // On air, the private one too: the open page shows the public one, no reload
      await goOnAir(owner, hidden);
      await goOnAir(owner, stream);
      const started = Date.now();
      await expect(card).toContainText(`On air ${ns()}`, { timeout: SHOWN_WITHIN });
      await expect(tab).toBeVisible();
      test.info().annotations.push({ type: 'shown-after-ms', description: String(Date.now() - started) });
      await expect(card).not.toContainText('Private');

      // A page opened now has it in its HTML
      expect(await (await fetch(`${target().web}/en/channels/${channelId}`)).text()).toContain('data-testid="channel-live-now"');

      // The tab lists the same, in Arabic too, and its card opens the stream
      await watcher.goto(`${target().web}/ar/channels/${channelId}?tab=live`);
      const cards = watcher.getByTestId('channel-live-grid').getByRole('button');
      await expect(cards).toHaveCount(1);
      await cards.first().click();
      await watcher.waitForURL(new RegExp(`/ar/live/${stream}$`));
      // Its team has the private one as well
      expect((await list(channelId, owner)).map((s) => s.id).sort()).toEqual([hidden, stream].sort());

      // Ended: gone from the open page
      await watcher.goto(`${target().web}/en/channels/${channelId}`);
      await expect(card).toBeVisible();
      await endStream(owner, stream);
      const ended = Date.now();
      await expect(card).toHaveCount(0, { timeout: SHOWN_WITHIN });
      test.info().annotations.push({ type: 'gone-after-ms', description: String(Date.now() - ended) });
      // The tab stays only for its recording: it is there when, and only when, the list has something
      const left = await list(channelId);
      expect(left.every((s) => s.id === stream && s.liveStream.status === 'ended')).toBe(true);
      await watcher.reload();
      await expect(watcher.getByTestId('tab-home')).toBeVisible();
      await expect(tab).toHaveCount(left.length ? 1 : 0);

      // Upcoming ones, soonest first
      const later = await create({ title: `Later ${ns()}`, scheduledStartTime: new Date(Date.now() + 3 * 86_400_000).toISOString() });
      const sooner = await create({ title: `Sooner ${ns()}`, scheduledStartTime: new Date(Date.now() + 86_400_000).toISOString() });
      expect((await list(channelId)).slice(0, 2).map((s) => s.id)).toEqual([sooner, later]);
      await watcher.goto(`${target().web}/en/channels/${channelId}?tab=live`);
      await expect(cards.first()).toContainText('Sooner');
    } finally {
      for (const id of streams) await clearStream(owner, id);
      await watcher.context().close();
    }
  });

  test('a private stream shows to those who run the channel, and to nobody else until it is opened', async ({ page, browser, ownData }) => {
    test.setTimeout(420_000);
    const pages: Page[] = [];
    const signedIn = async (prefix: string) => {
      const p = await visitor(browser);
      pages.push(p);
      return { page: p, user: await ownData.createUser(p, prefix) };
    };
    const owner = await ownData.createUser(page, 'rel-private-live');
    await page.context().addCookies([consent()]);
    await ownData.grantCreator(owner, 'unlimited');
    const channelId = await ownData.createChannel(owner);
    const manager = await signedIn('rel-private-manager');
    const stranger = await signedIn('rel-private-stranger');
    const nobody = await visitor(browser);
    pages.push(nobody);
    const channel = `${target().web}/en/channels/${channelId}`;
    const title = `Only ours ${ns()}`;
    const card = (p: Page) => p.getByTestId('channel-live-now');
    const mark = (p: Page) => card(p).getByTestId('live-private-mark');
    let stream = '';
    try {
      // A member who may manage live
      const json = { 'Content-Type': 'application/json' };
      expect((await apiFetch(owner, `/api/channels/${channelId}/invites`, { method: 'POST', headers: json, body: JSON.stringify({ email: manager.user.email, role: 'admin' }) })).status, 'invite').toBe(200);
      const { data } = (await (await apiFetch(manager.user, '/api/channel-invites')).json()) as { data: { invites: { id: string; channel: { id: string } }[] } };
      const invite = data.invites.find((i) => i.channel.id === channelId);
      expect((await apiFetch(manager.user, `/api/channel-invites/${invite?.id}/accept`, { method: 'POST' })).status, 'accept').toBe(200);

      // Made and not started: on the owner's Live tab, and on nobody else's
      stream = await createLiveStream(owner, channelId, { title, isPrivate: true });
      await settleSession(page, 'en', channelId);
      await page.goto(`${channel}?tab=live`);
      const waiting = page.getByTestId('channel-live-grid').getByRole('button');
      await expect(waiting).toHaveCount(1);
      await expect(waiting).toContainText('Not started');
      await expect(waiting.getByTestId('live-private-mark')).toBeVisible();

      // On air while everyone has the channel open: the owner, a manager, another member and a visitor
      for (const p of [page, ...pages]) {
        await p.goto(channel);
        await expect(p.getByTestId('tab-home')).toBeVisible();
        await expect(card(p)).toHaveCount(0);
      }
      await goOnAir(owner, stream);
      const started = Date.now();
      for (const p of [page, manager.page]) {
        await expect(card(p)).toContainText(title, { timeout: SHOWN_WITHIN });
        await expect(mark(p)).toHaveText('Private');
        await expect(p.getByTestId('tab-live')).toBeVisible();
      }
      test.info().annotations.push({ type: 'private-shown-after-ms', description: String(Date.now() - started) });

      // In the page's own HTML for the owner, which no shared cache keeps, acting as the channel or as themselves
      const inHtml = async () => {
        const res = await page.request.get(channel);
        expect(res.headers()['cache-control']).toMatch(/private|no-store/);
        expect(await res.text()).toContain(title);
      };
      await inHtml();
      const alone = page.locator('[data-testid="nav-channel-option-none"]:visible').first();
      await openMenuUntil(page, page.locator('[data-testid="nav-switch-channel"]:visible').first());
      await page.locator('[data-testid="nav-switch-channel"]:visible').first().click();
      await alone.click();
      await expect
        .poll(() => page.evaluate(async () => ((await (await fetch('/api/auth/token', { credentials: 'same-origin' })).json()) as { channelId?: string | null }).channelId ?? null), { timeout: 30_000 })
        .toBeNull();
      await inHtml();
      await page.goto(`${target().web}/ar/channels/${channelId}?tab=live`);
      await expect(page.getByTestId('channel-live-grid').getByTestId('live-private-mark')).toHaveText('خاص');

      // Everyone else: their pages asked again by now, and hold nothing of it; neither does its link
      const wait = started + SHOWN_WITHIN - Date.now();
      if (wait > 0) await nobody.waitForTimeout(wait);
      for (const [p, user] of [[nobody, undefined], [stranger.page, stranger.user]] as const) {
        await expect(card(p)).toHaveCount(0);
        await expect(p.getByTestId('tab-live')).toHaveCount(0);
        expect(await list(channelId, user)).toEqual([]);
        const res = user ? await apiFetch(user, `/api/live-streams/${stream}`) : await fetch(`${target().api}/api/live-streams/${stream}`);
        expect(res.status, 'its link').toBe(404);
        expect(await (await p.request.get(channel)).text()).not.toContain(title);
        await p.goto(`${target().web}/en/live/${stream}`);
        await expect(p.getByRole('heading', { name: 'This live stream doesn’t exist or is private.' })).toBeVisible();
        expect(await p.content()).not.toContain(title);
        await p.goto(channel);
        await expect(p.getByTestId('tab-home')).toBeVisible();
      }

      // Opened to everyone in Studio while on air: it comes on the open pages
      await settleSession(page, 'en');
      await page.goto(`${target().web}/en/studio/${channelId}/content/live/${stream}`);
      const toggle = page.getByTestId('studio-live-settings-private');
      const save = async (on: boolean) => {
        await expectHydrated(toggle);
        await expect(toggle).toHaveAttribute('aria-checked', String(!on));
        await toggle.click();
        // Up to here the open pages are as they were
        for (const p of [nobody, stranger.page]) await expect(card(p)).toHaveCount(on ? 1 : 0);
        const clicked = Date.now();
        await page.getByTestId('studio-live-save').click();
        await expect(page.getByTestId('studio-live-settings-notice')).toHaveText('Saved.');
        await expect(toggle).toHaveAttribute('aria-checked', String(on));
        return clicked;
      };
      const opened = await save(false);
      expect((await list(channelId)).map((s) => s.id), 'listed at once').toEqual([stream]);
      for (const p of [nobody, stranger.page]) {
        await expect(card(p)).toContainText(title, { timeout: SHOWN_WITHIN });
        await expect(mark(p)).toHaveCount(0);
      }
      test.info().annotations.push({ type: 'opened-shown-after-ms', description: String(Date.now() - opened) });
      // And closed again
      await save(true);
      expect(await list(channelId)).toEqual([]);
      await expect(card(nobody)).toHaveCount(0, { timeout: SHOWN_WITHIN });
    } finally {
      if (stream) await clearStream(owner, stream);
      for (const p of pages) await p.context().close();
    }
  });

  for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
    test(`the account menu opens your own channel's page (${name})`, async ({ page, ownData }) => {
      const owner = await ownData.createUser(page, `rel-view-channel-${name}`);
      await ownData.grantCreator(owner);
      const channelId = await ownData.createChannel(owner);
      await page.setViewportSize(viewport);
      await page.context().addCookies([consent()]);
      await settleSession(page, 'en', channelId);
      for (const [locale, words] of [['en', 'View channel'], ['ar', 'عرض القناة']] as const) {
        await page.goto(`${target().web}/${locale}`);
        await expect(menuTrigger(page)).toBeVisible();
        const item = page.getByTestId('nav-view-channel');
        await openMenuUntil(page, item);
        await expect(item).toHaveText(words);
        await item.click();
        await expect(page.getByTestId('channel-header')).toBeVisible({ timeout: 30_000 });
        await expect(page).toHaveURL(new RegExp(`/${locale}/(channels/${channelId}|@)`));
      }
    });
  }
});
