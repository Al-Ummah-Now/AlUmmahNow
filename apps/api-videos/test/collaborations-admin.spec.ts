/** Collaborations in the videos admin: the lists of a video and of a channel, ending one, and the limit (AUN-958), through the mounted app. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COLLABORATOR_LIMIT_KEY, forgetFeatureSwitches } from '@al-ummah/shared-types';
import { clearPlatformLimitsCache } from '../src/lib/platform/limits';
import { DAY, setup, states, useCollaborationsApp } from './collaborations-app';

useCollaborationsApp();
beforeEach(() => {
	forgetFeatureSwitches();
	clearPlatformLimitsCache();
	(globalThis as { caches?: unknown }).caches = undefined;
});

const NOW = Date.now();
const KEY = { 'X-API-Key': 'k'.repeat(40), 'X-Admin-Actor': 'staff' };
const REASON = 'Asked for by both channels';

async function world(options: { on?: boolean } = {}) {
	const t = await setup(options);
	await (t.env.profiles as { put(k: string, v: string): Promise<unknown> }).put('owner', JSON.stringify({ id: 'owner', displayName: 'Maryam' }));
	const admin = (method: string, path: string, body?: unknown) => t.call(null, method, `/internal/admin${path}`, body, KEY);
	const list = async (path: string, cursor?: string | null) => (await admin('GET', `${path}/collaborations${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)).body.result as { items: any[]; cursor: string | null };
	const add = (id: string, channelId: string, state: string, extra: { item?: string; kind?: string; at?: number; by?: string; expires?: number; owner?: string } = {}) => {
		const at = extra.at ?? NOW - DAY;
		t.sql.db
			.prepare("INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES (?, ?, ?, ?, ?, 'waiting', 'owner', ?, ?)")
			.run(id, extra.kind ?? 'video', extra.item ?? 'v1', extra.owner ?? 'a', channelId, at, extra.expires ?? at + 14 * DAY);
		if (state !== 'waiting') t.sql.db.prepare('UPDATE collaborations SET state = ?1, answered_by = ?2, answered_at = ?3, ended_by = ?2, ended_at = ?3 WHERE id = ?4').run(state, extra.by ?? 'owner', at + 1000, id);
		t.sql.db.prepare('UPDATE collaboration_events SET notified_at = 1').run();
	};
	const queue = t.env.queue as { sent?: any[]; messages?: any[] };
	const told = () => ((queue.sent ?? queue.messages ?? []).splice(0) as any[]).map((m) => m.payload ?? m).map((p) => `${p.recipientUserId} ${p.notificationKey}`).sort();
	const row = (id: string) => ({ ...(t.sql.db.prepare('SELECT state, ended_by, end_reason FROM collaborations WHERE id = ?').get(id) as object) });
	return { ...t, admin, list, add, told, row };
}

describe('the lists', () => {
	it('of a video: what is open in the owner’s order, then what ended, newest first, with since when and by whom', async () => {
		const t = await world();
		t.add('left', 'd', 'withdrawn', { at: NOW - 3 * DAY });
		t.add('no', 'c', 'declined', { at: NOW - 2 * DAY });
		t.add('late', 'mine', 'waiting', { at: NOW - 20 * DAY });
		t.add('asked', 'c', 'waiting');
		t.add('in', 'b', 'accepted');
		const { items, cursor } = await t.list('/videos/v1');
		assert.deepEqual(items.map((i) => `${i.channel.id}:${i.state}`), ['b:accepted', 'c:waiting', 'mine:expired', 'c:declined', 'd:withdrawn']);
		assert.equal(cursor, null);
		assert.deepEqual(items[0], {
			id: 'in',
			state: 'accepted',
			item: { kind: 'video', id: 'v1', title: 'Video v1' },
			ownerChannel: { id: 'a', name: 'Name a' },
			channel: { id: 'b', name: 'Name b' },
			analytics: false,
			since: new Date(NOW - DAY + 1000).toISOString(),
			by: { id: 'owner', name: 'Maryam' },
		});
		assert.deepEqual([items[2].since, items[2].by], [new Date(NOW - 6 * DAY).toISOString(), undefined], 'it ran out by itself');
	});

	it('of a channel: where it was invited and where it invited, in pages without a gap or a repeat', async () => {
		const t = await world();
		for (let i = 0; i < 25; i++) t.add(`in${i}`, 'b', i % 2 ? 'removed' : 'accepted', { item: `x${i}`, at: NOW - Math.floor(i / 3) * 1000 });
		for (let i = 0; i < 20; i++) t.add(`out${i}`, 'c', 'declined', { item: `y${i}`, owner: 'b', at: NOW - Math.floor(i / 2) * 1000 });
		const seen: string[] = [];
		for (let cursor: string | null | undefined; cursor !== null; ) {
			const page = await t.list('/channels/b', cursor);
			seen.push(...page.items.map((i) => i.id));
			assert.ok(page.items.length === 20 || page.cursor === null);
			cursor = page.cursor;
		}
		assert.deepEqual([seen.length, new Set(seen).size], [45, 45]);
	});

	it('a video that ended many of them comes in pages; the open ones are on the first only', async () => {
		const t = await world();
		t.add('in', 'b', 'accepted', { at: NOW - 2 * DAY });
		for (let i = 0; i < 30; i++) t.add(`old${i}`, 'c', 'declined', { at: NOW - i * 1000 });
		const first = await t.list('/videos/v1');
		const second = await t.list('/videos/v1', first.cursor);
		assert.deepEqual([first.items.length, first.items[0].id, second.items.length, second.cursor], [21, 'in', 10, null]);
		assert.equal(new Set([...first.items, ...second.items].map((i) => i.id)).size, 31);
	});

	it('an admin reads the names of hidden channels and of videos in the trash; one that is gone has no name', async () => {
		const t = await world();
		await t.channels.put('b', JSON.stringify({ id: 'b', userId: 'bee', name: 'Hidden one', isHidden: true }));
		await t.video('v1', { isDeleted: true, title: 'In the trash' });
		t.add('in', 'b', 'accepted');
		t.add('gone', 'nobody', 'accepted', { item: 'erased' });
		assert.deepEqual((await t.list('/videos/v1')).items.map((i) => [i.channel.name, i.item.title]), [['Hidden one', 'In the trash']]);
		assert.deepEqual((await t.list('/videos/erased')).items.map((i) => [i.channel.name, i.item.title]), [['', '']]);
	});
});

describe('ending one', () => {
	it('a credit goes with a reason, which both channels are told', async () => {
		const t = await world();
		t.add('in', 'b', 'accepted');
		const res = await t.admin('POST', '/videos/v1/collaborations/in/remove', { reason: ` ${REASON} ` });
		assert.deepEqual([res.status, res.body.result.state, res.body.result.by.id], [200, 'removed', 'staff']);
		assert.deepEqual(t.row('in'), { state: 'removed', ended_by: 'staff', end_reason: REASON });
		assert.deepEqual(t.told(), ['bee collaborationRemovedByTeam', 'bee-admin collaborationRemovedByTeam', 'boss collaborationRemovedByTeam', 'owner collaborationRemovedByTeam']);
		assert.deepEqual(states(await t.read()), []);
	});

	it('a waiting invitation is cancelled without one, and both channels are told', async () => {
		const t = await world();
		t.add('asked', 'b', 'waiting');
		assert.equal((await t.admin('POST', '/videos/v1/collaborations/asked/remove', {})).status, 200);
		assert.equal(t.row('asked').state, 'cancelled');
		assert.deepEqual(t.told(), ['bee collaborationCancelledByTeam', 'bee-admin collaborationCancelledByTeam', 'boss collaborationCancelledByTeam', 'owner collaborationCancelledByTeam']);
	});

	it('nothing changes when it is not as the admin saw it, or without a reason that says something', async () => {
		const t = await world();
		t.add('in', 'b', 'accepted');
		t.add('asked', 'c', 'waiting');
		t.add('late', 'd', 'waiting', { at: NOW - 20 * DAY });
		const end = async (path: string, body: unknown) => {
			const { status, body: answer } = await t.admin('POST', path, body);
			return [status, answer.code];
		};
		// Accepted a moment before the admin cancelled: a credit never goes without a reason
		assert.deepEqual(await end('/videos/v1/collaborations/in/remove', {}), [400, 'invalid_reason']);
		assert.deepEqual(await end('/videos/v1/collaborations/in/remove', { reason: ' short ' }), [400, 'invalid_request']);
		assert.deepEqual(await end('/videos/v1/collaborations/asked/remove', { reason: REASON }), [409, 'invitation_closed']);
		assert.deepEqual(await end('/videos/v1/collaborations/late/remove', {}), [409, 'invitation_closed']);
		for (const path of ['/videos/v2/collaborations/in/remove', '/live/streams/v1/collaborations/in/remove', '/videos/v1/collaborations/none/remove']) assert.deepEqual(await end(path, { reason: REASON }), [404, 'not_found'], path);
		assert.deepEqual([t.row('in').state, t.row('asked').state, t.told()], ['accepted', 'waiting', []]);
	});

	it('works while the feature is off; the notices wait', async () => {
		const t = await world({ on: false });
		t.add('in', 'b', 'accepted', { kind: 'stream', item: 's1' });
		assert.deepEqual((await t.admin('GET', '/live/streams/s1/collaborations')).body.result.items.map((row: { id: string; item: { kind: string } }) => [row.id, row.item.kind]), [['in', 'stream']]);
		assert.equal((await t.admin('POST', '/live/streams/s1/collaborations/in/remove', { reason: REASON })).status, 200);
		assert.deepEqual([t.row('in').state, t.told()], ['removed', []]);
		assert.equal((t.sql.db.prepare('SELECT COUNT(*) AS n FROM collaboration_events WHERE notified_at IS NULL').get() as { n: number }).n, 1);
	});
});

describe('the limit', () => {
	const LIMIT = '/internal/platform-limits/collaborators';
	it('is 10 until an admin changes it, from 1 to 20; it counts for the next invitation and removes nobody', async () => {
		const t = await world();
		const get = async () => (await t.call(null, 'GET', LIMIT, undefined, KEY)).body.result;
		const put = async (max: unknown) => (await t.call(null, 'PUT', LIMIT, { max, actorId: 'staff' }, KEY)).status;
		assert.deepEqual([(await get()).max, (await get()).isDefault, (await get()).range], [10, true, { min: 1, max: 20 }]);
		for (const wrong of [0, 21, 1.5, '5', null, undefined]) assert.equal(await put(wrong), 400, String(wrong));
		assert.deepEqual(states((await t.save(['b', 'c'])).body.data), ['b:waiting', 'c:waiting']);
		assert.equal(await put(1), 200);
		assert.deepEqual([(await get()).max, (await get()).isDefault, (await get()).updatedBy], [1, false, 'staff']);
		assert.deepEqual([(await t.read()).limit, states(await t.read())], [1, ['b:waiting', 'c:waiting']]);
		const more = await t.save(['b', 'c', 'd']);
		assert.deepEqual([more.status, more.body.code], [409, 'collaborator_limit']);
		assert.deepEqual(states(await t.read()), ['b:waiting', 'c:waiting']);
	});

	it('a stored value that cannot hold is the default', async () => {
		const t = await world();
		await (t.env.global_settings as { put(k: string, v: string): Promise<unknown> }).put(COLLABORATOR_LIMIT_KEY, JSON.stringify({ max: 500 }));
		assert.equal((await t.read()).limit, 10);
	});
});
