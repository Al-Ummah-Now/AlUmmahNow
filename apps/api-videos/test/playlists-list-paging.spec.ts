/**
 * "Save to playlist" and the other playlist pickers asked for 50 or 100 of a
 * channel's (or a user's personal) playlists and never saw the rest: the
 * channelId and mine lists ignored the cursor. They now page and take `q` to
 * find a playlist by name. Since #1441 both are keyset pages of the ownership
 * index (q included, through search_text): the playlists bucket is never listed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBucket, buildApp } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { PlaylistsList } from '../src/endpoints/playlist/playlistsList';
import { runOwnershipPass } from '../src/lib/search/ownership';

const ME = 'viewer';
const CH = 'creator-ch';
const COUNT = 150;

const stamp = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();

function env() {
	const playlists: Record<string, unknown> = {};
	for (let i = 1; i <= COUNT; i++) {
		// Newest first: #1 is the newest
		const at = stamp(COUNT - i);
		playlists[`mine-${i}`] = { id: `mine-${i}`, title: `Mine ${i}`, name: `Mine ${i}`, userId: ME, channelId: '', isPublic: i % 2 === 0, videos: [], dateCreated: at, dateModified: at };
		playlists[`ch-${i}`] = { id: `ch-${i}`, title: `Series ${i}`, name: `Series ${i}`, ...(i === 150 ? { titleLocalized: { en: 'Series 150', ar: 'سلسلة الفقه' } } : {}), userId: 'creator', channelId: CH, isPublic: true, videos: [], dateCreated: at, dateModified: at };
	}
	return {
		SEARCH_DB: new SqliteD1(),
		playlists: new MemoryBucket(playlists),
		channels: new MemoryBucket({ [CH]: { id: CH, userId: 'creator', name: 'Creator', isMain: true, dateCreated: stamp(0), dateModified: stamp(0) } }),
	} as any;
}

/** The env with its playlists indexed (a full ownership pass), and a count of bucket listings from then on. */
async function indexed() {
	const e = env();
	await runOwnershipPass(e as never, 'channel', { maxPages: 10 });
	await runOwnershipPass(e as never, 'playlist', { maxPages: 10 });
	const list = e.playlists.list.bind(e.playlists);
	e.lists = 0;
	e.playlists.list = (...args: unknown[]) => { e.lists++; return list(...args); };
	return e;
}

async function list(e: any, user: string | null, query: string) {
	const res = await buildApp((r: any) => r.get('/api/playlists', PlaylistsList), user ? { userId: user } : null).request(`/api/playlists?${query}`, {}, e);
	return { status: res.status, body: await res.json() as any };
}

async function all(e: any, user: string, base: string) {
	const ids: string[] = [];
	let cursor = '';
	for (let guard = 0; guard < 20; guard++) {
		const { body } = await list(e, user, `${base}&limit=40${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
		ids.push(...body.data.map((p: any) => p.id));
		if (!body.cursor) break;
		cursor = body.cursor;
	}
	return ids;
}

describe('playlist lists page past the first page', () => {
	it('mine=true: follows the cursor to every personal playlist, newest first, no repeats', async () => {
		const e = await indexed();
		const first = await list(e, ME, 'mine=true&limit=50');
		assert.equal(first.body.data.length, 50);
		assert.equal(first.body.data[0].id, 'mine-1');
		assert.ok(first.body.cursor, 'a cursor for the next page');
		const ids = await all(e, ME, 'mine=true');
		assert.equal(ids.length, COUNT);
		assert.equal(new Set(ids).size, COUNT);
		assert.equal(ids[149], 'mine-150');
	});

	it('channelId: follows the cursor to every playlist of the channel', async () => {
		const e = await indexed();
		const ids = await all(e, 'creator', `channelId=${CH}`);
		assert.equal(ids.length, COUNT);
		assert.ok(ids.includes('ch-150'));
	});

	it('the last page has no cursor', async () => {
		const e = await indexed();
		const { body } = await list(e, ME, 'mine=true&limit=50&cursor=100');
		assert.equal(body.data.length, 50);
		assert.equal(body.cursor, '');
	});
});

describe('playlist lists search with q', () => {
	it('mine=true&q finds playlist #150 by its name, case-insensitive', async () => {
		const e = await indexed();
		const { body } = await list(e, ME, 'mine=true&limit=20&q=mine%20150');
		assert.deepEqual(body.data.map((p: any) => p.id), ['mine-150']);
	});

	it('channelId&q matches a translated title too', async () => {
		const e = await indexed();
		const { body } = await list(e, 'creator', `channelId=${CH}&limit=20&q=${encodeURIComponent('الفقه')}`);
		assert.deepEqual(body.data.map((p: any) => p.id), ['ch-150']);
	});

	it('q results page with the cursor as well', async () => {
		const e = await indexed();
		// "Series 1", "Series 10".."19", "Series 100".."150": 62 matches for "series 1"
		const ids = await all(e, 'creator', `channelId=${CH}&q=series%201`);
		assert.equal(ids.length, 62);
		assert.ok(ids.includes('ch-150'));
	});

	it('mine still needs a signed-in user', async () => {
		const e = await indexed();
		const res = await list(e, null, 'mine=true&q=mine');
		assert.equal(res.status, 401);
	});
});

describe('playlist lists are index reads (#1441)', () => {
	it('never list the playlists bucket, for a channel, mine, q and later pages', async () => {
		const e = await indexed();
		await all(e, 'creator', `channelId=${CH}`);
		await all(e, ME, 'mine=true');
		await all(e, 'creator', `channelId=${CH}&q=series%201`);
		await list(e, ME, 'mine=true&q=mine%20150');
		assert.equal(e.lists, 0);
	});

	it('seek the owner and channel indexes, with no sort, also deep in the list', async () => {
		const e = await indexed();
		const db: SqliteD1 = e.SEARCH_DB;
		db.trace = [];
		const first = await list(e, ME, 'mine=true&limit=40');
		await list(e, ME, `mine=true&limit=40&cursor=${encodeURIComponent(first.body.cursor)}`);
		await all(e, 'creator', `channelId=${CH}&q=series%201`);
		const reads = db.trace.filter((q) => /FROM content_ownership WHERE kind = \?/.test(q.sql) && /'playlist'|channel_id = \?/.test(q.sql));
		assert.ok(reads.length >= 3, 'the lists read the ownership index');
		for (const query of reads) {
			const plan = db.plan(query).join(' | ');
			assert.doesNotMatch(plan, /TEMP B-TREE/, `no sort: ${plan}`);
			assert.match(plan, /idx_content_ownership_(owner_updated|channel_updated)/, plan);
		}
		db.trace = null;
	});

	it('finds playlists indexed before search_text existed (checked on load)', async () => {
		const e = await indexed();
		(e.SEARCH_DB as SqliteD1).db.prepare("UPDATE content_ownership SET search_text = NULL WHERE kind = 'playlist'").run();
		// Until the playlist ownership rebuild fills search_text, every row is a candidate: a match can
		// be on a later page (bounded reads per page, the cursor continues)
		assert.deepEqual(await all(e, 'creator', `channelId=${CH}&q=${encodeURIComponent('الفقه')}`), ['ch-150']);
		assert.deepEqual(await all(e, ME, 'mine=true&q=mine%20150'), ['mine-150']);
	});

	it('answers 503 when the index cannot be read, never a bucket scan', async () => {
		const e = await indexed();
		e.SEARCH_DB.prepare = () => { throw new Error('D1 is down'); };
		const res = await list(e, ME, 'mine=true');
		assert.equal(res.status, 503);
		assert.equal(e.lists, 0);
	});
});
