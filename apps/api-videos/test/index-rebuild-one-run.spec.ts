/**
 * One run per index (#2458 review B2): search migration 0156's unique index on active rebuild jobs, the
 * start functions returning the run that won a race, and the pass leases that keep two steps of one pass
 * (a redelivery, the inline sweep) from walking the same cursor. Real SQLite with the search migrations.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createExclusiveJob, createJob } from '../src/lib/admin/jobs';
import { startAdminListsRebuild, runAdminListsStep } from '../src/lib/admin/adminListIndexes';
import { OWNERSHIP_REBUILD_JOB, startOwnershipRebuild } from '../src/lib/search/ownershipRebuild';
import { SEARCH_RECONCILE_JOB, runSearchReconcileStep, startSearchReconcile } from '../src/lib/search/backfill';
import { ADMIN_LISTS_LEASE_KEY, PASS_LEASE_MS, searchPassLeaseKey, withPassLease } from '../src/lib/search/passLease';
import { createProcessingInternalRouter } from '../src/endpoints/video/processingInternal';
import { JobsQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const MIGRATIONS = join(__dirname, '..', 'migrations', 'search');

function jobEnv(db = new SqliteD1()) {
	return { db, env: { SEARCH_DB: db as never, ADMIN_JOBS_QUEUE: new JobsQueue() } };
}

function active(db: SqliteD1, kind: string) {
	return db.db.prepare("SELECT id, target_kind, target_id FROM admin_jobs WHERE kind = ? AND status IN ('queued','running','retrying') ORDER BY id").all(kind) as Array<{ id: string; target_kind: string; target_id: string }>;
}

describe('search migration 0156: one active run per index', () => {
	it('refuses a second active rebuild of the same index, and allows other indexes, other kinds and a finished one', async () => {
		const { db, env } = jobEnv();
		await createJob(env as never, { kind: OWNERSHIP_REBUILD_JOB, targetKind: 'channel', targetId: 'ownership-index:playlist', actorId: 'usr_a' });
		await assert.rejects(
			createJob(env as never, { kind: OWNERSHIP_REBUILD_JOB, targetKind: 'channel', targetId: 'ownership-index:playlist', actorId: 'usr_b' }),
			/UNIQUE constraint failed/,
		);
		// Another index of the same kind, and a kind the index does not cover, are fine
		await createJob(env as never, { kind: OWNERSHIP_REBUILD_JOB, targetKind: 'channel', targetId: 'ownership-index', actorId: 'usr_a' });
		await createJob(env as never, { kind: 'user.delete-data' as never, targetKind: 'user', targetId: 'usr_x', actorId: 'usr_a' });
		await createJob(env as never, { kind: 'user.delete-data' as never, targetKind: 'user', targetId: 'usr_x', actorId: 'usr_a' });
		// Once the first run ends, a new one may start
		db.db.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE kind = ? AND target_id = 'ownership-index:playlist'").run(OWNERSHIP_REBUILD_JOB);
		await createJob(env as never, { kind: OWNERSHIP_REBUILD_JOB, targetKind: 'channel', targetId: 'ownership-index:playlist', actorId: 'usr_b' });
		assert.equal(active(db, OWNERSHIP_REBUILD_JOB).length, 2);
	});

	it('marks the older of two active runs on one index failed (with why) before indexing, and keeps the newest', () => {
		const db = new DatabaseSync(':memory:');
		const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
		const at = files.findIndex((f) => f.startsWith('0156_'));
		assert.ok(at > 0, 'migration 0156 exists');
		for (const file of files.slice(0, at)) db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
		const insert = db.prepare("INSERT INTO admin_jobs (id, kind, target_kind, target_id, status, actor_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'usr_a', ?, ?)");
		insert.run('old', 'search.reconcile', 'video', 'search-index:video', 'running', '2026-12-09T10:00:00.000Z', '2026-12-09T10:00:00.000Z');
		insert.run('new', 'search.reconcile', 'video', 'search-index:video', 'queued', '2026-12-09T11:00:00.000Z', '2026-12-09T11:00:00.000Z');
		insert.run('other', 'search.reconcile', 'video', 'search-index:channel', 'running', '2026-12-09T09:00:00.000Z', '2026-12-09T09:00:00.000Z');
		insert.run('done', 'search.reconcile', 'video', 'search-index:video', 'succeeded', '2026-12-09T12:00:00.000Z', '2026-12-09T12:00:00.000Z');
		insert.run('erase-1', 'user.delete-data', 'user', 'usr_x', 'queued', '2026-12-09T10:00:00.000Z', '2026-12-09T10:00:00.000Z');
		insert.run('erase-2', 'user.delete-data', 'user', 'usr_x', 'queued', '2026-12-09T11:00:00.000Z', '2026-12-09T11:00:00.000Z');
		for (const file of files.slice(at)) db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
		const rows = Object.fromEntries((db.prepare('SELECT id, status, last_error, finished_at FROM admin_jobs').all() as Array<{ id: string; status: string; last_error: string | null; finished_at: string | null }>).map((r) => [r.id, r]));
		assert.equal(rows.old.status, 'failed');
		assert.match(rows.old.last_error!, /^Superseded: .*search migration 0156/);
		assert.match(rows.old.finished_at!, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, 'an ISO time like the rest of the table');
		assert.equal(rows.new.status, 'queued');
		assert.equal(rows.other.status, 'running');
		assert.equal(rows.done.status, 'succeeded');
		assert.deepEqual([rows['erase-1'].status, rows['erase-2'].status], ['queued', 'queued'], 'kinds outside the index are left alone');
	});
});

describe('starting a rebuild that lost a race', () => {
	it('createExclusiveJob returns the run that got in first, not an error and not a second job', async () => {
		const { db, env } = jobEnv();
		const input = { kind: SEARCH_RECONCILE_JOB, targetKind: 'video' as const, targetId: 'search-index:post', params: { entity: 'post' }, actorId: 'usr_b' };
		const winner = await createJob(env as never, input);
		db.db.prepare("UPDATE admin_jobs SET status = 'failed', created_at = '2000-01-01' WHERE id = ?").run(winner.id);
		for (let i = 0; i < 6; i++) {
			const newer = await createJob(env as never, input);
			db.db.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE id = ?").run(newer.id);
		}
		// SQLite has read the empty active set. Retry the oldest job before the waiting creator inserts.
		const starting = createExclusiveJob(env as never, input);
		db.db.prepare("UPDATE admin_jobs SET status = 'retrying' WHERE id = ?").run(winner.id);
		const { job, existing } = await starting;
		assert.equal(existing, true);
		assert.equal(job.id, winner.id);
		assert.equal(active(db, SEARCH_RECONCILE_JOB).length, 1);
		const response = await createProcessingInternalRouter().request('/index-rebuilds', {}, env as never);
		assert.equal(response.status, 200);
		const { result } = await response.json() as { result: { items: { kind: string; job: typeof job | null }[] } };
		const shown = result.items.find((item) => item.kind === 'search:post')?.job;
		assert.equal(shown?.id, winner.id);
		assert.equal(shown?.status, 'retrying');
	});

	it('each start function returns the active run the second time, with real targets', async () => {
		const { db, env } = jobEnv();
		const lists = await startAdminListsRebuild(env as never, 'usr_a');
		assert.deepEqual([lists.existing, lists.job.targetKind, lists.job.targetId], [false, 'user', 'admin-list-indexes']);
		assert.equal((await startAdminListsRebuild(env as never, 'usr_b')).job.id, lists.job.id);
		const own = await startOwnershipRebuild(env as never, 'stream', 'usr_a');
		assert.deepEqual([own.existing, own.job.targetKind, own.job.targetId], [false, 'video', 'ownership-index:stream']);
		const again = await startOwnershipRebuild(env as never, 'stream', 'usr_b');
		assert.deepEqual([again.existing, again.job.id], [true, own.job.id]);
		const search = await startSearchReconcile(env as never, 'channel', 'usr_a');
		assert.deepEqual([search.existing, search.job.targetId], [false, 'search-index:channel']);
		assert.equal((await startSearchReconcile(env as never, 'channel', 'usr_b')).existing, true);
		assert.equal(active(db, SEARCH_RECONCILE_JOB).length, 1);
	});
});

describe('pass leases', () => {
	const NOW = Date.UTC(2026, 11, 10, 12);

	it('one holder at a time; a stale lease is taken over; a holder releases only its own lease', async () => {
		const db = new SqliteD1();
		const key = searchPassLeaseKey('video');
		let inner: string | null = 'not run';
		const outer = await withPassLease(db as never, key, async () => {
			inner = await withPassLease(db as never, key, async () => 'second', NOW + 1000);
			return 'first';
		}, NOW);
		assert.equal(outer, 'first');
		assert.equal(inner, null, 'the second holder waits its turn');
		assert.equal(db.db.prepare('SELECT 1 FROM search_meta WHERE key = ?').get(key), undefined, 'released when done');

		// A holder that crashed: its lease goes stale and the next one takes it
		db.db.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'lease', ?)").run(key, NOW);
		assert.equal(await withPassLease(db as never, key, async () => 'late', NOW + PASS_LEASE_MS - 1), null);
		let overran = false;
		assert.equal(await withPassLease(db as never, key, async () => {
			// The crashed holder wakes and finishes: it must not delete this holder's lease
			await db.prepare('DELETE FROM search_meta WHERE key = ? AND updated_at = ?').bind(key, NOW).run();
			overran = (db.db.prepare('SELECT updated_at FROM search_meta WHERE key = ?').get(key) as { updated_at: number } | undefined)?.updated_at === NOW + PASS_LEASE_MS + 1;
			return 'taken';
		}, NOW + PASS_LEASE_MS + 1), 'taken');
		assert.ok(overran, 'the old holder\'s release leaves the new lease');
		// Other entities have their own lease
		assert.equal(await withPassLease(db as never, searchPassLeaseKey('post'), async () => 'post', NOW), 'post');
	});

	it('a step whose lease is held throws, so the queue retries it later; nothing of the pass moves', async () => {
		const { db, env } = jobEnv();
		const lists = await startAdminListsRebuild(env as never, 'usr_a');
		const now = Date.now();
		db.db.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'lease', ?)").run(ADMIN_LISTS_LEASE_KEY, now);
		await assert.rejects(runAdminListsStep(env as never, lists.job), /running/i);
		const search = await startSearchReconcile(env as never, 'post', 'usr_a');
		db.db.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'lease', ?)").run(searchPassLeaseKey('post'), now);
		await assert.rejects(runSearchReconcileStep(env as never, search.job), /Another post search pass is running/);
	});
});
