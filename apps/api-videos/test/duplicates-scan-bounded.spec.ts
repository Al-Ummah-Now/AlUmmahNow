/**
 * The duplicate scan at catalogue size: every delivery does a bounded slice of work, and deliveries cut off mid-slice
 * (a CPU, memory or time limit: nothing after the kill runs) only repeat their own slice. Production 2026-12-15:
 * jobs listed as "Scan for duplicate videos" stopped with "this step stalled … no deliveries left" because one
 * delivery hashed a whole original (several gigabytes) and every retry was cut off the same way.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { originalManifestKey, originalPartKey } from '@al-ummah/shared-types';
import {
	ADMIN_JOB_MAX_ATTEMPTS, CUT_OFF_REASON, createJob, getJob, handleAdminJobBatch, retryJob, type JobHandler,
} from '../src/lib/admin/jobs';
import { hashOriginalSlice, MAX_SLICE_PARTS, type HashProgress } from '../src/lib/duplicates/hash-original';
import { ResumableSha256 } from '../src/lib/duplicates/resumable-sha256';
import { runDuplicateScanStep } from '../src/lib/duplicates/scan-job';
import { JobsQueue, MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const KIND = 'duplicates.scan' as const;
const SLICE = 64 * 1024;
const CHUNK = 16 * 1024;

function bytesOf(seed: number, size: number): Uint8Array {
	const out = new Uint8Array(size);
	let x = seed * 2654435761 >>> 0 || 1;
	for (let i = 0; i < size; i++) {
		x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
		out[i] = x & 0xff;
	}
	return out;
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/**
 * Kept originals as the upload stores them (a manifest and parts, overlapping like a resumed PATCH), read by range.
 * Counts the bytes each delivery reads; `hang` makes a read stop mid-body (the invocation is killed while it waits).
 */
class OriginalsBucket {
	objects = new Map<string, { data?: Uint8Array; json?: unknown; etag: string }>();
	bytesRead = 0;
	ranges: Array<{ key: string; offset: number; length: number }> = [];
	hang: null | (() => void) = null;

	putOriginal(videoId: string, data: Uint8Array, partSize: number, version = 1) {
		const uploadId = `up${version}`;
		const partIndex: { key: string; size: number }[] = [];
		for (let offset = 0; offset < data.length; offset += partSize) {
			// Each part but the last overlaps the next by 100 bytes
			const end = Math.min(data.length, offset + partSize + 100);
			const key = originalPartKey(videoId, uploadId, offset);
			this.objects.set(key, { data: data.subarray(offset, end), etag: `p-${offset}` });
			partIndex.push({ key, size: end - offset });
		}
		this.objects.set(originalManifestKey(videoId), {
			json: { uploadId, size: data.length, parts: partIndex.length, partIndex }, etag: `m-${videoId}-${version}`,
		});
	}

	async head(key: string) {
		const object = this.objects.get(key);
		return object ? { key, etag: object.etag, size: object.data?.length ?? 0 } : null;
	}

	async list() {
		return { objects: [], truncated: false };
	}

	async get(key: string, options?: { range?: { offset: number; length: number } }) {
		const object = this.objects.get(key);
		if (!object) return null;
		if (object.json) return { key, etag: object.etag, json: async () => object.json };
		const { offset, length } = options?.range ?? { offset: 0, length: object.data!.length };
		this.ranges.push({ key, offset, length });
		const data = object.data!.subarray(offset, offset + length);
		let at = 0;
		const bucket = this;
		return {
			key, etag: object.etag,
			body: new ReadableStream<Uint8Array>({
				async pull(controller) {
					// The kill lands mid-slice: after the first chunk of a read
					if (bucket.hang && at > 0) {
						const hang = bucket.hang;
						bucket.hang = null;
						hang();
						return new Promise<void>(() => undefined);
					}
					if (at >= data.length) return controller.close();
					const chunk = data.subarray(at, at + CHUNK);
					at += chunk.length;
					bucket.bytesRead += chunk.length;
					controller.enqueue(chunk);
				},
			}),
		};
	}
}

interface Catalogue {
	videos: number;
	/** Videos with a kept original: pairs with the same bytes (an exact group each) */
	originals: number;
}

