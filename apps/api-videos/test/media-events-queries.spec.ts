/**
 * What a transcoder event costs in D1 round trips and reads and writes of the record, with the env the Worker uses (withSearchSync) and the real search
 * schema. Production 2026-12-26: 34 calls, about 90 ms each, for one `ready` event, while the transcoder waits;
 * 2026-12-31: six steps on the videos bucket, up to 750 ms each.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache, type TranscodeJobEvent, type TranscodeJobMessage } from '@al-ummah/shared-types';
import { applyJobEvent, clearDeliverySettingsCache, enqueueTranscode } from '../src/lib/media/r2-delivery';
import R2Repository from '../src/lib/r2Repo';
import { withSearchSync } from '../src/lib/search/sync';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const RESULT = {
	rungs: [{ name: '360p', width: 640, height: 360, maxrate: 800000, bytes: 10, segments: 1 }], objects: 5, bytes: 100, durationSeconds: 30,
	source: { width: 640, height: 360, durationSeconds: 30, bytes: 1000, hasAudio: true }, timings: { downloadMs: 1, transcodeMs: 2, uploadMs: 3, totalMs: 6 },
	thumbnail: 'thumb.jpg', review: { manifestKey: `review/${ID}/rev1/manifest.json` },
};

/** Counts round trips as the request trail does: a statement run on its own is one, a batch is one. */
function counted(db: SqliteD1) {
	const calls: string[] = [];
	const short = (sql: string) => sql.replace(/\s+/g, ' ').trim().slice(0, 110);
	const wrap = (sql: string, stmt: any): any => ({
		inner: stmt,
		bind: (...v: unknown[]) => wrap(sql, stmt.bind(...v)),
		first: (...a: unknown[]) => (calls.push(short(sql)), stmt.first(...a)),
		all: () => (calls.push(short(sql)), stmt.all()),
		run: () => (calls.push(short(sql)), stmt.run()),
		sql,
	});
	return {
		calls,
		db: {
			prepare: (sql: string) => wrap(sql, db.prepare(sql)),
			batch: (list: any[]) => (calls.push(`BATCH(${list.length}) ${short(list[0]?.sql ?? '')}`), db.batch(list.map((s) => s.inner))),
		},
	};
}

async function transcoding(over: Record<string, unknown> = {}, bindings: Record<string, string> = {}) {
	clearDeliverySettingsCache();
	clearVideoReviewSettingsCache();
	const sqlite = new SqliteD1();
	await sqlite.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('duplicates', 1, 1, 'test', ?)").bind(new Date().toISOString()).run();
	const { calls, db } = counted(sqlite);
	const pending: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
	/** Everything after the response as well: production's figures include it */
	const settle = async () => { while (pending.length) await pending.shift(); };
	const raw = {
		SEARCH_DB: db,
		videos: new MemoryBucket({ [ID]: videoFixture({ id: ID, channelId: 'ch1', userId: 'u1', title: 'A talk', description: 'About it', tags: ['one'], visibility: 'public', uploadStatus: 'processing', ...over }) }),
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'u1', name: 'Channel' } }),
		global_settings: new MemoryBucket({ [VIDEO_REVIEW_SETTINGS_KEY]: { mode: 'shadow' } }),
		MEDIA: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(),
		TRANSCODE_QUEUE: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), MODERATION_QUEUE: new MemoryQueue(), ADMIN_JOBS_QUEUE: new MemoryQueue(), queue: new MemoryQueue(),
		VIDEO_REVIEW_ALLOWED: 'true', MEDIA_SIGN_KEY: 'sign-key', MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net', bunny_hostname: 'vz-cb79844a-c5d.b-cdn.net', ...bindings,
	};
	/** Reads and writes of the videos bucket, in order; `beforePut` runs before a write reaches it */
	const record: string[] = [];
	const hooks: { beforePut?: (nth: number) => Promise<void> } = {};
	const { get, put } = { get: raw.videos.get.bind(raw.videos), put: raw.videos.put.bind(raw.videos) };
	raw.videos.get = async (key) => (record.push('get'), get(key));
	raw.videos.put = async (...args) => {
		record.push('put');
		await hooks.beforePut?.(record.filter((op) => op === 'put').length);
		return put(...args);
	};
	const env = withSearchSync(raw, ctx as never) as never as Parameters<typeof applyJobEvent>[0];
	await enqueueTranscode(env as never, ID, { reason: 'test' } as never);
	await settle();
	const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
	const event = async (over2: Partial<TranscodeJobEvent>, onAnswer?: () => void) => {
		calls.length = 0;
		record.length = 0;
		const result = await applyJobEvent(env, ctx as never, { videoId: ID, jobId: job.jobId, type: 'started', at: new Date().toISOString(), attempt: 1, ...over2 } as TranscodeJobEvent);
		const waited = calls.length;
		onAnswer?.();
		await settle();
		return { result, waited, calls: [...calls], record: [...record] };
	};
	/** Another request's write: straight to the bucket */
	const elsewhere = async (change: Record<string, unknown>) => void (await put(ID, JSON.stringify({ ...JSON.parse(raw.videos.store.get(ID)!), ...change })));
	return { hooks, elsewhere, raw, env: env as unknown as { videos: R2Bucket }, sqlite, calls, settle, event };
}

