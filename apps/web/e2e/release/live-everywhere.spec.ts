/**
 * A public stream is found everywhere a person would look for one. Every page is open before the stream starts;
 * then an encoder puts it on air (live-push.ts) and each shows it without a reload: Home (signed out, and to its
 * owner), Explore, /live in both languages, search, the subscriptions feed, the channel page and the watch page.
 * A private stream on air at the same time is on none of them, its owner's Home included. After the end it leaves
 * them all and its watch page plays the recording. Own data: two run accounts and a channel, removed afterwards.
 */
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { ns, test } from './builders';
import { expectOwnOgUrl } from './og-url';
import { clearStream, createLiveStream, endStream, goOnAir } from './live-push';
import { settleSession } from './studio';
import { target } from './targets';
import { apiFetch } from './web-session';

test.use({ trace: 'off', video: 'off' });

/** One poll of an open page (30 s) and the reads after it */
const SHOWN_WITHIN = 45_000;

/** On a page long enough to scroll the row comes while its place is out of view, so that it moves nothing under a finger */
async function scrolled(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
  await page.waitForTimeout(1000);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
}

async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  await context.addCookies([{ name: 'aun_consent', value: `v1.a0.e0.p0.${Date.now()}`, url: target().web, sameSite: 'Lax' }]);
  return context.newPage();
}

