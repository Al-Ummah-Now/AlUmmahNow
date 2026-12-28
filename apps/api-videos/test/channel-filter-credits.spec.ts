/** Lists filtered by a channel hold what it is credited on, and its subscribers see that as new (AUN-958, R15 to R18), through the mounted app. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIEWER_BLOCKS_HEADER, encodeViewerBlocks, forgetFeatureSwitches, syncSearchDocument } from '@al-ummah/shared-types';
import { DAY, channel, setup, useCollaborationsApp } from './collaborations-app';
import { subscribe } from '../src/lib/subscription-store';
import { subscriptionActivity } from '../src/lib/subscription-activity';

useCollaborationsApp();

const START = Date.parse('2026-12-01T00:00:00Z');
const iso = (n: number) => new Date(START - n * DAY / 24).toISOString();
const LONG = { duration: 600, width: 1920, height: 1080, isPublic: true, uploadStatus: 'ready' };
const SHORT = { ...LONG, duration: 30, width: 1080, height: 1920 };
const OWN = { channelId: 'b', userId: 'bee' };

/** b owns `b…`, a owns `a…`; b is credited on `a1`, `a3` and the Short `a5`, not on `a9`. Newest first by number. */
async function world(options: { on?: boolean } = {}) {
	forgetFeatureSwitches();
	(globalThis as { caches?: unknown }).caches = undefined;
	const t = await setup(options);
	let version = 100;
	for (const id of ['a', 'b', 'c']) await syncSearchDocument(t.db, 'channel', id, channel(id, `${id}-owner`), { version: Date.now() });
	const video = async (id: string, over: Record<string, unknown> = {}) => {
		await t.video(id, { ...LONG, title: `Lesson ${id}`, ...over });
		await syncSearchDocument(t.db, 'video', id, JSON.parse(await (await t.videos.get(id))!.text()), { version: version++ });
	};
	const credit = (itemId: string, channelId = 'b', answeredAt = 1) => {
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at, answered_at) SELECT ?1 || ?2, 'video', ?1, channel_id, ?2, 'accepted', 'o', 1, 2, ?3 FROM content_ownership WHERE kind = 'video' AND id = ?1").run(itemId, channelId, answeredAt);
		t.sql.db.prepare("UPDATE collaborations SET (item_at, item_views, item_short, item_listed) = (SELECT created_at, views, is_short, is_public FROM content_ownership WHERE kind = 'video' AND id = item_id) WHERE item_id = ?").run(itemId);
	};
	await video('a1', { dateCreated: iso(1), views: 5 });
	await video('b2', { ...OWN, dateCreated: iso(2), views: 9 });
	await video('a3', { dateCreated: iso(3), views: 7, category: 'education', language: 'ar' });
	await video('b4', { ...OWN, dateCreated: iso(4), views: 1, category: 'education', language: 'ar' });
	await video('a5', { ...SHORT, dateCreated: iso(5), views: 3 });
	await video('a9', { dateCreated: iso(0), views: 99 });
	for (const id of ['a1', 'a3', 'a5']) credit(id);
	const ids = async (path: string, user: string | null = null, headers: Record<string, string> = {}) => {
		const { status, body } = await t.call(user, 'GET', path, undefined, headers);
		assert.equal(status, 200, path);
		return (body.results ?? body.data ?? body).map((x: { id: string }) => x.id) as string[];
	};
	return { ...t, video, credit, ids };
}

