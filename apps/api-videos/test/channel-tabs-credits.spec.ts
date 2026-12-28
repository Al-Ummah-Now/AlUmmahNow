/** What a channel is credited on, on its own Videos, Shorts and Live tabs (AUN-958, R11, R14, R18, R27), through the mounted app. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIEWER_BLOCKS_HEADER, encodeViewerBlocks, acceptCollaborationStatement, forgetFeatureSwitches, inviteCollaboratorStatement, syncLiveMetadata, syncOwnership, syncSearchDocument } from '@al-ummah/shared-types';
import { DAY, channel, setup, useCollaborationsApp } from './collaborations-app';
import { MemoryBucket } from './helpers';
import { runOwnershipPass } from '../src/lib/search/ownership';

useCollaborationsApp();

const START = Date.parse('2026-12-01T00:00:00Z');
const iso = (n: number) => new Date(START - n * DAY / 24).toISOString();
const LONG = { duration: 600, width: 1920, height: 1080, isPublic: true, uploadStatus: 'ready' };
const SHORT = { ...LONG, duration: 30, width: 1080, height: 1920 };
const RECORDING = { userId: 'owner', status: 'ended', isPublic: true, vodUrl: 'https://x.example/v.m3u8', currentViewers: 0, peakViewers: 0, tags: [] };

/** b owns `b…`, a owns `a…`; b is credited on what `credit` names. */
async function world(options: { on?: boolean } = {}) {
	forgetFeatureSwitches();
	const t = await setup(options);
	let version = 100;
	for (const id of ['a', 'b', 'c', 'd']) await syncSearchDocument(t.db, 'channel', id, channel(id, `${id}-owner`, { nameLocalized: { en: `Name ${id}`, ar: `قناة ${id}` }, avatarUrl: `https://img.example/${id}.jpg` }), { version: Date.now() });
	Object.assign(t.env, { channel_tabs: new MemoryBucket(), channel_sections: new MemoryBucket() });
	const credit = async (itemId: string, itemKind: 'video' | 'stream' = 'video') => {
		const id = `credit-${itemId}`;
		await inviteCollaboratorStatement(t.db, { id, itemKind, itemId, ownerChannelId: 'a', channelId: 'b', position: 0, analytics: false, invitedBy: 'owner', limit: 10 }, Date.now()).run();
		const { meta } = (await acceptCollaborationStatement(t.db, id, 'bee', Date.now()).run()) as { meta: { changes: number } };
		assert.ok(meta.changes, `${itemId} is credited`);
	};
	const stream = async (id: string, channelId: string, over: Record<string, unknown> = {}) => {
		const record = { ...RECORDING, id, channelId, title: `Stream ${id}`, dateCreated: iso(1), dateModified: iso(1), actualStartTime: iso(1), actualEndTime: iso(0), ...over };
		await t.videos.put(`livestream:${id}`, JSON.stringify(record));
		await syncLiveMetadata(t.db, id, record, version++);
		await syncOwnership(t.db, 'stream', id, record, Date.now(), version++);
	};
	const list = async (tab: string, query = '', user: string | null = null, headers: Record<string, string> = {}) => (await t.call(user, 'GET', `/api/channels/b/${tab}?limit=50${query}`, undefined, headers)).body;
	const ids = async (tab: string, query = '', user: string | null = null, headers: Record<string, string> = {}) => (await list(tab, query, user, headers)).data.map((v: { id: string }) => v.id);
	return { ...t, credit, stream, list, ids };
}

/** Installed Android apps read `counts` as a map of numbers: anything else in it leaves the channel page without an answer. */
const numbersOnly = (counts: Record<string, unknown>) => assert.deepEqual(Object.entries(counts).filter(([, n]) => typeof n !== 'number'), []);

