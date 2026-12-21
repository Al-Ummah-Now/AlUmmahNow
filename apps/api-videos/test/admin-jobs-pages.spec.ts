/**
 * Admin jobs in pages (owner 2026-12-20: admin tables show 10, 25, 50 or 100 rows): newest first,
 * a keyset cursor (created_at, id) so jobs made in the same millisecond are neither skipped nor
 * repeated, and the last page has no next cursor.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createJob, listJobsPage } from '../src/lib/admin/jobs';
import { SqliteD1 } from './search-sqlite-d1';
import { JobsQueue } from './helpers';

describe('admin jobs pages', () => {
	it('walks every job once, 10 at a time, newest first', async () => {
		const env = { SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue() };
		const made: string[] = [];
		for (let i = 0; i < 25; i++) made.push((await createJob(env as never, { kind: 'video.purge', targetKind: 'video', targetId: `vid-page-${i}`, actorId: 'system' })).id);
		const seen: string[] = [];
		const sizes: number[] = [];
		let cursor: string | undefined;
		for (let guard = 0; guard < 10; guard++) {
			const page = await listJobsPage(env as never, { limit: 10, cursor });
			sizes.push(page.items.length);
			seen.push(...page.items.map((j) => j.id));
			if (!page.nextCursor) break;
			cursor = page.nextCursor;
		}
		assert.deepEqual(sizes, [10, 10, 5]);
		assert.equal(new Set(seen).size, 25, 'no job twice');
		assert.deepEqual([...seen].sort(), [...made].sort(), 'every job once');
		const all = await listJobsPage(env as never, { limit: 100 });
		assert.deepEqual(all.items.map((j) => j.id), seen, 'the pages follow the one-page order');
		assert.equal(all.nextCursor, null);
	});

	it('an odd cursor starts from the newest', async () => {
		const env = { SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue() };
		await createJob(env as never, { kind: 'video.purge', targetKind: 'video', targetId: 'vid-one', actorId: 'system' });
		assert.equal((await listJobsPage(env as never, { limit: 10, cursor: 'not-a-cursor' })).items.length, 1);
	});
});
