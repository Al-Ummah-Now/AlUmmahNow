/**
 * Collaborations on the Workers runtime's own D1 (Miniflare), with a catalogue of production-like size:
 *
 * - what each list reads now and with collaborations, counted by D1. A list may read at most its page and
 *   a small constant more, however many credits a channel has;
 * - the triggers of migration 0190 run inside every write of a video or a view count: whatever is in the
 *   collaborations table, or missing from it, those writes succeed and cost next to nothing more.
 *
 * The figures are printed: `cd apps/api-videos && npx tsx --conditions=import --test test/collaborations-workerd.spec.ts`
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	channelCollaborationQueries,
	closedCollaborationsQuery,
	collaboratorsOfQuery,
	creditTabsQuery,
	creditedPageQuery,
	creditedStreamsQuery,
	creditedVideoArms,
	newestCreditSql,
	openCollaborationsQuery,
	forgetFeatureSwitches,
	ownershipCompleteKey,
	syncOwnership,
	syncSearchDocument,
	syncVideoViews,
	type FeedPosition,
	type ListPart,
	type SearchDb,
} from '@al-ummah/shared-types';
import { subscriptionFeedIds, subscriptionFeedPage } from '../src/lib/feedIndex';
import { subscriptionActivity } from '../src/lib/subscription-activity';
import { channelFormatCountsFromIndex, videoListIds } from '../src/lib/search/ownership';
import { FILTER_WINDOW } from '../src/lib/search/nameMatches';
import { searchIndex, suggestFromIndex } from '../src/lib/search/query';
import { withCreditedChannels } from '../src/lib/credits';
import { indexedCandidates } from '../src/lib/recommendations';
import { sectionFromIndex } from '../src/lib/sections/sectionIndex';
import { videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { workerdSearchDb, type CountedD1 } from './workerd-d1';

const VIDEOS = 30_000;
const CHANNELS = 300;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const PAGE = 24;
const NEEDLES = 300;
/** Before every row of a list */
const LAST: [number, string] = [Number.MAX_SAFE_INTEGER, '~'];

let d1: CountedD1;
let db: SearchDb;
const table: string[] = [];

