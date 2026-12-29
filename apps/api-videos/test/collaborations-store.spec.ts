/**
 * Collaborations in SEARCH_DB (AUN-958, migration 0190): who can be credited, how two changes at once
 * end, what happens to a credit when its video does, and that lists show each video once.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	COLLABORATION_INVITE_DAYS,
	DEFAULT_MAX_COLLABORATORS,
	acceptCollaborationStatement,
	collaborationInviteUse,
	collaboratorsOfQuery,
	creditTabsQuery,
	creditedFeedQuery,
	creditedStreamsQuery,
	creditedVideoArms,
	declineCollaborationStatement,
	expireCollaborationsStatement,
	inviteCollaboratorStatement,
	removeCollaborationStatement,
	repairCollaborationsPage,
	syncLiveMetadata,
	syncOwnership,
	syncVideoViews,
	withdrawCollaborationStatement,
	type CollaborationInvite,
	type ListPart,
	type SearchDb,
} from '@al-ummah/shared-types';
import { startOwnershipRebuild } from '../src/lib/search/ownershipRebuild';
import { JobsQueue, MemoryBucket, drainJobs, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 86_400_000;

class Store {
	sql = new SqliteD1();
	db = this.sql as unknown as SearchDb;
	version = 1;
	ids = 0;

	async video(id: string, channelId: string, extra: Record<string, unknown> = {}) {
		await syncOwnership(this.db, 'video', id, videoFixture({ id, channelId, dateCreated: '2026-12-01T00:00:00Z', ...extra }), this.version++);
	}
	async stream(id: string, channelId: string, extra: Record<string, unknown> = {}) {
		await syncLiveMetadata(this.db, id, { id, channelId, userId: 'u', status: 'ended', actualStartTime: '2026-12-01T00:00:00Z', actualEndTime: '2026-12-01T01:00:00Z', vodUrl: 'https://x/v.m3u8', ...extra }, this.version++);
	}
	channel(id: string, visible = 1) {
		this.sql.db.prepare("INSERT INTO search_channels (id, visible, payload) VALUES (?1, ?2, json_object('id', ?1, 'name', ?1)) ON CONFLICT(id) DO UPDATE SET visible = excluded.visible").run(id, visible);
	}
	async invite(over: Partial<CollaborationInvite> = {}, now = NOW): Promise<string | null> {
		const id = `c${++this.ids}`;
		const invite = { id, itemKind: 'video', itemId: 'v1', ownerChannelId: 'own', channelId: 'b', position: 0, analytics: false, invitedBy: 'u1', limit: DEFAULT_MAX_COLLABORATORS, ...over } as CollaborationInvite;
		return (await changes(inviteCollaboratorStatement(this.db, invite, now))) ? id : null;
	}
	async credit(over: Partial<CollaborationInvite> = {}): Promise<string> {
		const id = await this.invite(over);
		assert.ok(id);
		assert.equal(await changes(acceptCollaborationStatement(this.db, id, 'u2', NOW)), 1);
		return id;
	}
	row(id: string) {
		return this.sql.db.prepare('SELECT * FROM collaborations WHERE id = ?').get(id) as Record<string, any>;
	}
	events(id: string) {
		return (this.sql.db.prepare('SELECT event, actor_id FROM collaboration_events WHERE collaboration_id = ? ORDER BY rowid').all(id) as Array<{ event: string; actor_id: string | null }>).map((e) => [e.event, e.actor_id]);
	}
	async read<T = Record<string, any>>(part: ListPart): Promise<T[]> {
		return ((await this.db.prepare(part.sql).bind(...part.params).all<T>()).results ?? []) as T[];
	}
	async names(ids: string[]) {
		return (await this.read(collaboratorsOfQuery('video', ids))).map((r) => `${r.item_id}:${r.channel_id}`);
	}
}

/** 1 when it wrote, 0 when not: `changes` itself counts the event the trigger writes too */
async function changes(statement: { run(): Promise<unknown> }): Promise<number> {
	return Number(((await statement.run()) as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0 ? 1 : 0;
}

describe('inviting (R1, R2, R7, R26)', () => {
	it('stops at the limit, waiting invitations included, whoever comes first', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		const sent = await Promise.all(Array.from({ length: 13 }, (_, i) => s.invite({ channelId: `ch${i}` })));
		assert.equal(sent.filter(Boolean).length, DEFAULT_MAX_COLLABORATORS);
		// One leaves: room for one
		assert.equal(await changes(removeCollaborationStatement(s.db, sent[0]!, 'u1', NOW)), 1);
		assert.ok(await s.invite({ channelId: 'later' }));
		assert.equal(await s.invite({ channelId: 'later2' }), null);
	});

	it('an invitation that ran out leaves its place, even before the daily job closed it', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		assert.ok(await s.invite({ limit: 1 }, NOW - (COLLABORATION_INVITE_DAYS + 1) * DAY));
		assert.ok(await s.invite({ limit: 1, channelId: 'c' }));
	});

	it('asks a channel once at a time, and not a third time after two declines', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		await s.video('v2', 'own');
		for (let i = 0; i < 2; i++) {
			const id = await s.invite();
			await assert.rejects(s.invite(), /UNIQUE/);
			assert.equal(await changes(declineCollaborationStatement(s.db, id!, 'u2', NOW)), 1);
		}
		assert.equal(await s.invite(), null);
		assert.ok(await s.invite({ itemId: 'v2' }), 'another video may ask');
	});

	it('only for an item of the owner channel, never the owner channel itself, and a stream once its recording is there', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		await s.video('gone', 'own', { isDeleted: true });
		assert.equal(await s.invite({ ownerChannelId: 'other' }), null);
		assert.equal(await s.invite({ channelId: 'own' }), null);
		assert.equal(await s.invite({ itemId: 'gone' }), null);
		assert.equal(await s.invite({ itemId: 'nothing' }), null);
		await s.stream('live', 'own', { status: 'live', vodUrl: null, actualEndTime: null });
		await s.stream('norec', 'own', { vodUrl: null });
		await s.stream('done', 'own');
		assert.equal(await s.invite({ itemKind: 'stream', itemId: 'live' }), null);
		assert.equal(await s.invite({ itemKind: 'stream', itemId: 'norec' }), null);
		assert.ok(await s.invite({ itemKind: 'stream', itemId: 'done' }));
	});

	it('accepting asks of the item what inviting asked: a stream on air again, or without a recording, takes no credit', async () => {
		const s = new Store();
		await s.stream('s', 'own');
		const id = await s.invite({ itemKind: 'stream', itemId: 's' });
		const accept = () => changes(acceptCollaborationStatement(s.db, id!, 'u2', NOW));
		await s.stream('s', 'own', { status: 'live', vodUrl: null, actualEndTime: null });
		assert.equal(await accept(), 0);
		await s.stream('s', 'own', { vodUrl: null });
		assert.equal(await accept(), 0);
		assert.equal(s.row(id!).state, 'waiting');
		await s.stream('s', 'own');
		assert.equal(await accept(), 1);
	});

	it('a move of either channel that starts after the check still stops the write; a lock found to be over does not', async () => {
		for (const channel of ['own', 'b']) {
			const s = new Store();
			await s.video('v1', 'own');
			const id = (await s.invite())!;
			s.sql.db.prepare("INSERT INTO channel_transfer_locks VALUES (?, 'job', 't')").run(channel);
			assert.equal(await changes(acceptCollaborationStatement(s.db, id, 'u2', NOW)), 0);
			assert.equal(await changes(declineCollaborationStatement(s.db, id, 'u2', NOW, [`${channel}:other:t`])), 0);
			await s.video('v2', 'own');
			assert.equal(await s.invite({ itemId: 'v2' }), null);
			assert.equal(await changes(acceptCollaborationStatement(s.db, id, 'u2', NOW, [`${channel}:job:t`])), 1);
		}
	});

	it('a move of some other channel, running or left behind, stops nothing', async () => {
		for (const over of [[], ['else:job:t']]) {
			const s = new Store();
			s.sql.db.exec("INSERT INTO channel_transfer_locks VALUES ('else', 'job', 't')");
			await s.video('v1', 'own');
			await s.video('v2', 'own');
			const [first, second] = [(await s.invite())!, (await s.invite({ itemId: 'v2' }))!];
			assert.equal(await changes(acceptCollaborationStatement(s.db, first, 'u2', NOW, over)), 1);
			assert.equal(await changes(declineCollaborationStatement(s.db, second, 'u2', NOW, over)), 1);
		}
	});

	it('counts what one person and one channel sent, up to the limits', async () => {
		const s = new Store();
		for (let i = 0; i < 6; i++) {
			await s.video(`w${i}`, 'own');
			await s.invite({ itemId: `w${i}`, invitedBy: i < 4 ? 'u1' : 'u9' }, i === 0 ? NOW - 2 * 3_600_000 : NOW - 1);
		}
		assert.deepEqual(await collaborationInviteUse(s.db, 'u1', 'own', { perInviterHour: 30, perChannelDay: 100 }, NOW), { inviterHour: 3, channelDay: 6 });
		assert.deepEqual(await collaborationInviteUse(s.db, 'u1', 'own', { perInviterHour: 2, perChannelDay: 5 }, NOW), { inviterHour: 2, channelDay: 5 });
	});

	it('sent and accepted in one step by the owner of both channels (R8)', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		const id = await s.invite({ accepted: true });
		assert.equal(s.row(id!).state, 'accepted');
		assert.deepEqual(s.events(id!), [['accepted', 'u1']]);
	});
});