async function catalogue({ videos, originals }: Catalogue) {
	const db = new SqliteD1();
	const at = new Date().toISOString();
	const stored: Record<string, unknown> = {};
	const channels: Record<string, unknown> = {};
	const media = new OriginalsBucket();
	let originalBytes = 0;
	for (let c = 0; c < 20; c++) channels[`ch${c}`] = { id: `ch${c}`, userId: `creator${c}` };
	for (let i = 0; i < videos; i++) {
		const id = `vid-${String(i).padStart(5, '0')}`;
		const channelId = `ch${i % 20}`;
		// Durations spread like a real catalogue; every 50th video is a re-upload of the one before it (same title,
		// same length) and every 97th has the previous one's upload fingerprint
		const twin = i % 50 === 1;
		const duration = twin ? 60 + ((i - 1) * 37) % 7000 : 60 + (i * 37) % 7000;
		const title = twin ? `Weekly gathering number ${i - 1}` : `Weekly gathering number ${i}`;
		const fingerprint = i % 97 === 1 ? `fp-${i - 1}` : `fp-${i}`;
		stored[id] = videoFixture({ id, channelId, title, visibility: 'public', status: 'ready', isReady: true, duration, uploadFingerprint: fingerprint });
		await db.prepare("INSERT INTO content_ownership (kind, id, channel_id, updated_at) VALUES ('video', ?, ?, ?)").bind(id, channelId, at).run();
		if (i < originals) {
			// Several slices each, not on a slice boundary; pairs share their bytes
			const size = SLICE * (3 + (i >> 1) % 4) + 12_345 + (i >> 1);
			media.putOriginal(id, bytesOf((i >> 1) + 1, size), 40_000 + (i >> 1) * 1000);
			originalBytes += size;
		}
	}
	await db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('duplicates', 1, 1, 'test', ?)").bind(at).run();
	const env = {
		SEARCH_DB: db, ADMIN_JOBS_QUEUE: new JobsQueue(), videos: new MemoryBucket(stored), channels: new MemoryBucket(channels),
		MEDIA_ORIGINALS: media, DUPLICATE_MEDIA_SLICE_BYTES: String(SLICE),
	};
	// The staff scan of every channel ("Scan for duplicate videos" in the videos admin)
	const job = await createJob(env as never, { kind: KIND, targetKind: 'duplicates', targetId: 'all-channels', actorId: 'admin-1', params: { staff: true } });
	return { env, db, media, job, originalBytes };
}

type Env = Awaited<ReturnType<typeof catalogue>>['env'];

/** One delivery; 'killed' when the invocation stopped mid-step (no ack, retry or record). */
async function deliver(env: Env, body: unknown, attempts: number, handler: JobHandler, kill: Promise<void>, onFailed: (job: unknown, error: string) => Promise<void>) {
	let outcome: 'ack' | 'retry' | 'killed' = 'killed';
	const batch = handleAdminJobBatch(
		{ messages: [{ body, attempts, ack: () => { outcome = 'ack'; }, retry: () => { outcome = 'retry'; } }] },
		env as never, { [KIND]: handler }, onFailed as never, () => Date.now() + 60 * 60 * 1000,
	);
	await Promise.race([batch, kill]);
	return outcome;
}

interface RunOptions {
	/** Kill this delivery mid-slice (its media read stops after one chunk), by delivery number */
	killMidSlice?: (delivery: number) => boolean;
	/** Kill this delivery before it does anything: every delivery of a message killed ends the job failed */
	killAtStart?: (delivery: number, jobParams: Record<string, unknown>) => boolean;
}

/** Delivers like the queue: a killed or retried delivery comes again with attempts + 1, up to max_retries. */
async function runQueue(env: Env, jobId: string, options: RunOptions = {}) {
	const stats = { deliveries: 0, killed: 0, deadLetters: 0, maxBytes: 0, maxQueries: 0, flagged: [] as string[] };
	const onFailed = async (_job: unknown, error: string) => void stats.flagged.push(error);
	for (let next = env.ADMIN_JOBS_QUEUE.sent.shift(); next; next = env.ADMIN_JOBS_QUEUE.sent.shift()) {
		let acked = false;
		for (let attempts = 1; attempts <= ADMIN_JOB_MAX_ATTEMPTS && !acked; attempts++) {
			const delivery = ++stats.deliveries;
			const params = (await getJob(env as never, jobId))!.params;
			let killed!: () => void;
			const kill = new Promise<void>((resolve) => { killed = resolve; });
			const media = env.MEDIA_ORIGINALS;
			const handler: JobHandler = options.killAtStart?.(delivery, params) ? () => (killed(), new Promise(() => undefined)) : runDuplicateScanStep as never;
			if (options.killMidSlice?.(delivery)) media.hang = killed;
			const bytes = media.bytesRead;
			const queries = env.SEARCH_DB.queries;
			const outcome = await deliver(env, next.body, attempts, handler, kill, onFailed);
			media.hang = null;
			stats.maxBytes = Math.max(stats.maxBytes, media.bytesRead - bytes);
			stats.maxQueries = Math.max(stats.maxQueries, env.SEARCH_DB.queries - queries);
			if (outcome === 'killed') stats.killed++;
			acked = outcome === 'ack';
		}
		if (!acked) stats.deadLetters++;
	}
	return stats;
}