/** `big` owns a third of the catalogue; `guest` is credited on 8,000 of its videos; the rest is spread out. */
async function seed(): Promise<void> {
	const run = (sql: string, ...params: unknown[]) => d1.db.prepare(sql).bind(...params).run();
	const series = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${n - 1})`;
	await run(`${series(CHANNELS)} INSERT INTO search_channels (id, visible, payload) SELECT 'ch' || i, 1, json_object('id', 'ch' || i, 'name', 'Channel ' || i) FROM n`);
	await run("INSERT INTO search_channels (id, visible, payload) VALUES ('big', 1, '{\"id\":\"big\",\"name\":\"Big\"}'), ('guest', 1, '{\"id\":\"guest\",\"name\":\"Guest\"}')");
	await run(
		`${series(VIDEOS)} INSERT INTO content_ownership (kind, id, owner_id, channel_id, created_at, views, is_short)
		 SELECT 'video', printf('v%06d', i), 'u', CASE WHEN i % 3 = 0 THEN 'big' ELSE 'ch' || (i * 7919 % ${CHANNELS}) END, ?1 - i * 600000, i * 31 % 5000, i % 5 = 0 FROM n`,
		NOW,
	);
	await run("INSERT INTO search_videos (id, channel_id, visible, created_at, views, is_short, payload) SELECT id, channel_id, 1, created_at, views, is_short, json_object('id', id, 'title', id) FROM content_ownership WHERE kind = 'video'");
	// Words for the text searches: on every hundredth video, a third of them of `big`
	await run("INSERT INTO search_videos_fts (rowid, title, body) SELECT rowid, 'needle', '' FROM search_videos WHERE rowid % 100 = 0");
	await run("INSERT INTO search_channels_fts (rowid, title, body) SELECT rowid, CASE id WHEN 'big' THEN 'bigname needle' WHEN 'guest' THEN 'guestname needle' ELSE 'needle' END, '' FROM search_channels WHERE id IN ('big', 'guest', 'ch1')");
	const credit = (where: string, channel: string) =>
		run(
			`INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at, answered_at, item_at, item_views, item_short, item_listed)
			 SELECT id || ':' || ${channel}, 'video', id, channel_id, ${channel}, 'accepted', 'u', created_at, 2, created_at + CASE WHEN views % 2 THEN 1 ELSE -1 END, created_at, views, is_short, 1
			 FROM content_ownership WHERE kind = 'video' AND ${where}`,
		);
	await credit("channel_id = 'big' AND rowid % 7 <> 1", "'guest'");
	for (const n of [1, 2]) await credit(`rowid % 4 = 0 AND channel_id <> 'ch' || ((rowid + 1) * ${n} % ${CHANNELS})`, `'ch' || ((rowid + 1) * ${n} % ${CHANNELS})`);
	for (const kind of ['video', 'channel'] as const) await run("INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'x', 0)", ownershipCompleteKey(kind));
}

const read = (part: ListPart) => d1.measure(() => d1.db.prepare(part.sql).bind(...part.params).all<Record<string, any>>());
/** With the owner's row of each, as the tabs read them; the list of all formats has no reader yet, so its credits alone. */
const pageOf = (options: Parameters<typeof creditedVideoArms>[0]): ListPart => {
	const parts = creditedVideoArms(options);
	return options.format === 'all' ? { sql: parts.map((p) => p.sql).join(' UNION ALL '), params: parts.flatMap((p) => p.params) } : creditedPageQuery(parts);
};
const arms = (options: Parameters<typeof creditedVideoArms>[0]) => read(pageOf(options));

/** One line of the table, and the rule: the collaborations' part reads at most `most` rows. */
function line(name: string, now: number, more: number, most: number): void {
	table.push(`| ${name} | ${now} | ${now + more} | +${more} (at most ${most}) |`);
	assert.ok(more <= most, `${name}: collaborations read ${more} rows more, at most ${most} allowed`);
}

async function assertNoScan(part: ListPart, name: string): Promise<void> {
	const plan = await d1.plan(part.sql, part.params);
	const scans = plan.filter((l) => /^SCAN (k|c|d|collaborations|search_channels|search_videos|content_ownership)\b/.test(l));
	assert.deepEqual(scans, [], `${name}: ${plan.join(' / ')}`);
}

before(async () => {
	d1 = await workerdSearchDb();
	db = d1.db as unknown as SearchDb;
	await seed();
});
after(async () => {
	process.stdout.write(`\n| List | Rows read now | With collaborations | More |\n|---|---|---|---|\n${table.join('\n')}\n\n`);
	await d1.dispose();
});

it('counts the rows a trigger writes in `changes`, as the SQLite adapter of the other tests does', async () => {
	const sqlite = new SqliteD1();
	const insert = `INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, position, analytics, invited_by, invited_at, expires_at) VALUES ('counted', 'video', 'counted', 'counted-a', 'counted-b', 'waiting', 0, 0, 'u', 1, 2)`;
	for (const on of [d1.db, sqlite] as unknown as SearchDb[]) {
		const changes = async (sql: string) => ((await on.batch([on.prepare(sql)])) as Array<{ meta: { changes: number } }>)[0].meta.changes;
		assert.equal(await changes(insert), 2, 'the invitation and its event');
		assert.equal(await changes(`UPDATE collaborations SET state = 'cancelled' WHERE id = 'counted'`), 2);
		assert.equal(await changes(`UPDATE collaborations SET position = 1 WHERE id = 'counted'`), 1);
		assert.equal(await changes(`UPDATE collaborations SET position = 1 WHERE id = 'nobody'`), 0);
		await changes(`DELETE FROM collaboration_events WHERE collaboration_id = 'counted'`);
		await changes(`DELETE FROM collaborations WHERE id = 'counted'`);
	}
});

// The planner chooses with or without statistics; production may have either
for (const statistics of [false, true]) describe(`rows each list reads, ${statistics ? 'with' : 'without'} planner statistics`, () => {
	before(async () => {
		table.length = 0;
		if (statistics) await d1.db.prepare('ANALYZE').run();
	});
	const env = () => ({ SEARCH_DB: db }) as never;

	it('a channel’s tabs, first and deep pages', async () => {
		for (const [name, format, sort, query] of [
			['Videos tab', 'long', 'latest', { notShort: true }],
			['Shorts tab', 'short', 'latest', { shortsOnly: true }],
			['Videos tab, most viewed', 'long', 'popular', { notShort: true }],
			['Videos tab, oldest', 'long', 'oldest', { notShort: true }],
			['All videos of a channel', 'all', 'latest', {}],
		] as const) {
			const own = await d1.measure(() => videoListIds(env(), 'big', { sort, limit: PAGE, privateFor: null, isPublic: true, ...query }));
			const first = await arms({ channelId: 'guest', sort, format, limit: PAGE + 1 });
			line(name, own.read, first.read, 2 * (PAGE + 1) + 5);
			// 3,000 credits down: the same cost
			const at = (await d1.db.prepare(`SELECT item_at, item_views, item_id FROM collaborations WHERE channel_id = 'guest' AND state = 'accepted' AND item_listed = 1 ORDER BY ${sort === 'popular' ? 'item_views DESC' : sort === 'oldest' ? 'item_at' : 'item_at DESC'}, item_id LIMIT 1 OFFSET ${format === 'short' ? 1000 : 3000}`).first<Record<string, any>>())!;
			const after = { value: sort === 'popular' ? at.item_views : at.item_at, id: at.item_id as string };
			const ownDeep = await d1.measure(() => videoListIds(env(), 'big', { sort, limit: PAGE, privateFor: null, isPublic: true, ...query, after: { sort, values: [after.value, after.id] } }));
			const deep = await arms({ channelId: 'guest', sort, format, limit: PAGE + 1, after });
			line(`${name}, deep page`, ownDeep.read, deep.read, 4 * (PAGE + 1) + 5);
			await assertNoScan(pageOf({ channelId: 'guest', sort, format, limit: PAGE + 1, after }), name);
		}
	});

	it('which tabs a channel has', async () => {
		const own = await d1.measure(() => channelFormatCountsFromIndex(env(), 'big'));
		line('Tab counts', own.read, (await read(creditTabsQuery('guest'))).read, 5);
		// Twelve in all, of long videos, Shorts and recordings: each may be the newest
		const [videos, recordings] = [creditedPageQuery(creditedVideoArms({ channelId: 'guest', sort: 'latest', format: 'all', limit: 12 })), creditedPageQuery([creditedStreamsQuery('guest', 12)])];
		line('Home section, 12 items', 0, (await read(videos)).read + (await read(recordings)).read, 2 * 3 * 12 + 5);
		await assertNoScan(videos, 'Home section');
		line('Live tab, past streams', 0, (await read(creditedPageQuery([creditedStreamsQuery('guest', PAGE + 1)]))).read, 2 * (PAGE + 1) + 5);
	});

	it('the names on a page of cards', async () => {
		const ids = (where: string) => d1.db.prepare(`SELECT id FROM content_ownership WHERE kind = 'video' AND ${where} ORDER BY created_at DESC LIMIT ${PAGE}`).all<{ id: string }>().then((r) => r.results.map((v) => v.id));
		const none = collaboratorsOfQuery('video', await ids('NOT EXISTS (SELECT 1 FROM collaborations k WHERE k.item_id = content_ownership.id)'));
		line(`Names, ${PAGE} cards without credits`, 0, (await read(none)).read, 2 * PAGE + 5);
		const credited = await read(collaboratorsOfQuery('video', await ids("channel_id = 'big' AND rowid % 7 <> 1")));
		assert.ok(credited.value.results.length >= PAGE);
		// The card, then the credit, the channel's row (index and table) and the sort
		line(`Names, ${PAGE} cards with ${credited.value.results.length} credits`, 0, credited.read, PAGE + 4 * credited.value.results.length + 5);
		await assertNoScan(none, 'names');
	});

	it('the subscription feed', async () => {
		const followed = [...Array.from({ length: 88 }, (_, i) => `ch${i}`), 'guest'];
		const sees = async (on: boolean) => {
			forgetFeatureSwitches();
			await d1.db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('collaborations', ?, 1, 'admin', 'now')").bind(on ? 1 : 0).run();
		};
		let [ownAfter, bothAfter]: Array<FeedPosition | null> = [null, null];
		for (let page = 1; page <= 21; page++) {
			await sees(false);
			const own = await d1.measure(() => subscriptionFeedPage({ SEARCH_DB: db }, followed, PAGE, ownAfter));
			await sees(true);
			const both = await d1.measure(() => subscriptionFeedPage({ SEARCH_DB: db }, followed, PAGE, bothAfter));
			assert.equal(both.value!.ids.length, PAGE);
			if (page === 1 || page === 21) {
				const before = await d1.measure(() => subscriptionFeedIds({ SEARCH_DB: db }, followed, PAGE, (page - 1) * PAGE));
				if (page === 1) assert.deepEqual(own.value!.ids, before.value!.ids);
				table.push(`| Feed of 89 channels, page ${page}: by offset with a total, then from a position | ${before.read} | ${own.read} | |`);
				assert.ok(own.read <= 6 * followed.length + 6 * (PAGE + 1), `the own part read ${own.read} rows`);
				assert.ok(both.value!.credited.size > 0);
				line(`Feed of 89 channels, page ${page}, with credits`, own.read, both.read - own.read, 12 * followed.length + 12 * (PAGE + 1));
			}
			[ownAfter, bothAfter] = [own.value!.next, both.value!.next];
		}
		await sees(false);
	});

	it('what is new in the side menu', async () => {
		const followed = [...Array.from({ length: 88 }, (_, i) => `ch${i}`), 'guest'];
		const own = await d1.measure(() => subscriptionActivity({ SEARCH_DB: db }, 'viewer', followed, NOW));
		const more = await read({ sql: `SELECT j.value AS id, ${newestCreditSql('j.value', '?2')} AS latest FROM json_each(?1) j`, params: [JSON.stringify(followed), 'viewer'] });
		assert.ok(more.value.results.some((r) => r.latest));
		// The channel, its newest credits (index and table), their owner and the viewer's block of it: a constant for each
		line('New dots, 89 channels', own.read, more.read, 6 * followed.length + 5);
	});

	it('suggestions next to a video, and the names their ranking needs', async () => {
		const seeds = (credited: string[]) => [{ id: 'seed', title: 'nothing like it', channelId: 'ch1', creditedChannels: credited }] as never;
		const run = (credited: string[], credits: boolean) => d1.measure(() => indexedCandidates(db, seeds(credited), false, credits));
		const own = await run([], false);
		// Three channels at most, each with 40 of its own and 40 it is credited on
		const all = await run(['big', 'guest', 'ch2', 'ch3'], true);
		assert.ok(all.value.some((v) => v.creditedChannels?.includes('guest')));
		// Each candidate: its card, its owner, and at most two credits here with their channels
		line(`Suggestions next to a video (${own.value.length}, then ${all.value.length} candidates)`, own.read, all.read - own.read, 8 * all.value.length);
		// The personal list ranks up to 260 more by the channels credited on them
		const ids = (await d1.db.prepare('SELECT id FROM search_videos ORDER BY created_at DESC LIMIT 260').all<{ id: string }>()).results;
		line('Names for ranking 260 videos', 0, (await d1.measure(() => withCreditedChannels(db, ids))).read, 260 * 4 + 5);
	});

	it('a text search inside a channel asks about each match', async () => {
		// 300 videos have the word; a third is the channel's own or credited to it
		const run = (credits: boolean) => d1.measure(() => searchIndex(db, { q: 'needle', type: 'video', channelId: 'guest', limit: PAGE, credits }, { now: NOW }));
		const [own, all] = [await run(false), await run(true)];
		assert.equal(own.value.results.length, 0);
		assert.equal(all.value.results.length, PAGE);
		line('Search in a channel, 300 matches', own.read, all.read - own.read, 4 * NEEDLES);
		const typed = async (credits: boolean) => d1.measure(() => suggestFromIndex(db, 'needle', 8, { types: ['video'], channelId: 'guest', credits, now: NOW }));
		line('Suggestions in a channel, 300 matches', (await typed(false)).read, (await typed(true)).read - (await typed(false)).read, 4 * NEEDLES);
	});

	it('a search by a channel’s name, first and deep pages', async () => {
		const run = (q: string, names: boolean, cursor?: string, sort?: 'popular') => d1.measure(() => searchIndex(db, { q, type: 'video', limit: PAGE, credits: true, names, cursor, sort }, { now: NOW }));
		for (const q of ['bigname', 'guestname']) {
			for (const sort of [undefined, 'popular'] as const) {
				let page = await run(q, true, undefined, sort);
				assert.equal(page.value.results.length, PAGE, q);
				// Each video: its place in the list, its row, its channel, and once more to show it; at most two lists of a channel, each by format
				const most = 16 * (PAGE + 1);
				line(`Search "${q}"${sort ? ', most viewed' : ''}`, (await run(q, false, undefined, sort)).read, page.read, most);
				for (let n = 0; n < 8; n++) page = await run(q, true, page.value.nextCursor!, sort);
				line(`Search "${q}"${sort ? ', most viewed' : ''}, page 9`, 0, page.read, 2 * most);
			}
		}
		assert.equal((await run('no such name', true)).value.results.length, 0);
		line('Search that is no channel’s name', (await run('nosuchname', false)).read, (await run('nosuchname', true)).read, 5);
		// The name of three channels, in 300 titles as well: those are passed over
		const after = await run('needle', true, 'n');
		assert.equal(after.value.results.length, PAGE);
		line('Search, three channels of the name, after 300 text matches', (await run('needle', false)).read, after.read, 3 * 16 * (PAGE + 1) + 12 * NEEDLES);
		// Newest 200 of its own and of the credited lists (long videos and Shorts are two): each looked at once, however many it has
		for (const [filter, name] of [[{ duration: 'long' }, 'a duration nothing has'], [{ date: 'year', sort: 'popular' }, 'a date, most viewed']] as const) {
			for (const q of ['bigname', 'guestname']) {
				const page = await d1.measure(() => searchIndex(db, { q, type: 'video', limit: PAGE, credits: true, names: true, ...filter }, { now: NOW }));
				line(`Search "${q}" with ${name}`, 0, page.read, 9 * FILTER_WINDOW);
			}
		}
		const dated = await d1.measure(() => searchIndex(db, { q: 'bigname', type: 'video', limit: PAGE, credits: true, names: true, date: 'month' }, { now: NOW }));
		assert.equal(dated.value.results.length, PAGE);
		line('Search "bigname" with a date', 0, dated.read, 16 * (PAGE + 1));
	});

	it('the admin’s lists of a channel and of a video', async () => {
		for (const [name, after] of [['first', LAST], ['deep', [NOW - (VIDEOS / 2) * 600_000, '~']]] as const) {
			const parts = channelCollaborationQueries('guest', after as [number, string]);
			for (const part of parts) await assertNoScan(part, 'admin channel');
			const reads = await Promise.all(parts.map((part) => read(part)));
			line(`Admin: a channel's collaborations, ${name} page`, 0, reads.reduce((n, r) => n + r.read, 0), 2 * 21 + 4);
		}
		const parts = [closedCollaborationsQuery('video', 'v000000', LAST), openCollaborationsQuery('video', 'v000000')];
		for (const part of parts) await assertNoScan(part, 'admin video');
		const reads = await Promise.all(parts.map((part) => read(part)));
		line("Admin: a video's collaborations", 0, reads.reduce((n, r) => n + r.read, 0), 40 + 21 + 4);
	});

	it('recent videos without the channels a viewer left out', async () => {
		const run = (excludeCredited: boolean) => d1.measure(() => sectionFromIndex({ SEARCH_DB: db, videos: { get: async () => null } } as never, { sort: 'recent', limit: PAGE, offset: 0, excludeChannels: ['ch1', 'ch2'], excludeCredited }));
		const [own, all] = [await run(false), await run(true)];
		line('Recent videos, two channels left out', own.read, all.read - own.read, 2 * PAGE + 5);
	});
});

