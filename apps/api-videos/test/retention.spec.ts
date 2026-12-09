/**
 * Retention (#1432, videos admin → Platform settings → Retention): the restore window that admin
 * deletions, scholar sites and a creator's deleted videos use comes from ops/retention.json in
 * global_settings; nothing stored (or a broken document) keeps the 30-day default. Shortening is a
 * transition: the old window keeps applying until it has run out for what was deleted before.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	clearRetentionCache,
	effectiveSoftDeleteDays,
	loadRetention,
	nextRetentionWindow,
	RETENTION_SETTINGS_KEY,
	saveRetention,
	type RetentionDoc,
} from '@al-ummah/shared-types';
import { dueDeletions, recordDeletion } from '../src/lib/admin/deletions';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T00:00:00Z');
const daysAgo = (d: number, from = NOW) => new Date(from - d * DAY).toISOString();
const plain = (days: number) => ({ days, previousDays: null, changedAt: null });
const doc = (softDelete: RetentionDoc['softDelete'], errors = plain(30)): RetentionDoc => ({ softDelete, errors, updatedAt: null, updatedBy: null });

describe('retention window (#1432)', () => {
	afterEach(() => clearRetentionCache());

	it('nothing stored, or a broken / out-of-range document: 30 days', async () => {
		assert.equal((await loadRetention(new MemoryBucket() as never, NOW)).softDeleteDays, 30);
		assert.equal(effectiveSoftDeleteDays(NOW), 30);
		for (const stored of [{ softDeleteDays: 3, errorDays: 30 }, { softDeleteDays: 'x' }, { softDelete: { days: 200 }, errors: plain(30) }, null]) {
			clearRetentionCache();
			await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: stored }) as never, NOW);
			assert.equal(effectiveSoftDeleteDays(NOW), 30);
		}
		clearRetentionCache();
		const failing = { get: async () => { throw new Error('r2 down'); } };
		assert.equal((await loadRetention(failing, NOW)).softDeleteDays, 30);
	});

	it('reads the first flat shape too', async () => {
		await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: { softDeleteDays: 45, errorDays: 14 } }) as never, NOW);
		assert.equal(effectiveSoftDeleteDays(NOW), 45);
	});

	it('read at most every 30 s per isolate; `fresh` reads now; a failed read is not kept', async () => {
		const bucket = new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc(plain(45)) });
		await loadRetention(bucket as never, NOW);
		const calls = bucket.calls;
		await loadRetention(bucket as never, NOW + 29_000);
		assert.equal(bucket.calls, calls);
		await loadRetention(bucket as never, NOW + 29_000, true);
		assert.equal(bucket.calls, calls + 1, 'scheduled cleanups read fresh');
		await loadRetention(bucket as never, NOW + 61_000);
		assert.equal(bucket.calls, calls + 2);
		assert.equal(effectiveSoftDeleteDays(NOW), 45);
		// R2 fails: the last value read stays, and the next call reads again
		let reads = 0;
		const flaky = { get: async () => { reads++; throw new Error('r2 down'); } };
		assert.equal((await loadRetention(flaky, NOW + 120_000)).softDeleteDays, 45);
		await loadRetention(flaky, NOW + 121_000);
		assert.equal(reads, 2, 'a failed read is never cached');
	});

	it('shortening keeps the old window until it has run out; lengthening applies at once', () => {
		const shortened = nextRetentionWindow(plain(60), 7, NOW);
		assert.deepEqual(shortened, { days: 7, previousDays: 60, changedAt: new Date(NOW).toISOString() });
		assert.deepEqual(nextRetentionWindow(shortened, 90, NOW + DAY), plain(90), 'lengthening ends the transition');
		assert.deepEqual(nextRetentionWindow(shortened, 7, NOW + DAY), shortened, 'the same days: unchanged');
		// Shortening again mid-way: the window in force (60) keeps applying from now
		assert.deepEqual(nextRetentionWindow(shortened, 14, NOW + 10 * DAY), { days: 14, previousDays: 60, changedAt: new Date(NOW + 10 * DAY).toISOString() });
	});

	it('a shortening mid-way keeps old items restorable and unpurged until their original deadline', async () => {
		const db = new SqliteD1();
		// Deleted under the 60-day window, 50 days before the change: promised 10 more days
		await recordDeletion(db as never, { kind: 'video', id: 'v_old', deletedBy: 'a', deletedAt: daysAgo(50) });
		await recordDeletion(db as never, { kind: 'video', id: 'v_new', deletedBy: 'a', deletedAt: daysAgo(10) });
		const bucket = new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc(plain(60)) });
		await loadRetention(bucket as never, NOW, true);
		const current = doc(plain(60));
		await saveRetention(bucket as never, { softDeleteDays: 7, errorDays: 30 }, 'owner', current, NOW);

		// Right after the change: the 60-day window still applies, nothing is due
		await loadRetention(bucket as never, NOW, true);
		assert.equal(effectiveSoftDeleteDays(NOW), 60);
		assert.deepEqual(await dueDeletions(db as never, NOW), []);
		// 9 days on: v_old is 59 days old, still inside its 60 days
		assert.deepEqual(await dueDeletions(db as never, NOW + 9 * DAY), []);
		// 11 days on: v_old passed its original deadline; v_new (21 days) is still kept by the old window
		assert.deepEqual((await dueDeletions(db as never, NOW + 11 * DAY)).map((d) => d.id), ['v_old']);
		// Once the old window has run out (60 days after the change), the 7-day window applies
		assert.equal(effectiveSoftDeleteDays(NOW + 60 * DAY), 7);
		assert.deepEqual((await dueDeletions(db as never, NOW + 60 * DAY)).map((d) => d.id).sort(), ['v_new', 'v_old']);
	});

	it('the deletion cleanup follows the window: 31 days old is due at 30, not at 45', async () => {
		const db = new SqliteD1();
		await recordDeletion(db as never, { kind: 'video', id: 'v_old', deletedBy: 'a', deletedAt: daysAgo(31) });
		await recordDeletion(db as never, { kind: 'video', id: 'v_new', deletedBy: 'a', deletedAt: daysAgo(10) });
		assert.deepEqual((await dueDeletions(db as never, NOW)).map((d) => d.id), ['v_old']);
		await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc(plain(45)) }) as never, NOW);
		assert.deepEqual(await dueDeletions(db as never, NOW), []);
		const kept = (await dueDeletions(db as never, NOW, 10, 7)).map((d) => d.id).sort();
		assert.deepEqual(kept, ['v_new', 'v_old']);
	});
});
