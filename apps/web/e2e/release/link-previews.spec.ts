/**
 * Link previews as the chat and social apps fetch them (2026-12-15, owner: "sharing channels, it
 * doesnt embed well does it?", and video and channel links preview badly in X direct messages).
 *
 * A run creator's channel gets an avatar, a public post and a public playlist; with each crawler's
 * user agent (WhatsApp, facebookexternalhit, Twitterbot, TelegramBot, Discordbot, Slackbot,
 * LinkedInBot, Applebot / iMessage) the spec fetches what the apps share:
 *
 *   - the short link (alummahnow.link/@handle, /c/<id>, /p/<id>, /l/<id>) in one redirect
 *     to the right page: a post's link opens the post, not its channel's Community tab
 *   - the page: 200 within the crawler budget, og:title/description/url/site_name/type/locale,
 *     og:image absolute https with width/height/type/alt, twitter:card summary_large_image (X shows the
 *     large card in posts and DMs alike; the player card is only on a video's ?card=player URL,
 *     x-player-card.spec.ts) and twitter:site
 *   - the og:image: 200 image/jpeg with a Content-Length under WhatsApp's ~300 KB, within the
 *     budget, the channel's own card (X-Share-Card made/stored, never the fallback), its URL
 *     versioned by the avatar (?v=)
 *
 * Then, for every page type in both languages (the site's own pages, a channel, post, playlist and public
 * profile): og:url, fetched with Facebook's reader, answers 200 with no redirect and names itself (og-url.ts).
 * Videos and Shorts have that check in x-player-card.spec.ts, a live stream in live-everywhere.spec.ts.
 *
 * Arabic pages are checked too (Arabic title, lang=ar card). Deployed only: the real Images
 * binding, R2, the processor's pre-render and the short-link worker. Its data is removed by the
 * data scope.
 */
import * as fs from 'fs';
import * as path from 'path';
import { expect } from '@playwright/test';
import { test, useOwnData, ns } from './builders';
import { target } from './targets';
import { apiFetch } from './web-session';
import { expectOwnOgUrl, expectRootResolves, SITE_PAGES } from './og-url';

test.use({ trace: 'off' });

const scope = useOwnData(test);

const CRAWLERS: Record<string, string> = {
  whatsapp: 'WhatsApp/2.23.20.0 A',
  facebook: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  x: 'Twitterbot/1.0',
  telegram: 'TelegramBot (like TwitterBot)',
  discord: 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
  slack: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  linkedin: 'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
  imessage: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  applebot: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
};
/** WhatsApp, the strictest, gives up after about 5 s; leave room for the image after the page */
const PAGE_BUDGET_MS = 4000;
const IMAGE_BUDGET_MS = 4000;
const IMAGE_MAX_BYTES = 300 * 1024;
/** A crawler goes straight to the localized page: no language hop (short-links resolve.ts) */
const MAX_HOPS = 1;

const IMAGE = path.join(__dirname, '..', 'test-fixtures', 'e2e-thumbnail.jpg');

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The head's meta tags by property or name (first value wins). */
function heads(html: string): Map<string, string> {
  const head = html.slice(0, html.indexOf('</head>') > 0 ? html.indexOf('</head>') : html.length);
  const out = new Map<string, string>();
  for (const m of head.matchAll(/<meta\s([^>]*?)\/?>/gi)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z:-]+)="([^"]*)"/g)) attrs[a[1].toLowerCase()] = decode(a[2]);
    const key = attrs.property || attrs.name;
    if (key && attrs.content !== undefined && !out.has(key)) out.set(key, attrs.content);
  }
  return out;
}

async function timed(url: string, ua: string, init: RequestInit = {}): Promise<{ res: Response; ms: number; body: ArrayBuffer }> {
  const started = Date.now();
  const res = await fetch(url, { ...init, headers: { 'User-Agent': ua, Accept: '*/*', ...(init.headers as Record<string, string> | undefined) } });
  const body = await res.arrayBuffer();
  return { res, ms: Date.now() - started, body };
}

