/**
 * The owner's plan limits where the real file is (#1429): the direct upload's size cap, a pull's
 * size (at the link check and again before the first byte), and a video longer than the plan
 * allows, refused once its length is measured (lib/uploads/too-long.ts).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { CREATOR_ERROR_CODES, MessageType, TOO_LONG_REASON, type CreatorTier } from '@al-ummah/shared-types';
import { errorHandler } from '../src/middleware/error-handler';
import { DIRECT_UPLOAD_MAX_BYTES, VideoUpload } from '../src/endpoints/video/videoUpload';
import { setPullPreflightDeps, UploadPullEndpoint } from '../src/endpoints/video/uploadPull';
import { createPullJob, failPull, readPullJob, runPullStep } from '../src/lib/agents/pull';
import { UploadFailedEndpoint } from '../src/endpoints/video/uploadFailed';
import { UploadResumeEndpoint } from '../src/endpoints/video/uploadResume';
import { PULL_MAX_BYTES } from '../src/lib/agents/pull-preflight';
import { refuseTooLong } from '../src/lib/uploads/too-long';
import { claimSessionRefund, flagNeedsReupload } from '../src/lib/uploads/lifecycle';
import { lengthLimitApplies } from '../src/lib/uploads/owner-limits';
import { UPLOAD_SESSION_OPERATION } from '../src/middleware/upload-limits';
import { PERIODS, windowStart } from '../src/middleware/rate-limit';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const MB = 1024 * 1024;
const MP4 = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, ...new Array(48).fill(0)]);
const PUBLIC = async () => ['93.184.216.34'];
const realFetch = globalThis.fetch;

/** A tier with only the upload shape limits set (the rest are not read on these paths). */
const tier = (maxFileMb: number | null, maxDurationMinutes: number | null = null) =>
	({ id: 't', unlimited: false, maxFileMb, maxDurationMinutes, maxBatchFiles: 15 }) as unknown as CreatorTier;

/** The routes as mounted, with the auth and the creator tier the upload gate (middleware/upload-limits.ts) sets. */
function appWith(register: (router: any) => void, creatorTier: CreatorTier | null) {
	const app = new Hono();
	app.onError(errorHandler);
	app.use('*', async (c, next) => {
		c.set('auth' as never, { userId: 'alice', email: 'alice@test.local', payload: {} } as never);
		c.set('userId' as never, 'alice' as never);
		// An agent token that passed the gate (pull is an agent route)
		c.set('agent' as never, { clientId: 'aun-cli', scope: 'videos:write' } as never);
		c.set('creatorTier' as never, { subjectId: 'alice', tier: creatorTier, via: 'tier' } as never);
		await next();
	});
	register(fromHono(app));
	return app;
}

beforeEach(() => {
	// No network: anything past the checks under test answers an error
	globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	setPullPreflightDeps(undefined);
});

describe('POST /api/videos/upload: never more than the plan allows', () => {
	const env = () => ({ videos: new MemoryBucket(), channels: new MemoryBucket(), queue: new MemoryQueue(), 'bunny-stream-key': 'k', bunny_stream_library_id: '1' });
	const send = (creatorTier: CreatorTier | null, size: number) => {
		const app = appWith((r) => r.post('/api/videos/upload', VideoUpload), creatorTier);
		const bytes = new Uint8Array(size);
		bytes.set(MP4);
		const form = new FormData();
		form.set('file', new File([bytes], 'a.mp4', { type: 'video/mp4' }));
		form.set('title', 'Direct');
		return app.request('/api/videos/upload', { method: 'POST', body: form }, env());
	};

	it('a file over the tier limit is a 413 upload_too_large (file_too_large) with the limit it broke', async () => {
		const res = await send(tier(1), MB + 1);
		assert.equal(res.status, 413);
		const body = (await res.json()) as { success: boolean; code: string; problem: string; index: null; limits: { maxFileBytes: number }; error: string };
		assert.deepEqual([body.success, body.code, body.problem, body.index, body.limits.maxFileBytes], [false, CREATOR_ERROR_CODES.uploadTooLarge, 'file_too_large', null, MB]);
		assert.match(body.error, /File too large/, 'the old `error` line stays for older clients');
	});

	it('the route keeps its own 100 MB cap when the plan allows more (or has no limit)', async () => {
		assert.equal(DIRECT_UPLOAD_MAX_BYTES, 100 * MB);
		for (const t of [tier(500), tier(null), null]) {
			const res = await send(t, DIRECT_UPLOAD_MAX_BYTES + 1);
			assert.equal(res.status, 413);
			const body = (await res.json()) as { code: string; limits: { maxFileBytes: number } };
			assert.deepEqual([body.code, body.limits.maxFileBytes], [CREATOR_ERROR_CODES.uploadTooLarge, DIRECT_UPLOAD_MAX_BYTES]);
		}
	});

	it('a file within the limit passes the size check', async () => {
		const res = await send(tier(1), MB);
		assert.notEqual(res.status, 413);
	});
});