describe('a channel’s tabs with what it is credited on', () => {
	it('Videos and Shorts hold them in their place, under the name of their own channel', async () => {
		const t = await world();
		await t.video('b1', { ...LONG, channelId: 'b', userId: 'bee', dateCreated: iso(1), views: 1 });
		await t.video('a2', { ...LONG, dateCreated: iso(2), views: 9 });
		await t.video('b3', { ...LONG, channelId: 'b', userId: 'bee', dateCreated: iso(3), views: 5 });
		await t.video('a4', { ...SHORT, dateCreated: iso(4) });
		await t.video('a5', { ...LONG, dateCreated: iso(5) });
		for (const id of ['a2', 'a4']) await t.credit(id);
		assert.deepEqual(await t.ids('videos'), ['b1', 'a2', 'b3']);
		assert.deepEqual(await t.ids('videos', '&sort=oldest'), ['b3', 'a2', 'b1']);
		assert.deepEqual(await t.ids('videos', '&sort=popular'), ['a2', 'b3', 'b1']);
		assert.deepEqual(await t.ids('shorts'), ['a4']);
		const [own, credited] = (await t.list('videos')).data;
		assert.deepEqual([own.channelId, own.channelName, own.collaborators], ['b', 'Name b', undefined]);
		assert.deepEqual([credited.channelId, credited.channelName, credited.channelNameLocalized.ar, credited.collaborators.map((c: { id: string }) => c.id)], ['a', 'Name a', 'قناة a', ['b']]);
		assert.match(credited.channelAvatarUrl, /a\.jpg/);
	});

	it('nobody sees there what they could not see anyway, not even the credited channel’s team', async () => {
		const t = await world();
		const cases: Record<string, Record<string, unknown>> = {
			priv: { isPublic: false }, hidden: { isHidden: true }, deleted: { isDeleted: true }, processing: { uploadStatus: 'processing' }, held: { review: { state: 'pending', status: 'pending' } },
		};
		for (const [id, over] of Object.entries(cases)) {
			// Listed when it was credited; the record says otherwise now, before the index heard of it
			await t.video(id, { ...LONG, dateCreated: iso(1) });
			await t.credit(id);
			await t.video(id, { ...LONG, dateCreated: iso(1), ...over }, false);
		}
		await t.video('mine', { ...LONG, channelId: 'b', userId: 'bee', isPublic: false, dateCreated: iso(2) });
		assert.deepEqual(await t.ids('videos'), []);
		assert.deepEqual(await t.ids('videos', '', 'bee'), ['mine'], 'the owner sees their own private one only');
	});

	it('an owner whose channel is not shown takes its videos off, without a read of them', async () => {
		const t = await world();
		await t.video('a1', { ...LONG, dateCreated: iso(1) });
		await t.stream('s1', 'a');
		await t.credit('a1');
		await t.credit('s1', 'stream');
		assert.deepEqual([await t.ids('videos'), await t.ids('live')], [['a1'], ['s1']]);
		t.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'a'");
		const read: string[] = [];
		const get = t.videos.get.bind(t.videos);
		t.videos.get = ((key: string) => (read.push(key), get(key))) as never;
		assert.deepEqual([await t.ids('videos'), await t.ids('live')], [[], []]);
		assert.deepEqual(read, []);
	});

	it('a video that went to another channel is not shown under the old name', async () => {
		const t = await world();
		await t.video('a1', { ...LONG, dateCreated: iso(1) });
		await t.credit('a1');
		await t.video('a1', { ...LONG, dateCreated: iso(1), channelId: 'c' }, false);
		assert.deepEqual(await t.ids('videos'), []);
	});

	it('the Live tab holds the recordings among its past streams, never a stream on air', async () => {
		const t = await world();
		await t.stream('b-live', 'b', { userId: 'bee', status: 'live', actualStartTime: iso(0), actualEndTime: undefined, vodUrl: undefined });
		await t.stream('b-old', 'b', { userId: 'bee', actualEndTime: iso(5) });
		await t.stream('b-new', 'b', { userId: 'bee', actualEndTime: iso(1) });
		await t.stream('a-mid', 'a', { actualEndTime: iso(3) });
		await t.stream('a-priv', 'a', { actualEndTime: iso(2) });
		for (const id of ['a-mid', 'a-priv']) await t.credit(id, 'stream');
		// Private now, and the index has not heard of it
		await t.videos.put('livestream:a-priv', JSON.stringify({ ...RECORDING, id: 'a-priv', channelId: 'a', title: 'x', isPublic: false, isPrivate: true, dateCreated: iso(1), actualStartTime: iso(3), actualEndTime: iso(2) }));
		for (const user of [null, 'bee']) assert.deepEqual(await t.ids('live', '', user), ['b-live', 'b-new', 'a-mid', 'b-old'], String(user));
		assert.deepEqual(await t.ids('live', '&active=true'), ['b-live']);
		const shown = (await t.list('live')).data.find((s: { id: string }) => s.id === 'a-mid');
		assert.deepEqual([shown.channelName, shown.collaborators[0].id], ['Name a', 'b']);
		// One at a time: the same list
		const paged: string[] = [];
		let cursor = '';
		do {
			const page = (await t.call(null, 'GET', `/api/channels/b/live?limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).body;
			paged.push(...page.data.map((s: { id: string }) => s.id));
			cursor = page.cursor;
		} while (cursor);
		assert.deepEqual(paged, ['b-live', 'b-new', 'a-mid', 'b-old']);
	});

	it('leaves out what a channel the viewer blocked published', async () => {
		const t = await world();
		await t.video('a1', { ...LONG, dateCreated: iso(1) });
		await t.stream('s1', 'a');
		await t.credit('a1');
		await t.credit('s1', 'stream');
		const blocks = { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'a' }] as never) };
		for (const tab of ['videos', 'live']) assert.deepEqual(await t.ids(tab, '', null, blocks), [], tab);
	});

	it('is as before with the switch off, or when the channel keeps them off its tabs', async () => {
		for (const how of ['switch', 'setting']) {
			const t = await world({ on: how !== 'switch' });
			await t.video('a1', { ...LONG, dateCreated: iso(1) });
			await t.stream('s1', 'a');
			await t.credit('a1');
			await t.credit('s1', 'stream');
			for (const kind of ['channel', 'video'] as const) await runOwnershipPass(t.env as never, kind);
			if (how === 'setting') await t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: false, whoCanInvite: 'anyone' } })));
			for (const tab of ['videos', 'shorts', 'live']) assert.deepEqual(await t.ids(tab), [], `${how} ${tab}`);
			const { counts, hasCollaborations } = (await t.call(null, 'GET', '/api/channels/b/tabs')).body;
			assert.deepEqual([counts.videos, hasCollaborations], [0, undefined]);
			numbersOnly(counts);
		}
	});

	it('collaborations=false lists its own only, in the order and pages it always had (a scholar site)', async () => {
		const t = await world();
		await t.video('b1', { ...LONG, channelId: 'b', userId: 'bee', dateCreated: iso(1) });
		await t.video('a2', { ...LONG, dateCreated: iso(0) });
		await t.video('a3', { ...SHORT, dateCreated: iso(0) });
		for (const id of ['a2', 'a3']) await t.credit(id);
		assert.deepEqual([await t.ids('videos'), await t.ids('shorts')], [['a2', 'b1'], ['a3']]);
		assert.deepEqual([await t.ids('videos', '&collaborations=false'), await t.ids('shorts', '&collaborations=false')], [['b1'], []]);
	});

	it('the tabs say where there are some, and count its own only (R18)', async () => {
		const t = await world();
		for (const kind of ['channel', 'video'] as const) await runOwnershipPass(t.env as never, kind);
		await t.video('a1', { ...SHORT, dateCreated: iso(1) });
		await t.credit('a1');
		const { counts, hasCollaborations } = (await t.call(null, 'GET', '/api/channels/b/tabs')).body;
		assert.deepEqual([counts.videos, counts.shorts, counts.live], [0, 0, 0]);
		numbersOnly(counts);
		assert.deepEqual(hasCollaborations, { videos: false, shorts: true, live: false });
	});

	it('pages of any size give each once and in order, while others are published and removed', async () => {
		const t = await world();
		const all: Array<{ id: string; at: number; views: number }> = [];
		for (let n = 0; n < 60; n++) {
			const own = n % 3 === 0;
			const id = `${own ? 'b' : 'a'}${String((n * 37) % 60).padStart(2, '0')}`;
			// Several share a date and a number of views, own and credited alike
			const at = Math.floor(n / 4);
			await t.video(id, { ...LONG, ...(own ? { channelId: 'b', userId: 'bee' } : {}), dateCreated: iso(at), views: n % 7 });
			if (!own) await t.credit(id);
			all.push({ id, at: -at, views: n % 7 });
		}
		const by = (key: 'at' | 'views', sign: number) => [...all].sort((x, y) => sign * (x[key] - y[key] || (x.id < y.id ? -1 : 1))).map((v) => v.id);
		for (const [sort, want] of [['latest', by('at', -1)], ['oldest', by('at', 1)], ['popular', by('views', -1)]] as const) {
			for (const limit of [1, 7, 30]) {
				const got: string[] = [];
				let cursor = '';
				do {
					const page = (await t.call(null, 'GET', `/api/channels/b/videos?limit=${limit}&sort=${sort}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).body;
					got.push(...page.data.map((v: { id: string }) => v.id));
					cursor = page.cursor;
				} while (cursor);
				assert.deepEqual(got, want, `${sort} by ${limit}`);
			}
		}
		const first = (await t.call(null, 'GET', '/api/channels/b/videos?limit=20')).body;
		await t.video('new', { ...LONG, dateCreated: iso(-1) });
		await t.credit('new');
		const gone = by('at', -1)[5];
		t.sql.db.prepare("UPDATE collaborations SET state = 'removed' WHERE item_id = ?").run(gone);
		const rest = (await t.call(null, 'GET', `/api/channels/b/videos?limit=100&cursor=${encodeURIComponent(first.cursor)}`)).body;
		assert.deepEqual([...first.data, ...rest.data].map((v: { id: string }) => v.id), by('at', -1));
	});

	it('an offset of an older app goes on without repeating a video', async () => {
		const t = await world();
		for (let n = 0; n < 6; n++) {
			await t.video(`x${n}`, { ...LONG, ...(n % 2 ? {} : { channelId: 'b', userId: 'bee' }), dateCreated: iso(n) });
			if (n % 2) await t.credit(`x${n}`);
		}
		const page = (await t.call(null, 'GET', '/api/channels/b/videos?limit=1&cursor=idx:1')).body;
		assert.deepEqual(page.data.map((v: { id: string }) => v.id), ['x2']);
		assert.deepEqual(await t.ids('videos', `&cursor=${encodeURIComponent(page.cursor)}`), ['x3', 'x4', 'x5']);
	});

	it('what is made for kids says so beside its names on each tab, and names are kept for a minute at most', async () => {
		const t = await world();
		await t.video('long', { ...LONG, madeForKids: true });
		await t.video('short', { ...SHORT, madeForKids: true });
		await t.stream('rec', 'a', { madeForKids: true });
		for (const id of ['long', 'short']) await t.credit(id);
		await t.credit('rec', 'stream');
		for (const [tab, id] of [['videos', 'long'], ['shorts', 'short'], ['live', 'rec']]) {
			const { body, cache } = await t.call(null, 'GET', `/api/channels/b/${tab}`);
			const [item] = body.data;
			assert.deepEqual([item.id, item.collaborators?.[0].id, item.madeForKids], [id, 'b', true], tab);
			assert.ok(Number(/public.*max-age=(\d+)/.exec(cache ?? '')?.[1] ?? 0) <= 60, `${tab}: ${cache}`);
		}
	});

	it('one read of the index for the credits of a page, and one record for each video on it', async () => {
		const t = await world();
		for (let n = 0; n < 40; n++) {
			await t.video(`a${n + 10}`, { ...LONG, dateCreated: iso(n) });
			await t.credit(`a${n + 10}`);
		}
		t.sql.trace = [];
		let records = 0;
		const get = t.videos.get.bind(t.videos);
		t.videos.get = ((key: string) => (records++, get(key))) as never;
		assert.equal((await t.call(null, 'GET', '/api/channels/b/videos?limit=24')).body.data.length, 24);
		assert.equal(records, 24);
		assert.equal(t.sql.trace.filter((q: { sql: string }) => q.sql.includes('FROM collaborations')).length, 1);
	});
});