const FIRST_COPY = { media: { providers: { r2: { ref: ID, status: 'processing' } }, primary: 'r2' } };
const count = (calls: string[], what: RegExp) => calls.filter((sql) => what.test(sql)).length;

describe('D1 round trips of a transcoder event', () => {
	it('a first copy turning ready is indexed once, not once per write of its record', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		const ready = await t.event({ type: 'ready', result: RESULT as never });
		assert.equal(ready.result.applied, true);
		const video = JSON.parse(t.raw.videos.store.get(ID)!);
		// All three writes happened
		assert.deepEqual([video.uploadStatus, video.processingAnnounced, typeof video.reviewShadow?.reviewId], ['ready', 'ready', 'string']);
		assert.equal(count(ready.calls, /INTO content_ownership/), 1);
		assert.equal(count(ready.calls, /FROM duplicate_evidence/), 1);
		// 44 before, 26 of them before the answer
		assert.ok(ready.calls.length <= 20, `${ready.calls.length} round trips:\n${ready.calls.join('\n')}`);
		// Who a write names is still recorded for every write (privacy)
		assert.equal(count(ready.calls, /privacy_footprint_sigs/), 3);
		// The indexes say what the record says
		assert.equal((await t.sqlite.prepare('SELECT upload_status AS s FROM content_ownership WHERE id = ?').bind(ID).first<{ s: string }>())?.s, 'ready');
		assert.equal((await t.sqlite.prepare('SELECT visible AS v FROM search_videos WHERE id = ?').bind(ID).first<{ v: number }>())?.v, 1);
		assert.equal((t.raw.MODERATION_QUEUE as MemoryQueue).messages.length, 1);
	});

	it('beside a copy that plays: once too', async () => {
		const t = await transcoding({ uploadStatus: 'ready' });
		await t.event({ type: 'started' });
		const ready = await t.event({ type: 'ready', result: RESULT as never });
		assert.equal(count(ready.calls, /INTO content_ownership/), 1);
		assert.ok(ready.calls.length <= 16, `${ready.calls.length} round trips`);
	});
});

