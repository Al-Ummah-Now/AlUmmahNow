/**
 * An admin job that fails for good (production 2026-11-30: 171 "Queue message dead-lettered (AdminJob)").
 * Its last delivery is recorded failed and flagged once on the Errors page with a Retry; it is not also
 * sent to the DLQ, whose Replay cannot run an admin job. The flag is posted under the queue invocation's
 * ctx (the error trail), so it is not cancelled when the invocation ends.
 */
import { deliverScheduledJobs } from './helpers';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { runWithErrorTrail } from '@al-ummah/shared-types/error-trail';
import { SUPER_ADMIN_ACTION_JOB_KINDS } from '@al-ummah/shared-types';
import { ADMIN_JOB_MAX_ATTEMPTS, adminJobFailedKey, createJob, ERRORS_RETRY_SUPER_ADMIN_KINDS, flagAdminJobFailed, getJob } from '../src/lib/admin/jobs';
import { SqliteD1 } from './search-sqlite-d1';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

type Posted = { events?: Array<{ kind: string; message?: string; action?: Record<string, unknown> }> };

function setup() {
	const sql = new SqliteD1();
	const sent: unknown[] = [];
	const env = {
		SEARCH_DB: sql,
		ADMIN_JOBS_QUEUE: { async send(message: unknown) { sent.push(message); } },
		ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
		INTERNAL_API_KEY: 'secret',
		ENVIRONMENT: 'qa',
	};
	const posts: Posted[] = [];
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
		if (String(url) === env.ERRORS_INGEST_URL) posts.push(JSON.parse(String(init?.body)));
		return new Response(null, { status: 202 });
	}) as typeof fetch;
	return { sql, sent, env, posts };
}

/** Runs every delivery of one job the way the queue consumer does, under a trail with the invocation's ctx. */
async function runAllAttempts(env: object, body: unknown, handler: () => Promise<never>, onFailed: (job: never, error: string) => Promise<void>) {
	const outcomes: Array<'ack' | 'retry'> = [];
	const pending: Promise<unknown>[] = [];
	for (let attempts = 1; attempts <= ADMIN_JOB_MAX_ATTEMPTS; attempts++) {
		let outcome: 'ack' | 'retry' | null = null;
		const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
		await runWithErrorTrail({ ctx }, () =>
			deliverScheduledJobs(
				{ messages: [{ body, attempts, ack: () => { outcome = 'ack'; }, retry: () => { outcome = 'retry'; } }] },
				env as never,
				{ 'video.purge': handler },
				onFailed,
			),
		);
		outcomes.push(outcome!);
	}
	await Promise.all(pending);
	return { outcomes, pending };
}

test('a job that fails for good is acked on its last delivery (not dead-lettered) and flagged with a Retry', async () => {
	const { sql, sent, env, posts } = setup();
	const job = await createJob(env as never, { kind: 'video.purge', targetKind: 'video', targetId: 'v1', actorId: 'usr_admin' });
	const { outcomes, pending } = await runAllAttempts(env, sent[0], async () => { throw new Error('Bunny Stream delete failed (500)'); }, async (failed, error) => {
		flagAdminJobFailed(env, failed, error);
	});

	assert.deepEqual(outcomes, ['retry', 'retry', 'retry', 'retry', 'retry', 'ack'], 'retried with backoff, then acked: the DLQ never gets it');
	assert.equal((await getJob(env as never, job.id))?.status, 'failed');
	// The flag rode on the invocation's ctx (the trail), so it is not cancelled when the invocation ends
	assert.ok(pending.length >= 1, 'the Errors page post was handed to ctx.waitUntil');
	const items = posts.flatMap((p) => p.events ?? []).filter((e) => e.kind === 'action');
	assert.equal(items.length, 1);
	assert.match(items[0].message ?? '', /Bunny Stream delete failed/);
	assert.deepEqual(items[0].action, {
		key: adminJobFailedKey(job.id),
		source: 'admin-job',
		title: 'Admin job failed: video.purge',
		itemType: 'admin-job',
		itemId: job.id,
		itemUrl: `/jobs/${job.id}`,
		retry: { kind: 'service', service: 'api-videos', path: '/internal/admin/jobs/retry', body: { jobId: job.id, kind: 'video.purge' } },
		retryLabel: 'Retry job',
	});
	sql.db.close();
});

test('a last failure that cannot be recorded still goes to the DLQ', async () => {
	const { sql, sent, env } = setup();
	await createJob(env as never, { kind: 'video.purge', targetKind: 'video', targetId: 'v1', actorId: 'usr_admin' });
	let attempt = 0;
	const { outcomes } = await runAllAttempts(env, sent[0], async () => {
		attempt++;
		// The last attempt fails and D1 refuses the "failed" write too
		if (attempt === ADMIN_JOB_MAX_ATTEMPTS) {
			const prepare = sql.prepare.bind(sql);
			(sql as unknown as { prepare: unknown }).prepare = (q: string) => {
				if (/^\s*UPDATE admin_jobs SET/i.test(q)) throw new Error('D1 unavailable');
				return prepare(q);
			};
		}
		throw new Error('Bunny Stream delete failed (500)');
	}, async () => undefined);
	assert.equal(outcomes.at(-1), 'retry', 'kept for the DLQ: nothing else recorded the failure');
	sql.db.close();
});

test('kinds with an Errors page item of their own get no second one', () => {
	const { env, posts } = setup();
	for (const kind of ['import.attach', 'card.publish', 'billing.refund', 'support.payout-send', 'media.transcode-retry', 'csam.contain', 'downloads.revoke']) {
		assert.equal(flagAdminJobFailed(env, { id: 'j1', kind: kind as never, targetKind: 'video', targetId: 'v1' }, 'x'), false, kind);
	}
	assert.equal(posts.length, 0);
});

test('a kind only super admins retry is flagged without an Errors page Retry', async () => {
	const { env, posts } = setup();
	const pending: Promise<unknown>[] = [];
	await runWithErrorTrail({ ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) } }, async () => {
		assert.equal(flagAdminJobFailed(env, { id: 'j2', kind: 'profiles.repair-emails', targetKind: 'user', targetId: 'all' }, 'boom'), true);
	});
	await Promise.all(pending);
	const action = posts[0]?.events?.[0]?.action;
	assert.equal(action?.itemUrl, '/jobs/j2');
	assert.equal(action?.retry, undefined);
});

test('every kind only super admins act on, retention.purge-deleted included, has no Errors page Retry', async () => {
	assert.ok(ERRORS_RETRY_SUPER_ADMIN_KINDS.has('retention.purge-deleted'));
	for (const kind of SUPER_ADMIN_ACTION_JOB_KINDS) assert.ok(ERRORS_RETRY_SUPER_ADMIN_KINDS.has(kind), kind);
	const { env, posts } = setup();
	const pending: Promise<unknown>[] = [];
	await runWithErrorTrail({ ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) } }, async () => {
		assert.equal(flagAdminJobFailed(env, { id: 'retention-purge-r1', kind: 'retention.purge-deleted', targetKind: 'site', targetId: 'retention' } as never, 'boom'), true);
	});
	await Promise.all(pending);
	const action = posts[0]?.events?.[0]?.action;
	assert.equal(action?.itemUrl, '/jobs/retention-purge-r1');
	assert.equal(action?.retry, undefined);
});