describe('the Collaborations section of a channel’s Home tab', () => {
	const sectionsOf = async (t: Awaited<ReturnType<typeof world>>, user: string | null = null, headers: Record<string, string> = {}) => (await t.call(user, 'GET', '/api/channels/b/sections/populated?limit=50', undefined, headers)).body.result.sections as Array<Record<string, any>>;
	const add = (t: Awaited<ReturnType<typeof world>>, extra: Record<string, unknown> = {}) => t.call('bee', 'POST', '/api/channels/b/sections', { type: 'collaborations', title: 'Together', ...extra });
	const idsOf = (section: Record<string, any> | undefined) => section && [section.populatedContent.videos ?? [], section.populatedContent.streams ?? []].map((list: Array<{ id: string }>) => list.map((x) => x.id));

	it('fills itself with the newest videos, Shorts and recordings of others, under their own channel’s name', async () => {
		const t = await world();
		await t.video('mine1', { ...LONG, channelId: 'b', userId: 'bee', dateCreated: iso(0) });
		await t.video('a1', { ...LONG, dateCreated: iso(1) });
		await t.stream('s2', 'a', { actualEndTime: iso(2) });
		await t.video('a3', { ...SHORT, dateCreated: iso(3) });
		await t.video('a4', { ...LONG, dateCreated: iso(4) });
		for (const id of ['a1', 'a3', 'a4']) await t.credit(id);
		await t.credit('s2', 'stream');
		assert.equal((await add(t, { itemCount: 3 })).status, 201);
		assert.equal((await add(t)).status, 409, 'one per channel');
		const [section] = await sectionsOf(t);
		// Three in all, whichever they are
		assert.deepEqual(idsOf(section), [['a1', 'a3'], ['s2']]);
		const [video, stream] = [section.populatedContent.videos[0], section.populatedContent.streams[0]];
		assert.deepEqual([video.channelName, video.collaborators[0].id, stream.channelName, stream.collaborators[0].id], ['Name a', 'b', 'Name a', 'b']);
		// What a client puts the two lists in one row by
		assert.deepEqual([video.publishedAt ?? video.dateCreated, stream.actualEndTime], [iso(1), iso(2)]);
		// The channel's choice is about its tabs (R14)
		await t.channels.put('b', JSON.stringify(channel('b', 'bee', { collaborationSettings: { showInTabs: false, whoCanInvite: 'anyone' } })));
		assert.deepEqual(idsOf((await sectionsOf(t))[0]), [['a1', 'a3'], ['s2']]);
	});

	it('holds only what anyone may see, and nothing of a channel the viewer blocked', async () => {
		const t = await world();
		for (const [id, over] of Object.entries({ open: {}, priv: { isPublic: false }, held: { review: { state: 'pending', status: 'pending' } }, moved: { channelId: 'c' } })) {
			await t.video(id, { ...LONG, dateCreated: iso(1) });
			await t.credit(id);
			await t.video(id, { ...LONG, dateCreated: iso(1), ...over }, false);
		}
		await t.stream('s1', 'a');
		await t.credit('s1', 'stream');
		await t.videos.put('livestream:s1', JSON.stringify({ ...RECORDING, id: 's1', channelId: 'a', title: 'x', isPublic: false, isPrivate: true, dateCreated: iso(1), actualStartTime: iso(1), actualEndTime: iso(0) }));
		await add(t);
		for (const user of [null, 'bee']) assert.deepEqual(idsOf((await sectionsOf(t, user))[0]), [['open'], []], String(user));
		const blocks = { [VIEWER_BLOCKS_HEADER]: encodeViewerBlocks([{ kind: 'channel', id: 'a' }] as never) };
		assert.deepEqual((await sectionsOf(t, null, blocks)).flatMap((s) => idsOf(s)!.flat()), []);
		t.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'a'");
		assert.deepEqual(await sectionsOf(t), []);
	});

	it('says what is made for kids beside its names', async () => {
		const t = await world();
		await t.video('a1', { ...LONG, madeForKids: true });
		await t.stream('s1', 'a', { madeForKids: true, titleLocalized: { en: 'Lesson', ar: 'درس' } });
		await t.credit('a1');
		await t.credit('s1', 'stream');
		await add(t);
		const { videos, streams } = (await sectionsOf(t))[0].populatedContent;
		assert.deepEqual([videos[0], streams[0]].map((x) => [x.collaborators[0].id, x.madeForKids]), [['b', true], ['b', true]]);
		assert.deepEqual([streams[0].titleLocalized.ar, streams[0].channelNameLocalized.ar], ['درس', 'قناة a']);
	});

	it('has a title that an app from before the section can show, also from the kept answer', async () => {
		const t = await world();
		await t.video('a1', { ...LONG, dateCreated: iso(1) });
		await t.credit('a1');
		await add(t, { title: 'collaborations section' });
		const app = { 'X-AUN-Client': 'aun-ios/0.1.28 (iOS 26.0)' };
		const titles = async (headers: Record<string, string>, user: string | null = null) => (await sectionsOf(t, user, headers)).map((s) => s.title);
		const store = new Map<string, string>();
		const before = (globalThis as { caches?: unknown }).caches;
		(globalThis as { caches?: unknown }).caches = {
			default: {
				match: async (url: string) => (store.has(url) ? new Response(store.get(url)) : undefined),
				put: async (url: string, res: Response) => void store.set(url, await res.text()),
				delete: async (url: string) => store.delete(url),
			},
		};
		try {
			for (const round of ['built', 'kept']) {
				assert.deepEqual(await titles({ ...app, 'Accept-Language': 'ar-EG,en;q=0.8' }), ['التعاونات'], round);
				assert.deepEqual(await titles({ ...app, 'Accept-Language': 'fr' }), ['Collaborations'], round);
				assert.deepEqual(await titles({ ...app, 'X-App-Locale': 'ar', 'Accept-Language': 'en' }), ['التعاونات'], round);
				assert.deepEqual(await titles({}), ['collaborations section'], 'the website has its own word');
			}
			assert.equal(store.size, 1);
		} finally {
			(globalThis as { caches?: unknown }).caches = before;
		}
		assert.deepEqual((await sectionsOf(t, null, app))[0].titleLocalized, { en: 'Collaborations', ar: 'التعاونات' });
		assert.deepEqual(await titles(app, 'bee'), ['collaborations section'], 'an editor would save it as its own');
		const named = await world();
		await named.video('a1', { ...LONG, dateCreated: iso(1) });
		await named.credit('a1');
		await add(named);
		assert.equal((await sectionsOf(named, null, app))[0].title, 'Together', 'a title of its own stays');
	});

	it('with the switch off cannot be added, and one from before is gone for its owner too', async () => {
		const t = await world();
		await t.video('a1', { ...LONG, dateCreated: iso(1) });
		await t.credit('a1');
		await add(t);
		assert.equal((await sectionsOf(t, 'bee')).length, 1);
		t.sql.db.exec("UPDATE feature_switches SET enabled = 0 WHERE key = 'collaborations'");
		forgetFeatureSwitches();
		assert.deepEqual([await sectionsOf(t), await sectionsOf(t, 'bee')], [[], []]);
		assert.deepEqual((await t.call('bee', 'GET', '/api/channels/b/sections')).body.result.sections, []);
		const refused = await add(t);
		assert.deepEqual([refused.status, refused.body.code], [404, 'feature_off']);
	});

	it('a channel that is taken off or leaves is gone from the kept answer at once', async () => {
		const store = new Map<string, string>();
		const before = (globalThis as { caches?: unknown }).caches;
		(globalThis as { caches?: unknown }).caches = {
			default: {
				match: async (url: string | Request) => (store.has(typeof url === 'string' ? url : url.url) ? new Response(store.get(typeof url === 'string' ? url : url.url)) : undefined),
				put: async (url: string | Request, res: Response) => void store.set(typeof url === 'string' ? url : url.url, await res.text()),
				delete: async (url: string | Request) => store.delete(typeof url === 'string' ? url : url.url),
			},
		};
		try {
			for (const how of ['removed', 'left']) {
				const t = await world();
				store.clear();
				await t.video('a1', { ...LONG, dateCreated: iso(1) });
				await t.credit('a1');
				await t.video('a2', { ...LONG, dateCreated: iso(2) });
				await t.credit('a2');
				await add(t);
				assert.deepEqual(idsOf((await sectionsOf(t))[0]), [['a1', 'a2'], []]);
				assert.ok([...store.keys()].some((key) => key.includes('channel-sections')), 'the answer is kept');
				const res = how === 'removed' ? await t.save([], { id: 'a1' }) : await t.call('bee', 'POST', '/api/collaborations/credit-a1/withdraw');
				assert.equal(res.status, 200, how);
				assert.deepEqual(idsOf((await sectionsOf(t))[0]), [['a2'], []], how);
			}
		} finally {
			(globalThis as { caches?: unknown }).caches = before;
		}
	});

	it('two bounded reads of the index, and one record for each item shown', async () => {
		const t = await world();
		for (let n = 0; n < 40; n++) {
			await t.video(`a${n + 10}`, { ...(n % 2 ? LONG : SHORT), dateCreated: iso(n) });
			await t.credit(`a${n + 10}`);
		}
		await add(t, { itemCount: 12 });
		t.sql.trace = [];
		let records = 0;
		const get = t.videos.get.bind(t.videos);
		t.videos.get = ((key: string) => (records++, get(key))) as never;
		assert.equal((await sectionsOf(t))[0].populatedContent.videos.length, 12);
		assert.equal(records, 12);
		assert.equal(t.sql.trace.filter((q: { sql: string }) => q.sql.includes('FROM collaborations')).length, 2);
	});
});