describe('POST /api/videos/upload/pull: the link check holds the plan size', () => {
	const linkOf = (bytes: number) =>
		(async () => new Response(MP4, { status: 206, headers: { 'Content-Range': `bytes 0-${MP4.length - 1}/${bytes}`, 'Content-Type': 'video/mp4' } })) as unknown as typeof fetch;
	const env = () => ({ SEARCH_DB: new SqliteD1() as unknown as D1Database, videos: new MemoryBucket(), channels: new MemoryBucket(), queue: new MemoryQueue() });
	const pull = (creatorTier: CreatorTier | null) =>
		appWith((r) => r.post('/api/videos/upload/pull', UploadPullEndpoint), creatorTier).request(
			'/api/videos/upload/pull',
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://files.example.com/a.mp4', title: 'Pulled' }) },
			env(),
		);
	const code = async (res: Response) => ((await res.json()) as { code: string }).code;

	it('a file bigger than the plan allows is refused before anything is created (422 pull_source_too_large)', async () => {
		setPullPreflightDeps({ fetch: linkOf(50 * MB), resolve: PUBLIC });
		const res = await pull(tier(10));
		assert.equal(res.status, 422);
		assert.equal(await code(res), 'pull_source_too_large');
	});

	it('the smaller of the pull cap and the plan limit applies', async () => {
		// The pull's own cap below the plan: the pull cap
		setPullPreflightDeps({ fetch: linkOf(50 * MB), resolve: PUBLIC, maxBytes: 10 * MB });
		const capped = await pull(tier(100));
		assert.equal(capped.status, 422);
		assert.equal(await code(capped), 'pull_source_too_large');
		// Within both: the link check passes (whatever comes next is not a size refusal)
		setPullPreflightDeps({ fetch: linkOf(50 * MB), resolve: PUBLIC });
		const fits = await pull(tier(100));
		assert.notEqual(fits.status === 422 ? await code(fits) : '', 'pull_source_too_large');
	});

	it('no plan limit: up to the pull cap', async () => {
		setPullPreflightDeps({ fetch: linkOf(PULL_MAX_BYTES + 1), resolve: PUBLIC });
		const res = await pull(null);
		assert.equal(res.status, 422);
		assert.equal(await code(res), 'pull_source_too_large');
	});
});

describe('runPullStep checks the plan again before the first byte', () => {
	function pullEnv() {
		const d1 = new SqliteD1();
		const env = {
			SEARCH_DB: d1 as unknown as D1Database,
			videos: new MemoryBucket({ vid1: videoFixture({ id: 'vid1', uploadStatus: 'initiated', userId: 'u1', channelId: 'c1' }) }),
			channels: new MemoryBucket(),
			queue: new MemoryQueue(),
			'bunny-stream-key': 'k',
			bunny_stream_library_id: '1',
			VIDEO_INGEST_PULL_QUEUE: { send: async () => {} },
		};
		return env as never;
	}

	it('the owner’s plan shrank since the link was taken: the pull fails with pull_source_too_large, nothing copied', async () => {
		const env = pullEnv();
		await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4', bytes: 300 });
		let copied = 0;
		const asked: unknown[] = [];
		const outcome = await runPullStep(env, 'vid1', {
			resolve: PUBLIC,
			storedBytes: async () => 0,
			ownerLimits: async (_env, video) => {
				asked.push(video?.userId);
				return { maxFileBytes: 200, maxDurationSeconds: null, maxBatchFiles: 15 };
			},
			copy: async () => {
				copied++;
				return { status: 'stored' };
			},
		});
		assert.deepEqual(outcome, { status: 'failed', code: 'pull_source_too_large' });
		assert.equal(copied, 0);
		assert.deepEqual(asked, ['u1'], "the video's owner, as the upload gate resolves it");
		const job = await readPullJob(env, 'vid1');
		assert.deepEqual([job?.status, job?.errorCode], ['failed', 'pull_source_too_large']);
		const video = JSON.parse((env as { videos: MemoryBucket }).videos.store.get('vid1') as string);
		assert.equal(video.uploadStatus, 'failed');
	});

	it('within the plan, no plan limit, or the copy already started: it goes on', async () => {
		for (const [stored, limit] of [[0, 300], [0, null], [100, 200]] as const) {
			const env = pullEnv();
			await createPullJob(env, { videoId: 'vid1', userId: 'u1', channelId: 'c1', url: 'https://files.example.com/a.mp4', bytes: 300 });
			let checked = 0;
			const outcome = await runPullStep(env, 'vid1', {
				resolve: PUBLIC,
				storedBytes: async () => stored,
				ownerLimits: async () => {
					checked++;
					return limit === null ? null : { maxFileBytes: limit, maxDurationSeconds: null, maxBatchFiles: 15 };
				},
				copy: async () => ({ status: 'continue', stored: stored + 100 }),
			});
			assert.deepEqual(outcome, { status: 'continue', stored: stored + 100 }, `stored ${stored}, limit ${limit}`);
			assert.equal(checked, stored === 0 ? 1 : 0, 'checked only before the first byte');
		}
	});
});

