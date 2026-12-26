/**
 * The media service reads one video at a time: a second scan of the same video is told "busy" (production 2026-12-26:
 * an import writes a video several times within seconds, and each write queues a scan). Busy is a wait, never a failed
 * attempt; anything else is a failure that says what the service answered.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createJob, getJob, handleAdminJobBatch } from '../src/lib/admin/jobs';
import { MEDIA_BUSY_NOTE, MEDIA_BUSY_WAITS, runDuplicateScanStep } from '../src/lib/duplicates/scan-job';
import { JobsQueue, MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '5f0d7a52-8d5c-4a5f-9d0e-0b7c5f7f0001';
const KIND = 'duplicates.scan' as const;
const busy = () => Response.json({ error: 'busy' }, { status: 409 });
const hashes = () => Response.json({ thumbnailHash: '0123456789abcdef', keyframeHashes: ['0123456789abcdef', null, null] });

async function scan(answers: Array<() => Response>, fallback: () => Response) {
	const db = new SqliteD1();
	await db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('duplicates', 1, 1, 'test', ?)").bind(new Date().toISOString()).run();
	const env = {
		SEARCH_DB: db, ADMIN_JOBS_QUEUE: new JobsQueue(), INTERNAL_API_KEY: 'k',
		videos: new MemoryBucket({ [ID]: videoFixture({ id: ID, channelId: 'ch1', title: 'A title', visibility: 'public', status: 'ready', isReady: true, duration: 90 }) }),
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'u1' } }),
		MEDIA_WORKER: { fetch: async () => (answers.shift() ?? fallback)() },
	};
	const job = await createJob(env as never, { kind: KIND, targetKind: 'duplicates', targetId: ID, actorId: 'duplicates-system', params: { videoId: ID } });
	const seen: Array<{ status: string; reason: string | null | undefined; retried: boolean }> = [];
	for (let n = 0; n < 100 && env.ADMIN_JOBS_QUEUE.sent.length; n++) {
		const { body } = env.ADMIN_JOBS_QUEUE.sent.shift()!;
		for (let attempts = 1, again = true; again; attempts++) {
			again = false;
			await handleAdminJobBatch(
				{ messages: [{ body, attempts, ack: () => undefined, retry: () => { again = true; } }] },
				env as never, { [KIND]: runDuplicateScanStep as never }, async () => undefined, () => Date.now() + 60 * 60 * 1000,
			);
			const now = (await getJob(env as never, job.id))!;
			seen.push({ status: now.status, reason: now.lastError, retried: again });
		}
	}
	const evidence = await db.prepare('SELECT evidence_json FROM duplicate_evidence WHERE video_id = ?').bind(ID).first<{ evidence_json: string }>();
	return { seen, job: (await getJob(env as never, job.id))!, evidence: evidence && JSON.parse(evidence.evidence_json) };
}

describe('duplicate scan while the media service is busy', () => {
	it('waits, uses no attempt, and finishes with the hashes', async () => {
		const run = await scan([busy, () => Response.json({ error: 'capacity_full' }, { status: 503 })], hashes);
		assert.deepEqual(run.seen.slice(0, 2), [1, 2].map(() => ({ status: 'queued', reason: MEDIA_BUSY_NOTE, retried: false })));
		assert.ok(run.seen.every((s) => !s.retried));
		assert.equal(run.job.status, 'succeeded');
		assert.equal(run.job.lastError ?? null, null);
		assert.equal(run.evidence.thumbnailHash, '0123456789abcdef');
	});

	it('does not wait for ever: a service that stays busy ends as a failure that says so', async () => {
		const run = await scan([], busy);
		assert.equal(run.seen.filter((s) => s.reason === MEDIA_BUSY_NOTE).length, MEDIA_BUSY_WAITS);
		assert.equal(run.job.status, 'failed');
		assert.equal(run.job.lastError, 'Media evidence service busy (HTTP 409, busy)');
	});

	it('any other answer is a failed attempt that names the status', async () => {
		const run = await scan([() => Response.json({ error: 'bad job' }, { status: 400 })], hashes);
		assert.deepEqual(run.seen[0], { status: 'retrying', reason: 'Media evidence service unavailable (HTTP 400, bad job)', retried: true });
		assert.equal(run.job.status, 'succeeded');
	});
});
