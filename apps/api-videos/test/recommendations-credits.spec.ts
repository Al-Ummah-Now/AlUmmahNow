/** What a collaboration does to suggestions (AUN-958, R16): each credited channel counts as the video's own, the best match once and never their sum. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches, syncSearchDocument } from '@al-ummah/shared-types';
import { channel, setup, useCollaborationsApp } from './collaborations-app';
import { buildProfile, recommendationScore, type DiscoveryVideo } from '../src/lib/discovery';
import { rankPersonal, personalOrder, SUBSCRIPTION_BOOST } from '../src/lib/ranking/personal';
import { CANDIDATE_LIMITS, indexedCandidates } from '../src/lib/recommendations';
import { subscribe } from '../src/lib/subscription-store';

useCollaborationsApp();

const NOW = Date.parse('2026-12-01T00:00:00Z');
const OLD = '2020-01-01T00:00:00.000Z';
const video = (id: string, extra: Partial<DiscoveryVideo> = {}) => ({ id, title: id, category: `cat-${id}`, channelId: `own-${id}`, dateCreated: OLD, ...extra }) as DiscoveryVideo;

/**
 * Each video has words, a category and a channel of its own, so only a channel can bring two together. `seed` is a's
 * and credits b; `of-b` is b's; `with-b` is c's and credits b; `with-both` is c's and credits a and b; `far` shares nothing.
 * `fresh` newer videos of others keep all of them out of the recent candidates.
 */
async function world(options: { on?: boolean; fresh?: number; extra?: Record<string, Record<string, unknown>> } = {}) {
	forgetFeatureSwitches();
	(globalThis as { caches?: unknown }).caches = undefined;
	const t = await setup({ on: options.on });
	for (const id of ['a', 'b', 'c', 'd']) await syncSearchDocument(t.db, 'channel', id, channel(id, `${id}-owner`), { version: Date.now() });
	let version = 100;
	const add = async (id: string, channelId: string, extra: Record<string, unknown> = {}) => {
		await t.video(id, { title: `word${id.replace(/-/g, '')}`, category: `cat-${id}`, channelId, userId: `${channelId}-owner`, isPublic: true, uploadStatus: 'ready', duration: 600, dateCreated: OLD, ...extra });
		await syncSearchDocument(t.db, 'video', id, JSON.parse(await (await t.videos.get(id))!.text()), { version: version++ });
	};
	const credit = (itemId: string, channelId: string) => {
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at, answered_at) SELECT ?1 || ?2, 'video', ?1, channel_id, ?2, 'accepted', 'o', 1, 2, 1 FROM content_ownership WHERE kind = 'video' AND id = ?1").run(itemId, channelId);
		t.sql.db.prepare("UPDATE collaborations SET (item_at, item_views, item_short, item_listed) = (SELECT created_at, views, is_short, is_public FROM content_ownership WHERE kind = 'video' AND id = item_id) WHERE item_id = ?").run(itemId);
	};
	const extra = options.extra ?? {};
	await add('seed', 'a', extra.seed);
	await add('of-b', 'b', extra['of-b']);
	await add('with-b', 'c', extra['with-b']);
	await add('with-both', 'c', extra['with-both']);
	await add('far', 'd', extra.far);
	for (let i = 0; i < (options.fresh ?? 0); i++) await add(`fresh${i}`, 'd', { dateCreated: '2026-11-01T00:00:00.000Z' });
	credit('seed', 'b');
	credit('with-b', 'b');
	credit('with-both', 'a');
	credit('with-both', 'b');
	const get = async (path: string, user: string | null = null) => {
		const res = await t.call(user, 'GET', path);
		assert.equal(res.status, 200, path);
		return res;
	};
	const ids = async (path: string, user: string | null = null) => (await get(path, user)).body.data.map((x: { id: string }) => x.id) as string[];
	return { ...t, add, credit, get, ids };
}

describe('the score', () => {
	const score = (seed: DiscoveryVideo, candidate: DiscoveryVideo) => recommendationScore(candidate, buildProfile([seed]), NOW);

	it('a credited channel counts as the owner’s does, on either side', () => {
		const same = score(video('s', { channelId: 'a' }), video('x', { channelId: 'a' }));
		assert.ok(same > score(video('s', { channelId: 'a' }), video('x')));
		assert.equal(score(video('s', { channelId: 'a' }), video('x', { creditedChannels: ['a'] })), same);
		assert.equal(score(video('s', { creditedChannels: ['a'] }), video('x', { channelId: 'a' })), same);
	});

	it('is the best match, never the sum: more channels rank no higher', () => {
		const seed = video('s', { channelId: 'a', creditedChannels: ['b', 'c'] });
		const one = score(seed, video('x', { channelId: 'a' }));
		assert.equal(score(seed, video('x', { channelId: 'a', creditedChannels: ['b', 'c'] })), one);
		// Two seeds of a and one of b: a's weight, not both
		const profile = buildProfile([video('s1', { channelId: 'a' }), video('s2', { channelId: 'a' }), video('s3', { channelId: 'b' })]);
		assert.equal(recommendationScore(video('x', { channelId: 'b', creditedChannels: ['a'] }), profile, NOW), recommendationScore(video('x', { channelId: 'a' }), profile, NOW));
	});
});