describe('refuseTooLong: longer than the plan allows', () => {
	const NOW = new Date('2026-12-08T10:30:00.000Z');
	const STARTED = new Date(NOW.getTime() - 60_000).toISOString();

	function setup(video: Record<string, unknown> = {}) {
		const d1 = new SqliteD1();
		// One upload session counted for the tier holder this minute, hour and day
		for (const period of PERIODS) {
			d1.db
				.prepare('INSERT INTO upload_rate_windows (user_id, operation, period, window_start, count) VALUES (?, ?, ?, ?, 1)')
				.run('owner', UPLOAD_SESSION_OPERATION, period, windowStart(period, Math.floor(Date.parse(STARTED) / 1000)));
		}
		const env = {
			SEARCH_DB: d1 as unknown as D1Database,
			videos: new MemoryBucket({
				v1: videoFixture({
					uploadStatus: 'processing',
					dateCreated: STARTED,
					channelId: 'ch1',
					userId: 'helper',
					media: { providers: { bunny: { ref: 'bunny-guid', status: 'processing' }, r2: { ref: 'v1', status: 'pending' } } },
					...video,
				}),
			}),
			channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'owner' } }),
			PROCESSING_CHECK_QUEUE: new MemoryQueue(),
			queue: new MemoryQueue(),
		};
		const counted = () => (d1.db.prepare('SELECT SUM(count) AS n FROM upload_rate_windows WHERE user_id = ?').get('owner') as { n: number }).n;
		return { env, counted };
	}

	it('fails the video with its reason, deletes Bunny’s copy, refunds the channel owner’s session and tells the uploader', async () => {
		const { env, counted } = setup();
		assert.equal(await refuseTooLong(env as never, 'v1', { where: 'r2', seconds: 5400, maxSeconds: 3600, now: NOW }), true);
		const v = env.videos.read('v1');
		assert.equal(v.uploadStatus, 'failed');
		assert.deepEqual(v.processingIssue, { kind: 'encode_failed', reason: TOO_LONG_REASON, at: NOW.toISOString(), code: 'too_long' });
		assert.deepEqual([v.media.providers.bunny.status, v.media.providers.bunny.error], ['failed', 'too_long']);
		assert.deepEqual(env.PROCESSING_CHECK_QUEUE.messages, [{ kind: 'bunny-delete', videoId: 'bunny-guid', reason: 'too-long', at: NOW.toISOString() }]);
		assert.equal(counted(), 0, 'the session goes back to the tier holder (the channel owner)');
		const told = env.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed);
		assert.equal(told.length, 1);
		assert.equal(told[0].payload.userId, 'helper');
	});

	it('refuses once: a second report changes nothing and refunds nothing more', async () => {
		const { env } = setup();
		await refuseTooLong(env as never, 'v1', { where: 'bunny', now: NOW });
		assert.equal(await refuseTooLong(env as never, 'v1', { where: 'r2', now: NOW }), false);
		assert.equal(env.PROCESSING_CHECK_QUEUE.messages.length, 1);
		assert.equal(env.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed).length, 1);
	});

	it('a Processing retry refused again: failed again, but no second refund, announcement or Bunny delete', async () => {
		const { env, counted } = setup();
		// A second session this window, so a double refund would show
		await env.SEARCH_DB.prepare('UPDATE upload_rate_windows SET count = 2 WHERE user_id = ?').bind('owner').run();
		await refuseTooLong(env as never, 'v1', { where: 'r2', seconds: 5400, maxSeconds: 3600, now: NOW });
		assert.equal(counted(), PERIODS.length, 'one session back per period');
		// What retryOnR2 does (Processing → Retry): back to processing, issue and announcement cleared
		const retried = env.videos.read('v1');
		delete retried.processingIssue;
		delete retried.processingAnnounced;
		retried.uploadStatus = 'processing';
		await env.videos.put('v1', JSON.stringify(retried));
		const later = new Date(NOW.getTime() + 60_000);
		assert.equal(await refuseTooLong(env as never, 'v1', { where: 'r2', seconds: 5400, maxSeconds: 3600, now: later }), true);
		const v = env.videos.read('v1');
		assert.deepEqual([v.uploadStatus, v.processingIssue.code, v.processingAnnounced], ['failed', 'too_long', 'failed']);
		assert.equal(v.uploadRefundedAt, NOW.toISOString(), 'the first refusal\'s refund stands');
		assert.equal(counted(), PERIODS.length, 'no second refund');
		assert.equal(env.PROCESSING_CHECK_QUEUE.messages.length, 1, 'Bunny\'s copy was deleted once');
		assert.equal(env.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed).length, 1, 'told once');
	});

	it('an upload that was never counted, or already refunded, gets nothing back', async () => {
		for (const over of [{ adminImport: true }, { uploadUncharged: true }, { uploadRefundedAt: STARTED }]) {
			const { env, counted } = setup(over);
			assert.equal(await refuseTooLong(env as never, 'v1', { where: 'r2', now: NOW }), true, JSON.stringify(over));
			assert.equal(env.videos.read('v1').processingIssue.code, 'too_long');
			assert.equal(counted(), PERIODS.length, `no refund: ${JSON.stringify(over)}`);
			assert.equal(env.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed).length, 1);
		}
	});

	it('one refund per session across paths: flagged, re-uploaded, then refused as too long gives back one session', async () => {
		const { env, counted } = setup({ uploadStatus: 'uploading' });
		await env.SEARCH_DB.prepare('UPDATE upload_rate_windows SET count = 2 WHERE user_id = ?').bind('owner').run();
		assert.equal(await flagNeedsReupload(env as never, 'v1', { reason: 'gone', source: 'sweep', now: NOW }), 'flagged');
		assert.equal(counted(), PERIODS.length);
		// Re-uploaded (uploadResume): uploading again, then flagged again
		const reopened = env.videos.read('v1');
		delete reopened.processingIssue;
		reopened.uploadStatus = 'uploading';
		await env.videos.put('v1', JSON.stringify(reopened));
		assert.equal(await flagNeedsReupload(env as never, 'v1', { reason: 'gone again', source: 'sweep', now: NOW }), 'flagged');
		assert.equal(counted(), PERIODS.length, 'no second refund');
		reopened.uploadStatus = 'processing';
		delete reopened.processingIssue;
		await env.videos.put('v1', JSON.stringify({ ...env.videos.read('v1'), uploadStatus: 'processing', processingIssue: undefined }));
		assert.equal(await refuseTooLong(env as never, 'v1', { where: 'r2', now: NOW }), true);
		assert.equal(counted(), PERIODS.length, 'nor a third');
	});

	it('the refusal stands: a re-upload flag, the browser\'s give-up, a failed pull and a resume never reopen it or refund again', async () => {
		const { env, counted } = setup({ uploadStatus: 'uploading' });
		// A second session this window, so a double refund would show
		await env.SEARCH_DB.prepare('UPDATE upload_rate_windows SET count = 2 WHERE user_id = ?').bind('owner').run();
		assert.equal(await refuseTooLong(env as never, 'v1', { where: 'r2', seconds: 5400, maxSeconds: 3600, now: NOW }), true);
		const refused = env.videos.read('v1');
		assert.equal(counted(), PERIODS.length, 'one session back');
		const told = () => env.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed).length;
		assert.equal(told(), 1);

		// Flagging it for a re-upload is refused, with no write
		assert.equal(await flagNeedsReupload(env as never, 'v1', { reason: 'gone', source: 'sweep', now: NOW }), 'closed');
		// A pull that fails afterwards keeps the reason too
		await failPull(env as never, 'v1', 'media_unavailable');
		// The uploader's browser gives up late: told the video is too long, not flagged
		const app = buildApp((r) => {
			r.post('/api/videos/upload/failed/:videoId', UploadFailedEndpoint);
			r.get('/api/videos/upload/resume/:videoId', UploadResumeEndpoint);
		}, { userId: 'owner' });
		const failed = await app.request('/api/videos/upload/failed/v1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, env);
		assert.equal(failed.status, 413);
		const body = (await failed.json()) as any;
		assert.deepEqual([body.code, body.problem], ['upload_too_large', 'video_too_long']);
		// Resuming it is refused the same way
		const resumed = await app.request('/api/videos/upload/resume/v1', {}, env);
		assert.equal(resumed.status, 413);
		assert.equal(((await resumed.json()) as any).problem, 'video_too_long');

		const v = env.videos.read('v1');
		assert.deepEqual([v.uploadStatus, v.processingIssue, v.processingAnnounced, v.uploadRefundedAt], ['failed', refused.processingIssue, refused.processingAnnounced, NOW.toISOString()]);
		assert.equal(counted(), PERIODS.length, 'no second refund');
		assert.equal(told(), 1, 'told once');
	});

	it('a closed upload whose source changed is left as it is: flagNeedsReupload answers closed, the endpoint 409 import_reupload', async () => {
		const issue = { kind: 'needs_reupload', at: STARTED, code: 'source_changed' };
		const { env, counted } = setup({ uploadStatus: 'uploading', processingIssue: issue });
		assert.equal(await flagNeedsReupload(env as never, 'v1', { reason: 'gone', source: 'client', now: NOW }), 'closed');
		const app = buildApp((r) => r.post('/api/videos/upload/failed/:videoId', UploadFailedEndpoint), { userId: 'owner' });
		const res = await app.request('/api/videos/upload/failed/v1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, env);
		assert.equal(res.status, 409);
		assert.equal(((await res.json()) as any).code, 'import_reupload');
		assert.deepEqual(env.videos.read('v1').processingIssue, issue);
		assert.equal(counted(), PERIODS.length, 'nothing refunded');
	});

	it('a published, removed or stopped video is never refused', async () => {
		for (const over of [{ uploadStatus: 'ready' }, { isDeleted: true }, { abandoned: true }]) {
			const { env, counted } = setup(over);
			assert.equal(await refuseTooLong(env as never, 'v1', { where: 'bunny', now: NOW }), false, JSON.stringify(over));
			assert.notEqual(env.videos.read('v1').processingIssue?.code, 'too_long');
			assert.equal(env.PROCESSING_CHECK_QUEUE.messages.length, 0);
			assert.equal(counted(), PERIODS.length);
		}
	});
});

