/**
 * #184: the data export finds the user's records through the ownership index
 * and the privacy footprints (#1073) instead of listing every shared R2 object.
 * The indexed export must return exactly what the scanning export returns, and
 * scan only where an index is not trusted.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBucket, MemoryQueue, commentFixture, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { collectUserData, EXPORT_LIST_FIELDS, type UserDataExport } from '../src/lib/privacy/user-data';
import { OperationBudget } from '../src/lib/privacy/scan';
import {
	FOOTPRINT_BUCKETS,
	footprintsComplete,
	handleFootprintBackfillMessage,
	invalidateFootprints,
	startFootprintPass,
	withFootprints,
} from '../src/lib/privacy/footprints';

const ME = 'user-me';
const OTHER = 'user-other';
const THIRD = 'user-third';
const NOBODY = 'user-nobody';
const KEY = 'k'.repeat(40);

/** Every kind of record the export reads, with the user's data in each. */
function fixture(): Record<string, Record<string, unknown>> {
	return {
		profiles: {
			[ME]: { id: ME, email: 'me@test.local', subscribedTo: ['ch-other'], watchHistory: [{ videoId: 'v-other' }], privacyConsent: { analytics: true } },
			[OTHER]: { id: OTHER, email: 'other@test.local' },
			[NOBODY]: { id: NOBODY, email: 'nobody@test.local' },
		},
		channels: {
			'ch-me': { id: 'ch-me', userId: ME, name: 'Mine', subscriptions: [{ id: 's0', userId: OTHER, channelId: 'ch-other' }] },
			'ch-other': {
				id: 'ch-other',
				userId: OTHER,
				name: 'Other',
				members: [{ userId: ME, role: 'editor', addedAt: '2026-01-01' }],
				subscriptions: [
					{ id: 's1', userId: ME, channelId: 'ch-me' },
					{ id: 's2', userId: THIRD, channelId: 'ch-third' },
				],
			},
			'ch-third': { id: 'ch-third', userId: THIRD, name: 'Third', subscriptions: [] },
		},
		channel_sections: { 'ch-me/sec1': { id: 'sec1' }, 'ch-other/sec2': { id: 'sec2' } },
		channel_tabs: { 'channel-tabs/ch-me': { tabs: ['mine'] }, 'channel-tabs/ch-other': { tabs: [] } },
		videos: {
			'v-mine': videoFixture({ id: 'v-mine', userId: ME, channelId: 'ch-me', comments: [commentFixture('c-on-mine', { userId: OTHER })] }),
			'v-trash': videoFixture({ id: 'v-trash', userId: ME, channelId: 'ch-me', isDeleted: true }),
			// A member's upload on the user's channel is the channel's
			'v-member': videoFixture({ id: 'v-member', userId: THIRD, channelId: 'ch-me' }),
			// Uploaded by the user as a member of another channel: the channel's, not exported as theirs
			'v-uploaded': videoFixture({ id: 'v-uploaded', userId: OTHER, channelId: 'ch-other', uploadedBy: ME }),
			'v-other': videoFixture({
				id: 'v-other',
				userId: OTHER,
				channelId: 'ch-other',
				likes: [{ id: 'l1', userId: ME }, { id: 'l2', userId: OTHER }],
				dislikes: [{ id: 'd1', userId: ME }],
				comments: [
					commentFixture('c-mine', { userId: ME, channelId: 'ch-me', text: 'my comment', replies: [commentFixture('r-other', { userId: OTHER, text: 'reply' })] }),
					commentFixture('c-other', {
						userId: OTHER,
						likes: [{ id: 'cl1', userId: ME }],
						dislikes: [{ id: 'cd1', userId: ME }],
						replies: [commentFixture('r-mine', { userId: ME, text: 'my reply' })],
					}),
				],
			}),
			'v-untouched': videoFixture({ id: 'v-untouched', userId: OTHER, channelId: 'ch-other', likes: [{ id: 'l3', userId: THIRD }] }),
			'livestream:ls-mine': { id: 'ls-mine', userId: ME, channelId: 'ch-me', title: 'my stream', likes: [{ id: 'll1', userId: ME }] },
			'livestream:ls-other': { id: 'ls-other', userId: OTHER, channelId: 'ch-other', comments: [commentFixture('lc-mine', { userId: ME })] },
			'index:recent-videos': { items: [] },
		},
		watch_history: { [`${ME}:v-other`]: { userId: ME, videoId: 'v-other' }, [`${OTHER}:v-mine`]: { userId: OTHER, videoId: 'v-mine' } },
		community_posts: {
			'posts/ch-me/p-mine.json': { id: 'p-mine', channelId: 'ch-me', userId: ME, content: 'my post' },
			'posts/ch-me/p-member.json': { id: 'p-member', channelId: 'ch-me', userId: THIRD, content: 'a member wrote it on my channel' },
			'posts/ch-me/index.json': { posts: ['p-mine', 'p-member'] },
			'comments/p-mine/top-level/pc-x.json': { id: 'pc-x', postId: 'p-mine', userId: OTHER, content: 'on my post' },
			'comments/p-mine/top-level/pc-self.json': { id: 'pc-self', postId: 'p-mine', userId: ME, content: 'on my own post' },
			'posts/ch-other/p-guest.json': { id: 'p-guest', channelId: 'ch-other', userId: ME, authorId: ME, content: 'guest post' },
			'posts/ch-other/p-other.json': { id: 'p-other', channelId: 'ch-other', userId: OTHER, content: 'their post' },
			'posts/ch-other/index.json': { posts: ['p-guest', 'p-other'] },
			'comments/p-other/top-level/pc-mine.json': { id: 'pc-mine', postId: 'p-other', userId: ME, content: 'mine' },
			'comments/p-other/replies/pc-o/pr-mine.json': { id: 'pr-mine', postId: 'p-other', userId: ME, content: 'my reply' },
			'comments/p-other/reply-parents/pr-mine.json': { parentId: 'pc-o', userId: ME },
			'comments/p-other/top-level/pc-o.json': { id: 'pc-o', postId: 'p-other', userId: OTHER, content: 'theirs' },
			'comments/p-other/top-level/index.json': { ids: ['pc-mine', 'pc-o'] },
			'comments/p-other/pinned.json': { id: 'pc-mine', userId: ME },
			[`likes/p-other/${ME}.json`]: { userId: ME, postId: 'p-other' },
			[`likes/p-other/${OTHER}.json`]: { userId: OTHER },
			[`votes/p-other/${ME}.json`]: { userId: ME, optionIds: ['o1'] },
			[`votes/p-third/${ME}.json`]: { userId: ME, optionIds: ['o2'] },
			[`comment-likes/p-other/pc-o/${ME}.json`]: { userId: ME, commentId: 'pc-o' },
			[`comment-likes/p-other/pc-o/${OTHER}.json`]: { userId: OTHER },
			'posts/ch-third/p-third.json': { id: 'p-third', channelId: 'ch-third', userId: THIRD },
			[`likes/p-third/${THIRD}.json`]: { userId: THIRD },
		},
		playlists: {
			'pl-mine': { id: 'pl-mine', userId: ME, name: 'Mine' },
			'pl-channel': { id: 'pl-channel', userId: ME, channelId: 'ch-me' },
			'pl-member': { id: 'pl-member', userId: OTHER, channelId: 'ch-other', createdBy: ME },
			'pl-other': { id: 'pl-other', userId: OTHER },
		},
		'upload-defaults': { [`${ME}/t1`]: { id: 't1' }, [`${OTHER}/t2`]: { id: 't2' } },
		reports: {
			[`report:v-other:r1:${ME}`]: { id: 'r1', reporterId: ME, entityId: 'v-other', reason: 'spam' },
			[`report:p-third:r3:${ME}`]: { id: 'r3', reporterId: ME, entityId: 'p-third', reason: 'abuse' },
			[`claims/v-other/${ME}`]: { reportId: 'r1' },
			[`report:v-mine:r2:${OTHER}`]: { id: 'r2', reporterId: OTHER, entityId: 'v-mine' },
		},
	};
}