async function groups(db: SqliteD1) {
	const { results } = await db.prepare(`
		SELECT g.scope_key, g.group_key, g.confidence, g.signal, group_concat(m.video_id) AS members
		FROM duplicate_groups g JOIN (SELECT group_id, video_id FROM duplicate_group_members ORDER BY video_id) m ON m.group_id = g.id
		GROUP BY g.id ORDER BY g.scope_key, g.group_key
	`).all<Record<string, string>>();
	return results;
}

describe('resumable SHA-256', () => {
	it('matches SHA-256 for every length, fed in any pieces and resumed from a saved state', () => {
		for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 70_000]) {
			const data = bytesOf(size + 7, size);
			const whole = new ResumableSha256();
			for (let at = 0; at < size; at += 33) whole.update(data.subarray(at, at + 33));
			assert.equal(whole.hex(), sha256(data), `size ${size}`);
			const cut = Math.floor(size / 64) * 64;
			const first = new ResumableSha256();
			first.update(data.subarray(0, cut));
			const resumed = new ResumableSha256(JSON.parse(JSON.stringify(first.save())));
			resumed.update(data.subarray(cut));
			assert.equal(resumed.hex(), sha256(data), `resumed at ${cut} of ${size}`);
		}
	});
});

describe('hashing a kept original in slices', () => {
	it('reads at most one slice per call and gives the SHA-256 of the whole file', async () => {
		const media = new OriginalsBucket();
		const data = bytesOf(42, SLICE * 9 + 4_321);
		media.putOriginal('vid-big', data, 100_000);
		let progress;
		let calls = 0;
		for (;;) {
			const before = media.bytesRead;
			const result = (await hashOriginalSlice(media as never, 'vid-big', progress, SLICE))!;
			calls++;
			assert.ok(media.bytesRead - before <= SLICE, `call ${calls} read ${media.bytesRead - before} bytes`);
			if ('sha256' in result) {
				assert.equal(result.sha256, sha256(data));
				break;
			}
			progress = JSON.parse(JSON.stringify(result.progress));
		}
		assert.equal(calls, 10);
		assert.equal(media.bytesRead, data.length, 'every byte read once (part overlaps skipped)');
	});

	it('starts over when the original was replaced between slices', async () => {
		const media = new OriginalsBucket();
		media.putOriginal('vid-x', bytesOf(1, SLICE * 3), 50_000);
		const first = (await hashOriginalSlice(media as never, 'vid-x', undefined, SLICE))!;
		assert.ok('progress' in first);
		const replaced = bytesOf(2, SLICE * 2 + 10);
		media.putOriginal('vid-x', replaced, 50_000, 2);
		let result = (await hashOriginalSlice(media as never, 'vid-x', first.progress, SLICE))!;
		while ('progress' in result) result = (await hashOriginalSlice(media as never, 'vid-x', result.progress, SLICE))!;
		assert.equal(result.sha256, sha256(replaced));
	});
});

