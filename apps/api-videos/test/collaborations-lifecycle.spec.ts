/** What happens to collaborations when an invitation runs out, a channel moves, or something is deleted for good; and an account's export and erasure (AUN-958). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COLLABORATIONS_TABLE, syncOwnership, type SearchDb } from '@al-ummah/shared-types';
import { keepChange, readChange } from '../src/lib/collaborationChanges';
import { anonymizeCollaborations, cancelInvitationsOfMovedChannel, COLLABORATION_EXPORT_PAGE, expireCollaborations, exportCollaborations, purgeChannelCollaborations } from '../src/lib/collaborationsLifecycle';
import { runLivePurgeStep } from '../src/lib/live/metadata';
import { OperationBudget } from '../src/lib/privacy/scan';
import { collectUserData, DELETED_USER_ID, eraseUserData } from '../src/lib/privacy/user-data';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

interface Seed { id: string; item?: string; kind?: 'video' | 'stream'; owner?: string; channel?: string; state?: string; by?: string; answeredBy?: string | null; endedBy?: string | null; at?: number }
function setup() {
	const sql = new SqliteD1();
	const db = sql as unknown as SearchDb;
	const add = ({ id, item = 'v1', kind = 'video', owner = 'a', channel = 'b', state = 'waiting', by = 'ann', answeredBy = null, endedBy = null, at = NOW }: Seed) => {
		sql.db
			.prepare(`INSERT INTO ${COLLABORATIONS_TABLE} (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?)`)
			.run(id, kind, item, owner, channel, by, at, at + 14 * DAY);
		if (state !== 'waiting') sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'accepted', answered_by = ?, answered_at = ? WHERE id = ?`).run(answeredBy, at + 1, id);
		if (!['waiting', 'accepted'].includes(state)) sql.db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = ?, ended_by = ?, ended_at = ? WHERE id = ?`).run(state, endedBy, at + 2, id);
	};
	const states = () => (sql.db.prepare(`SELECT id, state FROM ${COLLABORATIONS_TABLE} ORDER BY id`).all() as Array<{ id: string; state: string }>).map((r) => `${r.id}:${r.state}`);
	const orphans = () => (sql.db.prepare(`SELECT COUNT(*) AS n FROM collaboration_events WHERE collaboration_id NOT IN (SELECT id FROM ${COLLABORATIONS_TABLE})`).get() as { n: number }).n;
	const refuse = (channel: string, refused: string, by: string) => sql.db.prepare('INSERT INTO collaboration_refusals VALUES (?, ?, ?, ?)').run(channel, refused, by, NOW);
	return { sql, db, add, states, orphans, refuse };
}

/** The feature on or off, for a reader that has not kept the switches of this database yet. */
function switched(sql: SqliteD1, on: boolean) {
	sql.db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('collaborations', ?, 1, 'admin', 'now')").run(on ? 1 : 0);
	return { prepare: sql.prepare.bind(sql), batch: sql.batch.bind(sql) };
}

describe('the daily job', () => {
	it('closes every invitation past its date, more than one batch, and nothing else', async () => {
		const t = setup();
		for (let i = 0; i < 620; i++) t.add({ id: `old-${i}`, item: `v${i}`, at: NOW - 20 * DAY });
		t.add({ id: 'new', item: 'x' });
		t.add({ id: 'joined', item: 'y', state: 'accepted', at: NOW - 20 * DAY });
		const off = { SEARCH_DB: switched(t.sql, false) };
		assert.equal(await expireCollaborations(off, NOW), 0, 'nothing runs while the feature is off');
		assert.equal(t.states().filter((s) => s.endsWith(':expired')).length, 0);
		const on = { SEARCH_DB: switched(t.sql, true) };
		assert.equal(await expireCollaborations(on, NOW), 620);
		assert.deepEqual(t.states().filter((s) => !s.endsWith(':expired')), ['joined:accepted', 'new:waiting']);
		assert.equal(await expireCollaborations(on, NOW), 0);
	});
});

describe('a channel given to another person (R29)', () => {
	it('cancels what waited both ways and keeps the credits; a retry leaves what came after', async () => {
		const t = setup();
		t.add({ id: 'sent' });
		t.add({ id: 'received', item: 'v2', owner: 'c', channel: 'a' });
		t.add({ id: 'credit', item: 'v3', state: 'accepted', answeredBy: 'bee' });
		t.add({ id: 'other', item: 'v4', owner: 'c', channel: 'd' });
		t.add({ id: 'after', item: 'v5', at: NOW + 5000 });
		assert.equal(await cancelInvitationsOfMovedChannel(t.db, 'a', NOW + 1000, NOW + 9000), 2);
		assert.equal(await cancelInvitationsOfMovedChannel(t.db, 'a', NOW + 1000, NOW + 9999), 0);
		assert.deepEqual(t.states(), ['after:waiting', 'credit:accepted', 'other:waiting', 'received:cancelled', 'sent:cancelled']);
	});
});