/** Follows redirects by hand: the hops and the final URL. */
async function follow(url: string, ua: string): Promise<{ hops: string[]; final: string }> {
  const hops: string[] = [];
  let current = url;
  for (let i = 0; i < 6; i++) {
    const res = await fetch(current, { redirect: 'manual', headers: { 'User-Agent': ua } });
    await res.arrayBuffer().catch(() => undefined);
    if (res.status < 300 || res.status >= 400) return { hops, final: current };
    const location = res.headers.get('location');
    expect(location, `${current} redirects without a Location`).toBeTruthy();
    current = new URL(location as string, current).toString();
    hops.push(`${res.status} ${current}`);
  }
  throw new Error(`${url}: more than 6 redirects (${hops.join(' → ')})`);
}

async function expectPreview(pageUrl: string, ua: string, label: string, opts: { title: string; type: string; locale: 'en' | 'ar'; card?: RegExp; channelCard?: boolean }) {
  const page = await timed(pageUrl, ua);
  expect(page.res.status, `${label}: page status`).toBe(200);
  expect(page.ms, `${label}: page took ${page.ms} ms`).toBeLessThan(PAGE_BUDGET_MS);
  const tags = heads(new TextDecoder().decode(page.body));
  expect(tags.get('og:title'), `${label}: og:title`).toBe(opts.title);
  expect(tags.get('og:description')?.length ?? 0, `${label}: og:description`).toBeGreaterThan(0);
  expect(tags.get('og:description')!.length, `${label}: og:description length`).toBeLessThanOrEqual(200);
  expect(tags.get('og:url'), `${label}: og:url is the canonical page`).toBe(pageUrl.split('?')[0]);
  expect(tags.get('og:site_name'), `${label}: og:site_name`).toBe(opts.locale === 'ar' ? 'الأمة الآن' : 'Al Ummah Now');
  expect(tags.get('og:type'), `${label}: og:type`).toBe(opts.type);
  expect(tags.get('og:locale'), `${label}: og:locale`).toBe(opts.locale === 'ar' ? 'ar_AR' : 'en_US');
  expect(tags.get('twitter:card'), `${label}: X card (large image, posts and DMs)`).toBe('summary_large_image');
  expect(tags.get('twitter:site'), `${label}: twitter:site`).toBe('@alummahnow');
  const image = tags.get('og:image') ?? '';
  expect(image, `${label}: og:image absolute https`).toMatch(/^https:\/\//);
  if (opts.card) expect(image, `${label}: og:image is the page's own card`).toMatch(opts.card);
  expect(tags.get('twitter:image'), `${label}: twitter:image`).toBe(image);
  expect(tags.get('og:image:width')).toBe('1200');
  expect(tags.get('og:image:height')).toBe('630');
  expect(tags.get('og:image:type')).toBe('image/jpeg');
  expect(tags.get('og:image:alt')?.length ?? 0, `${label}: og:image:alt`).toBeGreaterThan(0);

  const card = await timed(image, ua);
  expect(card.res.status, `${label}: og:image status`).toBe(200);
  expect(card.res.headers.get('content-type'), `${label}: og:image type`).toBe('image/jpeg');
  expect(Number(card.res.headers.get('content-length')), `${label}: og:image Content-Length`).toBe(card.body.byteLength);
  expect(card.body.byteLength, `${label}: og:image size`).toBeLessThan(IMAGE_MAX_BYTES);
  expect(card.ms, `${label}: og:image took ${card.ms} ms`).toBeLessThan(IMAGE_BUDGET_MS);
  if (opts.channelCard) expect(card.res.headers.get('x-share-card'), `${label}: the channel's own card, not the brand fallback`).toMatch(/^(made|stored)$/);
  const head = await fetch(image, { method: 'HEAD', headers: { 'User-Agent': ua } });
  expect(head.status, `${label}: HEAD og:image`).toBe(200);
}

test.describe('Release: link previews', () => {
  test('channel, post and playlist links preview with every crawler: tags, card, size, time, redirects', async ({ browser }) => {
    test.setTimeout(6 * 60_000);
    const t = target();
    const creator = await scope.createCreator(browser, 'link-previews');
    const user = creator.user;
    const channelId = creator.channelIds[0];

    // The channel's avatar (the processor pre-renders its cards after the change)
    const form = new FormData();
    form.append('photo', new Blob([fs.readFileSync(IMAGE)], { type: 'image/jpeg' }), 'link-preview.jpg');
    const avatar = await apiFetch(user, `/api/channels/${channelId}/avatar`, { method: 'PUT', body: form, headers: { channelId } });
    expect(avatar.status, `PUT avatar: ${await avatar.clone().text()}`).toBe(200);
    const channel = (await (await apiFetch(user, `/api/channels/${channelId}`)).json()) as { result?: { handle?: string; name?: string }; handle?: string; name?: string };
    const handle = channel.result?.handle ?? channel.handle;
    const name = channel.result?.name ?? channel.name ?? '';
    expect(handle, 'the new channel has a handle').toBeTruthy();

    const postText = `Link preview post ${ns()}`;
    const postId = await scope.createPost(user, channelId, { text: postText });
    const playlistTitle = `Link preview playlist ${ns()}`;
    const playlistId = await scope.createPlaylist(user, channelId, { title: playlistTitle });

    // Short links: one hop for a crawler (301 to the localized page, /en without ?lang), to the right page
    const shortChecks: Array<[string, RegExp]> = [
      [`${t.shortLinks}/@${handle}`, new RegExp(`/en/@${handle}$`, 'i')],
      [`${t.shortLinks}/c/${channelId}?lang=ar`, new RegExp(`/ar/@${handle}$`, 'i')],
      [`${t.shortLinks}/p/${postId}`, new RegExp(`/en/post/${postId}$`)],
      [`${t.shortLinks}/l/${playlistId}?lang=ar`, new RegExp(`/ar/playlist/${playlistId}$`)],
    ];
    for (const [link, expected] of shortChecks) {
      const { hops, final } = await follow(link, CRAWLERS.whatsapp);
      expect(final, `${link} ends on the shared page (${hops.join(' → ')})`).toMatch(expected);
      expect(hops.length, `${link}: ${hops.join(' → ')}`).toBeLessThanOrEqual(MAX_HOPS);
    }

    const channelCard = new RegExp(`/og/c/${channelId}\\.jpg\\?v=[0-9a-z]+`);
    for (const [app, ua] of Object.entries(CRAWLERS)) {
      await expectPreview(`${t.web}/en/@${handle}`, ua, `${app} channel en`, { title: name, type: 'profile', locale: 'en', card: channelCard, channelCard: true });
      await expectPreview(`${t.web}/en/post/${postId}`, ua, `${app} post en`, { title: name, type: 'article', locale: 'en' });
      await expectPreview(`${t.web}/en/playlist/${playlistId}`, ua, `${app} playlist en`, { title: playlistTitle, type: 'website', locale: 'en' });
    }
    // Arabic: the mirrored card (lang=ar) and the Arabic site name
    await expectPreview(`${t.web}/ar/@${handle}`, CRAWLERS.whatsapp, 'whatsapp channel ar', { title: name, type: 'profile', locale: 'ar', card: new RegExp(`/og/c/${channelId}\\.jpg\\?v=[0-9a-z]+&lang=ar$`), channelCard: true });
    await expectPreview(`${t.web}/ar/post/${postId}`, CRAWLERS.x, 'x post ar', { title: name, type: 'article', locale: 'ar' });

    // A public profile has a page once its user takes a handle
    const userHandle = `e2eprev${Date.now().toString(36)}`;
    const claimed = await apiFetch(user, '/api/profile/public', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: userHandle }) });
    expect(claimed.status, `PUT profile handle: ${await claimed.clone().text()}`).toBe(200);
    for (const path of [`/@${handle}`, `/post/${postId}`, `/playlist/${playlistId}`, `/u/@${userHandle}`]) await expectOwnOgUrl(path);
  });

  test('og:url fetched with Facebook\'s reader answers 200 with no redirect and names itself: the site\'s own pages', async () => {
    test.setTimeout(5 * 60_000);
    await expectRootResolves();
    for (const path of SITE_PAGES) await test.step(path || 'home', () => expectOwnOgUrl(path));
    // About is a page of www, and its address is there on purpose
    await test.step('about', () => expectOwnOgUrl('/about', { at: (locale) => new RegExp(`^https://www\\.[^/]+/${locale}/about/$`) }));
    // The apps page exists while its feature is on; the sitemap lists it then
    const listed = await (await fetch(`${target().web}/sitemaps/static.xml`)).text();
    if (listed.includes('/en/apps<')) await test.step('apps', () => expectOwnOgUrl('/apps'));
  });
});