describe('duplicate scan of a catalogue of thousands of videos', () => {
	const size: Catalogue = { videos: 2_000, originals: 24 };

	it('each delivery does a bounded slice, cut-off deliveries resume, and the groups equal an uninterrupted run', async () => {
		const clean = await catalogue(size);
		const uninterrupted = await runQueue(clean.env, clean.job.id);
		const expected = await groups(clean.db);
		const done = (await getJob(clean.env as never, clean.job.id))!;
		assert.equal(done.status, 'succeeded');
		assert.equal(done.result?.processed, size.videos);
		assert.ok(uninterrupted.maxBytes <= SLICE, `a delivery read ${uninterrupted.maxBytes} bytes`);
		assert.ok(uninterrupted.maxQueries <= 80, `a delivery ran ${uninterrupted.maxQueries} queries`);
		assert.equal(uninterrupted.killed, 0);
		assert.equal(clean.media.bytesRead, clean.originalBytes, 'every original byte hashed once');
		// Exact groups from the hashes, likely ones from the re-uploads and fingerprints
		const signals = new Set(expected.map((g) => g.signal ?? g.confidence));
		assert.ok(signals.has('content_hash') && signals.has('likely'), [...signals].join());
		assert.ok(expected.filter((g) => g.signal === 'content_hash' && g.members.includes(',')).length >= size.originals / 2);

		// The same catalogue, every media slice it starts cut off once mid-slice, and other deliveries now and then
		const cut = await catalogue(size);
		const interrupted = await runQueue(cut.env, cut.job.id, { killMidSlice: (n) => n % 3 === 0 });
		assert.ok(interrupted.killed > 20, `${interrupted.killed} deliveries killed`);
		assert.equal(interrupted.deadLetters, 0);
		assert.deepEqual(interrupted.flagged, []);
		assert.equal((await getJob(cut.env as never, cut.job.id))!.status, 'succeeded');
		assert.ok(interrupted.maxBytes <= SLICE, `a delivery read ${interrupted.maxBytes} bytes`);
		assert.deepEqual(await groups(cut.db), expected);
		// A cut-off repeats only its own slice
		assert.ok(cut.media.bytesRead <= clean.media.bytesRead + interrupted.killed * CHUNK, `${cut.media.bytesRead} vs ${clean.media.bytesRead}`);
	});

	it('Retry on a job stopped by cut-offs continues from the slice it reached, not from the start, and adds no groups twice', async () => {
		const clean = await catalogue(size);
		await runQueue(clean.env, clean.job.id);
		const expected = await groups(clean.db);

		const cut = await catalogue(size);
		// Every delivery of one step is killed while it is part way through an original: the job stops failed
		let stoppedAt: Record<string, unknown> | null = null;
		const first = await runQueue(cut.env, cut.job.id, {
			killAtStart: (_n, params) => {
				const media = params.media as { videoId?: string; original?: { offset: number } } | undefined;
				if (stoppedAt || media?.videoId !== 'vid-00011' || !media.original) return false;
				return true;
			},
		});
		const failed = (await getJob(cut.env as never, cut.job.id))!;
		assert.equal(failed.status, 'failed');
		assert.equal(failed.lastError, CUT_OFF_REASON);
		assert.deepEqual(first.flagged, [CUT_OFF_REASON]);
		stoppedAt = failed.params;
		const reached = (stoppedAt.media as { original: { offset: number } }).original.offset;
		assert.ok(reached > 0);
		const processedBefore = Number(failed.result?.processed);
		assert.ok(processedBefore > 0 && processedBefore < size.videos);

		// Retry (the Errors page or the job's Retry): the next read starts at the offset it reached
		cut.media.ranges = [];
		await retryJob(cut.env as never, cut.job.id);
		const second = await runQueue(cut.env, cut.job.id);
		const firstRead = cut.media.ranges[0]!;
		assert.ok(firstRead.key.includes('vid-00011'));
		assert.equal(Number(firstRead.key.slice(-15)) + firstRead.offset, reached, 'the read continues at the offset it reached, not at the first byte');
		const done = (await getJob(cut.env as never, cut.job.id))!;
		assert.equal(done.status, 'succeeded');
		assert.equal(done.result?.processed, size.videos, 'every video counted once');
		assert.equal(second.deadLetters, 0);
		assert.deepEqual(await groups(cut.db), expected);
	});
});

describe('an original of thousands of small parts (a slow upload)', () => {
	it('is hashed in slices of a bounded number of reads', async () => {
		const media = new OriginalsBucket();
		const data = bytesOf(7, 3000 * 701 + 13);
		media.putOriginal('slow', data, 701);
		let progress: HashProgress | undefined;
		for (let slices = 1; ; slices++) {
			media.ranges = [];
			const result = (await hashOriginalSlice(media as never, 'slow', progress))!;
			assert.ok(media.ranges.length <= MAX_SLICE_PARTS + 1, `${media.ranges.length} reads`);
			if (result.done) {
				assert.equal(result.sha256, sha256(data));
				assert.ok(slices >= 6 && slices <= 8, `${slices} slices`);
				break;
			}
			assert.equal(result.progress.offset % 64, 0);
			progress = result.progress;
		}
	});
});
