/** The subscription feed from a position in the list (AUN-958, R15): own and credited videos once, no gap or repeat whatever happens between two pages. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches, syncSearchDocument } from '@al-ummah/shared-types';
import { channel, setup, useCollaborationsApp } from './collaborations-app';
import { feedCursor, feedPosition } from '../src/lib/feedIndex';
import { subscribe } from '../src/lib/subscription-store';

useCollaborationsApp();

const START = Date.parse('2026-12-01T00:00:00Z');
const HOUR = 3_600_000;
const FEED = '/api/profile/subscriptions/feed';

/** The viewer follows f1 and f2. x is followed by nobody. `n` hours before START; the same hour means the same moment. */
async function world(options: { on?: boolean } = {}) {
	forgetFeatureSwitches();
	(globalThis as { caches?: unknown }).caches = undefined;
	const t = await setup(options);
	for (const id of ['f1', 'f2', 'x']) {
		await t.channels.put(id, JSON.stringify(channel(id, `${id}-owner`)));
		await syncSearchDocument(t.db, 'channel', id, channel(id, `${id}-owner`), { version: Date.now() });
	}
	await (t.env.profiles as typeof t.videos).put('viewer', JSON.stringify({ id: 'viewer' }));
	for (const id of ['f1', 'f2']) await subscribe(t.notifications as never, channel(id, `${id}-owner`) as never, { userId: 'viewer' }, 1);
	let version = 100;
	const add = async (id: string, channelId: string, hours: number, extra: Record<string, unknown> = {}) => {
		await t.video(id, { title: id, channelId, userId: `${channelId}-owner`, isPublic: true, uploadStatus: 'ready', duration: 600, dateCreated: new Date(START - hours * HOUR).toISOString(), ...extra });
		await syncSearchDocument(t.db, 'video', id, JSON.parse(await (await t.videos.get(id))!.text()), { version: version++ });
	};
	const credit = (itemId: string, channelId: string) => {
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at, answered_at) SELECT ?1 || ?2, 'video', ?1, channel_id, ?2, 'accepted', 'o', 1, 2, 1 FROM content_ownership WHERE kind = 'video' AND id = ?1").run(itemId, channelId);
		t.sql.db.prepare("UPDATE collaborations SET (item_at, item_views, item_short, item_listed) = (SELECT created_at, views, is_short, is_public FROM content_ownership WHERE kind = 'video' AND id = item_id) WHERE item_id = ?").run(itemId);
	};
	const page = async (query = '') => {
		const { status, body, text } = await t.call('viewer', 'GET', `${FEED}?${query}`);
		assert.equal(status, 200, text);
		return body as { data: Array<{ id: string }>; cursor: string | null; total?: number };
	};
	const ids = (body: { data: Array<{ id: string }> }) => body.data.map((v) => v.id);
	/** To the end; `between` runs after each page */
	const all = async (limit: number, between: (n: number) => Promise<void> | void = () => {}) => {
		const seen: string[] = [];
		let cursor: string | null = null;
		for (let n = 1; n < 60; n++) {
			const body = await page(`limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
			seen.push(...ids(body));
			cursor = body.cursor;
			if (!cursor) return seen;
			await between(n);
		}
		throw new Error('never ends');
	};
	return { ...t, add, credit, page, ids, all };
}

/** Twelve videos: three share one moment, x's c1..c4 are credited to a followed channel, c3 to both, and x9 to none. */
async function filled(options: { on?: boolean } = {}) {
	const t = await world(options);
	const videos: Array<[string, string, number]> = [['o1', 'f1', 1], ['c1', 'x', 2], ['o2', 'f2', 3], ['s2', 'f1', 5], ['s1', 'f2', 5], ['c2', 'x', 5], ['x9', 'x', 6], ['o3', 'f1', 7], ['c3', 'x', 8], ['o4', 'f2', 9], ['c4', 'x', 10], ['o5', 'f1', 11]];
	for (const [id, ch, n] of videos) await t.add(id, ch, n);
	for (const [id, ch] of [['c1', 'f1'], ['c2', 'f2'], ['c3', 'f1'], ['c3', 'f2'], ['c4', 'f1']]) t.credit(id, ch);
	// f1's own video that credits f2 as well: the own part has it
	t.credit('o3', 'f2');
	return t;
}
const WHOLE = ['o1', 'c1', 'o2', 'c2', 's1', 's2', 'o3', 'c3', 'o4', 'c4', 'o5'];
const OWN = WHOLE.filter((id) => !id.startsWith('c'));

describe('the subscription feed', () => {
	it('holds own and credited videos once, newest first, in pages of any size', async () => {
		const t = await filled();
		for (const limit of [1, 2, 3, 4, 5, 10, 11, 12, 50]) assert.deepEqual(await t.all(limit), WHOLE, `pages of ${limit}`);
		assert.equal((await t.page('limit=11')).cursor, null, 'no empty page at the end');
	});

	it('with the switch off holds the own ones', async () => {
		const t = await filled({ on: false });
		for (const limit of [1, 3, 50]) assert.deepEqual(await t.all(limit), OWN);
	});

	it('no repeat and no gap when a video is published, hidden or loses its credit between two pages', async () => {
		for (const limit of [1, 2, 3, 4]) {
			const published = await filled();
			let n = 0;
			assert.deepEqual(await published.all(limit, () => published.add(`new${n}`, n++ % 2 ? 'f1' : 'f2', -n)), WHOLE, `published, ${limit}`);

			const hidden = await filled();
			// One already shown and one still to come
			assert.deepEqual(await hidden.all(limit, async (at) => { if (at === 1) { await hidden.add('o1', 'f1', 1, { isPublic: false }); await hidden.add('o4', 'f2', 9, { isHidden: true }); } }), WHOLE.filter((id) => id !== 'o4'), `hidden, ${limit}`);

			const ended = await filled();
			const got = await ended.all(limit, (at) => { if (at === 1) ended.sql.db.exec("UPDATE collaborations SET state = 'removed' WHERE item_id IN ('c1', 'c3')"); });
			assert.deepEqual(got.filter((id) => id !== 'c1'), WHOLE.filter((id) => id !== 'c1' && id !== 'c3'), `ended, ${limit}`);
			assert.equal(new Set(got).size, got.length);
		}
	});

	it('a video the index lists and its record hides is left out, and the pages go on', async () => {
		const t = await filled();
		for (const id of ['o2', 'c2']) {
			const record = JSON.parse(await (await t.videos.get(id))!.text());
			await t.videos.put(id, JSON.stringify({ ...record, isPublic: false }));
		}
		assert.deepEqual(await t.all(2), WHOLE.filter((id) => id !== 'o2' && id !== 'c2'));
	});

	it('dates before 1970 are dates like any other, own and credited, from the index and without it', async () => {
		const t = await world();
		const old = (START - Date.parse('1965-03-01T00:00:00Z')) / HOUR;
		const videos: Array<[string, string, number]> = [['o1', 'f1', 1], ['c1', 'x', 2], ['co1', 'x', old], ['oo1', 'f1', old + 1], ['oo2', 'f2', old + 1], ['co2', 'x', old + 2], ['oo3', 'f1', old + 3], ['co3', 'x', old + 4]];
		for (const [id, ch, n] of videos) await t.add(id, ch, n);
		for (const id of ['c1', 'co1', 'co2', 'co3']) t.credit(id, 'f1');
		const whole = videos.map(([id]) => id);
		for (const limit of [1, 2, 3, 4, 5, 8]) assert.deepEqual(await t.all(limit), whole, `pages of ${limit}`);
		const db = t.env.SEARCH_DB;
		const own = whole.filter((id) => !id.startsWith('c'));
		await t.videos.put('undated', JSON.stringify({ ...JSON.parse(await (await t.videos.get('o1'))!.text()), id: 'undated', dateCreated: undefined }));
		t.env.SEARCH_DB = undefined;
		for (const limit of [1, 2, 3]) assert.deepEqual(await t.all(limit), own, `scan, ${limit}`);
		// The credits come back with the index
		assert.deepEqual(await t.all(1, (n) => { t.env.SEARCH_DB = n > 2 ? db : undefined; }), ['o1', 'oo1', 'oo2', 'co2', 'oo3', 'co3']);
	});

	it('a page whose every video is hidden reads on to one that has some, a few pages at most', async () => {
		const t = await filled();
		const hide = async (id: string) => t.videos.put(id, JSON.stringify({ ...JSON.parse(await (await t.videos.get(id))!.text()), isPublic: false }));
		for (const id of ['o1', 'c1', 'o2', 'c2']) await hide(id);
		const first = await t.page('limit=2');
		assert.deepEqual(t.ids(first), ['s1', 's2']);
		assert.deepEqual(await t.all(2), WHOLE.slice(4));
		for (const id of ['s1', 's2']) await hide(id);
		const stopped = await t.page('limit=1');
		assert.deepEqual([t.ids(stopped), feedPosition(stopped.cursor)?.id], [[], 's1'], 'five pages, then the next request goes on');
		for (const id of WHOLE.slice(6)) await hide(id);
		const none = await t.page('limit=5');
		assert.deepEqual([t.ids(none), none.cursor], [[], null], 'the end');
	});

	it('nothing of an owner or a followed channel that is not shown', async () => {
		const t = await filled();
		t.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'x'");
		assert.deepEqual(await t.all(3), OWN);
		t.sql.db.exec("UPDATE search_channels SET visible = 1; UPDATE search_channels SET visible = 0 WHERE id = 'f1'");
		assert.deepEqual((await t.all(3)).filter((id) => id.startsWith('c')), ['c2', 'c3']);
	});

	it('counts no total; the cursor of an older app goes on by offset with one, own videos as before', async () => {
		const t = await filled();
		assert.equal('total' in (await t.page('limit=3')), false);
		const second = await t.page('limit=3&cursor=3');
		assert.deepEqual([t.ids(second), second.cursor, second.total], [OWN.slice(3, 6), '6', OWN.length]);
		const last = await t.page('limit=3&cursor=6');
		assert.deepEqual([t.ids(last), last.cursor], [OWN.slice(6), null]);
		assert.deepEqual(t.ids(await t.page('limit=3&cursor=no%20such')), WHOLE.slice(0, 3));
	});

	it('holds the own videos when the credits can’t be read', async () => {
		const t = await filled();
		t.sql.db.exec('ALTER TABLE collaborations RENAME TO away');
		assert.deepEqual(await t.all(3), OWN);
	});

	it('goes on from its place while the index can’t be read, and back', async () => {
		const t = await filled({ on: false });
		const db = t.env.SEARCH_DB;
		for (const limit of [2, 3]) {
			t.env.SEARCH_DB = db;
			assert.deepEqual(await t.all(limit, (n) => { t.env.SEARCH_DB = n % 2 ? undefined : db; }), OWN);
		}
	});
});

describe('its cursor', () => {
	it('reads back what it wrote, and nothing else', () => {
		for (const position of [{ at: START, id: 'a.b.c' }, { at: 0, id: '1' }, { at: Date.parse('1965-03-01T00:00:00Z'), id: 'old.1' }]) assert.deepEqual(feedPosition(feedCursor(position)), position);
		for (const cursor of ['', '20', 'x', '.id', 'abc.', '-.id', '--1.id', '1-1.id', null, undefined]) assert.equal(feedPosition(cursor), null);
	});
});
