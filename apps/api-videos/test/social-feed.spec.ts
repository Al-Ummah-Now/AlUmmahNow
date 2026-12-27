/**
 * Channel RSS feeds for scheduler tools (wiki AUN-SOCIAL; owner 2026-11-14: "if someone uses hootsuite or
 * similar we need to be able help them somehow"): public items only, newest first, a thumbnail enclosure, and a
 * document that passes RSS 2.0 validation (required elements, well-formed, escaped, RFC 822 dates, self link).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, videoFixture } from './helpers';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { buildRss, feedItems, previewItems, xml, FEED_ITEMS } from '../src/lib/social/feed';
import { loadSocialContent } from '../src/lib/social/content';
import { composePostText } from '@al-ummah/shared-types';

const WEB = 'https://videos.example.test';

/** Well-formedness: every element closed in order, attributes quoted, no raw `&` or `<` in text. */
function assertWellFormed(doc: string) {
	assert.ok(doc.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), 'XML declaration');
	const body = doc.replace(/^<\?xml[^>]*\?>/, '');
	const stack: string[] = [];
	const tag = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g;
	let last = 0;
	for (let m = tag.exec(body); m; m = tag.exec(body)) {
		const text = body.slice(last, m.index);
		assert.ok(!/<|&(?!(amp|lt|gt|quot|apos);)/.test(text), `unescaped text: ${text.slice(0, 60)}`);
		last = tag.lastIndex;
		if (m[4]) continue;
		if (m[1]) assert.equal(stack.pop(), m[2], `closing </${m[2]}>`);
		else stack.push(m[2]);
	}
	assert.ok(!/<|&(?!(amp|lt|gt|quot|apos);)/.test(body.slice(last)), 'trailing text');
	assert.deepEqual(stack, [], 'all elements closed');
}

const RFC822 = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** The RSS 2.0 rules a feed validator checks. */
function assertValidRss(doc: string) {
	assertWellFormed(doc);
	assert.match(doc, /<rss version="2\.0" xmlns:atom="http:\/\/www\.w3\.org\/2005\/Atom" xmlns:media="http:\/\/search\.yahoo\.com\/mrss\/">/);
	const channel = doc.split('<item>')[0]!;
	for (const el of ['title', 'link', 'description']) assert.match(channel, new RegExp(`<${el}>[^<]+</${el}>`), `channel <${el}>`);
	assert.match(channel, /<atom:link href="https:\/\/[^"]+" rel="self" type="application\/rss\+xml"\/>/);
	for (const d of [...doc.matchAll(/<(?:pubDate|lastBuildDate)>([^<]+)</g)].map((m) => m[1]!)) assert.match(d, RFC822);
	for (const item of doc.split('<item>').slice(1)) {
		assert.match(item, /<title>[^<]+<\/title>/);
		assert.match(item, /<link>https:\/\/[^<]+<\/link>/);
		assert.match(item, /<guid isPermaLink="false">[^<]+<\/guid>/);
		const enclosure = /<enclosure ([^>]+)\/>/.exec(item);
		if (enclosure) {
			assert.match(enclosure[1]!, /url="https:\/\/[^"]+"/);
			assert.match(enclosure[1]!, /length="\d+"/);
			assert.match(enclosure[1]!, /type="image\/jpeg"/);
		}
	}
}

function setup() {
	const db = new SqliteD1();
	const channels = new MemoryBucket({
		ch1: { id: 'ch1', name: 'Noor & Friends', nameLocalized: { ar: 'نور وأصحابه' }, handle: 'noor', userId: 'u-owner' },
		gone: { id: 'gone', name: 'Gone', isSuspended: true },
	});
	const videos = new MemoryBucket({
		v1: videoFixture({ id: 'v1', channelId: 'ch1', title: 'Tafsir <part 1> & notes', titleLocalized: { ar: 'تفسير' }, publishedAt: '2026-11-10T10:00:00.000Z' }),
		v2: videoFixture({ id: 'v2', channelId: 'ch1', title: 'Second', publishedAt: '2026-11-12T10:00:00.000Z' }),
		s1: videoFixture({ id: 's1', channelId: 'ch1', title: 'A Short', isShort: true, width: 1080, height: 1920, duration: 30, publishedAt: '2026-11-11T10:00:00.000Z' }),
		hidden: videoFixture({ id: 'hidden', channelId: 'ch1', title: 'Made private', isPublic: false }),
		'livestream:l1': { id: 'l1', channelId: 'ch1', title: 'Friday majlis', status: 'ended', actualStartTime: '2026-11-12T18:00:00.000Z' },
		'livestream:l2': { id: 'l2', channelId: 'ch1', title: 'A private rehearsal', status: 'ended', isPrivate: true },
		'livestream:t1': { id: 't1', channelId: 'ch1', title: 'Encoder test', status: 'ended', isTest: true },
	});
	const posts = new MemoryBucket({
		'posts/ch1/p1.json': { id: 'p1', channelId: 'ch1', content: 'Jumuah reminder\nsecond line', status: 'published', visibility: 'public', createdAt: '2026-11-13T09:00:00.000Z' },
	});
	const row = (table: string, id: string, at: string, isShort = 0) =>
		db.db.prepare(`INSERT INTO ${table} (id, channel_id, visible, created_at, payload, is_short) VALUES (?, 'ch1', 1, ?, '{}', ?)`).run(id, Date.parse(at), isShort);
	row('search_videos', 'v1', '2026-11-10T10:00:00Z');
	row('search_videos', 'v2', '2026-11-12T10:00:00Z');
	row('search_videos', 's1', '2026-11-11T10:00:00Z', 1);
	// Indexed while public, private since: left out at read time
	row('search_videos', 'hidden', '2026-11-13T10:00:00Z');
	row('search_posts', 'p1', '2026-11-13T09:00:00Z');
	// Live sessions: l1 aired; l2 is newer but private; t1 is a test stream; x9 is another channel's
	const session = (id: string, streamId: string, at: string, opts: { channel?: string; isTest?: number; status?: string } = {}) =>
		db.db
			.prepare("INSERT INTO live_sessions (id, stream_id, channel_id, provider, reason, status, is_test, created_at, owner_id) VALUES (?, ?, ?, 'selfhosted', 'start', ?, ?, ?, 'u-owner')")
			.run(id, streamId, opts.channel ?? 'ch1', opts.status ?? 'ended', opts.isTest ?? 0, Date.parse(at));
	session('s-l1', 'l1', '2026-11-12T18:00:00Z');
	session('s-l2', 'l2', '2026-11-13T18:00:00Z');
	session('s-t1', 't1', '2026-11-14T18:00:00Z', { isTest: 1 });
	session('s-x9', 'x9', '2026-11-15T18:00:00Z', { channel: 'other' });
	const env = { SEARCH_DB: db, channels, videos, community_posts: posts, VIDEOS_WEB_URL: WEB } as never;
	return { env };
}