describe('answers and their races', () => {
	it('one answer wins; removed, expired, deleted and moved invitations cannot be accepted', async () => {
		const s = new Store();
		for (const id of ['v1', 'v2', 'v3', 'v4', 'v5']) await s.video(id, 'own');
		const [ok, removed, , deleted, moved] = await Promise.all(['v1', 'v2', 'v3', 'v4', 'v5'].map((itemId) => s.invite({ itemId })));
		const accept = (id: string, now = NOW) => changes(acceptCollaborationStatement(s.db, id, 'u2', now));
		assert.deepEqual(await Promise.all([accept(ok!), accept(ok!)]), [1, 0]);
		assert.equal(await changes(declineCollaborationStatement(s.db, ok!, 'u2', NOW)), 0);
		await removeCollaborationStatement(s.db, removed!, 'u1', NOW).run();
		assert.equal(await accept(removed!), 0);
		await s.video('v4', 'own', { isDeleted: true });
		assert.equal(await accept(deleted!), 0);
		await s.video('v5', 'elsewhere');
		assert.equal(await accept(moved!), 0);
		assert.equal(s.row(moved!).state, 'cancelled');
		assert.deepEqual(s.events(ok!), [['waiting', 'u1'], ['accepted', 'u2']]);
		assert.deepEqual(s.events(removed!), [['waiting', 'u1'], ['cancelled', 'u1']]);
		assert.deepEqual(s.events(moved!), [['waiting', 'u1'], ['cancelled', null]]);
	});

	it('expiry closes only what ran out', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		const old = await s.invite({}, NOW - (COLLABORATION_INVITE_DAYS + 1) * DAY);
		const fresh = await s.invite({ channelId: 'c' });
		assert.equal(await changes(acceptCollaborationStatement(s.db, old!, 'u2', NOW)), 0, 'closed for readers before the job');
		assert.equal(await changes(expireCollaborationsStatement(s.db, NOW)), 1);
		assert.deepEqual([s.row(old!).state, s.row(fresh!).state], ['expired', 'waiting']);
		assert.ok(await s.invite(), 'can be sent again');
	});

	it('leaves by either side, and only what is open can end (R9)', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		const a = await s.credit();
		const b = await s.credit({ channelId: 'c' });
		assert.equal(await changes(withdrawCollaborationStatement(s.db, a, 'u2', NOW)), 1);
		assert.equal(await changes(withdrawCollaborationStatement(s.db, a, 'u2', NOW)), 0);
		assert.equal(await changes(removeCollaborationStatement(s.db, b, 'admin', NOW, 'reported')), 1);
		assert.deepEqual([s.row(a).state, s.row(b).state, s.row(b).end_reason], ['withdrawn', 'removed', 'reported']);
	});
});

