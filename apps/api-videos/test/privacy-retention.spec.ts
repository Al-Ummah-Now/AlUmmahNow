/** Story 1.3 AC 5: the daily deletion of expired watch history and archived events (lib/privacy/retention.ts). */
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBucket } from './helpers';
import { flagRetentionBehind } from '../src/lib/privacy/notices';
import {
	archiveKeyDate,
	enforceRetention,
	EVENT_ARCHIVE_RETENTION_DAYS,
	RETENTION_BEHIND_DAYS,
	RETENTION_STATE_KEY,
	SWEEP_SHARES,
	WATCH_HISTORY_RETENTION_DAYS,
} from '../src/lib/privacy/retention';
import { DEFAULT_OPERATION_BUDGET } from '../src/lib/privacy/scan';

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;
const NOW = new Date('2026-11-06T03:17:00.000Z');
const later = (days: number) => new Date(NOW.getTime() + days * DAY);
const before = (days: number, ms = 0) => new Date(NOW.getTime() - days * DAY + ms);

const eventKey = (at: Date, id = 'm') => `${at.toISOString().slice(0, 19).replaceAll(':', '-')}.${id}`;
const copyKey = (prefix: string, at: Date, id = 'm') => `${prefix}/${at.toISOString().slice(0, 10).replaceAll('-', '/')}/${at.getTime()}-${id}.json`;

function buckets(history: Record<string, Date> = {}, archive: string[] = []) {
	const watch_history = new MemoryBucket(Object.fromEntries(Object.keys(history).map((k) => [k, {}])));
	for (const [key, at] of Object.entries(history)) watch_history.uploaded.set(key, at);
	return { watch_history, analytics_rollups: new MemoryBucket(Object.fromEntries(archive.map((k) => [k, {}]))), global_settings: new MemoryBucket() };
}
const keys = (bucket: MemoryBucket) => [...bucket.store.keys()].sort();
const numbered = (count: number, at: Date) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`u:${String(i).padStart(5, '0')}`, at]));
const expiredHistory = before(WATCH_HISTORY_RETENTION_DAYS + 1);