describe('the triggers never stand in the way of a write', () => {
	const raw = (sql: string, ...params: unknown[]) => d1.db.prepare(sql).bind(...params).run();
	const video = (id: string, extra: Record<string, unknown> = {}) => videoFixture({ id, channelId: 'big', dateCreated: '2026-12-01T00:00:00Z', ...extra });
	const row = (sql: string, ...params: unknown[]) => d1.db.prepare(sql).bind(...params).first<Record<string, any>>();

	/** Every write a video goes through, by the functions production uses. */
	async function life(id: string, version: number): Promise<void> {
		await syncOwnership(db, 'video', id, video(id, { uploadStatus: 'uploading' }), version);
		await syncOwnership(db, 'video', id, video(id, { uploadStatus: 'ready' }), version + 1);
		await syncVideoViews(db, id, 500);
		assert.equal((await row("SELECT views FROM content_ownership WHERE kind = 'video' AND id = ?", id))!.views, 500, 'the view counted');
		await syncOwnership(db, 'video', id, video(id, { isDeleted: true, isHidden: true }), version + 2);
		assert.equal((await row("SELECT is_deleted FROM content_ownership WHERE kind = 'video' AND id = ?", id))!.is_deleted, 1, 'the trash took it');
		await syncOwnership(db, 'video', id, video(id), version + 3);
		await syncOwnership(db, 'video', id, video(id, { channelId: 'guest' }), version + 4);
		assert.equal((await row("SELECT channel_id FROM content_ownership WHERE kind = 'video' AND id = ?", id))!.channel_id, 'guest', 'the move landed');
		await syncOwnership(db, 'video', id, null, version + 5);
		assert.equal(await row("SELECT 1 AS x FROM content_ownership WHERE kind = 'video' AND id = ?", id), null, 'the purge landed');
	}

	it('with no collaboration at all', async () => {
		await life('fresh', 10);
	});

	it('with rows as broken as the table can hold', async () => {
		// Everything the triggers write may be empty or of the wrong type; states nobody knows; twenty rows on one video
		const states = ['waiting', 'accepted', 'declined', '', 'no-such-state'];
		for (let i = 0; i < 20; i++) {
			await raw(
				`INSERT INTO collaborations (id, item_kind, item_id, owner_channel_id, channel_id, state, invited_by, invited_at, expires_at, item_at, item_views, item_short, item_listed)
				 VALUES (?, 'video', 'broken', ?, ?, ?, '', 'not a time', -1, ?, ?, NULL, 'yes')`,
				`broken${i}`, i % 2 ? null : 'nowhere', i === 1 ? 'guest' : `x${i}`, states[i % states.length], i % 3 ? null : 'text', i % 3 ? null : 'text',
			);
		}
		await life('broken', 10);
	});

	it('with its event log unusable for a row', async () => {
		await raw("INSERT INTO collaborations (id, item_kind, item_id, channel_id, state, invited_by, invited_at, expires_at) VALUES ('ev', 'video', 'logged', 'guest', 'waiting', 'u', 1, 2)");
		await raw("DELETE FROM collaboration_events WHERE collaboration_id = 'ev'");
		await life('logged', 10);
		assert.equal((await row("SELECT state FROM collaborations WHERE id = 'ev'"))!.state, 'cancelled');
	});

	it('a ban or its end writes the channel alone, however many videos credit it', async () => {
		const channel = (visible: boolean) => ({ id: 'guest', name: 'Guest', userId: 'u', dateCreated: '2026-01-01T00:00:00Z', ...(visible ? {} : { isSuspended: true, isHidden: true }) });
		const before = await row("SELECT COUNT(*) AS n, SUM(item_listed) AS listed FROM collaborations WHERE channel_id = 'guest'");
		const ban = await d1.measure(() => syncSearchDocument(db, 'channel', 'guest', channel(false), { version: 100 }));
		assert.equal((await row("SELECT visible FROM search_channels WHERE id = 'guest'"))!.visible, 0);
		assert.ok(ban.written < 60, `a ban wrote ${ban.written} rows`);
		assert.deepEqual(await row("SELECT COUNT(*) AS n, SUM(item_listed) AS listed FROM collaborations WHERE channel_id = 'guest'"), before);
		await syncSearchDocument(db, 'channel', 'guest', channel(true), { version: 101 });
		assert.equal((await row("SELECT visible FROM search_channels WHERE id = 'guest'"))!.visible, 1);
	});

	it('a view count costs one seek more, and one row per credit where there is one', async () => {
		const plain = await row("SELECT id FROM content_ownership o WHERE kind = 'video' AND NOT EXISTS (SELECT 1 FROM collaborations k WHERE k.item_id = o.id) LIMIT 1");
		const credited = await row("SELECT item_id AS id, COUNT(*) AS n FROM collaborations WHERE item_listed = 1 GROUP BY item_id ORDER BY n DESC LIMIT 1");
		const with0 = await d1.measure(() => syncVideoViews(db, plain!.id, 1_000_000));
		const withN = await d1.measure(() => syncVideoViews(db, credited!.id, 1_000_000));
		await raw('DROP TRIGGER collaborations_video_changed');
		const without = await d1.measure(() => syncVideoViews(db, plain!.id, 1_000_001));
		table.push(`| A view count written, no credit (read / written) | ${without.read} / ${without.written} | ${with0.read} / ${with0.written} | |`);
		table.push(`| A view count written, ${credited!.n} credits (read / written) | ${without.read} / ${without.written} | ${withN.read} / ${withN.written} | |`);
		assert.ok(with0.read - without.read <= 2 && with0.written === without.written);
		assert.ok(withN.written - without.written <= 8 * credited!.n);
	});
});