describe('reads and writes of the record in a transcoder event', () => {
	const stored = (t: Awaited<ReturnType<typeof transcoding>>) => JSON.parse(t.raw.videos.store.get(ID)!);

	it('it is read once, whatever the event writes', async () => {
		const t = await transcoding(FIRST_COPY);
		assert.deepEqual((await t.event({ type: 'started' })).record, ['get', 'put']);
		assert.deepEqual((await t.event({ type: 'progress', progress: 0.5 })).record, ['get', 'put']);
		// Ready, announced, check queued: a read before each until 2026-12-31
		assert.deepEqual((await t.event({ type: 'ready', result: RESULT as never })).record, ['get', 'put', 'put', 'put']);
		assert.deepEqual([stored(t).uploadStatus, stored(t).processingAnnounced, typeof stored(t).reviewShadow?.reviewId], ['ready', 'ready', 'string']);
		// Delivered again: nothing is written, announced or queued twice
		const again = await t.event({ type: 'ready', result: RESULT as never });
		assert.deepEqual([again.result, again.record], [{ applied: false, why: 'already ready' }, ['get']]);
		assert.equal((t.raw.MODERATION_QUEUE as MemoryQueue).messages.length, 1);
	});

	it('a failure for good: once too', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		assert.deepEqual((await t.event({ type: 'failed', error: 'encoder stopped', final: true })).record, ['get', 'put', 'put']);
		assert.deepEqual([stored(t).uploadStatus, stored(t).processingAnnounced], ['failed', 'failed']);
	});

	for (const [nth, what] of [[2, 'announced'], [3, 'check queued']] as const) {
		it(`an edit that lands just before the "${what}" mark is kept, and so is the mark`, async () => {
			const t = await transcoding(FIRST_COPY);
			await t.event({ type: 'started' });
			t.hooks.beforePut = async (n) => {
				if (n === nth) await t.elsewhere({ title: 'Edited meanwhile' });
			};
			const ready = await t.event({ type: 'ready', result: RESULT as never });
			assert.equal(ready.result.applied, true);
			assert.equal(ready.record.filter((op) => op === 'get').length, 2, 'the lost write reads the record again');
			assert.deepEqual([stored(t).title, stored(t).processingAnnounced, typeof stored(t).reviewShadow?.reviewId], ['Edited meanwhile', 'ready', 'string']);
			assert.equal((t.raw.MODERATION_QUEUE as MemoryQueue).messages.length, 1);
		});
	}

	it('a video another request queued for its check meanwhile is not queued twice', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		t.hooks.beforePut = async (n) => {
			if (n === 3) await t.elsewhere({ reviewShadow: { reviewId: 'theirs', queuedAt: new Date().toISOString() } });
		};
		await t.event({ type: 'ready', result: RESULT as never });
		assert.equal(stored(t).reviewShadow.reviewId, 'theirs');
		assert.equal((t.raw.MODERATION_QUEUE as MemoryQueue).messages.length, 0);
	});

	it('nothing to do on the version known: the stored record decides', async () => {
		const bucket = new MemoryBucket({ [ID]: { n: 0 } });
		const repo = new R2Repository<{ n: number }>(bucket as never);
		const chain = {};
		await repo.updateObject(ID, (v) => void (v.n = 1), { chain });
		await bucket.put(ID, JSON.stringify({ n: 5 }));
		assert.deepEqual(await repo.updateObject(ID, (v) => (v.n === 5 ? void (v.n = 6) : false), { chain }), { n: 6 });
	});

	it('the live updates and the closed Errors page item do not hold the answer', async (test) => {
		const asked: string[] = [];
		let release!: () => void;
		let held: Promise<void> | undefined;
		test.mock.method(globalThis, 'fetch', async (url: string) => {
			asked.push(new URL(url).pathname);
			await held;
			return new Response('{}');
		});
		const t = await transcoding(FIRST_COPY, { WEBSOCKET_URL: 'https://realtime.test', INTERNAL_API_KEY: 'k', ERRORS_INGEST_URL: 'https://admin.test/internal/errors' });
		await t.event({ type: 'started' });
		asked.length = 0;
		held = new Promise<void>((resolve) => (release = resolve));
		let answered = false;
		const ready = t.event({ type: 'ready', result: RESULT as never }, () => {
			answered = true;
			release();
		});
		let gaveUp = false;
		const late = setTimeout(() => ((gaveUp = true), release()), 5_000);
		await ready;
		clearTimeout(late);
		assert.deepEqual([answered, gaveUp], [true, false]);
		assert.ok(asked.includes('/broadcast') && asked.includes('/internal/errors'), asked.join());
	});
});

describe('what follows a video turning ready', () => {
	it('its job row and the waiting import are written beside the announcement, not after it', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		// The announcement waits here: nothing else of the event may wait for it
		const queue = t.raw.queue as MemoryQueue;
		const send = queue.send.bind(queue);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let announcing = false;
		queue.send = async (...args: Parameters<typeof send>) => {
			announcing = true;
			await held;
			return send(...args);
		};
		const ready = t.event({ type: 'ready', result: RESULT as never });
		for (let i = 0; i < 200 && !(announcing && count(t.calls, /INTO media_jobs/)); i++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(announcing, true);
		assert.equal(count(t.calls, /INTO media_jobs/), 1);
		assert.equal(count(t.calls, /kind = 'import.attach'/), 1);
		const waiting = JSON.parse(t.raw.videos.store.get(ID)!);
		assert.deepEqual([waiting.uploadStatus, waiting.processingAnnounced], ['ready', undefined], 'the announcement is recorded once it landed');
		release();
		assert.equal((await ready).result.applied, true);
		assert.equal(JSON.parse(t.raw.videos.store.get(ID)!).processingAnnounced, 'ready');
	});

	it('an announcement that fails still fails the event, with the job row written', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		(t.raw.queue as MemoryQueue).send = async () => { throw new Error('queue down'); };
		await assert.rejects(t.event({ type: 'ready', result: RESULT as never }), /queue down/);
		await t.settle();
		assert.equal((await t.sqlite.prepare('SELECT status AS s FROM media_jobs WHERE video_id = ?').bind(ID).first<{ s: string }>())?.s, 'ready');
		assert.equal(JSON.parse(t.raw.videos.store.get(ID)!).processingAnnounced, undefined);
	});
});