type Buckets = Record<string, MemoryBucket>;

/** Prefixes that cover a whole community tree: listing one is a scan of every post's records. */
const TREE_ROOTS = ['posts/', 'comments/', 'likes/', 'votes/', 'comment-likes/'];
const SHARED = ['channels', 'videos', 'community_posts', 'playlists', 'reports'];
const isScan = (opts: { prefix?: string }) => !opts.prefix || TREE_ROOTS.includes(opts.prefix);

/** Wrap list() of every bucket, recording whole-bucket (or whole-tree) listings of the shared buckets. */
function watch(b: Buckets, scans: string[]): void {
	for (const [name, bucket] of Object.entries(b)) {
		const list = bucket.list.bind(bucket);
		bucket.list = (async (opts: { prefix?: string } = {}) => {
			if (SHARED.includes(name) && isScan(opts)) scans.push(name);
			return list(opts as never);
		}) as never;
	}
}

function buckets(scans?: string[], data = fixture()): Buckets {
	const out: Buckets = {};
	for (const [name, initial] of Object.entries(data)) out[name] = new MemoryBucket(initial);
	if (scans) watch(out, scans);
	return out;
}

async function drain(env: unknown, queue: MemoryQueue) {
	for (let i = 0; queue.messages.length && i < 2000; i++) await handleFootprintBackfillMessage(env as never, queue.messages.shift());
}