describe('the credit follows its video (R13, R14, R29)', () => {
	it('listed only while the video is public, with its date, views and format', async () => {
		const s = new Store();
		s.channel('b');
		await s.video('v1', 'own');
		const id = await s.credit();
		assert.equal(s.row(id).item_listed, 1);
		for (const off of [{ isPublic: false }, { isHidden: true }, { isDeleted: true }, { uploadStatus: 'processing' }, { scheduledPublishStatus: 'scheduled' }]) {
			await s.video('v1', 'own', off);
			assert.equal(s.row(id).item_listed, 0, JSON.stringify(off));
			await s.video('v1', 'own', { publishedAt: '2026-12-20T00:00:00Z' });
			assert.equal(s.row(id).item_listed, 1);
		}
		assert.equal(s.row(id).item_at, Date.parse('2026-12-20T00:00:00Z'));
		await syncVideoViews(s.db, 'v1', 321);
		assert.equal(s.row(id).item_views, 321);
	});

	it('a lost index row hides the credit and its return brings it back', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		const id = await s.credit();
		s.sql.db.exec("DELETE FROM content_ownership WHERE id = 'v1'");
		assert.deepEqual([s.row(id).state, s.row(id).item_listed], ['accepted', 0]);
		await s.video('v1', 'own');
		assert.equal(s.row(id).item_listed, 1);
	});

	it('moved to its collaborator: that credit ends, the others stay, nobody is left waiting', async () => {
		const s = new Store();
		await s.video('v1', 'own');
		const [b, c, d] = [await s.credit(), await s.credit({ channelId: 'c' }), await s.invite({ channelId: 'd' })];
		await s.video('v1', 'b');
		assert.deepEqual([b, c, d!].map((id) => [s.row(id).state, s.row(id).owner_channel_id]), [['removed', 'b'], ['accepted', 'b'], ['cancelled', 'b']]);
	});

	it('names only accepted channels people can see, in the owner’s order (R11, R13)', async () => {
		const s = new Store();
		for (const c of ['b', 'c', 'd', 'e']) s.channel(c);
		await s.video('v1', 'own');
		await s.video('v2', 'own');
		await s.credit({ position: 2 });
		await s.credit({ channelId: 'c', position: 1 });
		await s.credit({ channelId: 'd', position: 3 });
		await s.invite({ channelId: 'e', position: 0 });
		await s.credit({ itemId: 'v2', channelId: 'd' });
		assert.deepEqual(await s.names(['v2', 'none', 'v1']), ['v2:d', 'v1:c', 'v1:b', 'v1:d']);
		s.channel('d', 0);
		assert.deepEqual(await s.names(['v1', 'v2']), ['v1:c', 'v1:b'], 'a banned channel is not named');
		s.channel('d', 1);
		assert.deepEqual(await s.names(['v2']), ['v2:d'], 'and comes back');
	});

	it('a recording is listed while it can be watched', async () => {
		const s = new Store();
		await s.stream('s1', 'own');
		const id = await s.credit({ itemKind: 'stream', itemId: 's1' });
		assert.equal(s.row(id).item_listed, 1);
		assert.deepEqual({ ...(await s.read(creditTabsQuery('b')))[0] }, { videos: 0, shorts: 0, live: 1 });
		assert.deepEqual((await s.read(creditedStreamsQuery('b', 5))).map((r) => r.k1), ['s1']);
		await s.stream('s1', 'own', { isPrivate: true });
		assert.equal(s.row(id).item_listed, 0);
	});

	it('the index rebuild repairs copies that were changed without the triggers', async () => {
		const s = new Store();
		const videos = new MemoryBucket(Object.fromEntries(['v1', 'v2', 'v3'].map((id) => [id, videoFixture({ id, channelId: 'own' })])));
		for (const id of ['v1', 'v2', 'v3']) await s.video(id, 'own', { channelId: 'own' });
		const ids = [await s.credit(), await s.credit({ itemId: 'v2' }), await s.credit({ itemId: 'v3' })];
		const good = ids.map((id) => s.row(id));
		s.sql.db.exec("UPDATE collaborations SET item_at = 5, item_views = NULL, item_listed = 0 WHERE id = 'c1'; UPDATE collaborations SET owner_channel_id = NULL WHERE id = 'c2'");
		assert.deepEqual(await repairCollaborationsPage(s.db, '', 2), { last: 'c2', repaired: 2 });
		assert.deepEqual(ids.map((id) => s.row(id)), good);
		assert.deepEqual(await repairCollaborationsPage(s.db, '', 500), { last: 'c3', repaired: 0 }, 'a second run writes nothing');
		assert.deepEqual(await repairCollaborationsPage(s.db, 'c3'), { last: null, repaired: 0 });
		// The admin's rebuild of the video index runs it
		s.sql.db.exec("UPDATE collaborations SET item_listed = 0");
		const env = { SEARCH_DB: s.sql, videos, ADMIN_JOBS_QUEUE: new JobsQueue() };
		await startOwnershipRebuild(env as never, 'video', 'admin');
		await drainJobs(env as never);
		assert.deepEqual(ids.map((id) => s.row(id).item_listed), [1, 1, 1]);
	});
});