describe('one refund per upload session (claimSessionRefund)', () => {
	it('claims once, stamping when', () => {
		const video: Record<string, unknown> = {};
		assert.equal(claimSessionRefund(video, '2026-12-08T10:00:00.000Z'), true);
		assert.equal(video.uploadRefundedAt, '2026-12-08T10:00:00.000Z');
		assert.equal(claimSessionRefund(video, '2026-12-08T11:00:00.000Z'), false);
		assert.equal(video.uploadRefundedAt, '2026-12-08T10:00:00.000Z');
	});

	it('an admin import or a free import was never counted: nothing to claim', () => {
		for (const video of [{ adminImport: true }, { tusUpload: { adminImport: true } }, { uploadUncharged: true }] as Record<string, unknown>[]) {
			assert.equal(claimSessionRefund(video, '2026-12-08T10:00:00.000Z'), false);
			assert.equal(video.uploadRefundedAt, undefined);
		}
	});
});

describe('lengthLimitApplies: an admin import is never refused as too long', () => {
	it('admin imports skip the plan length; uploads and imports by creators do not', () => {
		assert.equal(lengthLimitApplies({ uploadStatus: 'processing', adminImport: true }, 'upload'), false);
		assert.equal(lengthLimitApplies({ uploadStatus: 'processing', tusUpload: { adminImport: true } }, 'upload'), false, 'a record from before the flag');
		assert.equal(lengthLimitApplies({ uploadStatus: 'processing' }, 'upload'), true);
		assert.equal(lengthLimitApplies({ uploadStatus: 'processing', uploadUncharged: true } as never, 'upload'), true);
	});
});