/** Ownership passes and a complete footprint pass over every bucket, as on an environment after the backfill. */
async function indexed(b: Buckets) {
	const db = new SqliteD1();
	const queue = new MemoryQueue();
	const env = { ...b, SEARCH_DB: db, PROCESSING_CHECK_QUEUE: queue };
	for (const kind of ['channel', 'video', 'profile'] as const) await runOwnershipPass(env as never, kind, { maxPages: 50 });
	for (const bucket of FOOTPRINT_BUCKETS) await startFootprintPass(env as never, bucket, { dryRun: false });
	await drain(env, queue);
	for (const bucket of FOOTPRINT_BUCKETS) assert.equal(await footprintsComplete(db as never, bucket), true, bucket);
	return { env, db };
}

/** Every pass of one export, merged as the client merges them (a restarted pass drops what came before). */
async function exportAll(env: Record<string, unknown>, userId: string, budget: () => OperationBudget, pageSize?: number, between?: (pass: number) => Promise<void>) {
	let merged = {} as UserDataExport;
	let resumeToken: string | undefined;
	let passes = 0;
	let restarts = 0;
	let last: UserDataExport;
	do {
		last = await collectUserData({ ...env, INTERNAL_API_KEY: KEY } as never, userId, budget(), { resumeToken, pageSize });
		if (passes === 0 || last.restarted) {
			if (last.restarted) restarts++;
			merged = { ...last, ...Object.fromEntries(EXPORT_LIST_FIELDS.map((f) => [f, [...last[f]]])) } as UserDataExport;
		} else {
			for (const f of EXPORT_LIST_FIELDS) merged[f].push(...last[f]);
			merged.profile ??= last.profile;
			merged.privacyConsent ??= last.privacyConsent;
		}
		resumeToken = last.resumeToken;
		passes++;
		if (!last.complete) await between?.(passes);
	} while (!last.complete && passes < 500);
	merged.complete = last.complete;
	return { data: merged, passes, restarts };
}

/** What an export says about the user, order-free (passes may come in any order). */
function comparable(data: UserDataExport) {
	const out: Record<string, unknown> = { profile: data.profile, privacyConsent: data.privacyConsent, unreadable: data.unreadableChannels ?? [] };
	for (const f of EXPORT_LIST_FIELDS) out[f] = data[f].map((x) => JSON.stringify(x)).sort();
	return out;
}

async function scanned(userId = ME, data = fixture()) {
	const scans: string[] = [];
	const { data: out } = await exportAll(buckets(scans, data), userId, () => new OperationBudget(100_000));
	assert.equal(out.complete, true);
	assert.deepEqual([...new Set(scans)].sort(), [...SHARED].sort(), 'the scanning export lists every shared bucket');
	return out;
}

