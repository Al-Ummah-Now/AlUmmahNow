/**
 * The numbers of a video, for a channel credited on it (AUN-958, R22): who gets them, when they end, and what
 * is left out. Through the mounted app.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentScopeFor, forgetFeatureSwitches } from '@al-ummah/shared-types';
import { code, setup, useCollaborationsApp } from './collaborations-app';

useCollaborationsApp();

const RANGE = 'dateFrom=2026-11-01&dateTo=2026-11-03';

async function credited(options: { analytics?: boolean; accept?: boolean } = {}) {
	forgetFeatureSwitches();
	const t = await setup();
	await t.video('v1', { views: 40, duration: 61, isPublic: true, titleLocalized: { ar: 'مرئي' }, dislikes: ['x'] });
	assert.equal((await t.save([{ channelId: 'b', analytics: options.analytics ?? true }])).status, 200);
	const id = t.rows()[0].id as string;
	if (options.accept !== false) assert.equal((await t.call('bee', 'POST', `/api/collaborations/${id}/accept`)).status, 200);
	const insert = t.notifications.raw.prepare("INSERT INTO analytics_daily (entity_type, entity_id, day, metric, dim, value) VALUES ('video', ?, ?, ?, ?, ?)");
	for (const [video, day, metric, dim, value] of [
		['v1', '2026-11-01', 'views', '', 6], ['v1', '2026-11-02', 'views', '', 4], ['v1', '2026-10-01', 'views', '', 90],
		['v1', '2026-11-01', 'watch_time', '', 300], ['v1', '2026-11-01', 'traffic', 'external', 6], ['v1', '2026-11-01', 'external_host', 'private-forum.example', 6],
		['v1', '2026-11-01', 'campaign', 'winter-ad', 6], ['v1', '2026-11-01', 'retention_start', '', 10], ['other', '2026-11-01', 'views', '', 1000],
	] as const) insert.run(video, day, metric, dim, value);
	const read = (user: string | null, which = id) => t.call(user, 'GET', `/api/collaborations/${which}/analytics?${RANGE}`);
	return { ...t, id, read };
}

describe('the analytics of a video, for a credited channel', () => {
	it('its owner and admins get the same numbers as the video’s own page, for this video only', async () => {
		const t = await credited();
		const own = (await t.call('owner', 'GET', `/api/analytics/videos/v1?${RANGE}`)).body;
		for (const user of ['bee', 'bee-admin']) {
			const { status, body, text, cache } = await t.read(user);
			assert.equal(status, 200, text);
			assert.equal(cache, 'private, no-store');
			const { data } = body;
			for (const key of ['title', 'titleLocalized', 'views', 'likes', 'comments', 'watchTime', 'avgViewDuration', 'rangeViews', 'rangeLikes', 'rangeComments', 'totalsUpdatedAt']) assert.deepEqual(data[key], own[key], key);
			assert.deepEqual([data.rangeViews, data.views, data.duration], [10, 100, 61]);
			assert.deepEqual(data.recentMetrics.map((day: any) => day.views), [6, 4, 0]);
			assert.deepEqual(data.retention, (await t.call('owner', 'GET', `/api/analytics/videos/v1/retention?${RANGE}`)).body);
		}
	});

	it('leaves out the linking sites, campaigns, dislikes, subscribers and everyone’s ids', async () => {
		const t = await credited();
		const { text, body } = await t.read('bee');
		assert.deepEqual(Object.keys(body.data.traffic).sort(), ['countries', 'devices', 'languages', 'sources', 'surfaces', 'totalViews']);
		assert.doesNotMatch(text, /private-forum|winter-ad|dislike|subscriber|revenue|userId|engagementRate/i);
		assert.match((await t.call('owner', 'GET', `/api/analytics/videos/v1?${RANGE}`)).text, /private-forum/, 'the video’s own page has them');
	});

	it('are for the credited channel’s owner and admins, not its editors, the video’s team or anyone else', async () => {
		const t = await credited();
		assert.deepEqual(code(await t.read('bee-editor')), [403, 'forbidden']);
		for (const user of ['cee', 'owner', 'editor']) assert.deepEqual(code(await t.read(user)), [404, 'not_found'], user);
		assert.deepEqual(code(await t.read('bee', 'none')), [404, 'not_found']);
		assert.equal((await t.read(null)).status, 401);
	});

	it('are refused while the video’s channel does not share them, and as soon as it stops', async () => {
		const t = await credited({ analytics: false });
		assert.deepEqual(code(await t.read('bee')), [403, 'forbidden']);
		assert.equal((await t.save([{ channelId: 'b', analytics: true }])).status, 200);
		assert.equal((await t.read('bee')).status, 200);
		assert.equal((await t.save([{ channelId: 'b', analytics: false }])).status, 200);
		assert.deepEqual(code(await t.read('bee')), [403, 'forbidden']);
	});

	it('start with the answer and end with the credit, the video or the switch', async () => {
		const waiting = await credited({ accept: false });
		assert.deepEqual(code(await waiting.read('bee')), [404, 'not_found'], 'waiting');
		const ends: Record<string, (t: Awaited<ReturnType<typeof credited>>) => Promise<unknown>> = {
			left: (t) => t.call('bee', 'POST', `/api/collaborations/${t.id}/withdraw`),
			removed: (t) => t.save([]),
			'held by review': (t) => t.video('v1', { review: { status: 'in_review', reviewId: 'r' } }),
			deleted: (t) => t.video('v1', { isDeleted: true }),
			'switch off': async (t) => {
				t.sql.db.exec("UPDATE feature_switches SET enabled = 0, version = 2 WHERE key = 'collaborations'");
				forgetFeatureSwitches();
			},
		};
		for (const [what, end] of Object.entries(ends)) {
			const t = await credited();
			await end(t);
			assert.equal((await t.read('bee')).status, 404, what);
		}
	});

	it('a recording has none of its own', async () => {
		const t = await credited();
		await t.videos.put('livestream:s1', JSON.stringify({ id: 's1', channelId: 'a', userId: 'owner', title: 'Stream', status: 'ended', sessionId: 'sess', isPublic: true, vodUrl: 'https://live.qa.example/hls/sess/vod.m3u8' }));
		t.sql.db.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, analytics, invited_by, invited_at, expires_at) VALUES ('rec', 'stream', 's1', 'a', 'b', 'accepted', 1, 'owner', 1, 2)").run();
		assert.deepEqual(code(await t.read('bee', 'rec')), [404, 'not_found']);
	});

	it('an agent needs the scope for analytics', () => {
		assert.equal(agentScopeFor('GET', '/api/collaborations/x/analytics'), 'analytics:read');
	});
});