describe('deleted for good', () => {
	it('a video takes its rows and their history, not another video’s', async () => {
		const t = setup();
		t.add({ id: 'one', state: 'accepted' });
		t.add({ id: 'two', channel: 'c' });
		t.add({ id: 'stream', kind: 'stream', item: 'v1' });
		t.add({ id: 'else', item: 'v2' });
		for (let i = 0; i < 2; i++) await deleteVideoSideRecords({ SEARCH_DB: t.sql }, 'v1');
		assert.deepEqual(t.states(), ['else:waiting', 'stream:waiting']);
		assert.equal(t.orphans(), 0);
	});

	it('a stream takes its rows with its index row, and one a repair found alive keeps them', async () => {
		const t = setup();
		const stream = (id: string, pending: number) => t.sql.db.prepare("INSERT INTO live_stream_metadata (stream_id, channel_id, owner_id, status, visibility, created_at, purge_pending) VALUES (?, 'a', 'ann', 'ended', 'public', 1, ?)").run(id, pending);
		stream('gone', 1);
		stream('alive', 0);
		t.add({ id: 'g', kind: 'stream', item: 'gone', state: 'accepted' });
		t.add({ id: 'l', kind: 'stream', item: 'alive', state: 'accepted' });
		assert.equal((await runLivePurgeStep({ SEARCH_DB: t.sql } as never, { params: {} } as never) as { done: boolean }).done, true);
		assert.deepEqual(t.states(), ['l:accepted']);
		assert.equal(t.orphans(), 0);
	});

	it('a channel takes its credits, its invitations both ways and its refusals, however many', async () => {
		const t = setup();
		for (let i = 0; i < 1001; i++) t.add({ id: `c-${i}`, item: `v${i}`, state: 'accepted' });
		t.add({ id: 'sent', item: 'w', owner: 'b', channel: 'z' });
		t.add({ id: 'kept', item: 'w2', channel: 'z' });
		t.refuse('b', 'z', 'bee');
		t.refuse('z', 'b', 'zed');
		t.refuse('z', 'a', 'zed');
		assert.equal(await purgeChannelCollaborations(t.db, 'b'), 1002);
		assert.deepEqual(t.states(), ['kept:waiting']);
		assert.equal(t.orphans(), 0);
		assert.equal(t.sql.count('collaboration_refusals'), 1);
	});
});