describe('data export through the indexes (#184)', () => {
	it('returns exactly what the scanning export returns, without listing a shared bucket', async () => {
		const byScan = await scanned();
		const scans: string[] = [];
		const b = buckets();
		const { env } = await indexed(b);
		watch(b, scans);
		const { data, passes } = await exportAll(env, ME, () => new OperationBudget(10_000));
		assert.equal(data.complete, true);
		assert.equal(passes, 1);
		assert.deepEqual(scans, [], 'no shared bucket or community tree was listed whole');
		assert.deepEqual(comparable(data), comparable(byScan));

		// The fixture's every kind of record was reached
		const ids = (list: Array<Record<string, unknown>>) => list.map((x) => x.id).sort();
		assert.deepEqual(ids(data.channels), ['ch-me']);
		assert.deepEqual(ids(data.channelSections), ['sec1']);
		assert.equal(data.channelTabs.length, 1);
		assert.deepEqual(data.channelMemberships.map((m) => m.channelId), ['ch-other']);
		assert.deepEqual(data.subscriptions.map((s) => s.subscribedToChannelId ?? s.channelId).sort(), ['ch-other', 'ch-other']);
		assert.deepEqual(ids(data.videos), ['ls-mine', 'v-member', 'v-mine', 'v-trash']);
		assert.deepEqual(ids(data.videoComments), ['c-mine', 'lc-mine', 'r-mine']);
		assert.deepEqual(ids(data.videoReactions), ['d1', 'l1', 'll1']);
		assert.deepEqual(ids(data.commentReactions), ['cd1', 'cl1']);
		assert.deepEqual(ids(data.communityPosts), ['p-member', 'p-mine'], 'a post the user wrote on another channel is that channel\'s');
		assert.deepEqual(ids(data.communityComments), ['pc-mine', 'pc-self', 'pr-mine']);
		assert.equal(data.communityLikes.length, 1);
		assert.equal(data.pollVotes.length, 2);
		assert.equal(data.communityCommentLikes.length, 1);
		assert.deepEqual(ids(data.playlists), ['pl-channel', 'pl-mine']);
		assert.deepEqual(ids(data.reportsFiled), ['r1', 'r3']);
		assert.deepEqual(data.watchHistory.map((w) => w.videoId), ['v-other']);
		assert.deepEqual(ids(data.uploadDefaults), ['t1']);
	});

	it('exports an empty account in one pass without listing any shared bucket', async () => {
		const byScan = await scanned(NOBODY);
		const scans: string[] = [];
		const b = buckets();
		const { env } = await indexed(b);
		watch(b, scans);
		const calls = () => Object.fromEntries(SHARED.map((name) => [name, b[name].calls]));
		const before = calls();
		const { data, passes } = await exportAll(env, NOBODY, () => new OperationBudget(10_000));
		assert.equal(data.complete, true);
		assert.equal(passes, 1);
		assert.deepEqual(scans, []);
		// The shared buckets are not touched, but for the live streams' prefix (no index names their owner): one list, two records
		assert.deepEqual(calls(), { ...before, videos: before.videos + 1 + 2 });
		assert.deepEqual(comparable(data), comparable(byScan));
		for (const f of EXPORT_LIST_FIELDS) assert.deepEqual(data[f], [], f);
	});

	it('resumes across many small budgets and still never scans', async () => {
		const byScan = await scanned();
		const scans: string[] = [];
		const b = buckets();
		const { env } = await indexed(b);
		watch(b, scans);
		const { data, passes, restarts } = await exportAll(env, ME, () => new OperationBudget(20), 2);
		assert.equal(data.complete, true);
		assert.ok(passes > 5, `needed several passes (${passes})`);
		assert.equal(restarts, 0);
		assert.deepEqual(scans, []);
		assert.deepEqual(comparable(data), comparable(byScan), 'interrupted items are redone without duplicates');
	});

	it('goes round again, batch by batch, for an account with many channels', async () => {
		const data = fixture();
		// Long ids fill the progress' batch of channels (OWNED_BYTES) well before 60 channels
		for (let i = 0; i < 60; i++) {
			const id = `ch-me-${String(i).padStart(2, '0')}-${'x'.repeat(30)}`;
			data.channels[id] = { id, userId: ME, name: `Mine ${i}` };
			data.videos[`v-${id}`] = videoFixture({ id: `v-${id}`, userId: THIRD, channelId: id });
			data.community_posts[`posts/${id}/p-${i}.json`] = { id: `p-${i}`, channelId: id, userId: THIRD };
		}
		const byScan = await scanned(ME, data);
		const scans: string[] = [];
		const b = buckets(undefined, data);
		const { env } = await indexed(b);
		watch(b, scans);
		const { data: out } = await exportAll(env, ME, () => new OperationBudget(100_000));
		assert.equal(out.complete, true);
		assert.deepEqual(scans, []);
		assert.equal(out.channels.length, 61);
		assert.equal(out.videos.length, 4 + 60);
		assert.equal(out.communityPosts.length, 2 + 60);
		assert.deepEqual(comparable(out), comparable(byScan));
	});

	it('skips footprints and ownership rows whose records are gone', async () => {
		const scans: string[] = [];
		const b = buckets();
		const { env, db } = await indexed(b);
		const insert = db.db.prepare('INSERT OR IGNORE INTO privacy_footprints (user_id, kind, target_id) VALUES (?, ?, ?)');
		for (const [kind, target] of [
			['video', 'v-gone'],
			['channel', 'ch-gone'],
			['playlist', 'pl-gone'],
			['post-author', 'posts/ch-gone/p-gone.json'],
			['post', 'p-gone'],
			['report', 'e-gone'],
		]) insert.run(ME, kind, target);
		db.db.prepare(`INSERT OR IGNORE INTO content_ownership (kind, id, owner_id, channel_id) VALUES ('video', 'v-owned-gone', ?, 'ch-me')`).run(ME);
		// And records deleted after the backfill (rows are never removed on delete)
		await b.videos.delete('v-trash');
		await b.playlists.delete('pl-channel');
		await b.community_posts.delete(`votes/p-third/${ME}.json`);
		watch(b, scans);
		const { data } = await exportAll(env, ME, () => new OperationBudget(10_000));
		assert.equal(data.complete, true);
		assert.deepEqual(scans, []);
		const after = await scanned(ME, (() => {
			const d = fixture();
			delete d.videos['v-trash'];
			delete d.playlists['pl-channel'];
			delete d.community_posts[`votes/p-third/${ME}.json`];
			return d;
		})());
		assert.deepEqual(comparable(data), comparable(after));
	});

	it('scans only the buckets whose index is not trusted', async () => {
		const byScan = await scanned();
		const scans: string[] = [];
		const b = buckets();
		const { env, db } = await indexed(b);
		// A footprint write failed after the pass (e.g. D1 was down): videos and reports are scanned again
		await invalidateFootprints(db as never, 'videos', Date.now() + 1);
		await invalidateFootprints(db as never, 'reports', Date.now() + 1);
		watch(b, scans);
		const { data } = await exportAll(env, ME, () => new OperationBudget(10_000));
		assert.equal(data.complete, true);
		assert.deepEqual([...new Set(scans)].sort(), ['reports', 'videos']);
		assert.deepEqual(comparable(data), comparable(byScan));
	});

	it('scans everything (as before) where the backfill has not run or there is no index', async () => {
		const byScan = await scanned();
		for (const withDb of [true, false]) {
			const scans: string[] = [];
			const b = buckets(scans);
			const env = withDb ? { ...b, SEARCH_DB: new SqliteD1() } : b;
			const { data } = await exportAll(env, ME, () => new OperationBudget(10_000));
			assert.equal(data.complete, true);
			assert.deepEqual([...new Set(scans)].sort(), [...SHARED].sort());
			assert.deepEqual(comparable(data), comparable(byScan));
		}
	});

	it('starts over, scanning, when an index the run relied on stops being trusted', async () => {
		const byScan = await scanned();
		const b = buckets();
		const { env, db } = await indexed(b);
		const { data, restarts } = await exportAll(env, ME, () => new OperationBudget(20), 2, async (pass) => {
			if (pass === 3) await invalidateFootprints(db as never, 'community_posts', Date.now() + 1);
		});
		assert.equal(data.complete, true);
		assert.equal(restarts, 1, 'the run started over once');
		assert.deepEqual(comparable(data), comparable(byScan));
	});

	it('keeps scanning a run that began before the index was trusted', async () => {
		const byScan = await scanned();
		const scans: string[] = [];
		const b = buckets(scans);
		const db = new SqliteD1();
		const queue = new MemoryQueue();
		const env = { ...b, SEARCH_DB: db, PROCESSING_CHECK_QUEUE: queue };
		const { data, restarts } = await exportAll(env, ME, () => new OperationBudget(20), 2, async (pass) => {
			if (pass !== 6) return;
			// The backfill completes while the export is under way
			for (const kind of ['channel', 'video', 'profile'] as const) await runOwnershipPass(env as never, kind, { maxPages: 50 });
			for (const bucket of FOOTPRINT_BUCKETS) await startFootprintPass(env as never, bucket, { dryRun: false });
			await drain(env, queue);
		});
		assert.equal(data.complete, true);
		assert.equal(restarts, 0);
		assert.ok(scans.includes('reports'), 'the run went on scanning');
		assert.deepEqual(comparable(data), comparable(byScan), 'no record twice, none missing');
	});

	it('finds what was written after the backfill through the write-time footprints', async () => {
		const b = buckets();
		const { env, db } = await indexed(b);
		const videos = withFootprints(b.videos, 'videos', db as never);
		const community = withFootprints(b.community_posts, 'community_posts', db as never);
		const playlists = withFootprints(b.playlists, 'playlists', db as never);
		await videos.put('v-untouched', JSON.stringify({ ...(b.videos.read('v-untouched') as object), likes: [{ id: 'l9', userId: ME }] }));
		await community.put('comments/p-third/top-level/pc-late.json', JSON.stringify({ id: 'pc-late', postId: 'p-third', userId: ME }));
		await playlists.put('pl-late', JSON.stringify({ id: 'pl-late', userId: ME }));
		const scans: string[] = [];
		watch(b, scans);
		const { data } = await exportAll(env, ME, () => new OperationBudget(10_000));
		assert.deepEqual(scans, []);
		assert.ok(data.videoReactions.some((r) => r.id === 'l9'));
		assert.ok(data.communityComments.some((c) => c.id === 'pc-late'));
		assert.ok(data.playlists.some((p) => p.id === 'pl-late'));
	});
});
