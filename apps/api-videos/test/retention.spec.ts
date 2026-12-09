/**
 * Retention (#1432, videos admin → Platform settings → Retention): the restore window that admin
 * deletions, scholar sites and a creator's deleted videos use comes from ops/retention.json in
 * global_settings; nothing stored (or a broken document) keeps the 30-day default.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clearRetentionCache, loadRetention, RETENTION_SETTINGS_KEY, softDeleteDays } from '@al-ummah/shared-types';
import { dueDeletions, recordDeletion } from '../src/lib/admin/deletions';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = Date.parse('2026-12-20T00:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString();

describe('retention window (#1432)', () => {
	afterEach(() => clearRetentionCache());

	it('nothing stored, or a broken / out-of-range document: 30 days', async () => {
		assert.equal((await loadRetention(new MemoryBucket() as never, NOW)).softDeleteDays, 30);
		assert.equal(softDeleteDays(), 30);
		for (const doc of [{ softDeleteDays: 3, errorDays: 30 }, { softDeleteDays: 'x' }, null]) {
			clearRetentionCache();
			await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc }) as never, NOW);
			assert.equal(softDeleteDays(), 30);
		}
		clearRetentionCache();
		const failing = { get: async () => { throw new Error('r2 down'); } };
		assert.equal((await loadRetention(failing, NOW)).softDeleteDays, 30);
	});

	it('read at most every 30 s per isolate', async () => {
		const bucket = new MemoryBucket({ [RETENTION_SETTINGS_KEY]: { softDeleteDays: 45, errorDays: 30 } });
		await loadRetention(bucket as never, NOW);
		const calls = bucket.calls;
		await loadRetention(bucket as never, NOW + 29_000);
		assert.equal(bucket.calls, calls);
		await loadRetention(bucket as never, NOW + 31_000);
		assert.equal(bucket.calls, calls + 1);
		assert.equal(softDeleteDays(), 45);
	});

	it('the deletion cleanup follows the window: 31 days old is due at 30, not at 45', async () => {
		const db = new SqliteD1();
		await recordDeletion(db as never, { kind: 'video', id: 'v_old', deletedBy: 'a', deletedAt: daysAgo(31) });
		await recordDeletion(db as never, { kind: 'video', id: 'v_new', deletedBy: 'a', deletedAt: daysAgo(10) });
		assert.deepEqual((await dueDeletions(db as never, NOW)).map((d) => d.id), ['v_old']);
		await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: { softDeleteDays: 45, errorDays: 30 } }) as never, NOW);
		assert.deepEqual(await dueDeletions(db as never, NOW), []);
		const kept = (await dueDeletions(db as never, NOW, 10, 7)).map((d) => d.id).sort();
		assert.deepEqual(kept, ['v_new', 'v_old']);
	});
});
