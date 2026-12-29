/**
 * A deletion that meets the mark of another run of its own job (lib/privacy/erase-targets.ts): it waits without using
 * a try, never deletes beside that run, and goes on once the mark is given back, runs out, or is its own.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OTHER_RUN_NOTE, ownershipCompleteKey } from '@al-ummah/shared-types';
import { ADMIN_JOB_HANDLERS } from '../src/lib/admin/service';
import { cancelJob, createJob, getJob, handleAdminJobBatch, retryJob, type JobHandler } from '../src/lib/admin/jobs';
import { STUCK_MS, takePart, unlessUnderCase } from '../src/lib/privacy/erase-targets';
import { JobsQueue, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

type Json = Record<string, any>;
const V = { kind: 'video' as const, id: 'v1' };

/** Bunny Stream: which videos were asked to be deleted; `hang` never answers. */
const bunny = { deletes: [] as string[], hang: false, reached: () => {} };
const realFetch = globalThis.fetch;
beforeEach(() => {
	Object.assign(bunny, { deletes: [], hang: false, reached: () => {} });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		if (url.hostname === 'video.bunnycdn.com' && init?.method === 'DELETE') {
			bunny.deletes.push(url.pathname.split('/').pop()!);
			if (bunny.hang) {
				bunny.reached();
				return new Promise(() => undefined);
			}
			return Response.json({ success: true });
		}
		return new Response('{}', { status: 404 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function setup(kind: 'video.purge' | 'channel.purge' = 'video.purge') {
	// A deleted channel's videos are only hidden; a deleted video says so itself
	const gone = { isDeleted: kind === 'video.purge', channelId: 'ch1', userId: 'owner' };
	const env = {
		SEARCH_DB: new SqliteD1(),
		NOTIFICATIONS_DB: createSqliteD1(),
		videos: new MemoryBucket({ v1: videoFixture({ id: 'v1', ...gone }), v2: videoFixture({ id: 'v2', ...gone }) }),
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'owner', isDeleted: true } }),
		profiles: new MemoryBucket({ owner: { id: 'owner', channels: ['ch1'] } }),
		playlists: new MemoryBucket(),
		community_posts: new MemoryBucket(),
		channel_sections: new MemoryBucket(),
		channel_tabs: new MemoryBucket(),
		subtitles: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		MEDIA_PRIVATE: new MemoryBucket(),
		queue: new MemoryQueue(),
		ADMIN_JOBS_QUEUE: new JobsQueue(),
		'bunny-stream-key': 'test-key',
		bunny_stream_library_id: '7',
		image_storage_key: 'storage-key',
		ZONE: 'zone',
	} as Json;
	env.SEARCH_DB.db.prepare('INSERT OR REPLACE INTO search_meta (key, value, updated_at) VALUES (?, ?, 1)').run(ownershipCompleteKey('playlist'), '1');
	const [type, id] = kind === 'video.purge' ? (['video', 'v1'] as const) : (['channel', 'ch1'] as const);
	const job = await createJob(env as never, { kind, targetKind: type, targetId: id, actorId: 'system', params: { userId: 'owner', channelId: 'ch1' } });
	const row = async () => (await getJob(env as never, job.id))!;
	const marks = () => env.SEARCH_DB.db.prepare('SELECT target_id AS id, claimed_at AS at FROM media_erase_targets WHERE claim_token IS NOT NULL').all() as Json[];
	const age = (ms: number) => env.SEARCH_DB.db.prepare('UPDATE media_erase_targets SET claimed_at = ? WHERE claim_token IS NOT NULL').run(new Date(Date.now() - ms).toISOString());
	/** The short lease on the video, which a cut-off run leaves too, runs out long before the mark. */
	const leaseOver = () => env.SEARCH_DB.db.exec('DELETE FROM duplicate_video_leases');
	return { env, job, row, marks, age, leaseOver };
}

/** One delivery, past every wait. 'killed': it hangs at Bunny, and the test goes on without it. */
async function deliver(env: Json, sent: { body: unknown }, attempts = 1, handlers: Json = ADMIN_JOB_HANDLERS): Promise<'ack' | 'retry' | 'killed'> {
	let outcome: 'ack' | 'retry' | 'killed' = 'killed';
	const killed = new Promise<void>((resolve) => { bunny.reached = resolve; });
	const batch = handleAdminJobBatch({ messages: [{ body: sent.body, attempts, ack: () => { outcome = 'ack'; }, retry: () => { outcome = 'retry'; } }] }, env as never, handlers, undefined, () => Date.now() + 2 * STUCK_MS);
	await Promise.race([batch, killed]);
	return outcome;
}
const next = (env: Json) => env.ADMIN_JOBS_QUEUE.sent.shift() as { body: unknown; delaySeconds?: number };

describe('a deletion that meets a mark of its own job', () => {
	it('two runs at once: the second waits without using a try, says until when, and the video is deleted once', async () => {
		const { env, job, row, marks, leaseOver } = await setup();
		// The first run is at work; an admin cancels the job and starts it again
		const first = next(env);
		let answer!: () => void;
		const held = new Promise<void>((resolve) => { answer = resolve; });
		let began!: () => void;
		const deleting = new Promise<void>((resolve) => { began = resolve; });
		let deletes = 0;
		const handler: JobHandler = async (e: any, j) => {
			await unlessUnderCase(e.SEARCH_DB, j, [V], async () => {
				deletes++;
				began();
				await held;
			});
			return { done: true };
		};
		const running = deliver(env, first, 1, { 'video.purge': handler });
		await deleting;
		await cancelJob(env as never, job.id);
		await retryJob(env as never, job.id, { allowCancelled: true });
		leaseOver();
		const until = new Date(Date.parse(marks()[0].at) + STUCK_MS).toISOString();
		let sent = next(env);
		for (let look = 0; look < 8; look++) {
			assert.equal(await deliver(env, sent, 1, { 'video.purge': handler }), 'ack');
			const now = await row();
			assert.deepEqual([now.status, now.attempts, now.lastError], ['running', 1, `${OTHER_RUN_NOTE}${until}`]);
			assert.ok(Date.parse(now.nextRunAt!) > Date.now() && Date.parse(now.nextRunAt!) <= Date.parse(until) + 2000);
			sent = next(env);
			assert.equal(sent.delaySeconds, 600, 'it looks again well before the mark runs out');
			assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 0, 'one chain of deliveries');
		}
		assert.equal(deletes, 1, 'nothing beside the first run');
		// The first run ends and gives its mark back: the next look goes on at once
		answer();
		await running;
		assert.equal(marks().length, 0);
		assert.equal(await deliver(env, sent, 1, { 'video.purge': async (e: any, j: any) => (await unlessUnderCase(e.SEARCH_DB, j, [V], async () => undefined), { done: true }) }), 'ack');
		assert.deepEqual([(await row()).status, (await row()).lastError, deletes], ['succeeded', null, 1]);
	});

	it('an interrupted run: the next try of the same message knows its own mark and goes on at once', async () => {
		const { env, row, marks, leaseOver } = await setup();
		const sent = next(env);
		bunny.hang = true;
		assert.equal(await deliver(env, sent), 'killed');
		assert.equal(marks().length, 1);
		bunny.hang = false;
		// The lease of the video is still there: put off for seconds, and the delivery after that is still the same work
		assert.equal(await deliver(env, sent, 2), 'ack', String((await row()).lastError));
		assert.deepEqual([(await row()).lastError, bunny.deletes.length], [null, 1]);
		leaseOver();
		const later = next(env);
		assert.equal(later.delaySeconds, 3);
		assert.equal(await deliver(env, later), 'ack');
		assert.deepEqual([(await row()).status, marks().length, env.videos.store.has('v1')], ['succeeded', 0, false]);
		// That the first try may have deleted some of it stays written down
		assert.ok(env.SEARCH_DB.db.prepare("SELECT stopped_at AS at FROM media_erase_targets WHERE target_id = 'v1'").get().at);
		// The first message once more changes nothing
		const before = bunny.deletes.length;
		assert.equal(await deliver(env, sent, 3), 'ack');
		assert.equal(bunny.deletes.length, before);
	});

	it('an abandoned mark: a new start of the job waits for it, and takes over once it ran out', async () => {
		const { env, job, row, marks, age, leaseOver } = await setup();
		bunny.hang = true;
		await deliver(env, next(env));
		bunny.hang = false;
		leaseOver();
		await cancelJob(env as never, job.id);
		await retryJob(env as never, job.id, { allowCancelled: true });
		assert.equal(await deliver(env, next(env)), 'ack');
		assert.ok((await row()).lastError?.startsWith(OTHER_RUN_NOTE));
		assert.equal(bunny.deletes.length, 1);
		// Two minutes are left: it looks again just after them
		age(STUCK_MS - 120_000);
		assert.equal(await deliver(env, next(env)), 'ack');
		const last = next(env);
		assert.ok(last.delaySeconds! > 115 && last.delaySeconds! <= 122, String(last.delaySeconds));
		assert.equal(bunny.deletes.length, 1);
		age(STUCK_MS + 1000);
		assert.equal(await deliver(env, last), 'ack');
		assert.deepEqual([(await row()).status, (await row()).lastError, marks().length, env.videos.store.has('v1')], ['succeeded', null, 0, false]);
		const events = env.SEARCH_DB.db.prepare('SELECT event FROM admin_job_log WHERE job_id = ? ORDER BY id').all(job.id).map((r: Json) => r.event);
		assert.equal(events.filter((e: string) => e === 'waiting').length, 2);
		assert.ok(!events.includes('failed_attempt') && !events.includes('failed'), events.join());
	});

	it('a run that stops with an error gives its mark back, also when the database is briefly away', async () => {
		const { env, marks } = await setup();
		const prepare = env.SEARCH_DB.prepare.bind(env.SEARCH_DB);
		let away = 1;
		env.SEARCH_DB.prepare = (sql: string) => {
			if (sql.includes('SET claimed_at = NULL') && away-- > 0) throw new Error('D1_ERROR: Network connection lost.');
			return prepare(sql);
		};
		await assert.rejects(unlessUnderCase(env.SEARCH_DB as never, { id: 'j', claim: 'step-a' }, [V], async () => Promise.reject(new Error('stopped'))), /stopped/);
		assert.deepEqual([marks().length, away], [0, -1]);
	});

	it('a deleted channel: the videos nobody is at are deleted, then the job waits for the other one', async () => {
		const { env, job, row, age } = await setup('channel.purge');
		await takePart(env.SEARCH_DB as never, job.id, 'step-other/1', [V]);
		assert.equal(await deliver(env, next(env)), 'ack');
		assert.ok((await row()).lastError?.startsWith(OTHER_RUN_NOTE), String((await row()).lastError));
		assert.deepEqual(['v1', 'v2'].map((id) => env.videos.store.has(id)), [true, false]);
		age(STUCK_MS + 1000);
		for (let i = 0; i < 5 && env.ADMIN_JOBS_QUEUE.sent.length; i++) await deliver(env, next(env));
		assert.deepEqual([(await row()).status, env.videos.store.has('v1'), env.channels.store.has('ch1')], ['succeeded', false, false]);
	});
});