describe('lists', () => {
	/** A small random catalogue: 12 channels, 300 videos with ties in date and views, up to 3 credits each. */
	async function catalogue() {
		const s = new Store();
		let seed = 7;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const videos: Array<{ id: string; owner: string; at: number; views: number; short: boolean; credits: Set<string> }> = [];
		for (let c = 0; c < 12; c++) s.channel(`ch${c}`);
		for (let i = 0; i < 300; i++) {
			const v = { id: `v${String(i).padStart(3, '0')}`, owner: `ch${random(12)}`, at: NOW - DAY * random(60), views: random(9), short: random(4) === 0, credits: new Set<string>() };
			s.sql.db.prepare("INSERT INTO content_ownership (kind, id, channel_id, created_at, views, is_short) VALUES ('video', ?, ?, ?, ?, ?)").run(v.id, v.owner, v.at, v.views, v.short ? 1 : 0);
			for (let n = random(4); n > 0; n--) {
				const channelId = `ch${random(12)}`;
				if (channelId === v.owner || v.credits.has(channelId)) continue;
				v.credits.add(channelId);
				await s.credit({ itemId: v.id, ownerChannelId: v.owner, channelId });
			}
			videos.push(v);
		}
		return { s, videos };
	}

	it('pages through every credit once, in each order and format, ties included (R14)', async () => {
		const { s, videos } = await catalogue();
		for (const sort of ['latest', 'oldest', 'popular'] as const) {
			for (const format of ['long', 'short', 'all'] as const) {
				const value = (v: (typeof videos)[number]) => (sort === 'popular' ? v.views : v.at);
				const sign = sort === 'oldest' ? 1 : -1;
				const compare = (a: { k0: number; k1: string }, b: { k0: number; k1: string }) => sign * (a.k0 - b.k0 || (a.k1 < b.k1 ? -1 : 1));
				const want = videos.filter((v) => v.credits.has('ch1') && (format === 'all' || v.short === (format === 'short'))).map((v) => ({ k0: value(v), k1: v.id })).sort(compare);
				const got: string[] = [];
				let after: { value: number; id: string } | null = null;
				for (;;) {
					const arms = creditedVideoArms({ channelId: 'ch1', sort, format, limit: 7, after });
					const rows = await s.read<{ k0: number; k1: string }>({ sql: arms.map((a) => a.sql).join(' UNION ALL '), params: arms.flatMap((a) => a.params) });
					const page = rows.sort(compare).slice(0, 7);
					if (!page.length) break;
					got.push(...page.map((r) => r.k1));
					after = { value: page[page.length - 1].k0, id: page[page.length - 1].k1 };
				}
				assert.deepEqual(got, want.map((v) => v.k1), `${sort} ${format}`);
			}
		}
	});

	it('a feed holds each video once, whoever of its channels is followed (R15)', async () => {
		const { s, videos } = await catalogue();
		const newest = (a: { at: number; id: string }, b: { at: number; id: string }) => b.at - a.at || (a.id < b.id ? -1 : 1);
		for (let round = 1; round <= 30; round++) {
			const followed = Array.from({ length: 12 }, (_, c) => `ch${c}`).filter((_, c) => (round * 2654435761) >>> c & 1);
			const limit = 5 + (round % 3) * 40;
			const own = videos.filter((v) => followed.includes(v.owner)).sort(newest).slice(0, limit);
			const floor = own.length < limit ? 0 : own[own.length - 1].at;
			const credited = await s.read<{ id: string; created_at: number }>(creditedFeedQuery(followed, floor, limit));
			const got = [...own.map((v) => ({ id: v.id, at: v.at })), ...credited.map((r) => ({ id: r.id, at: r.created_at }))].sort(newest).slice(0, limit).map((v) => v.id);
			const want = videos.filter((v) => followed.includes(v.owner) || followed.some((c) => v.credits.has(c))).sort(newest).slice(0, limit).map((v) => v.id);
			assert.deepEqual(got, want, `round ${round}: ${followed.join(',')}`);
		}
	});

	it('a banned channel brings nothing into its subscribers’ feeds', async () => {
		const { s } = await catalogue();
		assert.ok((await s.read(creditedFeedQuery(['ch1'], 0, 50))).length > 0);
		s.channel('ch1', 0);
		assert.deepEqual(await s.read(creditedFeedQuery(['ch1'], 0, 50)), []);
	});
});