describe('search inside a channel', () => {
	it('finds the videos it is credited on, in every order and format; without text its own (the tabs list the rest)', async () => {
		const t = await world();
		const search = (query: string) => t.ids(`/api/search?type=video&channelId=b${query}`);
		assert.deepEqual((await search('&q=lesson')).sort(), ['a1', 'a3', 'a5', 'b2', 'b4']);
		assert.deepEqual(await search('&q=lesson&sort=date'), ['a1', 'b2', 'a3', 'b4', 'a5']);
		assert.deepEqual(await search('&q=lesson&sort=popular'), ['b2', 'a3', 'a1', 'a5', 'b4']);
		assert.deepEqual(await search('&q=lesson&format=short'), ['a5']);
		assert.deepEqual(await search('&q=lesson&sort=date&format=video'), ['a1', 'b2', 'a3', 'b4']);
		assert.deepEqual(await search('&q=lesson&sort=date&category=education&language=ar&duration=medium'), ['a3', 'b4']);
		for (const query of ['', '&sort=popular', '&q=%20', '&q=...']) assert.deepEqual((await search(query)).sort(), ['b2', 'b4'], query);
		// Every kind together, and another channel is as before
		assert.deepEqual((await t.ids('/api/search?q=lesson&channelId=b')).sort(), ['a1', 'a3', 'a5', 'b2', 'b4']);
		assert.deepEqual((await t.ids('/api/search?q=lesson&channelId=a')).sort(), ['a1', 'a3', 'a5', 'a9']);
	});

	it('pages through both without a gap or a repeat', async () => {
		const t = await world();
		for (const query of ['&q=lesson', '&q=lesson&sort=date', '&q=lesson&sort=popular', '&q=lesson&category=education']) {
			const all = await t.ids(`/api/search?type=video&channelId=b${query}`);
			const seen: string[] = [];
			for (let cursor = ''; ; ) {
				const { body } = await t.call(null, 'GET', `/api/search?type=video&channelId=b${query}&limit=2${cursor && `&cursor=${cursor}`}`);
				seen.push(...body.results.map((r: { id: string }) => r.id));
				if (!body.nextCursor) break;
				cursor = body.nextCursor;
			}
			assert.deepEqual(seen, all, query);
		}
	});

	it('finds what a credited video says', async () => {
		const t = await world();
		t.sql.db.exec("INSERT INTO search_transcripts (video_id, language, start_ms, text) VALUES ('a1', 'en', 5000, 'the patience of travellers'), ('a9', 'en', 5000, 'the patience of travellers')");
		t.sql.db.exec('INSERT INTO search_transcripts_fts (rowid, body) SELECT rowid, text FROM search_transcripts');
		const said = async () => (await t.call(null, 'GET', '/api/search?q=patience&type=video&channelId=b')).body.transcripts.map((m: { videoId: string }) => m.videoId);
		assert.deepEqual(await said(), ['a1']);
	});

	it('suggests them while typing only where the search asks; a picker’s list stays the channel’s own', async () => {
		const t = await world();
		const suggest = async (query: string) => (await t.ids(`/api/search/suggestions?types=video&channelId=b&limit=20${query}`)).sort();
		assert.deepEqual(await suggest('&q=lesson&collaborations=true'), ['a1', 'a3', 'a5', 'b2', 'b4']);
		assert.deepEqual(await suggest('&q=lesson'), ['b2', 'b4']);
		assert.deepEqual(await suggest('&collaborations=true'), ['b2', 'b4']);
	});

	it('leaves out what ended, what is hidden and whom the viewer blocked', async () => {
		const t = await world();
		const blocks = { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'a' }] as never) };
		for (const query of ['&q=lesson&sort=date']) {
			assert.deepEqual(await t.ids(`/api/search?type=video&channelId=b${query}`, null, blocks), ['b2', 'b4'], query);
		}
		t.sql.db.exec("UPDATE collaborations SET state = 'removed' WHERE item_id = 'a1'; UPDATE search_videos SET visible = 0 WHERE id = 'a3'");
		for (const query of ['&q=lesson&sort=date']) assert.deepEqual(await t.ids(`/api/search?type=video&channelId=b${query}`), ['b2', 'b4', 'a5'], query);
	});
});