describe('channel feeds', () => {
	it('lists public items of the kind, newest first, with the thumbnail enclosure', async () => {
		const { env } = setup();
		const all = (await feedItems(env, 'ch1', 'all'))!;
		assert.deepEqual(all.items.map((i) => i.content.entityId), ['p1', 'v2', 's1', 'v1']);
		const videos = (await feedItems(env, 'ch1', 'videos'))!;
		assert.deepEqual(videos.items.map((i) => i.content.entityId), ['v2', 'v1']);
		assert.deepEqual((await feedItems(env, 'ch1', 'shorts'))!.items.map((i) => i.content.entityId), ['s1']);
		assert.deepEqual((await feedItems(env, 'ch1', 'posts'))!.items.map((i) => i.content.entityId), ['p1']);
		assert.equal(await feedItems(env, 'gone', 'all'), null);
		assert.equal(await feedItems(env, 'missing', 'all'), null);
	});

	it('the live feed lists the streams a visitor finds on the Live tab that aired: on air and recorded', async () => {
		const { env } = setup();
		const put = (id: string, over: object) => env.videos.put(`livestream:${id}`, JSON.stringify({ id, channelId: 'ch1', title: `Stream ${id}`, status: 'ended', actualStartTime: '2026-11-13T18:00:00.000Z', actualEndTime: '2026-11-13T19:00:00.000Z', vodUrl: 'https://live.example.test/vod.m3u8', dateCreated: '2026-11-13T17:00:00.000Z', ...over }));
		await put('f1', { actualStartTime: '2026-11-10T18:00:00.000Z' });
		await put('f2', { status: 'live', actualStartTime: '2026-11-14T18:00:00.000Z' });
		await put('f3', { vodUrl: undefined });
		await put('f4', { isPrivate: true });
		await put('f5', { status: 'scheduled', scheduledStartTime: '2999-01-01T00:00:00.000Z' });
		await put('f6', { isHidden: true });
		await runOwnershipPass(env as never, 'stream');
		const feed = (await feedItems(env, 'ch1', 'live'))!;
		assert.deepEqual(feed.items.map((i) => i.content.entityId), ['f2', 'f1']);
		const rss = buildRss(feed, 'live', 'en', `${WEB}/feeds/ch1/live.xml`);
		assert.match(rss, /<guid isPermaLink="false">live:f2<\/guid>/);
		assert.match(rss, new RegExp(`<link>${WEB}/en/live/f2</link>`));
	});

	it("gives Studio's post preview the newest public item of each kind, skipping ones made private", async () => {
		const { env } = setup();
		const p = (await previewItems(env, 'ch1'))!;
		assert.deepEqual(p.channel, { en: 'Noor & Friends', ar: 'نور وأصحابه' });
		assert.deepEqual(p.channelUrl, { en: `${WEB}/en/@noor`, ar: `${WEB}/ar/@noor` });
		assert.equal(p.items.video?.title.en, 'Second');
		assert.equal(p.items.short?.title.en, 'A Short');
		assert.equal(p.items.post?.text, 'Jumuah reminder\nsecond line');
		// Live: the newest public stream that aired, linked to the live page as a live post is (#1594)
		assert.equal(p.items.live?.title.en, 'Friday majlis');
		assert.deepEqual(p.items.live?.url, { en: `${WEB}/en/live/l1`, ar: `${WEB}/ar/live/l1` });
		assert.equal(await previewItems(env, 'gone'), null);
	});

	it("tells the preview the picture each network gets: the post's cover and its page's card (#2590)", async () => {
		const { env } = setup();
		const p = (await previewItems(env, 'ch1'))!;
		const video = p.items.video!;
		const sent = (await loadSocialContent(env, 'ch1', 'video', 'v2', { playable: false }))!;
		// The cover is the first one the sender tries (Telegram's photo, Bluesky's card); the card is the page's og:image
		assert.equal(video.cover, sent.coverUrls?.[0]);
		assert.match(video.cover!, /\/thumb\/v2\.jpg$/);
		assert.deepEqual(video.card, { en: `${WEB}/og/v/v2.jpg`, ar: `${WEB}/og/v/v2.jpg` });
		// A live stream has no cover of its own: its channel's card, both ways
		assert.equal(p.items.live?.cover, `${WEB}/og/c/ch1.jpg`);
		assert.deepEqual(p.items.live?.card, { en: `${WEB}/og/c/ch1.jpg`, ar: `${WEB}/og/c/ch1.jpg?lang=ar` });
		// A text post: no cover; its page shows the channel's card
		assert.equal(p.items.post?.cover, undefined);
		assert.deepEqual(p.items.post?.card, { en: `${WEB}/og/c/ch1.jpg`, ar: `${WEB}/og/c/ch1.jpg?lang=ar` });
		assert.deepEqual(p.channelCard, { en: `${WEB}/og/c/ch1.jpg`, ar: `${WEB}/og/c/ch1.jpg?lang=ar` });
	});

	it("the live preview's link and text are exactly what a live post would send (#1594)", async () => {
		const { env } = setup();
		const p = (await previewItems(env, 'ch1'))!;
		const sent = (await loadSocialContent(env, 'ch1', 'live', 'l1'))!;
		assert.deepEqual(p.items.live?.url, sent.url);
		for (const network of ['telegram', 'bluesky', 'mastodon'] as const) {
			for (const lang of ['en', 'ar'] as const) {
				const values = { title: p.items.live!.title[lang], channel: p.channel[lang], url: p.items.live!.url[lang], text: '' };
				const preview = composePostText({ template: '{title}\n\n{url}', values, network, event: 'live', format: 'link', includeLink: false });
				const real = composePostText({ template: '{title}\n\n{url}', values: { title: sent.title[lang], channel: sent.channel.name[lang], url: sent.url[lang], text: '' }, network, event: 'live', format: 'link', includeLink: false });
				assert.equal(preview.text, real.text);
			}
		}
	});

	it('builds a valid RSS 2.0 document, in English and Arabic', async () => {
		const { env } = setup();
		const feed = (await feedItems(env, 'ch1', 'all'))!;
		const en = buildRss(feed, 'all', 'en', `${WEB}/feeds/ch1/all.xml`);
		assertValidRss(en);
		assert.match(en, /<title>Noor &amp; Friends<\/title>/);
		assert.match(en, /<title>Tafsir &lt;part 1&gt; &amp; notes<\/title>/);
		assert.match(en, new RegExp(`<link>${WEB}/en/video/v1</link>`));
		assert.match(en, new RegExp(`<link>${WEB}/en/shorts/s1</link>`));
		assert.match(en, new RegExp(`<link>${WEB}/en/post/p1</link>`));
		assert.match(en, new RegExp(`<enclosure url="${WEB}/thumb/v1.jpg" length="0" type="image/jpeg"/>`));
		assert.match(en, /<media:thumbnail url="[^"]+\/thumb\/s1\.jpg"\/>/);
		assert.match(en, /<pubDate>Thu, 12 Nov 2026 10:00:00 GMT<\/pubDate>/);
		assert.match(en, /<description>Jumuah reminder\nsecond line<\/description>/);

		const ar = buildRss((await feedItems(env, 'ch1', 'videos'))!, 'videos', 'ar', `${WEB}/feeds/ch1/videos.xml?lang=ar`);
		assertValidRss(ar);
		assert.match(ar, /<title>نور وأصحابه، المرئيات<\/title>/);
		assert.match(ar, /<language>ar<\/language>/);
		assert.match(ar, /<title>تفسير<\/title>/);
		assert.match(ar, new RegExp(`<link>${WEB}/ar/video/v1</link>`));
		assert.match(ar, new RegExp(`<link>${WEB}/ar/@noor</link>`));
	});

	it('an empty channel still gives a valid feed', async () => {
		const { env } = setup();
		const feed = (await feedItems(env, 'ch1', 'live'))!;
		assert.equal(feed.items.length, 0);
		const rss = buildRss(feed, 'live', 'en', `${WEB}/feeds/ch1/live.xml`, Date.parse('2026-11-14T00:00:00Z'));
		assertValidRss(rss);
		assert.match(rss, /<title>Noor &amp; Friends · Live<\/title>/);
	});

	it('escapes markup and drops characters XML forbids', () => {
		assert.equal(xml(`a&b<c>"d"'e'\u0001f`), 'a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;f');
		assert.ok(FEED_ITEMS <= 50);
	});
});