describe('retention enforcement', () => {
	it('reads the time of every archive layout, and of nothing else', () => {
		assert.deepEqual(archiveKeyDate('2025-01-31T10-20-30.abc'), new Date(Date.UTC(2025, 0, 31, 10, 20, 30)));
		const at = new Date('2025-01-31T10:20:30.123Z');
		for (const prefix of ['channel-sections', 'channel-tabs']) assert.deepEqual(archiveKeyDate(copyKey(prefix, at)), at);
		assert.deepEqual(archiveKeyDate(`analytics/tabs/popularity/c1/t1/${at.getTime()}.json`), at);
		for (const key of ['analytics/rollups/video/v1/2025-01.json', '2025-01-31', 'channel-tabs/c1', 'notes.txt']) assert.equal(archiveKeyDate(key), null);
	});

	it('the shares fit in one run', () => {
		assert.ok(Object.values(SWEEP_SHARES).reduce((a, b) => a + b, 0) <= DEFAULT_OPERATION_BUDGET);
	});

	it('watch history: deleted past 548 days, kept at exactly 548', async () => {
		const env = buckets({
			'u:past': before(WATCH_HISTORY_RETENTION_DAYS, -1),
			'u:edge': before(WATCH_HISTORY_RETENTION_DAYS),
			'u:inside': before(WATCH_HISTORY_RETENTION_DAYS, 1),
		});
		const result = await enforceRetention(env, NOW);
		assert.deepEqual(keys(env.watch_history), ['u:edge', 'u:inside']);
		assert.equal(result.complete, true);
		assert.equal(result.sweeps.watchHistory?.deleted, 1);
	});

	it('every archive layout: deleted past 395 days to the second, kept at the edge and later that day', async () => {
		const layouts: Array<(at: Date) => string> = [
			(at) => eventKey(at),
			(at) => copyKey('channel-sections', at),
			(at) => copyKey('channel-tabs', at),
			...['sections/creation/c1', 'sections/views/c1/s1', 'tabs/popularity/c1/t1', 'tabs/sessions/c1/t1', 'tabs/user-behavior/u1'].map((p) => (at: Date) => `analytics/${p}/${at.getTime()}.json`),
		];
		const at = (ms: number) => layouts.map((key) => key(before(EVENT_ARCHIVE_RETENTION_DAYS, ms)));
		const kept = [...at(0), ...at(SECOND), ...at(12 * 60 * 60 * SECOND)];
		const env = buckets({}, [...at(-SECOND), ...at(-40 * DAY), ...kept]);
		await enforceRetention(env, NOW);
		assert.deepEqual(keys(env.analytics_rollups), kept.sort());
	});

	it('keeps rollups and keys of an unknown layout, and a foreign key does not end a sweep', async () => {
		const old = before(EVENT_ARCHIVE_RETENTION_DAYS + 9);
		const foreign = ['2', '0-notes.txt', 'channel-sections/0000', 'analytics/rollups/video/v1/2024-01.json', 'zz'];
		const env = buckets({}, [...foreign, eventKey(old), copyKey('channel-sections', old)]);
		await enforceRetention(env, NOW);
		assert.deepEqual(keys(env.analytics_rollups), foreign.sort());
	});

	it('a bucket larger than one share finishes over several runs, then starts over', async () => {
		// Two pages a run (a page with expired entries costs two operations)
		const env = buckets({ ...numbered(4500, expiredHistory), 'u:zz-kept': before(1) });
		const shares = { watchHistory: 4 };
		const seen: boolean[] = [];
		for (let run = 0; run < 3; run++) seen.push((await enforceRetention(env, later(run), { shares })).sweeps.watchHistory!.complete);
		assert.deepEqual(seen, [false, false, true]);
		assert.deepEqual(keys(env.watch_history), ['u:zz-kept']);
		assert.equal(env.global_settings.read(RETENTION_STATE_KEY).watchHistory.after, undefined);
	});

	it('goes on behind entries that stay, instead of listing them again', async () => {
		const env = buckets({ ...numbered(3000, before(1)), 'u:zz-old': expiredHistory });
		const shares = { watchHistory: 3 };
		await enforceRetention(env, NOW, { shares });
		assert.equal(env.global_settings.read(RETENTION_STATE_KEY).watchHistory.after, 'u:01999');
		assert.ok(env.watch_history.store.has('u:zz-old'));
		const second = await enforceRetention(env, later(1), { shares });
		assert.equal(second.sweeps.watchHistory?.complete, true);
		assert.equal(env.watch_history.store.has('u:zz-old'), false);
	});

	it('entries added and deleted between runs, the saved one too: the pass goes on, the next one finds what was added behind it', async () => {
		const env = buckets({ ...numbered(3000, before(1)), 'u:zz-old': expiredHistory });
		const shares = { watchHistory: 3 };
		await enforceRetention(env, NOW, { shares });
		await env.watch_history.delete(['u:01999', 'u:02000']);
		for (const key of ['u:00000a', 'u:02500a']) {
			await env.watch_history.put(key, '{}');
			env.watch_history.uploaded.set(key, expiredHistory);
		}
		await enforceRetention(env, later(1), { shares: { watchHistory: 5 } });
		assert.equal(env.watch_history.store.has('u:02500a'), false);
		assert.equal(env.watch_history.store.has('u:zz-old'), false);
		assert.ok(env.watch_history.store.has('u:00000a'));
		await enforceRetention(env, later(2), { shares: { watchHistory: 5 } });
		assert.equal(env.watch_history.store.has('u:00000a'), false);
		assert.equal(env.watch_history.store.size, 2998);
	});

	it('the archive is swept while the history is unfinished, and when its listing fails', async () => {
		const old = before(EVENT_ARCHIVE_RETENTION_DAYS + 1);
		const unfinished = buckets(numbered(2500, before(1)), [eventKey(old), copyKey('channel-tabs', old)]);
		const result = await enforceRetention(unfinished, NOW, { shares: { watchHistory: 2 } });
		assert.equal(result.sweeps.watchHistory?.complete, false);
		assert.equal(result.complete, false);
		assert.deepEqual(keys(unfinished.analytics_rollups), []);

		const failing = buckets({}, [eventKey(old)]);
		failing.watch_history.list = async () => { throw new Error('R2 is away'); };
		const failed = await enforceRetention(failing, NOW);
		assert.deepEqual(failed.failures.map((f) => f.sweep), ['watchHistory']);
		assert.deepEqual(keys(failing.analytics_rollups), []);
	});

	it('an error keeps the position reached', async () => {
		const env = buckets(numbered(2500, before(1)));
		const list = env.watch_history.list.bind(env.watch_history);
		let calls = 0;
		env.watch_history.list = async (options) => {
			if (++calls === 2) throw new Error('R2 is away');
			return list(options);
		};
		await enforceRetention(env, NOW);
		assert.equal(env.global_settings.read(RETENTION_STATE_KEY).watchHistory.after, 'u:00999');
	});

	it('stops at the time limit and at an empty share without losing its place', async () => {
		const env = buckets(numbered(2500, before(1)));
		await enforceRetention(env, NOW, { shares: { watchHistory: 2 } });
		for (const options of [{ runLimitMs: -1 }, { shares: { watchHistory: 0 } }]) {
			assert.equal((await enforceRetention(env, NOW, options)).sweeps.watchHistory?.complete, false);
			assert.equal(env.global_settings.read(RETENTION_STATE_KEY).watchHistory.after, 'u:00999');
		}
	});

	it('unreadable saved positions start every sweep over', async () => {
		for (const raw of ['{', 'null', '{"watchHistory":{"after":7,"okAt":"x"}}']) {
			const env = buckets({ 'u:old': expiredHistory });
			env.global_settings.store.set(RETENTION_STATE_KEY, raw);
			const result = await enforceRetention(env, NOW);
			assert.equal(result.complete, true);
			assert.deepEqual(keys(env.watch_history), []);
		}
	});

	it('works without the archive bucket, with two storage calls for the positions', async () => {
		const { watch_history, global_settings } = buckets({ 'u:old': expiredHistory });
		const result = await enforceRetention({ watch_history, global_settings }, NOW);
		assert.deepEqual(result.sweeps, { watchHistory: { deleted: 1, complete: true, operations: 2 } });
		assert.equal(global_settings.calls, 2);
	});

	it('is behind once no pass has finished for more than seven days, until one does', async () => {
		const env = buckets(numbered(1500, before(1)));
		const stuck = { shares: { watchHistory: 0 } };
		const behindOn = async (day: number, options = {}) => (await enforceRetention(env, later(day), options)).behind;
		assert.deepEqual(await behindOn(0, stuck), []);
		assert.deepEqual(await behindOn(RETENTION_BEHIND_DAYS, stuck), []);
		assert.deepEqual(await behindOn(RETENTION_BEHIND_DAYS + 1, stuck), [{ sweep: 'watchHistory', since: NOW.toISOString() }]);
		assert.deepEqual(await behindOn(RETENTION_BEHIND_DAYS + 2), []);
	});

	it('tells an admin on the Errors page, and closes the item when nothing is behind', async () => {
		const posts: any[] = [];
		const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
			posts.push(JSON.parse(String(init.body)));
			return new Response('{}');
		});
		const env = { ERRORS_INGEST_URL: 'https://errors.test/internal/errors', INTERNAL_API_KEY: 'test-internal-key-0123456789', ENVIRONMENT: 'test' };
		const work: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => void work.push(p) };
		try {
			flagRetentionBehind(env, ctx, [{ sweep: 'watchHistory', since: NOW.toISOString() }]);
			flagRetentionBehind(env, ctx, []);
			await Promise.all(work);
		} finally {
			fetchMock.mock.restore();
		}
		const event = posts.find((p) => p.events)?.events[0];
		assert.equal(event.action.key, 'retention-behind');
		assert.match(event.message, /watch history \(548 days\), not finished since 2026-11-06/);
		assert.deepEqual(posts.find((p) => p.resolved)?.resolved, [{ key: 'retention-behind' }]);
	});
});