test.describe('Release: a live stream is listed everywhere', () => {
  test.setTimeout(360_000);

  test('from the encoder\'s start to the recording', async ({ page, browser, ownData }) => {
    const word = `onair${ns().replace(/[^a-z0-9]/gi, '')}`;
    const title = `Lesson ${word}`;
    const secret = `Private ${word}`;
    const owner = await ownData.createUser(page, 'rel-live-all');
    await ownData.grantCreator(owner, 'unlimited');
    const channelId = await ownData.createChannel(owner);
    await settleSession(page, 'en', channelId);

    const pages: Page[] = [];
    const open = async (path: string, from?: Page) => {
      const p = from ?? (await newPage(browser));
      if (!from) pages.push(p);
      await p.goto(`${target().web}${path}`);
      return p;
    };
    const follower = await newPage(browser);
    pages.push(follower);
    const member = await ownData.createUser(follower, 'rel-live-sub');
    const subscribed = await apiFetch(member, `/api/channels/${channelId}/subscriptions`, { method: 'POST' });
    expect(subscribed.ok, `subscribe: HTTP ${subscribed.status}`).toBe(true);

    const streams: string[] = [];
    try {
      const hidden = await createLiveStream(owner, channelId, { title: secret, isPrivate: true });
      streams.push(hidden);
      const stream = await createLiveStream(owner, channelId, { title });
      streams.push(stream);
      // A shared link to it previews (Facebook reads the page's og:url)
      await expectOwnOgUrl(`/live/${stream}`);

      const [home, homeAr, explore, live, liveAr, search, searchAr, channel, watch] = await Promise.all([
        open('/en'), open('/ar'), open('/en/explore'), open('/en/live'), open('/ar/live'), open(`/en/search?q=${word}`), open(`/ar/search?q=${word}`), open(`/en/channels/${channelId}`), open(`/en/live/${stream}`),
        open('/en', page), open('/en/subscriptions', follower),
      ]);
      const places: [string, Locator][] = [
        ['home', home.getByTestId('home-live-now')],
        ['home, Arabic', homeAr.getByTestId('home-live-now')],
        ['home, to its owner', page.getByTestId('home-live-now')],
        ['explore', explore.getByTestId('explore-live')],
        ['live page', live.getByRole('main')],
        ['live page, Arabic', liveAr.getByRole('main')],
        ['search', search.getByTestId('search-live-now')],
        ['search, Arabic', searchAr.getByTestId('search-live-now')],
        ['subscriptions', follower.getByTestId('subscriptions-live-now')],
        ['channel page', channel.getByTestId('channel-live-now')],
      ];
      const card = (place: Locator) => place.getByRole('button').filter({ hasText: title });
      // Every page is up, and says nothing of either stream yet
      await expect(watch.getByTestId('live-watch')).toHaveAttribute('data-mode', 'soon');
      await expect(search.getByTestId('search-empty')).toBeVisible();
      await expect(follower.getByTestId('feed-empty')).toBeVisible();
      await expect(channel.getByTestId('tab-home')).toBeVisible();
      for (const [name, place] of places) await expect(card(place), name).toHaveCount(0);

      await goOnAir(owner, hidden);
      await goOnAir(owner, stream);
      const started = Date.now();
      const took = async (name: string, shown: Promise<unknown>) => {
        await shown;
        test.info().annotations.push({ type: 'shown-after-ms', description: `${name}: ${Date.now() - started}` });
      };
      await Promise.all([
        ...places.map(([name, place]) => took(name, expect(async () => {
          await scrolled(place.page());
          await expect(card(place), name).toBeVisible({ timeout: 3_000 });
        }).toPass({ timeout: SHOWN_WITHIN }))),
        took('watch page', expect(watch.getByTestId('live-watch')).toHaveAttribute('data-mode', 'live', { timeout: SHOWN_WITHIN })),
      ]);
      await expect(search.getByTestId('search-empty')).toHaveCount(0);
      // The channel's own mark in the row of subscribed channels follows
      await expect(follower.getByTestId('subscription-channel').locator('.sub-live')).toBeVisible({ timeout: SHOWN_WITHIN });
      for (const [name, place] of places) {
        await expect(place, name).not.toContainText(secret);
        // Nobody watches yet: no "0" after the badge
        await expect(card(place), name).not.toHaveText(/^\s*\p{L}+\s*[0٠]/u);
      }

      // Home has it in its HTML, for whoever asks; Explore, search and the live page name its channel
      for (const lang of ['en', 'ar']) {
        const html = await (await fetch(`${target().web}/${lang}`)).text();
        expect(html, `${lang} home HTML`).toContain('data-testid="home-live-now"');
        expect(html, `${lang} home HTML`).toContain(title);
        expect(html, `${lang} home HTML`).not.toContain(secret);
      }
      // The row leads to the live page, a card to the stream
      const row = home.getByTestId('home-live-now');
      await expect(row.getByRole('link', { name: /^View all/ })).toHaveAttribute('href', '/en/live');
      await card(row).click();
      await home.waitForURL(new RegExp(`/en/live/${stream}$`));
      await expect(home.getByTestId('live-watch')).toHaveAttribute('data-mode', 'live');
      await home.goto(`${target().web}/en`);
      await expect(card(row)).toBeVisible();
      // The subscriptions list says the channel is live
      await follower.goto(`${target().web}/en/subscriptions/manage`);
      await expect(follower.getByTestId('subscription-live')).toBeVisible();
      await follower.goto(`${target().web}/en/subscriptions`);
      await expect(card(follower.getByTestId('subscriptions-live-now'))).toBeVisible();

      await endStream(owner, stream);
      const ended = Date.now();
      await Promise.all(places.map(async ([name, place]) => {
        await expect(card(place), `${name}, after the end`).toHaveCount(0, { timeout: SHOWN_WITHIN });
        test.info().annotations.push({ type: 'gone-after-ms', description: `${name}: ${Date.now() - ended}` });
      }));
      // The open watch page asks once a minute whether it is over, then plays the recording
      await expect(watch.getByTestId('live-watch')).toHaveAttribute('data-mode', 'recording', { timeout: 100_000 });
      test.info().annotations.push({ type: 'recording-after-ms', description: String(Date.now() - ended) });
      await expect(watch.getByTestId('live-watch-recording')).toBeVisible();
      // The channel keeps it on its Live tab
      await channel.goto(`${target().web}/en/channels/${channelId}?tab=live`);
      await expect(channel.getByTestId('channel-live-grid').getByRole('button').filter({ hasText: title })).toBeVisible();
    } finally {
      for (const id of streams) await clearStream(owner, id);
      for (const p of pages) await p.context().close();
    }
  });
});
