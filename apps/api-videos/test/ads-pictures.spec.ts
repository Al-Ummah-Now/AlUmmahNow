/** The nightly clean-up of ad pictures (docs/features/ads.md §Pictures): only what no version names, and not what was just uploaded. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { removeUnusedAdPictures } from '../src/lib/ads/pictures';
import { listStoredFiles } from '../src/lib/media/imageFiles';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2027-02-10T03:17:00.000Z');
const DAY = 86_400_000;
const key = (n: number) => `/ads/${n.toString(16).padStart(32, '0')}.jpg`;

it('removes an old picture no version names, and nothing else', async () => {
	const db = new SqliteD1() as unknown as D1Database;
	for (const [revision, image] of [[1, key(1)], [2, key(2)]] as const) {
		await db
			.prepare(
				`INSERT INTO ad_campaign_revisions (campaign_id, revision, sponsor_id, sponsor_name_en, sponsor_name_ar, sponsor_kind, sponsor_website, link_url, image_key, surfaces, platforms, languages, starts_at, ends_at, weight, created_by, created_at)
				 VALUES ('adk_1', ?, 'ads_1', 'x', 'x', 'sponsor', 'x', 'x', ?, '[]', '[]', '[]', '2020-01-01', '2020-02-01', 1, 'a', '2020-01-01')`,
			)
			.bind(revision, image)
			.run();
	}
	const old = NOW - 30 * DAY;
	const files = [
		{ path: key(1), writtenAt: old },
		{ path: key(2), writtenAt: old },
		{ path: key(3), writtenAt: old },
		{ path: key(4), writtenAt: NOW - 6 * DAY },
		{ path: key(5), writtenAt: null },
		{ path: '/ads/notes.txt', writtenAt: old },
	];
	const removed: string[] = [];
	const run = () => removeUnusedAdPictures({ SEARCH_DB: db } as never, NOW, { list: async () => files, remove: async (p) => removed.push(p) });
	assert.equal(await run(), 1);
	assert.deepEqual(removed, [key(3)]);
	// The database can't say: nothing goes
	await db.prepare('DROP TABLE ad_campaign_revisions').run();
	await assert.rejects(run());
	assert.deepEqual(removed, [key(3)]);
});

it('reads when a file was written as UTC, in this environment\'s own folder', async () => {
	const real = globalThis.fetch;
	const asked: string[] = [];
	globalThis.fetch = (async (input: string) => {
		asked.push(new URL(input).pathname);
		return Response.json([{ ObjectName: 'a.jpg', LastChanged: '2027-01-05T18:15:21.117' }, { ObjectName: 'b.jpg', LastChanged: '2027-01-05T18:15:21Z' }, { ObjectName: 'c.jpg' }, { ObjectName: 'd', IsDirectory: true }]);
	}) as typeof fetch;
	try {
		const files = await listStoredFiles({ ZONE: 'zone', image_storage_key: 'k', ENVIRONMENT: 'qa', IMAGE_FOLDER: 'qa' } as never, '/ads');
		assert.deepEqual(asked, ['/zone/env/qa/ads/']);
		assert.deepEqual(files, [
			{ path: '/env/qa/ads/a.jpg', writtenAt: Date.parse('2027-01-05T18:15:21.117Z') },
			{ path: '/env/qa/ads/b.jpg', writtenAt: Date.parse('2027-01-05T18:15:21Z') },
			{ path: '/env/qa/ads/c.jpg', writtenAt: null },
		]);
	} finally {
		globalThis.fetch = real;
	}
});