describe('a job reporting its progress', () => {
	it('costs no D1 round trip, and the record carries it', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		await t.event({ type: 'progress', progress: 0.1 });
		const before = JSON.parse(t.raw.videos.store.get(ID)!);
		const at = new Date(Date.now() + 10_000).toISOString();
		// 8 before the answer until 2026-12-27, every ten seconds for as long as the encode runs
		const step = await t.event({ type: 'progress', progress: 0.42, at, containerSeconds: 90, rungs: [{ name: '360p', state: 'encoding', progress: 0.42 }] });
		assert.deepEqual([step.result, step.calls], [{ applied: true }, []]);
		const { r2, ...video } = JSON.parse(t.raw.videos.store.get(ID)!);
		assert.deepEqual([r2.progress, r2.progressAt, r2.containerSeconds, r2.rungs], [0.42, at, 90, [{ name: '360p', state: 'encoding', progress: 0.42 }]]);
		// Nothing else about the video changed, so its index rows still say what it says
		const { r2: _r2, ...rest } = before;
		assert.deepEqual(video, rest);
	});

	it('never goes backward, whatever an attempt begins again with', async () => {
		const t = await transcoding(FIRST_COPY);
		await t.event({ type: 'started' });
		await t.event({ type: 'progress', progress: 0.6 });
		await t.event({ type: 'failed', error: 'container_restarted', final: false });
		await t.event({ type: 'started' });
		const seen: number[] = [];
		for (const progress of [0, 0.3, 0.61, 0.7]) {
			await t.event({ type: 'progress', progress });
			seen.push(JSON.parse(t.raw.videos.store.get(ID)!).r2.progress);
		}
		assert.deepEqual(seen, [0.6, 0.6, 0.61, 0.7]);
	});

	it('the first one after a wait is indexed, and one of another job changes nothing', async () => {
		const t = await transcoding(FIRST_COPY);
		const first = await t.event({ type: 'progress', progress: 0.1 });
		assert.ok(count(first.calls, /INTO content_ownership/) >= 1);
		const stored = t.raw.videos.store.get(ID);
		const other = await t.event({ type: 'progress', jobId: 'another-job-id', progress: 0.9 });
		assert.deepEqual(other.result, { applied: false, why: 'stale job' });
		assert.equal(t.raw.videos.store.get(ID), stored);
	});

	it('an edit made while it encodes is kept and indexed', async () => {
		const t = await transcoding({ uploadStatus: 'ready' });
		await t.event({ type: 'started' });
		await t.event({ type: 'progress', progress: 0.1 });
		await new R2Repository<Record<string, any>>(t.env.videos).updateObject(ID, (v) => void (v.title = 'Edited title'));
		await t.settle();
		await t.event({ type: 'progress', progress: 0.2 });
		assert.equal(JSON.parse(t.raw.videos.store.get(ID)!).title, 'Edited title');
		assert.match((await t.sqlite.prepare('SELECT payload FROM search_videos WHERE id = ?').bind(ID).first<{ payload: string }>())?.payload ?? '', /Edited title/);
	});
});

describe('a video written again in one request', () => {
	const titleIn = async (t: Awaited<ReturnType<typeof transcoding>>) => (await t.sqlite.prepare('SELECT payload FROM search_videos WHERE id = ?').bind(ID).first<{ payload: string }>())?.payload ?? '';

	it('is indexed again when anything the indexes read changed', async () => {
		const t = await transcoding({ uploadStatus: 'ready' });
		const videos = new R2Repository<Record<string, any>>(t.env.videos);
		await videos.updateObject(ID, (v) => void (v.title = 'Second title'));
		await videos.updateObject(ID, (v) => void Object.assign(v, { title: 'Third title', processingAnnounced: 'ready' }));
		await t.settle();
		assert.match(await titleIn(t), /Third title/);
		await videos.updateObject(ID, (v) => void (v.review = { status: 'in_review', reviewId: 'r1', timing: 'pre', since: '2026-12-26T00:00:00Z' }));
		await t.settle();
		assert.equal((await t.sqlite.prepare('SELECT visible AS v FROM search_videos WHERE id = ?').bind(ID).first<{ v: number }>())?.v ?? 0, 0);
	});

	it('is indexed again when another request wrote it in between, whatever the change', async () => {
		const t = await transcoding({ uploadStatus: 'ready' });
		const mine = new R2Repository<Record<string, any>>(t.env.videos);
		const other = new R2Repository<Record<string, any>>(t.raw.videos as never);
		await mine.updateObject(ID, (v) => void (v.title = 'Mine'));
		await t.settle();
		// The other request's index write is lost, and the record comes back to what this request indexed
		await other.updateObject(ID, (v) => void (v.title = 'Theirs'));
		await other.updateObject(ID, (v) => void (v.title = 'Mine'));
		t.calls.length = 0;
		await mine.updateObject(ID, (v) => void (v.processingAnnounced = 'ready'));
		await t.settle();
		assert.equal(count(t.calls, /INTO content_ownership/), 1);
	});

	it('a write without a precondition is always indexed', async () => {
		const t = await transcoding({ uploadStatus: 'ready' });
		const body = t.raw.videos.store.get(ID)!;
		t.calls.length = 0;
		await t.env.videos.put(ID, body);
		await t.env.videos.put(ID, body);
		await t.settle();
		assert.equal(count(t.calls, /INTO content_ownership/), 2);
	});
});
