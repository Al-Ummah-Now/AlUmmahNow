/**
 * A transient D1 failure while the consumer claims a job (production 2026-12-01: "D1_ERROR: internal error" thrown by
 * setStatus straight out of handleAdminJobBatch, reported as unhandled on /al-ummah-now-admin-jobs). The claim is
 * retried in place when that is safe; otherwise the delivery is retried by the queue, never thrown out of the batch.
 * Only the last attempt fails the job, and that flags the admin with Retry.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_JOB_MAX_ATTEMPTS, backoffSeconds, createJob, getJob, handleAdminJobBatch, type JobMessage } from '../src/lib/admin/jobs';
import { SqliteD1 } from './search-sqlite-d1';

const D1_INTERNAL = 'D1_ERROR: internal error; reference = 5asrbjgl01ntv3n61kdsj4oj';

/** Makes the claim (the UPDATE that sets status 'running') throw D1's internal error, `times` times (Infinity: always). */
function failClaims(sql: SqliteD1, times: number, afterCommit = false) {
	const state = { failed: 0 };
	const prepare = sql.prepare.bind(sql);
	(sql as unknown as { prepare: unknown }).prepare = (q: string) => {
		const stmt = prepare(q);
		if (!/^\s*UPDATE admin_jobs SET status = \?/i.test(q)) return stmt;
		const bind = stmt.bind.bind(stmt);
		return Object.assign(Object.create(Object.getPrototypeOf(stmt)), stmt, {
			bind: (...values: unknown[]) => {
				const bound = bind(...values);
				if (values[0] !== 'running') return bound;
				const run = bound.run.bind(bound);
				bound.run = async () => {
					if (state.failed < times) {
						state.failed++;
						if (afterCommit) await run();
						throw new Error(D1_INTERNAL);
					}
					return run();
				};
				return bound;
			},
		});
	};
	return state;
}

async function setup() {
	const sql = new SqliteD1();
	const sent: Array<{ body: unknown }> = [];
	const env = { SEARCH_DB: sql, ADMIN_JOBS_QUEUE: { async send(body: unknown) { sent.push({ body }); } } };
	const job = await createJob(env as never, { kind: 'video.purge', targetKind: 'video', targetId: 'v1', actorId: 'usr_admin' });
	return { sql, env, job, body: sent[0].body, sent };
}

function delivery(body: unknown, attempts = 1) {
	const out: { outcome: 'ack' | 'retry' | null; delaySeconds?: number } = { outcome: null };
	const msg: JobMessage = { body, attempts, ack: () => { out.outcome = 'ack'; }, retry: (o) => { out.outcome = 'retry'; out.delaySeconds = o?.delaySeconds; } };
	return { msg, out };
}

test('a claim that hits a transient D1 error is retried in place and the job runs', async () => {
	const { sql, env, job, body } = await setup();
	const failures = failClaims(sql, 1);
	let runs = 0;
	const { msg, out } = delivery(body);
	await handleAdminJobBatch({ messages: [msg] }, env as never, { 'video.purge': async () => (runs++, { done: true }) });
	assert.equal(failures.failed, 1, 'the first claim failed');
	assert.equal(runs, 1);
	assert.equal(out.outcome, 'ack');
	assert.equal((await getJob(env as never, job.id))?.status, 'succeeded');
	sql.db.close();
});

test('a committed claim with a lost response is resumed by its queue redelivery', async () => {
	const { sql, env, body } = await setup();
	failClaims(sql, 1, true);
	let runs = 0;
	const handlers = { 'video.purge': async () => { runs++; return { done: true as const }; } };
	const first = delivery(body);
	await handleAdminJobBatch({ messages: [first.msg] }, env as never, handlers);
	assert.equal(first.out.outcome, 'retry');
	const second = delivery(body, 2);
	await handleAdminJobBatch({ messages: [second.msg] }, env as never, handlers);
	assert.equal(second.out.outcome, 'ack');
	assert.equal(runs, 1);
	sql.db.close();
});

test('a claim D1 keeps refusing is retried by the queue, not thrown out of the batch', async () => {
	const { sql, env, job, body } = await setup();
	const other = await createJob(env as never, { kind: 'video.purge', targetKind: 'video', targetId: 'v2', actorId: 'usr_admin' });
	failClaims(sql, 3); // every in-place try of the first message
	const first = delivery(body, 2);
	const second = delivery({ id: 'm2', type: 240, payload: { jobId: other.id }, timestamp: Date.now() });
	let failed = 0;
	const ran: string[] = [];
	await handleAdminJobBatch(
		{ messages: [first.msg, second.msg] },
		env as never,
		{ 'video.purge': async (_e, j) => (ran.push(j.targetId), { done: true }) },
		async () => void failed++,
	);
	assert.deepEqual(first.out, { outcome: 'retry', delaySeconds: backoffSeconds(2) }, 'retried with backoff');
	assert.equal(second.out.outcome, 'ack', 'the rest of the batch still ran');
	assert.deepEqual(ran, ['v2']);
	assert.equal(failed, 0, 'no admin flag before the last attempt');
	const row = await getJob(env as never, job.id);
	assert.equal(row?.status, 'queued', 'left for the redelivery to claim');
	sql.db.close();
});

test('a claim that still fails on the last attempt fails the job and flags the admin once', async () => {
	const { sql, env, job, body } = await setup();
	failClaims(sql, Infinity);
	const flagged: string[] = [];
	const { msg, out } = delivery(body, ADMIN_JOB_MAX_ATTEMPTS);
	await handleAdminJobBatch({ messages: [msg] }, env as never, { 'video.purge': async () => ({ done: true }) }, async (j, error) => void flagged.push(`${j.id}: ${error}`));
	assert.equal(out.outcome, 'ack', 'recorded failed: not also dead-lettered');
	const row = await getJob(env as never, job.id);
	assert.equal(row?.status, 'failed');
	assert.match(row?.lastError ?? '', /Could not start the job: .*D1_ERROR: internal error/);
	assert.equal(flagged.length, 1);
	assert.match(flagged[0], new RegExp(`^${job.id}: Could not start the job`));
	sql.db.close();
});

test('a claim made only while the row is unchanged is not retried in place, but by the queue', async () => {
	const { sql, env, job } = await setup();
	const row = await sql.prepare('SELECT run_id, updated_at FROM admin_jobs WHERE id = ?').bind(job.id).first<{ run_id: string; updated_at: string }>();
	const failures = failClaims(sql, 1);
	const { msg, out } = delivery({ id: 'r1', type: 240, payload: { jobId: job.id, runId: row!.run_id, ifUnmovedSince: row!.updated_at }, timestamp: Date.now() });
	let runs = 0;
	await handleAdminJobBatch({ messages: [msg] }, env as never, { 'video.purge': async () => (runs++, { done: true }) });
	assert.equal(failures.failed, 1, 'tried once');
	assert.equal(runs, 0);
	assert.equal(out.outcome, 'retry');
	// The redelivery (same body) still finds the row unmoved and runs the job
	const again = delivery(msg.body, 2);
	await handleAdminJobBatch({ messages: [again.msg] }, env as never, { 'video.purge': async () => (runs++, { done: true }) });
	assert.equal(runs, 1);
	assert.equal((await getJob(env as never, job.id))?.status, 'succeeded');
	sql.db.close();
});