describe('an account (R30)', () => {
	const seedPerson = (t: ReturnType<typeof setup>) => {
		t.add({ id: 'sent', by: 'me' });
		t.add({ id: 'answered', item: 'v2', owner: 'x', channel: 'm2', state: 'accepted', answeredBy: 'me' });
		t.add({ id: 'ended', item: 'v3', owner: 'x', channel: 'y', state: 'removed', answeredBy: 'you', endedBy: 'me' });
		t.add({ id: 'theirs', item: 'v4', by: 'you', state: 'accepted', answeredBy: 'you' });
		t.refuse('m2', 'x', 'me');
	};
	it('exports what the person sent, answered and ended, without the others’ ids', async () => {
		const t = setup();
		seedPerson(t);
		const { rows, cursor } = await exportCollaborations(t.db, 'me', null);
		const refusals = await exportCollaborations(t.db, 'me', cursor);
		assert.deepEqual(refusals, { rows: [{ action: 'refused_channel', channelId: 'm2', refusedChannelId: 'x', at: new Date(NOW).toISOString() }], cursor: null });
		assert.deepEqual(rows.map((r) => [r.collaborationId, r.action, r.itemId, r.ownerChannelId, r.channelId]), [['sent', 'invited', 'v1', 'a', 'b'], ['answered', 'accepted', 'v2', 'x', 'm2'], ['ended', 'removed', 'v3', 'x', 'y']]);
		assert.doesNotMatch(JSON.stringify(rows), /"(ann|you|bee)"/);
	});

	it('exports in pages without repeats, also when many happened in one moment', async () => {
		const t = setup();
		for (let i = 0; i < COLLABORATION_EXPORT_PAGE + 40; i++) {
			t.add({ id: `r-${i}`, item: `v${i}`, by: 'me' });
			t.refuse(`m${i % 3}`, `x${i}`, 'me');
		}
		const seen: unknown[] = [];
		let cursor: string | null = null;
		do {
			const page: Awaited<ReturnType<typeof exportCollaborations>> = await exportCollaborations(t.db, 'me', cursor);
			seen.push(...page.rows.map((r) => r.collaborationId ?? `${r.channelId}>${r.refusedChannelId}`));
			cursor = page.cursor;
		} while (cursor);
		assert.deepEqual([seen.length, new Set(seen).size], [2 * COLLABORATION_EXPORT_PAGE + 80, 2 * COLLABORATION_EXPORT_PAGE + 80]);
	});

	it('erasure takes the id out of every column and keeps the credits', async () => {
		const t = setup();
		seedPerson(t);
		assert.equal(await anonymizeCollaborations(t.db, 'me', 'deleted'), 3);
		assert.equal(await anonymizeCollaborations(t.db, 'me', 'deleted'), 0);
		assert.deepEqual(t.states(), ['answered:accepted', 'ended:removed', 'sent:waiting', 'theirs:accepted']);
		for (const table of [COLLABORATIONS_TABLE, 'collaboration_events', 'collaboration_refusals']) assert.doesNotMatch(JSON.stringify(t.sql.db.prepare(`SELECT * FROM ${table}`).all()), /"me"/, table);
	});

	it('through the export and the erasure themselves: own channel’s rows go, the rest lose the name', async () => {
		const t = setup();
		const channel = (id: string, userId: string) => ({ id, userId, name: id, subscriptions: [] });
		// Each is replacing the file on the other's channel, as a member there
		const video = (id: string, channelId: string, userId: string) => videoFixture({ id, channelId, userId, uploadedBy: userId === 'me' ? 'you' : 'me', r2: { status: 'transcoding', jobId: 'j', rev: 'r', queuedAt: '2026-12-28T00:00:00Z', replacedBy: userId === 'me' ? 'you' : 'me' } } as never);
		const env = {
			SEARCH_DB: t.sql,
			global_settings: new MemoryBucket(),
			profiles: new MemoryBucket({ me: { id: 'me' }, you: { id: 'you' } }),
			channels: new MemoryBucket({ mine: channel('mine', 'me'), theirs: channel('theirs', 'you') }),
			videos: new MemoryBucket({ v1: video('v1', 'mine', 'me'), v2: video('v2', 'theirs', 'you') }),
			channel_sections: new MemoryBucket(), channel_tabs: new MemoryBucket(), watch_history: new MemoryBucket(), community_posts: new MemoryBucket(), playlists: new MemoryBucket(),
			'upload-defaults': new MemoryBucket(), reports: new MemoryBucket(), subtitles: new MemoryBucket(), ADMIN_BACKUPS: new MemoryBucket(), queue: new MemoryQueue(), ADMIN_JOBS_QUEUE: new MemoryQueue(), INTERNAL_API_KEY: 'k'.repeat(40),
		};
		for (const [id, record] of [['v1', video('v1', 'mine', 'me')], ['v2', video('v2', 'theirs', 'you')]] as const) await syncOwnership(t.db, 'video', id, record, NOW, 1);
		t.add({ id: 'on-mine', item: 'v1', owner: 'mine', channel: 'theirs', by: 'me', state: 'accepted', answeredBy: 'you' });
		t.add({ id: 'on-theirs', item: 'v2', owner: 'theirs', channel: 'mine', by: 'you', state: 'accepted', answeredBy: 'me' });
		// Sent as a member of their channel, to a third one
		t.add({ id: 'as-member', item: 'v2', owner: 'theirs', channel: 'third', by: 'me' });
		for (const by of ['me', 'you']) await keepChange(env, `change-${by}`, by, { itemKind: 'video', itemId: 'v2', event: 'audience_changed', at: NOW });
		const data = await collectUserData(env as never, 'me', new OperationBudget(10_000));
		assert.deepEqual(data.collaborations.filter((r) => r.collaborationId).map((r) => r.collaborationId).sort(), ['as-member', 'on-mine', 'on-theirs']);
		assert.deepEqual(data.collaborations.filter((r) => !r.collaborationId).map((r) => [r.action, r.itemId]).sort(), [['audience_changed', 'v2'], ['replacing_file', 'v2']]);
		assert.deepEqual(data.videos.map((v) => [v.id, v.userId, v.uploadedBy, v.r2]), [['v1', 'me', undefined, { status: 'transcoding', jobId: 'j', rev: 'r', queuedAt: '2026-12-28T00:00:00Z' }]], 'nobody else is named');
		// A member's upload on the own channel, whose reciter a member set
		await env.videos.put('v3', JSON.stringify({ ...video('v3', 'mine', 'you'), uploadedBy: undefined, recitation: { reciter: { name: 'Reciter' }, updatedAt: 'x', updatedBy: 'you' } }));
		await syncOwnership(t.db, 'video', 'v3', { id: 'v3', channelId: 'mine', userId: 'you' }, NOW, 1);
		const v3 = (await collectUserData(env as never, 'me', new OperationBudget(10_000))).videos.find((v) => v.id === 'v3')!;
		assert.deepEqual(['userId' in v3, v3.channelId, v3.recitation], [false, 'mine', { reciter: { name: 'Reciter' }, updatedAt: 'x' }]);
		await env.videos.delete('v3');
		t.sql.db.exec("DELETE FROM content_ownership WHERE id = 'v3'");
		const summary = await eraseUserData(env as never, 'me', new OperationBudget(10_000), {});
		assert.equal(summary.complete, true);
		assert.deepEqual(t.states(), ['as-member:waiting']);
		assert.equal((t.sql.db.prepare(`SELECT invited_by AS v FROM ${COLLABORATIONS_TABLE}`).get() as { v: string }).v, DELETED_USER_ID);
		assert.equal(t.orphans(), 0);
		assert.equal(JSON.stringify([...env.global_settings.store.keys()]).includes('/me.json'), false);
		assert.equal((await readChange(env, 'change-me'))?.actorId, null);
		assert.equal((await readChange(env, 'change-you'))?.actorId, 'you');
	});
});
