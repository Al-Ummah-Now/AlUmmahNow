/** A channel's name finds its videos and, with collaborations on, those it is credited on, after the text matches of every word (AUN-958, R17), through the mounted app. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIEWER_BLOCKS_HEADER, encodeViewerBlocks, forgetFeatureSwitches, syncSearchDocument } from '@al-ummah/shared-types';
import { DAY, channel, setup, useCollaborationsApp } from './collaborations-app';
import { FILTER_WINDOW } from '../src/lib/search/nameMatches';
import { searchIndex } from '../src/lib/search/query';

useCollaborationsApp();

const START = Date.now() - 100 * DAY;

/**
 * Yusuf's channel y (Arabic name يوسف الهادي) owns y1..y4 and is credited on m's m1. m is "Masjid". Two videos of m name
 * Yusuf in their titles (t1, t2) and one of Yusuf's own does (y4). The newest has the lowest number of hours.
 */
async function world(options: { on?: boolean } = {}) {
	forgetFeatureSwitches();
	(globalThis as { caches?: unknown }).caches = undefined;
	const t = await setup(options);
	const names: Record<string, Record<string, unknown>> = { y: { name: 'Yusuf Alhadi', nameLocalized: { en: 'Yusuf Alhadi', ar: 'يوسف الهادي' }, handle: 'yhadi' }, m: { name: 'Masjid', handle: 'masjid' }, z: { name: 'Zawiya', handle: 'zawiya' } };
	for (const [id, extra] of Object.entries(names)) {
		await t.channels.put(id, JSON.stringify(channel(id, `${id}-owner`, extra)));
		await syncSearchDocument(t.db, 'channel', id, channel(id, `${id}-owner`, extra), { version: Date.now() });
	}
	let version = 100;
	const add = async (id: string, channelId: string, hours: number, extra: Record<string, unknown> = {}) => {
		await t.video(id, { title: `Lecture ${id}`, channelId, userId: `${channelId}-owner`, isPublic: true, uploadStatus: 'ready', duration: 600, width: 1920, height: 1080, dateCreated: new Date(START - hours * DAY / 24).toISOString(), ...extra });
		await syncSearchDocument(t.db, 'video', id, JSON.parse(await (await t.videos.get(id))!.text()), { version: version++ });
	};
	const credit = (itemId: string, channelId: string) => {
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at, answered_at) SELECT ?1 || ?2, 'video', ?1, channel_id, ?2, 'accepted', 'o', 1, 2, 1 FROM content_ownership WHERE kind = 'video' AND id = ?1").run(itemId, channelId);
		t.sql.db.prepare("UPDATE collaborations SET (item_at, item_views, item_short, item_listed) = (SELECT created_at, views, is_short, is_public FROM content_ownership WHERE kind = 'video' AND id = item_id) WHERE item_id = ?").run(itemId);
	};
	await add('y1', 'y', 1, { views: 3 });
	await add('m1', 'm', 2, { views: 9 });
	await add('y2', 'y', 3, { views: 7 });
	await add('y3', 'y', 4, { views: 1, duration: 30, width: 1080, height: 1920 });
	await add('y4', 'y', 5, { title: 'Yusuf Alhadi answers', views: 2 });
	await add('t1', 'm', 6, { title: 'A visit by Yusuf Alhadi', views: 1 });
	await add('t2', 'm', 0, { title: 'With Yusuf Alhadi and friends', views: 4 });
	await add('m2', 'm', 0);
	credit('m1', 'y');
	const search = async (query: string, headers: Record<string, string> = {}) => {
		const { status, body } = await t.call(null, 'GET', `/api/search?${query}`, undefined, headers);
		assert.equal(status, 200, query);
		return body as { results: Array<{ type: string; id: string; score: number }>; nextCursor: string | null; hasMore: boolean; relaxed: boolean };
	};
	const ids = async (query: string, headers?: Record<string, string>) => (await search(query, headers)).results.map((r) => r.id);
	/** Page by page to the end */
	const all = async (query: string, limit: number) => {
		const seen: string[] = [];
		for (let cursor = '', n = 0; n < 40; n++) {
			const page = await search(`${query}&limit=${limit}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
			assert.ok(page.results.length === limit || !page.hasMore, 'only the last page is short');
			seen.push(...page.results.map((r) => r.id));
			if (!page.nextCursor) return seen;
			cursor = page.nextCursor;
		}
		throw new Error('never ends');
	};
	/** What the text alone finds: the search as it was before */
	const textOnly = async (q: string, extra: Record<string, unknown> = {}) => (await searchIndex(t.db, { q, limit: 50, ...extra } as never)).results.map((r) => r.id);
	return { ...t, add, credit, search, ids, all, textOnly };
}

describe('text matches', () => {
	it('come first, exactly in the order they had, for every sort and kind', async () => {
		const t = await world();
		for (const q of ['yusuf alhadi', 'yusuf', 'lecture', 'masjid', 'visit yusuf', 'friends alhadi nobody']) {
			for (const type of [undefined, 'video', 'channel', 'playlist', 'post']) {
				for (const sort of ['relevance', 'date', 'popular']) {
					const before = await t.textOnly(q, { type, sort });
					const now = await t.search(`q=${encodeURIComponent(q)}&sort=${sort}${type ? `&type=${type}` : ''}&limit=50`);
					assert.deepEqual(now.results.slice(0, before.length).map((r) => r.id), before, `${q} ${type} ${sort}`);
					assert.ok(now.results.slice(before.length).every((r) => r.type === 'video' && r.score === 0));
					if (type && type !== 'video') assert.equal(now.results.length, before.length, `${q} ${type}`);
				}
			}
		}
	});

	it('a search that is no channel’s name is as before, to its last page', async () => {
		const t = await world();
		for (const limit of [1, 2, 3, 50]) assert.deepEqual(await t.all('q=lecture&type=video', limit), await t.textOnly('lecture', { type: 'video' }));
		assert.equal((await t.search('q=lecture&type=video&limit=50')).nextCursor, null);
		assert.deepEqual(await t.ids('q=nothinglikeit'), []);
	});
});

describe('a channel’s name', () => {
	it('finds its videos and those it is credited on, newest first, in either language and by handle', async () => {
		const t = await world();
		const text = await t.textOnly('yusuf alhadi', { type: 'video' });
		assert.deepEqual([...text].sort(), ['t1', 't2', 'y4']);
		assert.deepEqual((await t.ids('q=yusuf%20alhadi&type=video')).slice(3), ['y1', 'm1', 'y2', 'y3']);
		assert.deepEqual(await t.ids(`q=${encodeURIComponent('يوسف الهادي')}&type=video`), ['y1', 'm1', 'y2', 'y3', 'y4']);
		assert.deepEqual(await t.ids('q=yhadi&type=video'), ['y1', 'm1', 'y2', 'y3', 'y4']);
		// With every kind together: the channel, then its videos
		assert.deepEqual(await t.ids('q=yhadi'), ['y', 'y1', 'm1', 'y2', 'y3', 'y4']);
	});

	it('in the order asked for, and by format', async () => {
		const t = await world();
		assert.deepEqual(await t.ids('q=yhadi&type=video&sort=popular'), ['m1', 'y2', 'y1', 'y4', 'y3']);
		assert.deepEqual(await t.ids('q=yhadi&type=video&format=short'), ['y3']);
		assert.deepEqual(await t.ids('q=yhadi&type=video&format=video'), ['y1', 'm1', 'y2', 'y4']);
	});

	it('pages from the text matches into these without a gap or a repeat, also when a new video comes between', async () => {
		const t = await world();
		for (const query of ['q=yusuf%20alhadi', 'q=yusuf%20alhadi&type=video', 'q=yusuf%20alhadi&type=video&sort=popular', 'q=yhadi&type=video&sort=popular']) {
			const whole = await t.ids(`${query}&limit=50`);
			assert.equal(new Set(whole).size, whole.length);
			for (const limit of [1, 2, 3, 4, 7]) assert.deepEqual(await t.all(query, limit), whole, `${query} by ${limit}`);
		}
		const first = await t.search('q=yhadi&type=video&limit=2');
		await t.add('y0', 'y', 0);
		assert.deepEqual(await t.ids(`q=yhadi&type=video&limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`), ['y2', 'y3']);
	});

	it('of several channels: a video owned by one and credited to another once, at most three channels', async () => {
		const t = await world();
		for (const [i, id] of ['s1', 's2', 's3', 's4'].entries()) {
			await syncSearchDocument(t.db, 'channel', id, channel(id, 'o', { name: 'Sakinah', handle: id }), { version: Date.now() });
			await t.add(`${id}-video`, id, 10 + i);
		}
		t.credit('s1-video', 's2');
		const found = await t.ids('q=sakinah&type=video');
		assert.equal(new Set(found).size, found.length);
		assert.equal(found.length, 3);
	});

	it('not what is private, hidden, ended or of a hidden or blocked owner', async () => {
		const t = await world();
		await t.add('y2', 'y', 3, { isPublic: false });
		assert.deepEqual(await t.ids('q=yhadi&type=video'), ['y1', 'm1', 'y3', 'y4']);
		const blocks = { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'm' }] as never) };
		assert.deepEqual(await t.ids('q=yhadi&type=video', blocks), ['y1', 'y3', 'y4']);
		t.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'm'");
		assert.deepEqual(await t.ids('q=yhadi&type=video'), ['y1', 'y3', 'y4']);
		t.sql.db.exec("UPDATE search_channels SET visible = 1; UPDATE collaborations SET state = 'removed'");
		assert.deepEqual(await t.ids('q=yhadi&type=video'), ['y1', 'y3', 'y4']);
		t.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'y'");
		assert.deepEqual(await t.ids('q=yhadi&type=video'), []);
	});

	it('is not asked inside a channel', async () => {
		const t = await world();
		assert.deepEqual(await t.ids('q=yhadi&type=video&channelId=m'), []);
	});

	it('its own videos also with collaborations off', async () => {
		const t = await world({ on: false });
		assert.deepEqual(await t.ids('q=yhadi&type=video'), ['y1', 'y2', 'y3', 'y4']);
	});

	it('when these can’t be read the text matches are still there', async () => {
		const t = await world();
		const text = await t.textOnly('yusuf alhadi', { type: 'video' });
		t.sql.db.exec('ALTER TABLE content_ownership RENAME TO away');
		assert.deepEqual(await t.ids('q=yusuf%20alhadi&type=video'), text);
	});
});

describe('with filters', () => {
	const NOW = Date.now();
	const ago = (days: number) => ({ dateCreated: new Date(NOW - days * DAY).toISOString() });

	it('a name finds what the channel has for each of them, its own and credited, in either order', async () => {
		const t = await world();
		await t.add('n1', 'y', 0, { ...ago(1), duration: 1500, language: 'ar', category: 'education', views: 1, title: 'درس جديد' });
		await t.add('n2', 'm', 0, { ...ago(2), duration: 1500, language: 'ar', category: 'education', views: 5, title: 'درس آخر' });
		await t.add('n3', 'y', 0, { ...ago(20), duration: 100, views: 9 });
		t.credit('n2', 'y');
		const q = 'q=yhadi&type=video';
		assert.deepEqual(await t.ids(`${q}&date=week`), ['n1', 'n2']);
		assert.deepEqual(await t.ids(`${q}&date=month`), ['n1', 'n2', 'n3']);
		assert.deepEqual(await t.ids(`${q}&date=month&sort=popular`), ['n3', 'n2', 'n1']);
		assert.deepEqual(await t.ids(`${q}&duration=long`), ['n1', 'n2']);
		assert.deepEqual(await t.ids(`${q}&duration=short&date=month`), ['n3']);
		assert.deepEqual(await t.ids(`${q}&duration=short&format=video`), ['n3']);
		assert.deepEqual(await t.ids(`${q}&language=ar&sort=popular`), ['n2', 'n1']);
		assert.deepEqual(await t.ids(`${q}&category=education`), ['n1', 'n2']);
		// Page by page the same
		for (const filter of ['date=year', 'date=year&sort=popular', 'duration=medium', 'duration=medium&sort=popular', 'duration=long&date=week']) {
			const whole = await t.ids(`${q}&${filter}&limit=50`);
			assert.ok(whole.length > 1, filter);
			for (const limit of [1, 2, 3]) assert.deepEqual(await t.all(`${q}&${filter}`, limit), whole, `${filter} by ${limit}`);
		}
	});

	it('verified asks the channel each video belongs to', async () => {
		const t = await world();
		assert.deepEqual(await t.ids('q=yhadi&type=video&verified=true'), []);
		t.sql.db.exec("UPDATE search_channels SET is_verified = 1 WHERE id = 'm'");
		assert.deepEqual(await t.ids('q=yhadi&type=video&verified=true'), ['m1']);
	});

	it('looks among the newest of a channel; a date reaches all of them', async () => {
		const t = await world();
		for (let i = 0; i < FILTER_WINDOW; i++) await t.add(`f${i}`, 'z', 0, ago(1 + i / 1000));
		await t.add('long-old', 'z', 0, { ...ago(3), duration: 2000 });
		assert.deepEqual(await t.ids('q=zawiya&type=video&duration=long'), []);
		await t.add('long-new', 'z', 0, { ...ago(1.05), duration: 2000 });
		assert.deepEqual(await t.ids('q=zawiya&type=video&duration=long'), ['long-new']);
		assert.equal((await t.all('q=zawiya&type=video&date=week', 50)).length, FILTER_WINDOW + 2);
	});

	it('a kids category lists only what was found suitable, as for text matches', async () => {
		const t = await world();
		for (const [id, title] of [['k0', 'Counting'], ['k1', 'Colours'], ['k2', 'Animals'], ['w1', 'Yusuf Alhadi sings'], ['w2', 'Yusuf Alhadi draws']]) {
			await t.add(id, 'y', 0, { title, category: 'islamic_kids', madeForKids: true });
		}
		t.sql.db.exec("UPDATE search_videos SET kids = 0 WHERE id = 'k0'; UPDATE search_videos SET kids = 1 WHERE id IN ('k1', 'w1'); UPDATE search_videos SET kids = 2 WHERE id IN ('k2', 'w2')");
		assert.deepEqual(await t.ids('q=yusuf%20alhadi&type=video&category=islamic_kids'), ['w2', 'k2']);
		// Without that category both lists hold them, as every search does
		const everywhere = await t.ids('q=yusuf%20alhadi&type=video');
		for (const id of ['k0', 'k1', 'k2', 'w1', 'w2']) assert.ok(everywhere.includes(id), id);
	});
});

describe('results with any of the words', () => {
	it('come only when neither a text nor a name has them all, and go on over their pages', async () => {
		const t = await world();
		await syncSearchDocument(t.db, 'channel', 'lh', channel('lh', 'o', { name: 'Lecture Hall', handle: 'lh' }), { version: Date.now() });
		await t.add('h1', 'lh', 20, { title: 'Opening' });
		const named = await t.search('q=lecture%20hall&type=video');
		assert.deepEqual([named.results.map((r) => r.id), named.relaxed], [['h1'], false]);
		const loose = await t.textOnly('lecture nobody', { type: 'video' });
		assert.ok(loose.length >= 4);
		for (const limit of [2, 3, 50]) assert.deepEqual(await t.all('q=lecture%20nobody&type=video', limit), loose, `by ${limit}`);
		const first = await t.search('q=lecture%20nobody&type=video&limit=2');
		assert.equal(first.relaxed, true);
		assert.equal((await t.search(`q=lecture%20nobody&type=video&limit=2&cursor=${first.nextCursor}`)).relaxed, true);
	});
});
