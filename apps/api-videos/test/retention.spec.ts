/**
 * Retention (#1432, videos admin → Platform settings → Retention): the restore window that admin
 * deletions, scholar sites and a creator's deleted videos use comes from ops/retention.json in
 * global_settings; nothing stored (or a broken document) keeps the 30-day default. Shortening never takes
 * a promise back: each item keeps the window it was deleted under; lengthening applies to everything at once.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	clearRetentionCache,
	dueRanges,
	isSoftDeleteDue,
	loadRetention,
	newDeletionDays,
	nextRetentionWindow,
	parseRetentionWindow,
	purgeAfterOf,
	RETENTION_SETTINGS_KEY,
	retentionView,
	saveRetention,
	softDeleteDaysFor,
	type RetentionDoc,
} from '@al-ummah/shared-types';
import { dueDeletions, recordDeletion } from '../src/lib/admin/deletions';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T00:00:00Z');
const daysAgo = (d: number, from = NOW) => new Date(from - d * DAY).toISOString();
const plain = (days: number) => ({ days, promises: [] as { before: string; days: number }[] });
const at = (t: number) => new Date(t).toISOString();
const doc = (softDelete: RetentionDoc['softDelete'], errors = plain(30)): RetentionDoc => ({ softDelete, errors, updatedAt: null, updatedBy: null });

describe('retention window (#1432)', () => {
	afterEach(() => clearRetentionCache());

	it('nothing stored, or a broken / out-of-range document: 30 days', async () => {
		assert.equal((await loadRetention(new MemoryBucket() as never, NOW)).softDeleteDays, 30);
		assert.equal(newDeletionDays(), 30);
		for (const stored of [{ softDeleteDays: 3, errorDays: 30 }, { softDeleteDays: 'x' }, { softDelete: { days: 200 }, errors: plain(30) }, null]) {
			clearRetentionCache();
			await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: stored }) as never, NOW);
			assert.equal(newDeletionDays(), 30);
		}
		clearRetentionCache();
		const failing = { get: async () => { throw new Error('r2 down'); } };
		assert.equal((await loadRetention(failing, NOW)).softDeleteDays, 30);
	});

	it('reads the first flat shape too', async () => {
		await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: { softDeleteDays: 45, errorDays: 14 } }) as never, NOW);
		assert.equal(newDeletionDays(), 45);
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
		assert.equal(newDeletionDays(), 45);
		// R2 fails: the last value read stays, and the next call reads again
		let reads = 0;
		const flaky = { get: async () => { reads++; throw new Error('r2 down'); } };
		assert.equal((await loadRetention(flaky, NOW + 120_000)).softDeleteDays, 45);
		await loadRetention(flaky, NOW + 121_000);
		assert.equal(reads, 2, 'a failed read is never cached');
		// No bucket here: the defaults are not cached over the last value read
		assert.equal((await loadRetention(undefined, NOW + 200_000)).softDeleteDays, 45);
		assert.equal(newDeletionDays(), 45);
	});

	it('a read that started before a save never caches over what the save wrote', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const slow = {
			get: async () => {
				await gate;
				return { json: async () => doc(plain(45)) };
			},
			put: async () => undefined,
		};
		const reading = loadRetention(slow as never, NOW, true);
		await saveRetention(slow as never, { softDeleteDays: 14, errorDays: 30 }, 'owner', doc(plain(45)), NOW);
		release();
		await reading;
		assert.equal(newDeletionDays(), 14, 'the save stays current');
	});

	it('shortening keeps a promise per item; lengthening applies at once; the same days change nothing', () => {
		const shortened = nextRetentionWindow(plain(60), 7, NOW);
		assert.deepEqual(shortened, { days: 7, promises: [{ before: at(NOW), days: 60 }] });
		assert.deepEqual(nextRetentionWindow(shortened, 90, NOW + DAY), plain(90), 'lengthening past every promise drops them');
		assert.deepEqual(nextRetentionWindow(shortened, 7, NOW + DAY), shortened, 'the same days: unchanged');
		// A promise whose items have all run out is dropped
		assert.deepEqual(nextRetentionWindow(shortened, 7, NOW + 61 * DAY), plain(7));
		// The earlier draft's shape reads as one promise
		assert.deepEqual(parseRetentionWindow({ days: 7, previousDays: 60, changedAt: at(NOW) }), shortened);
	});

	it('the Errors window after two shortenings ends when its own promise ends, not a later one (90→60, then →14)', () => {
		const D0 = NOW;
		const first = nextRetentionWindow(plain(90), 60, D0);
		const second = nextRetentionWindow(first, 14, D0 + 50 * DAY);
		assert.deepEqual(second.promises, [{ before: at(D0), days: 90 }, { before: at(D0 + 50 * DAY), days: 60 }]);
		// At D60 the 90-day promise holds until D90 (the 60-day one runs to D110, but it is not the window in force)
		const atD60 = retentionView(doc(plain(30), second), D0 + 60 * DAY);
		assert.equal(atD60.effectiveErrorDays, 90);
		assert.deepEqual(atD60.errorOldWindow, { days: 90, until: at(D0 + 90 * DAY) });
		// After D90 the 60-day promise is the one in force, until D110
		const atD95 = retentionView(doc(plain(30), second), D0 + 95 * DAY);
		assert.deepEqual(atD95.errorOldWindow, { days: 60, until: at(D0 + 110 * DAY) });
		assert.equal(retentionView(doc(plain(30), second), D0 + 111 * DAY).errorOldWindow, null);
	});

	it('two promises made at the same moment are one, the longer (60→30→14 in one millisecond keeps 60)', () => {
		const w = parseRetentionWindow({ days: 7, promises: [{ before: at(NOW), days: 60 }, { before: at(NOW), days: 30 }] });
		assert.deepEqual(w?.promises, [{ before: at(NOW), days: 60 }]);
		const twice = nextRetentionWindow(nextRetentionWindow(plain(60), 30, NOW), 14, NOW);
		assert.deepEqual(twice, { days: 14, promises: [{ before: at(NOW), days: 60 }] });
	});

	it('an item deleted before the change keeps the old window; one deleted after it gets the new one, also across the old end', async () => {
		const db = new SqliteD1();
		// Deleted under the 60-day window, 50 days before the change: promised 10 more days
		await recordDeletion(db as never, { kind: 'video', id: 'v_before', deletedBy: 'a', deletedAt: daysAgo(50) });
		const bucket = new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc(plain(60)) });
		await loadRetention(bucket as never, NOW, true);
		await saveRetention(bucket as never, { softDeleteDays: 7, errorDays: 30 }, 'owner', doc(plain(60)), NOW);
		// Deleted 50 days after the change, under the 7-day window: due at day 57, before the old window's end (day 60)
		await recordDeletion(db as never, { kind: 'video', id: 'v_after', deletedBy: 'a', deletedAt: at(NOW + 50 * DAY) });

		assert.equal(softDeleteDaysFor(daysAgo(50)), 60);
		assert.equal(softDeleteDaysFor(at(NOW + 50 * DAY)), 7);
		assert.equal(newDeletionDays(), 7, 'a deletion now is promised the configured window');
		assert.equal(purgeAfterOf(daysAgo(50)), at(NOW + 10 * DAY));
		assert.equal(purgeAfterOf(at(NOW + 50 * DAY)), at(NOW + 57 * DAY));

		assert.deepEqual(await dueDeletions(db as never, NOW + 9 * DAY), [], 'v_before is 59 days old: inside its 60');
		assert.deepEqual((await dueDeletions(db as never, NOW + 10 * DAY)).map((d) => d.id), ['v_before'], 'due at its deadline');
		assert.deepEqual((await dueDeletions(db as never, NOW + 56 * DAY)).map((d) => d.id), ['v_before']);
		assert.deepEqual((await dueDeletions(db as never, NOW + 57 * DAY)).map((d) => d.id).sort(), ['v_after', 'v_before']);
		assert.equal(isSoftDeleteDue(at(NOW + 50 * DAY), NOW + 57 * DAY - 1), false);
		assert.equal(isSoftDeleteDue(at(NOW + 50 * DAY), NOW + 57 * DAY), true);
	});

	it('an item deleted during the transition is never purged early when it ends', async () => {
		const db = new SqliteD1();
		const bucket = new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc(plain(60)) });
		await saveRetention(bucket as never, { softDeleteDays: 30, errorDays: 30 }, 'owner', doc(plain(60)), NOW);
		// Deleted 55 days after the change, under the 30-day window: promised day 85 from the start, kept past day 60 (the old window's end)
		await recordDeletion(db as never, { kind: 'video', id: 'v_mid', deletedBy: 'a', deletedAt: at(NOW + 55 * DAY) });
		// At day 60 the promise of the 60-day items has run out; v_mid (5 days old) stays for its 30
		assert.deepEqual(await dueDeletions(db as never, NOW + 60 * DAY), []);
		assert.deepEqual(await dueDeletions(db as never, NOW + 85 * DAY - 1), []);
		assert.deepEqual((await dueDeletions(db as never, NOW + 85 * DAY)).map((d) => d.id), ['v_mid']);
	});

	it('a second change during a transition keeps every earlier promise', async () => {
		const db = new SqliteD1();
		await recordDeletion(db as never, { kind: 'video', id: 'v_60', deletedBy: 'a', deletedAt: daysAgo(1) });
		await recordDeletion(db as never, { kind: 'video', id: 'v_30', deletedBy: 'a', deletedAt: at(NOW + 5 * DAY) });
		await recordDeletion(db as never, { kind: 'video', id: 'v_7', deletedBy: 'a', deletedAt: at(NOW + 12 * DAY) });
		const bucket = new MemoryBucket();
		const first = await saveRetention(bucket as never, { softDeleteDays: 30, errorDays: 30 }, 'owner', doc(plain(60)), NOW);
		const second = await saveRetention(bucket as never, { softDeleteDays: 7, errorDays: 30 }, 'owner', first.doc, NOW + 10 * DAY);
		assert.deepEqual(second.doc.softDelete, { days: 7, promises: [{ before: at(NOW), days: 60 }, { before: at(NOW + 10 * DAY), days: 30 }] });
		assert.deepEqual(second.view.softDeleteKept.map((k) => [k.deletedBefore, k.days, k.until]), [
			[at(NOW), 60, at(NOW + 60 * DAY)],
			[at(NOW + 10 * DAY), 30, at(NOW + 40 * DAY)],
		]);
		// Two promises: a purge reads at most three ranges
		assert.ok(dueRanges(second.doc.softDelete, NOW + 30 * DAY).length <= 3);
		assert.deepEqual((await dueDeletions(db as never, NOW + 19 * DAY)).map((d) => d.id), ['v_7'], 'deleted after the second change: 7 days');
		assert.deepEqual((await dueDeletions(db as never, NOW + 34 * DAY)).map((d) => d.id), ['v_7']);
		assert.deepEqual((await dueDeletions(db as never, NOW + 35 * DAY)).map((d) => d.id).sort(), ['v_30', 'v_7'], 'deleted between the changes: 30 days');
		assert.deepEqual((await dueDeletions(db as never, NOW + 59 * DAY)).map((d) => d.id).sort(), ['v_30', 'v_60', 'v_7'], 'deleted before the first: 60 days');
		assert.deepEqual((await dueDeletions(db as never, NOW + 58 * DAY)).map((d) => d.id).sort(), ['v_30', 'v_7']);
	});

	it('shorten then lengthen: the longer window applies to everything at once, earlier longer promises stay', async () => {
		const bucket = new MemoryBucket();
		const shortened = await saveRetention(bucket as never, { softDeleteDays: 7, errorDays: 30 }, 'owner', doc(plain(60)), NOW);
		const lengthened = await saveRetention(bucket as never, { softDeleteDays: 20, errorDays: 30 }, 'owner', shortened.doc, NOW + DAY);
		assert.deepEqual(lengthened.doc.softDelete, { days: 20, promises: [{ before: at(NOW), days: 60 }] });
		assert.equal(softDeleteDaysFor(at(NOW + DAY / 2)), 20, 'deleted under 7 days: the lengthening gives it 20');
		assert.equal(softDeleteDaysFor(daysAgo(3)), 60);
		const longer = await saveRetention(bucket as never, { softDeleteDays: 90, errorDays: 30 }, 'owner', lengthened.doc, NOW + 2 * DAY);
		assert.deepEqual(longer.doc.softDelete, plain(90));
		assert.deepEqual(retentionView(longer.doc, NOW + 2 * DAY).softDeleteKept, []);
	});

	it('the deletion cleanup follows the window: 31 days old is due at 30, not at 45', async () => {
		const db = new SqliteD1();
		await recordDeletion(db as never, { kind: 'video', id: 'v_old', deletedBy: 'a', deletedAt: daysAgo(31) });
		await recordDeletion(db as never, { kind: 'video', id: 'v_new', deletedBy: 'a', deletedAt: daysAgo(10) });
		assert.deepEqual((await dueDeletions(db as never, NOW)).map((d) => d.id), ['v_old']);
		await loadRetention(new MemoryBucket({ [RETENTION_SETTINGS_KEY]: doc(plain(45)) }) as never, NOW);
		assert.deepEqual(await dueDeletions(db as never, NOW), []);
		const kept = (await dueDeletions(db as never, NOW, 10, dueRanges(plain(7), NOW))).map((d) => d.id).sort();
		assert.deepEqual(kept, ['v_new', 'v_old']);
	});
});