describe('the personal order', () => {
	const rank = (candidates: DiscoveryVideo[], subscribed: string[]) =>
		Object.fromEntries(rankPersonal({ candidates, seeds: [], subscribed: new Set(subscribed), sitePosition: new Map(), watched: new Set(), now: NOW, limit: 10 }).map((x) => [x.id, x.score]));

	it('following any of its channels lifts a video once', () => {
		const scores = rank([video('own', { channelId: 'a' }), video('credited', { creditedChannels: ['a'] }), video('all', { channelId: 'a', creditedChannels: ['b', 'c'] }), video('none', { creditedChannels: ['z'] })], ['a', 'b', 'c']);
		assert.deepEqual(scores, { own: SUBSCRIPTION_BOOST, credited: SUBSCRIPTION_BOOST, all: SUBSCRIPTION_BOOST, none: 0 });
	});

	it('a follower of a credited channel gets the video higher; with the switch off, or the credits unreadable, as before', async () => {
		const scoreOf = async (change: 'on' | 'off' | 'unreadable') => {
			const t = await world({ on: change !== 'off' });
			await subscribe(t.notifications as never, { id: 'b', subscriptions: [] } as never, { userId: 'viewer' }, 1);
			if (change === 'unreadable') t.sql.db.exec('ALTER TABLE collaborations RENAME TO away');
			const order = (await personalOrder(t.env as never, 'viewer', ['far', 'with-b'], NOW))!;
			return (id: string) => order.find((x) => x.id === id)!.score;
		};
		const [on, off, unreadable] = [await scoreOf('on'), await scoreOf('off'), await scoreOf('unreadable')];
		assert.equal(Math.round(on('with-b') - off('with-b')), SUBSCRIPTION_BOOST);
		assert.equal(unreadable('with-b'), off('with-b'));
		assert.equal(on('far'), off('far'));
	});
});

describe('next to a video', () => {
	const FRESH = CANDIDATE_LIMITS.recent + 1;
	const PATH = '/api/recommendations?videoId=seed&limit=50';

	it('come videos of its credited channels and those they are credited on, however old', async () => {
		const t = await world({ fresh: FRESH });
		const list = await t.ids(PATH);
		for (const id of ['of-b', 'with-b', 'with-both']) assert.ok(list.includes(id), id);
		assert.ok(!list.includes('far'));
		assert.equal(new Set(list).size, list.length, 'each once');
	});

	it('the answer names no ranking field', async () => {
		const t = await world();
		for (const path of [PATH, '/api/videos/sections/recommended?seedVideoId=seed&limit=20']) {
			const { text } = await t.get(path);
			assert.ok(text.includes('with-b'), path);
			assert.ok(!text.includes('creditedChannels'), path);
		}
	});

	it('not what ended, is private, or whose owner is hidden', async () => {
		const t = await world({ fresh: FRESH });
		t.sql.db.exec("UPDATE collaborations SET state = 'removed' WHERE item_id = 'with-b'");
		await t.add('with-both', 'c', { isPublic: false });
		assert.deepEqual((await t.ids(PATH)).filter((id) => !id.startsWith('fresh')), ['of-b']);
		const hidden = await world({ fresh: FRESH });
		hidden.sql.db.exec("UPDATE search_channels SET visible = 0 WHERE id = 'c'");
		assert.deepEqual((await hidden.ids(PATH)).filter((id) => !id.startsWith('fresh')), ['of-b']);
	});

	it('beside a video for kids, a credited one for kids only once it was found suitable', async () => {
		const kids = { madeForKids: true };
		const t = await world({ extra: { seed: kids, 'with-b': kids, 'with-both': kids } });
		t.sql.db.exec("UPDATE search_videos SET kids = 1 WHERE id = 'with-b'; UPDATE search_videos SET kids = 2 WHERE id = 'with-both'");
		const list = await t.ids(PATH);
		assert.ok(!list.includes('with-b'));
		assert.ok(list.includes('with-both') && list.includes('of-b'));
	});

	it('with the switch off the list and its scores are as if there were no credits', async () => {
		const answer = async (t: Awaited<ReturnType<typeof world>>) => (await t.get(PATH)).body.data.map((x: { id: string; recommendationScore: number }) => [x.id, Math.round(x.recommendationScore * 100)]);
		const off = await world({ on: false });
		const none = await world();
		none.sql.db.exec('DELETE FROM collaborations');
		assert.deepEqual(await answer(off), await answer(none));
		const on = await answer(await world());
		assert.notDeepEqual(on, await answer(off));
	});

	it('asks at most three channels: every watched video’s own first, a credited one only in a free place', async () => {
		const t = await world();
		for (const id of ['x1', 'x2', 'k1', 'k2']) await t.add(`${id}-video`, id);
		const asked = async (seeds: DiscoveryVideo[]) => {
			const found = (await indexedCandidates(t.db, seeds.map((s) => ({ ...s, title: '' })), false, true)).map((v) => v.id);
			return ['a', 'x1', 'x2', 'k1', 'k2'].filter((id) => found.includes(id === 'a' ? 'seed' : `${id}-video`));
		};
		// Newer videos of others keep them out of the recent ones: what is found was asked for by its channel
		for (let i = 0; i <= CANDIDATE_LIMITS.recent; i++) await t.add(`new${i}`, 'd', { dateCreated: '2026-11-01T00:00:00.000Z' });
		const [first, second, third] = [video('s1', { channelId: 'a', creditedChannels: ['k1', 'k2'] }), video('s2', { channelId: 'x1' }), video('s3', { channelId: 'x2' })];
		assert.deepEqual(await asked([first, second, third]), ['a', 'x1', 'x2']);
		assert.deepEqual(await asked([first, second]), ['a', 'x1', 'k1']);
		assert.deepEqual(await asked([first]), ['a', 'k1', 'k2']);
	});
});