describe('GET /api/videos and the recent videos of a channel', () => {
	it('a visitor gets what the channel’s tabs hold; its owner gets its own', async () => {
		const t = await world();
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20'), ['a1', 'b2', 'a3', 'b4', 'a5']);
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20&sort=views'), ['b2', 'a3', 'a1', 'a5', 'b4']);
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20&format=short'), ['a5']);
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20&format=video&q=LESSON%20a'), ['a1', 'a3']);
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20', 'bee'), ['b2', 'b4']);
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20', 'bee-admin', { channelId: 'b' }), ['b2', 'b4']);
		// The filters the credits have no index for list the channel's own
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20&category=education'), ['b4']);
		// The channel's own choice (R14)
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: false, whoCanInvite: 'anyone' } })));
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20'), ['b2', 'b4']);
	});

	it('a moderator acting for the channel gets its own public videos: no credits and nothing private', async () => {
		const t = await world();
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { members: [{ userId: 'bee-mod', role: 'moderator' }, { userId: 'bee-editor', role: 'editor' }] })));
		await t.video('b6', { ...LONG, ...OWN, isPublic: false, dateCreated: iso(6) });
		const list = (user: string, query = '') => t.ids(`/api/videos?channelId=b&limit=20${query}`, user, { channelId: 'b' });
		for (const query of ['', '&filter=public', '&sort=views']) assert.deepEqual((await list('bee-mod', query)).sort(), ['b2', 'b4'], query);
		assert.deepEqual(await list('bee-mod', '&filter=private'), []);
		// The private one is there for a role that may see it, and the credits for the same person not acting for the channel
		assert.deepEqual((await list('bee-editor')).sort(), ['b2', 'b4', 'b6']);
		assert.deepEqual(await t.ids('/api/videos?channelId=b&limit=20', 'bee-mod'), ['a1', 'b2', 'a3', 'b4', 'a5']);
	});

	it('a credit opens no private video, not to the credited channel’s editors and not to its owner', async () => {
		const t = await world();
		await t.video('a1', { isPublic: false, dateCreated: iso(1) });
		// As if the index had not heard of it yet
		t.sql.db.exec("UPDATE collaborations SET item_listed = 1");
		for (const [user, headers] of [[null, {}], ['owner', {}], ['bee-editor', { channelId: 'b' }]] as const) {
			assert.ok(!(await t.ids('/api/videos?channelId=b&limit=20', user, headers)).includes('a1'), String(user));
		}
		assert.ok(!(await t.ids('/api/videos/sections/recent?channelId=b')).includes('a1'));
	});

	it('recent videos: with its credits, in pages, also from an offset an older page still holds', async () => {
		const t = await world();
		assert.deepEqual(await t.ids('/api/videos/sections/recent?channelId=b'), ['a1', 'b2', 'a3', 'b4', 'a5']);
		const seen: string[] = [];
		for (let cursor = ''; ; ) {
			const { body } = await t.call(null, 'GET', `/api/videos/sections/recent?channelId=b&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
			seen.push(...body.data.map((v: { id: string }) => v.id));
			if (!body.cursor) break;
			cursor = body.cursor;
		}
		assert.deepEqual(seen, ['a1', 'b2', 'a3', 'b4', 'a5']);
		assert.deepEqual(await t.ids(`/api/videos/sections/recent?channelId=b&cursor=${encodeURIComponent(btoa(JSON.stringify({ offset: 1 })))}`), ['b4']);
	});

	it('recent videos: none where the channel keeps them off its tabs; the search still finds them', async () => {
		const t = await world();
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: false, whoCanInvite: 'anyone' } })));
		assert.deepEqual(await t.ids('/api/videos/sections/recent?channelId=b'), ['b2', 'b4']);
		assert.equal((await t.ids('/api/search?type=video&channelId=b&q=lesson')).length, 5);
	});

	it('recent videos: the next page never repeats the first, whatever happened in between', async () => {
		const next = async (t: Awaited<ReturnType<typeof world>>) => encodeURIComponent((await t.call(null, 'GET', '/api/videos/sections/recent?channelId=b&limit=2')).body.cursor);
		const page = (cursor: string) => `/api/videos/sections/recent?channelId=b&limit=2&cursor=${cursor}`;
		for (const [change, left] of [
			['the switch went off', ['b4']],
			['the channel turned them off', ['b4']],
			['the index failed', []],
			['the index is gone', []],
		] as const) {
			const t = await world();
			const cursor = await next(t);
			assert.deepEqual(await t.ids(page(cursor)), ['a3', 'b4']);
			if (change === 'the switch went off') { t.sql.db.exec("UPDATE feature_switches SET enabled = 0 WHERE key = 'collaborations'"); forgetFeatureSwitches(); }
			if (change === 'the channel turned them off') await t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: false, whoCanInvite: 'anyone' } })));
			if (change === 'the index failed') t.sql.db.exec('ALTER TABLE content_ownership RENAME TO away');
			if (change === 'the index is gone') t.env.SEARCH_DB = undefined;
			assert.deepEqual(await t.ids(page(cursor)), left, change);
		}
	});

	it('recent videos without a channel: its credits are left out with it', async () => {
		const t = await world();
		assert.deepEqual(await t.ids('/api/videos/sections/recent?excludeChannels=b&excludeChannels=c'), ['a9']);
		assert.deepEqual(await t.ids('/api/videos/sections/recent?excludeChannels=c&excludeChannels=x'), ['a9', 'a1', 'b2', 'a3', 'b4', 'a5']);
	});
});

describe('the new dot', () => {
	const NOW = START + 3_600_000;
	const activity = async (t: Awaited<ReturnType<typeof world>>) => (await subscriptionActivity(t.env as never, 'viewer', ['b'], NOW))![0];

	it('lights for a credit accepted before the video came out, once, and not for a blocked or hidden owner', async () => {
		const t = await world();
		await subscribe(t.notifications as never, { id: 'b', subscriptions: [] } as never, { userId: 'viewer' }, Date.parse(iso(2)) + 1);
		assert.deepEqual([(await activity(t)).latestVideoAt, (await activity(t)).hasNew], [Date.parse(iso(1)), true]);
		t.sql.db.exec("INSERT INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES ('viewer', 'channel', 'a', 1)");
		assert.deepEqual([(await activity(t)).latestVideoAt, (await activity(t)).hasNew], [Date.parse(iso(2)), false]);
		t.sql.db.exec("DELETE FROM viewer_blocks; UPDATE search_channels SET visible = 0 WHERE id = 'a'");
		assert.equal((await activity(t)).hasNew, false);
		t.sql.db.exec(`UPDATE search_channels SET visible = 1; UPDATE collaborations SET answered_at = ${Date.parse(iso(1)) + 1} WHERE item_id = 'a1'`);
		assert.equal((await activity(t)).hasNew, false, 'joined after it was out');
	});
});

describe('with the switch off', () => {
	it('every list is as before', async () => {
		const t = await world({ on: false });
		for (const path of ['/api/search?type=video&channelId=b', '/api/search?type=video&channelId=b&q=lesson&sort=date', '/api/search/suggestions?types=video&channelId=b&q=lesson&collaborations=true', '/api/videos?channelId=b&limit=20', '/api/videos/sections/recent?channelId=b']) {
			assert.deepEqual((await t.ids(path)).sort(), ['b2', 'b4'], path);
		}
		assert.ok((await t.ids('/api/videos/sections/recent?excludeChannels=b&excludeChannels=c')).includes('a1'));
		assert.equal((await subscriptionActivity(t.env as never, 'viewer', ['b'], START))![0].latestVideoAt, Date.parse(iso(2)));
	});
});
