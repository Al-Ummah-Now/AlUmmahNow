/**
 * R2 delivery beside Bunny (epic #687): dual write, job events, visibility moves, purge.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { forgetFeatureSwitches, MessageType, STORAGE_BUSY_RETRY_AFTER_S, TOO_LONG_REASON, originalManifestKey, studioExportReplacedKey, studioExportSpecKey, studioNewestExportKey, MEDIA_MAX_EDGE_TTL_SECONDS, publicMp4Path, VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache, transcodeCeilingOf, type TranscodeJobEvent, type TranscodeJobMessage, type TranscodeResult } from '@al-ummah/shared-types';
import {
	accessDrift,
	applyJobEvent,
	clearDeliverySettingsCache,
	desiredAccess,
	enqueueTranscode,
	handleMediaRenditionBatch,
	onVideoWritten,
	queueMediaMove,
	moveMedia,
	ownerR2View,
	purgeVideoMedia,
	r2Urls,
	sourceUrl,
	LOST_JOB_GIVE_UP_MS,
	LOST_JOB_MS,
	lostTranscode,
	MAX_SWEEP_REQUEUES,
	PROGRESS_TOUCH_MS,
	progressTouchDue,
	recoverLostTranscode,
	stuckJobNotice,
	sweepMediaJobs,
	sweepPublicRenditionRevocations,
	sweepVerdict,
	tooLongRefusal,
	writeDeliverySettings,
	type MediaMoveMessage,
} from '../src/lib/media/r2-delivery';
import { forgetBlurWomen } from '../src/lib/blur-women';
import { choosePlayback, withPlayback } from '../src/lib/media/playback';
import { videoProviderRecords } from '../src/lib/media/providers';
import { createMediaInternalRouter, readMediaLive } from '../src/endpoints/media/mediaInternal';
import { adminR2Badge, adminR2Detail } from '../src/lib/admin/directory';
import { toVideoFailure } from '../src/lib/media/failures';
import { studioVideoStatus } from '@al-ummah/shared-types';
import { hasBunnyCopy, planFor, retryVideo } from '../src/lib/processing/retry';
import { bunnyCopyRefused, usableBunnyRef } from '../src/lib/media/source-changed';
import { lengthLimitApplies } from '../src/lib/uploads/owner-limits';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';

/** Media bucket fake: bodies as strings, R2-like get().body and list(). */
class MediaBucket {
	store = new Map<string, string>();
	async get(key: string) {
		const v = this.store.get(key);
		return v === undefined ? null : { key, body: v, httpMetadata: { contentType: 'x' } };
	}
	async put(key: string, value: string) {
		this.store.set(key, String(value));
		return { key };
	}
	async delete(keys: string | string[]) {
		for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
	}
	async list(opts: { prefix?: string; cursor?: string; limit?: number } = {}) {
		const keys = [...this.store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix)).sort();
		return { objects: keys.map((key) => ({ key })), truncated: false, cursor: undefined };
	}
}

const RESULT: TranscodeResult = {
	rungs: [{ name: '360p', width: 640, height: 360, maxrate: 800000, bytes: 10, segments: 1 }],
	objects: 5,
	bytes: 100,
	durationSeconds: 30,
	source: { width: 640, height: 360, durationSeconds: 30, bytes: 1000, hasAudio: true },
	timings: { downloadMs: 1, transcodeMs: 2, uploadMs: 3, totalMs: 6 },
	thumbnail: 'thumb.jpg',
};

function setup(video: Record<string, unknown> = {}) {
	clearDeliverySettingsCache();
	const videos = new MemoryBucket({ [ID]: videoFixture({ id: ID, uploadStatus: 'processing', ...video }) });
	const env = {
		videos,
		global_settings: new MemoryBucket(),
		MEDIA: new MediaBucket(),
		MEDIA_PRIVATE: new MediaBucket(),
		TRANSCODE_QUEUE: new MemoryQueue(),
		PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		MEDIA_SIGN_KEY: 'sign-key',
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
		bunny_hostname: 'vz-cb79844a-c5d.b-cdn.net',
	};
	return { env: env as never as Parameters<typeof enqueueTranscode>[0] & Record<string, any>, videos, raw: env };
}

const ev = (job: TranscodeJobMessage, over: Partial<TranscodeJobEvent>): TranscodeJobEvent => ({
	videoId: ID,
	jobId: job.jobId,
	type: 'started',
	at: '2026-11-11T10:00:00.000Z',
	attempt: 1,
	...over,
});

describe('R2 dual write', () => {
	it('bulk retry enqueues a failed transcode only once and leaves it failed if the send fails', async () => {
		const { env, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		const job = videos.read(ID).r2;
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', error: 'container_stopped', final: true }));
		const refusing = { ...env, TRANSCODE_QUEUE: { send: async () => { throw new Error('queue down'); } } } as typeof env;
		const opts = { force: true, onlyFailed: true };
		assert.equal((await enqueueTranscode(refusing, ID, 'retry', opts)).queued, false);
		assert.equal(videos.read(ID).r2.status, 'failed');
		assert.equal(videos.read(ID).r2.jobId, job.jobId);
		const results = await Promise.all([enqueueTranscode(env, ID, 'retry', opts), enqueueTranscode(env, ID, 'retry', opts)]);
		assert.equal(results.filter((result) => result.queued).length, 1);
		assert.equal(videos.read(ID).r2.status, 'queued');
	});

	beforeEach(() => clearDeliverySettingsCache());

	it('queues one transcode per upload with the access the video needs, and never twice', async () => {
		const { env, raw, videos } = setup({ isPublic: false });
		assert.equal((await enqueueTranscode(env, ID, 'upload')).queued, true);
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		assert.equal(job.access, 'priv');
		assert.match(job.rev, /^[a-z0-9]{16}$/);
		assert.equal(videos.read(ID).r2.status, 'queued');
		assert.equal((await enqueueTranscode(env, ID, 'upload')).queued, false);
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, 1);
	});

	it('does nothing when the queue is unbound or transcoding is switched off (Bunny path unaffected)', async () => {
		const { env, raw } = setup();
		assert.equal((await enqueueTranscode({ ...env, TRANSCODE_QUEUE: undefined }, ID, 'upload')).queued, false);
		await writeDeliverySettings(env, { transcode: false }, 'admin-1');
		// The legacy switch's transcode: false migrates to ingest [bunny] (lib/media/settings.ts)
		assert.equal((await enqueueTranscode(env, ID, 'upload')).why, 'R2 does not take this video');
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, 0);
	});

	it('skips uploads of E2E run accounts (container time is not free)', async () => {
		const { env, raw } = setup();
		(env as Record<string, unknown>).profiles = new MemoryBucket({ 'u-e2e': { email: 'e2e+123-1-studio@e2e.alummahnow.net' }, 'u-real': { email: 'someone@example.com' } });
		assert.equal((await enqueueTranscode(env, ID, 'upload', { uploaderId: 'u-e2e' })).why, 'E2E run account');
		assert.equal((await enqueueTranscode(env, ID, 'upload', { uploaderId: 'u-real' })).queued, true);
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, 1);
	});

	it('still transcodes the release gate\'s run account (…-media-gate, #960)', async () => {
		const { env, raw } = setup();
		(env as Record<string, unknown>).profiles = new MemoryBucket({
			'u-gate': { email: 'e2e+123-1-rel-abc123-media-gate@e2e.alummahnow.net' },
			'u-other': { email: 'e2e+123-1-media-gate-not@e2e.alummahnow.net' },
		});
		assert.equal((await enqueueTranscode(env, ID, 'upload', { uploaderId: 'u-other' })).why, 'E2E run account');
		assert.equal((await enqueueTranscode(env, ID, 'upload', { uploaderId: 'u-gate' })).queued, true);
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, 1);
	});

	it('applies started → ready, ignores stale jobs, and exposes signed private URLs', async () => {
		const { env, raw, videos } = setup({ isPublic: false, fileSize: 1000, uploadedBytes: 1000 });
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		assert.equal((await applyJobEvent(env, undefined, ev(job, { jobId: 'other' }))).applied, false);
		await applyJobEvent(env, undefined, ev(job, { type: 'started' }));
		assert.equal(videos.read(ID).r2.status, 'transcoding');
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result: RESULT, containerSeconds: 42 }));
		const r2 = videos.read(ID).r2;
		assert.equal(r2.status, 'ready');
		assert.deepEqual(r2.rungs, [{ name: '360p', state: 'done' }], 'ready: every rung done');
		assert.deepEqual([videos.read(ID).fileSize, videos.read(ID).uploadedBytes], [1000, 1000], 'the size stays the uploaded file’s');
		assert.equal(r2.containerSeconds, 42);
		const urls = await r2Urls(env, videos.read(ID));
		assert.match(urls!.playUrl, new RegExp(`^https://media\\.qa\\.alummahnow\\.net/priv/\\d{10}\\.[A-Za-z0-9_-]{32}/${ID}/${r2.rev}/master\\.m3u8$`));
		// A late failure of the same job does not undo ready
		assert.equal((await applyJobEvent(env, undefined, ev(job, { type: 'failed', final: true, error: 'x' }))).applied, false);
	});

	it('a transient R2 put error is retried, not answered 500 (production 2026-12-01: put 10001/10043)', async () => {
		const { env, raw, videos } = setup({ isPublic: false });
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const put = videos.put.bind(videos);
		let failures = 2;
		(videos as unknown as { put: typeof put }).put = (async (...args: Parameters<typeof put>) => {
			if (failures > 0) {
				failures--;
				throw new Error(failures ? 'put: We encountered an internal error. Please try again. (10001)' : 'put: Please look at https://www.cloudflarestatus.com for issues or contact customer support. (10043)');
			}
			return put(...args);
		}) as typeof put;
		const app = createMediaInternalRouter();
		const res = await app.request('/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev(job, { type: 'started' })) }, env as never, { waitUntil() {}, passThroughOnException() {} } as never);
		assert.equal(res.status, 200);
		assert.equal(failures, 0);
		assert.equal(videos.read(ID).r2.status, 'transcoding');

		// Exhausted retries leave the event pending for the sender.
		failures = 10;
		const busy = await app.request('/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev(job, { type: 'ready', result: RESULT })) }, env as never, { waitUntil() {}, passThroughOnException() {} } as never);
		assert.equal(busy.status, 503);
		assert.equal(busy.headers.get('Retry-After'), String(STORAGE_BUSY_RETRY_AFTER_S));
		assert.equal(busy.headers.get('X-Error-Expected'), 'busy');
		assert.equal((await busy.json()).code, 'busy');
		assert.equal(videos.read(ID).r2.status, 'transcoding');
	});

	it('gives the owner the R2 state and a signed play URL whatever the delivery switch says (#960)', async () => {
		const { env, raw, videos } = setup({ isPublic: false });
		assert.equal(await ownerR2View(env, videos.read(ID)), undefined);
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const queued = await ownerR2View(env, videos.read(ID));
		assert.equal(queued!.status, 'queued');
		assert.deepEqual(queued!.renditions, []);
		assert.equal(queued!.playUrl, undefined);
		await applyJobEvent(env, undefined, ev(job, { type: 'started' }));
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result: RESULT, containerSeconds: 42 }));
		const ready = await ownerR2View(env, videos.read(ID));
		assert.equal(ready!.status, 'ready');
		assert.equal(ready!.access, 'priv');
		assert.deepEqual(ready!.renditions, RESULT.rungs.map((r) => r.name));
		assert.match(ready!.playUrl!, new RegExp(`^https://media\\.qa\\.alummahnow\\.net/priv/\\d{10}\\.[A-Za-z0-9_-]{32}/${ID}/${ready!.rev}/master\\.m3u8$`));
		// No costs or timings for the owner
		assert.equal((ready as Record<string, unknown>).containerSeconds, undefined);
	});

	it('keeps transcoding on a retryable failure and marks failed on the final one', async () => {
		const { env, raw, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', error: 'container_stopped', final: false }));
		assert.equal(videos.read(ID).r2.status, 'queued');
		assert.equal(videos.read(ID).r2.error, 'container_stopped');
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', error: 'source_missing', final: true, attempt: 3 }));
		assert.equal(videos.read(ID).r2.status, 'failed');
		assert.equal(videos.read(ID).r2.attempts, 3);
		// Admin retry starts a new job
		assert.equal((await enqueueTranscode(env, ID, 'retry', { force: true })).queued, true);
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, 2);
	});

	it('public URLs are plain', async () => {
		const { env } = setup();
		const urls = await r2Urls(env, { id: ID, r2: { status: 'ready', jobId: 'j', rev: 'abcdefgh12345678', access: 'pub', attempts: 1, queuedAt: 'x' } });
		assert.equal(urls!.playUrl, `https://media.qa.alummahnow.net/pub/${ID}/abcdefgh12345678/master.m3u8`);
	});

	it('reads the source from Bunny\'s kept original', async () => {
		const { env } = setup();
		assert.equal(await sourceUrl(env, ID), `https://vz-cb79844a-c5d.b-cdn.net/${ID}/original`);
		// Token-auth libraries: directory token in the path (Bunny refuses the query-form token there), MP4 fallbacks after the original
		const { sourceCandidates } = await import('../src/lib/media/r2-delivery');
		const signed = await sourceCandidates({ ...env, BUNNY_SIGN_URLS: 'true', BUNNY_TOKEN_KEY: 'k' } as never, ID);
		// No Bunny answer here (no API key in the test env): the original, then every MP4 fallback, highest first
		assert.equal(signed.length, 8);
		assert.match(signed[0], new RegExp(`^https://vz-cb79844a-c5d\\.b-cdn\\.net/bcdn_token=[^&]+&expires=\\d+&token_path=%2F${ID}%2F/${ID}/original$`));
		assert.ok(signed[3].endsWith(`/${ID}/play_1080p.mp4`));
	});

	it('ranks sources from what Bunny reports: original only when kept, MP4s at its resolutions, 1080p first', async () => {
		const { sourceFiles } = await import('../src/lib/media/r2-delivery');
		assert.deepEqual(sourceFiles({ hasOriginal: true, availableResolutions: '360p,480p,720p,240p,1080p' }), ['original', 'play_1080p.mp4', 'play_720p.mp4', 'play_480p.mp4', 'play_360p.mp4', 'play_240p.mp4']);
		// Uploaded before Keep originals: straight to the best MP4
		assert.deepEqual(sourceFiles({ hasOriginal: false, availableResolutions: '240p,360p' }), ['play_360p.mp4', 'play_240p.mp4']);
		assert.equal(sourceFiles(null)[0], 'original');
	});
});

describe('re-encoding a published rendition', () => {
	const rev = '0123456789abcdef';
	const readyAt = '2026-11-10T10:00:00.000Z';
	const result = { ...RESULT, mp4: { file: 'video.mp4', rung: '360p', width: 640, height: 360, bytes: 20 } };
	const ready = { status: 'ready', rev, access: 'pub', result, readyAt, jobId: 'old', attempts: 1, queuedAt: readyAt };
	const oldMaster = `pub/${ID}/${rev}/master.m3u8`;

	function existing(overrides: Record<string, unknown> = {}) {
		const state = setup({
			uploadStatus: 'ready',
			r2: ready,
			media: { providers: { r2: { ref: ID, status: 'ready', readyAt } } },
			thumbnailUrl: `https://media.qa.alummahnow.net/pub/${ID}/${rev}/thumb.jpg`,
			...overrides,
		});
		state.raw.MEDIA.store.set(oldMaster, '#EXTM3U');
		return state;
	}

	async function deliver(env: ReturnType<typeof existing>['env'], body: unknown, now: number) {
		let acked = false;
		await handleMediaRenditionBatch({
			messages: [{ body, attempts: 1, ack() { acked = true; }, retry() { assert.fail('maintenance retried'); } }],
		}, env, now);
		assert.equal(acked, true);
	}

	it('keeps R2 playback, the automatic frame, the public MP4 and ready metadata while the new job runs', async () => {
		const { env, raw, videos } = existing();
		await writeDeliverySettings(env, { mode: 'r2' }, 'admin');
		assert.equal((await enqueueTranscode(env, ID, 'retry', { force: true })).queued, true);
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		for (const status of ['queued', 'transcoding']) {
			if (status === 'transcoding') await applyJobEvent(env, undefined, ev(job, { type: 'started' }));
			const video = videos.read(ID);
			assert.equal(video.r2.status, status);
			assert.equal((await choosePlayback(env, video)).sources[0]?.playUrl, `https://${env.MEDIA_PUBLIC_HOST}/${oldMaster}`);
			const view = await withPlayback(env, video, { thumbnailUrl: video.thumbnailUrl, thumbnailSizes: { old: 'old' }, playUrl: undefined, contentUrl: undefined });
			assert.equal(view.playUrl, `https://${env.MEDIA_PUBLIC_HOST}/${oldMaster}`);
			assert.equal(view.contentUrl, `https://${env.MEDIA_PUBLIC_HOST}/pub/${ID}/${rev}/video.mp4`);
			assert.equal(view.thumbnailSizes, undefined, 'recognizes the kept automatic frame');
			assert.equal(publicMp4Path(video), `pub/${ID}/${rev}/video.mp4`);
			assert.equal(videoProviderRecords(video)[0]?.readyAt, readyAt);
			const owner = await ownerR2View(env, video);
			assert.equal(owner?.status, status);
			assert.equal(owner?.rev, rev);
			assert.equal(owner?.readyAt, readyAt);
			assert.deepEqual(owner?.renditions, ['360p']);
		}
	});

	it('switches playback to the ready encode while keeping previously issued URLs alive', async () => {
		const { env, raw, videos } = existing();
		await writeDeliverySettings(env, { mode: 'r2' }, 'admin');
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const newMaster = `pub/${ID}/${job.rev}/master.m3u8`;
		raw.MEDIA.store.set(newMaster, '#EXTM3U');
		const beforeCutover = Date.now();
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result }));
		assert.equal((await choosePlayback(env, videos.read(ID))).sources[0]?.playUrl, `https://${env.MEDIA_PUBLIC_HOST}/${newMaster}`);
		assert.equal(videos.read(ID).r2.previous, undefined);
		assert.equal(raw.MEDIA.store.has(oldMaster), true);
		const { deleteAfter } = videos.read(ID).r2.retired[0];
		assert.ok(deleteAfter >= beforeCutover + (MEDIA_MAX_EDGE_TTL_SECONDS + 3600) * 1000);
		const retirement = raw.PROCESSING_CHECK_QUEUE.messages[0];
		assert.equal(retirement.kind, 'media-retire');
		await deliver(env, retirement, deleteAfter - 1);
		assert.equal(raw.MEDIA.store.has(oldMaster), true);
		assert.deepEqual(raw.PROCESSING_CHECK_QUEUE.messages[1], retirement);
		await deliver(env, retirement, deleteAfter);
		await deliver(env, retirement, deleteAfter);
		assert.equal(videos.read(ID).r2.retired, undefined);
		assert.equal(raw.MEDIA.store.has(oldMaster), false);
		assert.equal(raw.MEDIA.store.has(newMaster), true);
	});

	it('keeps the private copy playing until the new public encode has moved under a hold', async () => {
		const { env, raw, videos } = existing();
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await videos.put(ID, JSON.stringify({ ...videos.read(ID), isHidden: true }));
		await onVideoWritten(env, videos.read(ID));
		await moveMedia(env, raw.PROCESSING_CHECK_QUEUE.messages.shift());
		const newPublic = `pub/${ID}/${job.rev}/master.m3u8`;
		raw.MEDIA.store.set(newPublic, '#EXTM3U');
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result }));
		assert.match((await r2Urls(env, videos.read(ID)))!.playUrl, new RegExp(`/${rev}/master`));
		assert.equal(videos.read(ID).r2.previous.access, 'priv');
		await moveMedia(env, raw.PROCESSING_CHECK_QUEUE.messages.shift());
		assert.match((await r2Urls(env, videos.read(ID)))!.playUrl, new RegExp(`/${job.rev}/master`));
		assert.equal(videos.read(ID).r2.previous, undefined);
		assert.equal(raw.MEDIA.store.has(newPublic), false);
		assert.equal(raw.MEDIA_PRIVATE.store.has(`priv/${ID}/${rev}/master.m3u8`), true);
	});

	it('revokes the retired public copy immediately when the video goes private after cutover', async () => {
		const { env, raw, videos } = existing();
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const newPublic = `pub/${ID}/${job.rev}/master.m3u8`;
		raw.MEDIA.store.set(newPublic, '#EXTM3U');
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result }));
		const { deleteAfter } = videos.read(ID).r2.retired[0];
		await videos.put(ID, JSON.stringify({ ...videos.read(ID), isPublic: false }));
		await onVideoWritten(env, videos.read(ID));
		const immediate = raw.PROCESSING_CHECK_QUEUE.messages.slice(1);
		assert.deepEqual(immediate.map((msg) => msg.kind).sort(), ['media-move', 'media-retire']);
		for (const msg of immediate) await deliver(env, msg, deleteAfter - 60_000);
		assert.equal(raw.MEDIA.store.has(oldMaster), false);
		assert.equal(raw.MEDIA.store.has(newPublic), false);
		assert.equal(raw.MEDIA_PRIVATE.store.has(`priv/${ID}/${job.rev}/master.m3u8`), true);
	});

	it('waits for direct revocation of the retired copy during a full queue outage', async (t) => {
		const { env, raw, videos } = existing();
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result }));
		t.mock.method(raw.PROCESSING_CHECK_QUEUE, 'send', async () => {
			throw new Error('queue unavailable');
		});

		env.MEDIA_CDN_API_TOKEN = 'purge-token';
		let purged = false;
		t.mock.method(globalThis, 'fetch', async () => {
			await setImmediate();
			purged = true;
			return new Response('{}');
		});

		await videos.put(ID, JSON.stringify({ ...videos.read(ID), isPublic: false }));
		await onVideoWritten(env, videos.read(ID));

		assert.equal(purged, true);
		assert.equal(raw.MEDIA.store.has(oldMaster), false);
		assert.equal(videos.read(ID).r2.retired, undefined);
	});

	it('sweeps a retired public copy when both enqueue and the direct revocation failed', async (t) => {
		const { env, raw, videos } = existing();
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result }));
		t.mock.method(raw.PROCESSING_CHECK_QUEUE, 'send', async () => {
			throw new Error('queue unavailable');
		});
		const put = raw.global_settings.put.bind(raw.global_settings);
		t.mock.method(raw.global_settings, 'put', async (key: string, value: string) => {
			await setImmediate();
			return put(key, value);
		});
		const remove = raw.MEDIA.delete.bind(raw.MEDIA);
		let storageUnavailable = true;
		t.mock.method(raw.MEDIA, 'delete', async (keys: string[]) => {
			if (storageUnavailable) throw new Error('R2 unavailable');
			await remove(keys);
		});

		await videos.put(ID, JSON.stringify({ ...videos.read(ID), csamTakedown: { at: 'now' } }));
		await onVideoWritten(env, videos.read(ID));
		assert.equal(raw.MEDIA.store.has(oldMaster), true);
		assert.equal(raw.global_settings.store.size, 1, 'the pending revocation survives the hook');

		await sweepPublicRenditionRevocations(env);
		assert.equal(raw.global_settings.store.size, 1, 'a failed sweep keeps the pending revocation');
		await videos.delete(ID);
		storageUnavailable = false;
		await sweepPublicRenditionRevocations(env);
		assert.equal(raw.MEDIA.store.has(oldMaster), false);
		assert.equal(raw.global_settings.store.size, 0);
	});

	it('keeps the audio package tied to the served revision and falls back to its old HLS master on legacy records', async () => {
		const { env, raw, videos } = existing({
			isPublic: false,
			r2: { ...ready, access: 'priv' },
			audioPackage: { rev, access: 'priv', master: 'master_a1.m3u8', trackIds: ['orig', 't123456'] },
			audioTracks: [{ id: 'orig' }, { id: 't123456', status: 'ready' }],
		});
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', final: true, error: 'encoder failed' }));
		const video = videos.read(ID);
		assert.match((await r2Urls(env, video))!.playUrl, /priv\/[^/]+\/[^/]+\/0123456789abcdef\/master_a1\.m3u8$/);
		video.r2.previous = { rev, access: 'priv' };
		delete video.audioPackage;
		assert.match((await r2Urls(env, video))!.playUrl, /priv\/[^/]+\/[^/]+\/0123456789abcdef\/master\.m3u8$/);
	});

	it('keeps the old copy through a final failure and another retry', async () => {
		const { env, raw, videos } = existing();
		await writeDeliverySettings(env, { mode: 'r2' }, 'admin');
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', final: true, error: 'encoder failed' }));
		const video = videos.read(ID);
		assert.equal(video.uploadStatus, 'ready');
		assert.equal(video.media.providers.r2.status, 'ready');
		assert.equal(adminR2Badge(video)?.status, 'failed');
		assert.equal((await ownerR2View(env, video))?.error, 'encoder failed');
		assert.equal((await choosePlayback(env, video)).sources[0]?.playUrl, `https://${env.MEDIA_PUBLIC_HOST}/${oldMaster}`);
		assert.equal(raw.PROCESSING_CHECK_QUEUE.messages.length, 0);
		await enqueueTranscode(env, ID, 'retry', { force: true });
		assert.equal(videos.read(ID).r2.previous.rev, rev);
		assert.equal((await applyJobEvent(env, undefined, ev(job, { type: 'ready', result }))).why, 'stale job');
		assert.equal(raw.MEDIA.store.has(oldMaster), true);
	});

	it('reports a failed re-encode with an admin Retry action', async (t) => {
		const { env, raw } = existing();
		Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'key' });
		let report: unknown;
		t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
			if (init?.body) report = JSON.parse(String(init.body));
			return new Response('{}');
		});
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const waits: Promise<unknown>[] = [];
		await applyJobEvent(env, { waitUntil: (p) => { waits.push(p); } }, ev(job, { type: 'failed', final: true, error: 'source_changed' }));
		await Promise.all(waits);
		assert.match(JSON.stringify(report), /"retry":.*"path":"\/internal\/media\/retry"/);
	});

	it('moves the kept rendition when a review hold arrives, including on a failed job', async () => {
		const { env, raw, videos } = existing();
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await videos.put(ID, JSON.stringify({ ...videos.read(ID), review: { status: 'in_review' } }));
		assert.equal(await r2Urls(env, videos.read(ID)), null, 'stops handing out the public URL immediately');
		assert.equal(accessDrift(videos.read(ID)), 'priv');
		assert.equal(await queueMediaMove(env, ID, 'priv'), true);
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', final: true, error: 'encoder failed' }));
		assert.equal(await moveMedia(env, raw.PROCESSING_CHECK_QUEUE.messages[0]), 'moved');
		assert.equal(raw.MEDIA.store.has(oldMaster), false);
		assert.equal(raw.MEDIA_PRIVATE.store.has(`priv/${ID}/${rev}/master.m3u8`), true);
		assert.match((await r2Urls(env, videos.read(ID)))!.playUrl, new RegExp(`/priv/\\d{10}\\.[A-Za-z0-9_-]{32}/${ID}/${rev}/master\\.m3u8$`));
		assert.equal(publicMp4Path(videos.read(ID)), null);
	});
});

describe('access follows visibility', () => {
	it('private, draft, hidden, deleted and scheduled videos are never in the public bucket', () => {
		assert.equal(desiredAccess({}, 'rev'), 'pub');
		assert.equal(desiredAccess({ isPublic: false }, 'rev'), 'priv');
		assert.equal(desiredAccess({ isDraft: true }, 'rev'), 'priv');
		assert.equal(desiredAccess({ isHidden: true }, 'rev'), 'priv');
		assert.equal(desiredAccess({ isDeleted: true }, 'rev'), 'priv');
		assert.equal(desiredAccess({ scheduledPublishStatus: 'scheduled' }, 'rev'), 'priv');
	});

	it('moves a ready public rendition to the private bucket and switches the record', async () => {
		const rev = 'abcdefgh12345678';
		const { env, raw, videos } = setup({ isPublic: false, r2: { status: 'ready', jobId: 'j', rev, access: 'pub', attempts: 1, queuedAt: 'x', result: RESULT } });
		raw.MEDIA.store.set(`pub/${ID}/${rev}/master.m3u8`, '#EXTM3U');
		raw.MEDIA.store.set(`pub/${ID}/${rev}/360p/seg_00000.m4s`, 'seg');
		assert.equal(accessDrift(videos.read(ID)), 'priv');
		assert.equal(await queueMediaMove(env, ID, 'priv'), true);
		const msg = raw.PROCESSING_CHECK_QUEUE.messages[0] as MediaMoveMessage;
		assert.equal(accessDrift(videos.read(ID)), null, 'a running move is not queued again');
		assert.equal(await moveMedia(env, msg), 'moved');
		assert.equal(videos.read(ID).r2.access, 'priv');
		assert.equal(videos.read(ID).r2.moving, undefined);
		assert.deepEqual([...raw.MEDIA.store.keys()], []);
		assert.deepEqual([...raw.MEDIA_PRIVATE.store.keys()].sort(), [`priv/${ID}/${rev}/360p/seg_00000.m4s`, `priv/${ID}/${rev}/master.m3u8`]);
		assert.equal(await moveMedia(env, msg), 'stale', 'a redelivered move is dropped');
	});

	describe('the clear files of a video that was checked for women', () => {
		const rev = 'abcdefgh12345678';
		const ready = (access: string, over = {}) => ({ status: 'ready', jobId: 'j', rev, access, attempts: 1, queuedAt: 'x', result: RESULT, ...over });

		it('are public only for the encode in which no woman was found; a doubt is private', () => {
			const none = { of: rev, result: 'none' as const };
			assert.equal(desiredAccess({ womenBlur: none }, rev), 'pub');
			assert.equal(desiredAccess({ womenBlur: none }, 'anewencode123456'), 'priv', 'an encode nobody checked');
			assert.equal(desiredAccess({ womenBlur: none, isPublic: false }, rev), 'priv', 'a private video stays private');
			for (const womenBlur of [{ of: rev }, { of: rev, result: 'women' }, { result: 'none' }, {}, 'x', 0, false, []]) {
				assert.equal(desiredAccess({ womenBlur }, rev), 'priv', JSON.stringify(womenBlur));
			}
			for (const womenBlur of [undefined, null]) assert.equal(desiredAccess({ womenBlur }, rev), 'pub', 'no record: as always');
		});

		it('leave the public folder when the record is written, and come back when it says no woman', async () => {
			const files = ['master.m3u8', 'thumb.jpg', 'preview.webp', 'video.mp4', '360p/seg_00000.m4s', 'a/orig/index.m3u8'];
			const { env, raw, videos } = setup({ uploadStatus: 'ready', r2: ready('pub'), womenBlur: { of: rev, result: 'women' } });
			for (const file of files) raw.MEDIA.store.set(`pub/${ID}/${rev}/${file}`, 'x');
			await onVideoWritten(env, videos.read(ID));
			assert.equal(await moveMedia(env, raw.PROCESSING_CHECK_QUEUE.messages[0] as MediaMoveMessage), 'moved');
			assert.deepEqual([...raw.MEDIA.store.keys()], [], 'nothing is left at a fixed address');
			assert.equal(raw.MEDIA_PRIVATE.store.size, files.length);
			assert.match((await r2Urls(env, videos.read(ID)))!.playUrl, /\/priv\/\d{10}\./, 'and the video plays by a signed address');
			assert.equal(publicMp4Path(videos.read(ID)), null);

			await videos.put(ID, JSON.stringify({ ...videos.read(ID), womenBlur: { of: rev, result: 'none' } }));
			await onVideoWritten(env, videos.read(ID));
			assert.equal(await moveMedia(env, raw.PROCESSING_CHECK_QUEUE.messages[1] as MediaMoveMessage), 'moved');
			assert.equal(raw.MEDIA.store.size, files.length);
			assert.equal(raw.MEDIA_PRIVATE.store.size, 0);
		});

		it('of two encodes, the unchecked one goes and the checked one stays', async () => {
			const old = 'oldchecked123456';
			const { env, raw, videos } = setup({
				uploadStatus: 'ready', womenBlur: { of: old, result: 'none' },
				r2: ready('pub', { previous: { rev: old, access: 'pub', result: RESULT, readyAt: 'x' } }),
			});
			assert.equal(accessDrift(videos.read(ID)), 'priv');
			raw.MEDIA.store.set(`pub/${ID}/${rev}/master.m3u8`, 'new');
			raw.MEDIA.store.set(`pub/${ID}/${old}/master.m3u8`, 'old');
			await queueMediaMove(env, ID, 'priv');
			assert.equal(await moveMedia(env, raw.PROCESSING_CHECK_QUEUE.messages[0] as MediaMoveMessage), 'moved');
			assert.deepEqual([...raw.MEDIA.store.keys()], [`pub/${ID}/${old}/master.m3u8`]);
			assert.equal(accessDrift(videos.read(ID)), null);
		});

		it('a replaced public encode that was never cleared is revoked at once, not after the grace period', async () => {
			const old = 'oldencode1234567';
			const { env, raw, videos } = setup({
				uploadStatus: 'ready', womenBlur: { of: rev, result: 'women' },
				r2: ready('priv', { retired: [{ rev: old, access: 'pub', deleteAfter: Date.now() + 86_400_000 }] }),
			});
			raw.MEDIA.store.set(`pub/${ID}/${old}/master.m3u8`, 'old');
			await onVideoWritten(env, videos.read(ID));
			await handleMediaRenditionBatch({ messages: raw.PROCESSING_CHECK_QUEUE.messages.map((body) => ({ body, attempts: 1, ack() {}, retry() {} })) }, env);
			assert.deepEqual([...raw.MEDIA.store.keys()], []);
		});

		it('a re-encode of a checked video starts private', async () => {
			const { env, raw, videos } = setup({ uploadStatus: 'ready', r2: ready('pub'), womenBlur: { of: rev, result: 'none' } });
			await enqueueTranscode(env, ID, 'retry', { force: true });
			assert.equal((raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage).access, 'priv');
			assert.deepEqual(videos.read(ID).womenBlur, { of: rev, result: 'none' });
		});

		it('a new upload starts private with a waiting record while the feature is on, and as today while it is off', async () => {
			for (const on of [true, false]) {
				forgetFeatureSwitches();
				forgetBlurWomen();
				const { env, raw, videos } = setup();
				const sql = new SqliteD1();
				sql.db.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('blurWomen', ?, 1, 'admin', 'now')").run(on ? 1 : 0);
				await enqueueTranscode({ ...env, SEARCH_DB: sql } as never, ID, 'upload');
				const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
				assert.equal(job.access, on ? 'priv' : 'pub');
				assert.deepEqual(videos.read(ID).womenBlur, on ? { of: job.rev } : undefined);
			}
			forgetFeatureSwitches();
			forgetBlurWomen();
		});
	});

	it('purge removes every object of the video in both buckets', async () => {
		const { env, raw } = setup();
		raw.MEDIA.store.set(`pub/${ID}/r1/master.m3u8`, 'a');
		raw.MEDIA_PRIVATE.store.set(`priv/${ID}/r2/master.m3u8`, 'b');
		raw.MEDIA.store.set('pub/other-video-1234/r1/master.m3u8', 'c');
		// A Studio export with the notes that belong to it
		const exportId = crypto.randomUUID();
		for (const key of [studioExportSpecKey(ID, exportId), studioExportReplacedKey(ID, exportId), studioNewestExportKey(ID)]) raw.MEDIA_PRIVATE.store.set(key, '{}');
		raw.MEDIA_PRIVATE.store.set(studioNewestExportKey('other-video-1234'), '{}');
		assert.equal(await purgeVideoMedia(env, ID), 5);
		assert.deepEqual([...raw.MEDIA_PRIVATE.store.keys()], [studioNewestExportKey('other-video-1234')]);
		assert.deepEqual([...raw.MEDIA.store.keys()], ['pub/other-video-1234/r1/master.m3u8']);
	});

	it('a stuck job the sweep re-queues flags the admin, keyed like a failure so ready resolves it', () => {
		const now = Date.parse('2026-11-15T03:00:00Z');
		const n = stuckJobNotice({ id: ID, r2: { status: 'queued', jobId: 'job-9', rev: 'r', access: 'pub', attempts: 0, queuedAt: '2026-11-15T01:45:00Z' } as never }, now);
		assert.equal(n.key, `media-transcode:${ID}`);
		assert.match(n.title, /stuck queued/);
		assert.equal(n.extra.minutes, 75);
		assert.deepEqual(n.retry, { kind: 'service', service: 'api-videos', path: '/internal/media/retry', body: { videoId: ID } });
		const t = stuckJobNotice({ id: ID, r2: { status: 'transcoding', jobId: 'job-9', rev: 'r', access: 'pub', attempts: 1, queuedAt: '2026-11-14T18:00:00Z', startedAt: '2026-11-14T20:00:00Z' } as never }, now);
		assert.equal(t.extra.minutes, 420);
	});
	it('the sweep re-queues stuck jobs and moves drifted ones', () => {
		const now = Date.parse('2026-11-11T12:00:00Z');
		const base = { jobId: 'j', rev: 'r', access: 'pub' as const, attempts: 0 };
		assert.equal(sweepVerdict({ id: ID, r2: { ...base, status: 'queued', queuedAt: '2026-11-11T10:00:00Z' } }, now), 'requeue');
		assert.equal(sweepVerdict({ id: ID, r2: { ...base, status: 'queued', queuedAt: '2026-11-11T11:30:00Z' } }, now), null);
		assert.equal(sweepVerdict({ id: ID, isPublic: false, r2: { ...base, status: 'ready', queuedAt: 'x' } }, now), 'move');
		// Every slot of the admin's limit busy: a long wait is its turn coming, not a lost job
		assert.equal(sweepVerdict({ id: ID, r2: { ...base, status: 'queued', queuedAt: '2026-11-11T10:00:00Z' } }, now, true), null);
		assert.equal(sweepVerdict({ id: ID, r2: { ...base, status: 'transcoding', queuedAt: '2026-11-11T02:00:00Z', startedAt: '2026-11-11T03:00:00Z' } }, now, true), 'requeue');
	});
	it('a long attempt that keeps reporting progress is not stuck (the transcoder allows up to 24 h)', () => {
		const now = Date.parse('2026-11-11T12:00:00Z');
		const running = { jobId: 'j', rev: 'r', access: 'pub' as const, attempts: 1, status: 'transcoding' as const, queuedAt: '2026-11-11T01:00:00Z', startedAt: '2026-11-11T01:05:00Z' };
		// 11 h since it started, progress 10 min ago: still working
		assert.equal(sweepVerdict({ id: ID, r2: { ...running, progressAt: '2026-11-11T11:50:00Z' } }, now), null);
		// No progress for over 6 h: stuck, and the notice counts from the last word
		assert.equal(sweepVerdict({ id: ID, r2: { ...running, progressAt: '2026-11-11T05:00:00Z' } }, now), 'requeue');
		assert.equal(stuckJobNotice({ id: ID, r2: { ...running, progressAt: '2026-11-11T05:00:00Z' } as never }, now).extra.minutes, 420);
		// A progress time from before the start (or unreadable) is not word from this attempt
		assert.equal(sweepVerdict({ id: ID, r2: { ...running, progressAt: '2026-11-11T00:00:00Z' } }, now), 'requeue');
		assert.equal(sweepVerdict({ id: ID, r2: { ...running, progressAt: 'x' } }, now), 'requeue');
	});
	it('a progress event touches media_jobs at most once an hour', () => {
		const at = '2026-11-11T12:00:00.000Z';
		assert.equal(progressTouchDue(undefined, at), true);
		assert.equal(progressTouchDue('x', at), true);
		assert.equal(progressTouchDue(new Date(Date.parse(at) - PROGRESS_TOUCH_MS + 1000).toISOString(), at), false);
		assert.equal(progressTouchDue(new Date(Date.parse(at) - PROGRESS_TOUCH_MS).toISOString(), at), true);
	});
});

describe('media job sweep', () => {
	const now = Date.now();
	const stale = new Date(now - 7 * 60 * 60 * 1000).toISOString();

	it('cancels stuck jobs for missing and soft-deleted videos and excludes them from running', async () => {
		const { env, raw } = setup({ isDeleted: true });
		const db = new SqliteD1();
		const full = { ...env, SEARCH_DB: db } as never;
		const missing = '2b192987-11f7-4e4f-a35d-d5c9d39860e8';
		const insert = db.db.prepare(
			'INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
		);
		insert.run(ID, 'deleted-job', 'queued', 'pub', stale, stale);
		insert.run(missing, 'missing-job', 'transcoding', 'pub', stale, stale);

		assert.deepEqual(await sweepMediaJobs(full, now), { requeued: 0, moved: 0, failed: 0 });
		const rows = db.db.prepare('SELECT status, failed_at, updated_at FROM media_jobs ORDER BY video_id').all();
		const at = new Date(now).toISOString();
		assert.equal(rows.length, 2);
		for (const row of rows) assert.deepEqual({ ...row }, { status: 'cancelled', failed_at: at, updated_at: at });
		assert.deepEqual(raw.TRANSCODE_QUEUE.messages, []);

		await sweepMediaJobs(full, now + 1000);
		assert.deepEqual(db.db.prepare('SELECT status, failed_at, updated_at FROM media_jobs ORDER BY video_id').all(), rows);

		const summary = await createMediaInternalRouter().request('/summary', {}, full);
		assert.equal(summary.status, 200);
		const { result } = await summary.json() as { result: { jobs: { jobs: number; running: number } } };
		assert.equal(result.jobs.jobs, 2);
		assert.equal(result.jobs.running, 0);
	});

	it('does not re-queue a long transcode that keeps reporting progress', async () => {
		const { env, raw, videos } = setup();
		const db = new SqliteD1();
		const full = { ...env, SEARCH_DB: db } as never;
		await enqueueTranscode(full, ID, 'upload', { now: new Date(now - 10 * 60 * 60 * 1000) });
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const hoursAgo = (h: number) => new Date(now - h * 60 * 60 * 1000).toISOString();
		await applyJobEvent(full, undefined, ev(job, { type: 'started', at: hoursAgo(10) }));
		await applyJobEvent(full, undefined, ev(job, { type: 'progress', progress: 0.1, at: hoursAgo(9) }));
		// The row as a 10 h attempt leaves it: written long ago
		db.db.prepare('UPDATE media_jobs SET updated_at = ?1').run(stale);
		// Progress within the hour of the last touch: the record only, no D1 write
		await applyJobEvent(full, undefined, ev(job, { type: 'progress', progress: 0.2, at: hoursAgo(8.5) }));
		assert.equal(db.db.prepare('SELECT updated_at FROM media_jobs WHERE video_id = ?').get(ID)?.updated_at, stale);
		// An hour on: the row is touched, so the sweep does not take the job for stuck
		await applyJobEvent(full, undefined, ev(job, { type: 'progress', progress: 0.7, at: hoursAgo(0.2) }));
		assert.notEqual(db.db.prepare('SELECT updated_at FROM media_jobs WHERE video_id = ?').get(ID)?.updated_at, stale);
		assert.equal(videos.read(ID).r2.progressAt, hoursAgo(0.2));
		const sent = raw.TRANSCODE_QUEUE.messages.length;
		assert.deepEqual(await sweepMediaJobs(full, now), { requeued: 0, moved: 0, failed: 0 });
		// Even when its row is old (a lost touch), the record's progress time keeps it running
		db.db.prepare('UPDATE media_jobs SET updated_at = ?1').run(stale);
		assert.deepEqual(await sweepMediaJobs(full, now), { requeued: 0, moved: 0, failed: 0 });
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, sent);
		assert.equal(videos.read(ID).r2.status, 'transcoding');
	});

	// 2026-12-01 owner report: a job that keeps dying sat Queued or Transcoding forever (re-queued every hour)
	it('re-queues a stuck job a few times, counting, then fails it so it shows Failed with Retry', async (t) => {
		const reports: unknown[] = [];
		t.mock.method(globalThis, 'fetch', async (_u: string, init?: RequestInit) => {
			if (init?.body) reports.push(JSON.parse(String(init.body)));
			return new Response('{}');
		});
		const { env, raw, videos } = setup({ uploadStatus: 'processing', channelId: 'c1', media: { providers: { r2: { ref: ID, status: 'pending' } } } });
		Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k' });
		const db = new SqliteD1();
		const full = { ...env, SEARCH_DB: db } as never;
		const waits: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never;
		await enqueueTranscode(full, ID, 'upload', { now: new Date(now - 8 * 60 * 60 * 1000) });
		let at = now;
		for (let sweep = 1; sweep <= MAX_SWEEP_REQUEUES; sweep++) {
			// The job never answers: its row ages past the stuck limit
			db.db.prepare('UPDATE media_jobs SET queued_at = ?1, updated_at = ?1').run(stale);
			await videos.put(ID, JSON.stringify({ ...videos.read(ID), r2: { ...videos.read(ID).r2, queuedAt: new Date(at - 2 * 60 * 60 * 1000).toISOString() } }));
			assert.deepEqual(await sweepMediaJobs(full, at, ctx), { requeued: 1, moved: 0, failed: 0 });
			assert.equal(videos.read(ID).r2.status, 'queued');
			assert.equal(videos.read(ID).r2.sweeps, sweep);
			at += 60 * 60 * 1000;
		}
		db.db.prepare('UPDATE media_jobs SET queued_at = ?1, updated_at = ?1').run(stale);
		await videos.put(ID, JSON.stringify({ ...videos.read(ID), r2: { ...videos.read(ID).r2, queuedAt: new Date(at - 2 * 60 * 60 * 1000).toISOString() } }));
		const sent = raw.TRANSCODE_QUEUE.messages.length;
		assert.deepEqual(await sweepMediaJobs(full, at, ctx), { requeued: 0, moved: 0, failed: 1 });
		await Promise.all(waits);
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, sent, 'not queued again');
		const video = videos.read(ID);
		assert.equal(video.r2.status, 'failed');
		assert.match(video.r2.error, /^stalled: /);
		// R2 was its only copy: the video failed, in Studio too, with why (stalled, our side) and Retry on the Errors page
		assert.equal(video.uploadStatus, 'failed');
		assert.equal(studioVideoStatus(video), 'failed');
		const why = toVideoFailure(ID, video, null);
		assert.deepEqual([why?.where, why?.reason, why?.cause, why?.step], ['r2', 'stalled', 'ours', 'retry']);
		assert.equal(db.db.prepare('SELECT status FROM media_jobs WHERE video_id = ?').get(ID)?.status, 'failed');
		assert.match(JSON.stringify(reports), /"retry":.*"path":"\/internal\/media\/retry"/);
	});

	it('a sweep re-queue counts; any other queue starts the count again', async () => {
		const { env, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		await enqueueTranscode(env, ID, 'sweep', { force: true });
		await enqueueTranscode(env, ID, 'sweep', { force: true });
		assert.equal(videos.read(ID).r2.sweeps, 2);
		await enqueueTranscode(env, ID, 'retry', { force: true });
		assert.equal(videos.read(ID).r2.sweeps, undefined);
		const base = { jobId: 'j', rev: 'r', access: 'pub' as const, attempts: 0, status: 'queued' as const, queuedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString() };
		assert.equal(sweepVerdict({ id: ID, r2: { ...base, sweeps: MAX_SWEEP_REQUEUES - 1 } }, now), 'requeue');
		assert.equal(sweepVerdict({ id: ID, r2: { ...base, sweeps: MAX_SWEEP_REQUEUES } }, now), 'fail');
	});

	it('leaves a replacement job queued if it arrived during the video lookup', async (t) => {
		const { env, videos } = setup({ isDeleted: true });
		const db = new SqliteD1();
		db.db.prepare(
			`INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at) VALUES (?, 'old', 'queued', 'pub', ?, ?)`,
		).run(ID, stale, stale);
		const get = videos.get.bind(videos);
		t.mock.method(videos, 'get', (key: string) => {
			db.db.prepare("UPDATE media_jobs SET job_id = 'replacement' WHERE video_id = ?").run(key);
			return get(key);
		});

		await sweepMediaJobs({ ...env, SEARCH_DB: db } as never, now);
		const job = db.db.prepare('SELECT job_id, status FROM media_jobs WHERE video_id = ?').get(ID);
		assert.deepEqual({ ...job }, { job_id: 'replacement', status: 'queued' });
	});
});

describe('/internal/media', () => {
	it('serves the source URL and takes events', async () => {
		const { env, raw, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const app = createMediaInternalRouter();
		const src = await app.request(`/source/${ID}`, {}, env as never);
		assert.equal(src.status, 200);
		assert.equal(((await src.json()) as { url: string }).url, `https://vz-cb79844a-c5d.b-cdn.net/${ID}/original`);
		const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
		const res = await app.request('/events', { method: 'POST', body: JSON.stringify(ev(job, { type: 'ready', result: RESULT })), headers: { 'content-type': 'application/json' } }, env as never, ctx as never);
		assert.equal(res.status, 200);
		assert.equal(videos.read(ID).r2.status, 'ready');
		const bad = await app.request('/events', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }, env as never, ctx as never);
		assert.equal(bad.status, 400);
	});

	it('a ready event keeps where a pre-encode check failed and its message on the record (#2557)', async () => {
		const { env, raw, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const app = createMediaInternalRouter();
		const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
		const prebuilt = { used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503' };
		const res = await app.request('/events', { method: 'POST', body: JSON.stringify(ev(job, { type: 'ready', result: { ...RESULT, prebuilt } })), headers: { 'content-type': 'application/json' } }, env as never, ctx as never);
		assert.equal(res.status, 200, await res.clone().text());
		assert.deepEqual(videos.read(ID).r2.result.prebuilt, prebuilt);
	});

	it('requires an actor to change the delivery switch', async () => {
		const { env } = setup();
		const app = createMediaInternalRouter();
		assert.equal((await app.request('/settings', { method: 'PUT', body: JSON.stringify({ mode: 'r2' }) }, env as never)).status, 400);
		const ok = await app.request('/settings', { method: 'PUT', body: JSON.stringify({ mode: 'split', r2Percent: 25, actorId: 'admin-1' }) }, env as never);
		const saved = ((await ok.json()) as { result: { mode: string; r2Percent: number; updatedBy: string } }).result;
		assert.deepEqual([saved.mode, saved.r2Percent, saved.updatedBy], ['split', 25, 'admin-1']);
	});
});

describe('/internal/media/summary live figures', () => {
	function jobsDb(rows: { id: string; status: string; queuedAt: string }[]) {
		const db = new SqliteD1();
		for (const r of rows) {
			db.db
				.prepare('INSERT INTO media_jobs (video_id, job_id, status, access, attempts, queued_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
				.run(r.id, `job-${r.id}`, r.status, 'pub', r.queuedAt, r.queuedAt);
		}
		return db;
	}
	const rows = [
		{ id: 'v1', status: 'transcoding', queuedAt: '2026-11-11T11:00:00.000Z' },
		{ id: 'v2', status: 'queued', queuedAt: '2026-11-11T11:50:00.000Z' },
		{ id: 'v3', status: 'queued', queuedAt: '2026-11-11T11:45:00.000Z' },
		{ id: 'v4', status: 'ready', queuedAt: '2026-11-11T09:00:00.000Z' },
		{ id: 'v5', status: 'failed', queuedAt: '2026-11-11T08:00:00.000Z' },
		{ id: 'v6', status: 'queued', queuedAt: '2026-11-11T11:58:00.000Z' },
	];

	it('counts transcoding and queued jobs, the max, and the oldest wait', async () => {
		const now = Date.parse('2026-11-11T12:00:00.000Z');
		const live = await readMediaLive({ SEARCH_DB: jobsDb(rows), MEDIA_TRANSCODE_CEILING: '2' } as never, now);
		assert.equal(live.startTimes?.samples, 0, 'no start times recorded in this fake');
		assert.deepEqual({ ...live, startTimes: undefined }, {
			startTimes: undefined,
			transcoding: 1,
			queued: 3,
			rangeMin: 2,
			rangeMax: 2,
			ceiling: 2,
			oldestQueuedAt: '2026-11-11T11:45:00.000Z',
			oldestQueuedSeconds: 900,
			at: '2026-11-11T12:00:00.000Z',
		});
	});

	it('is zero with nothing running, and without the database', async () => {
		const empty = await readMediaLive({ SEARCH_DB: jobsDb([rows[3]!]), MEDIA_TRANSCODE_CEILING: '4' } as never);
		assert.deepEqual([empty.transcoding, empty.queued, empty.rangeMin, empty.rangeMax, empty.oldestQueuedAt, empty.oldestQueuedSeconds], [0, 0, 4, 4, null, null]);
		const unbound = await readMediaLive({} as never);
		// No setting and no ceiling: the default limit
		assert.deepEqual([unbound.transcoding, unbound.queued, unbound.rangeMin, unbound.rangeMax, unbound.ceiling], [0, 0, 4, 4, null]);
	});

	it('reads the ceiling from MEDIA_TRANSCODE_CEILING, null when unset or not a positive whole number', () => {
		assert.equal(transcodeCeilingOf('4'), 4);
		for (const bad of [undefined, '', '0', '-1', '2.5', 'two']) assert.equal(transcodeCeilingOf(bad), null, String(bad));
	});

	it('returns live with the summary, and alone with ?only=live', async () => {
		const { env } = setup();
		// The route reads the last N days from the real clock, so move the fixed rows to "now".
		const shift = Date.now() - Date.parse('2026-11-11T12:00:00.000Z');
		const recent = rows.map((r) => ({ ...r, queuedAt: new Date(Date.parse(r.queuedAt) + shift).toISOString() }));
		const full = { ...env, SEARCH_DB: jobsDb(recent), MEDIA_TRANSCODE_CEILING: '2' };
		const app = createMediaInternalRouter();
		const res = (await (await app.request('/summary?days=7', {}, full as never)).json()) as { result: Record<string, any> };
		assert.equal(res.result.days, 7);
		assert.equal(res.result.jobs.jobs, 6);
		assert.deepEqual([res.result.live.transcoding, res.result.live.queued, res.result.live.rangeMin, res.result.live.rangeMax], [1, 3, 2, 2]);
		const only = (await (await app.request('/summary?only=live', {}, full as never)).json()) as { result: Record<string, any> };
		assert.deepEqual(Object.keys(only.result), ['live']);
		assert.equal(only.result.live.queued, 3);
		const none = (await (await app.request('/summary', {}, { ...env, MEDIA_TRANSCODE_CEILING: '4' } as never)).json()) as { result: Record<string, any> };
		assert.deepEqual([none.result.jobs, none.result.live.transcoding, none.result.live.rangeMin, none.result.live.rangeMax], [null, 0, 4, 4]);
	});
});

describe('R2 state on the admin video views', () => {
	const failure = { stage: 'encode' as const, error: 'ffmpeg exited 1', attempt: 2, elapsedMs: 5000, at: '2026-11-11T10:00:00Z', stderrTail: ['x'] };

	it('the list badge carries status, progress and error only', () => {
		assert.equal(adminR2Badge({}), null);
		assert.equal(adminR2Badge({ r2: { status: 'bogus' } }), null);
		assert.deepEqual(adminR2Badge({ r2: { status: 'transcoding', progress: 0.4, jobId: 'j', result: RESULT } }), { status: 'transcoding', progress: 0.4 });
		assert.deepEqual(adminR2Badge({ r2: { status: 'failed', error: 'source_unavailable' } }), { status: 'failed', error: 'source_unavailable' });
	});

	it('the detail keeps the failure and the rung states, summarises the transcode result, drops the bookkeeping', () => {
		const rungs = [{ name: '360p', state: 'done' }, { name: '720p', state: 'failed' }];
		const detail = adminR2Detail({
			r2: { status: 'failed', jobId: 'j', rev: 'r', access: 'priv', attempts: 2, queuedAt: 'q', failedAt: 'f', error: 'ffmpeg exited 1', failure, containerSeconds: 90, rungs, result: { ...RESULT, source: { ...RESULT.source, file: 'play_720p.mp4' } }, previous: { rev: 'p', access: 'pub' } },
		});
		assert.deepEqual(detail, {
			status: 'failed', jobId: 'j', rev: 'r', access: 'priv', attempts: 2, queuedAt: 'q', failedAt: 'f', error: 'ffmpeg exited 1', failure, containerSeconds: 90, rungs,
			result: { rungs: [{ name: '360p', width: 640, height: 360, bytes: 10 }], source: { width: 640, height: 360, file: 'play_720p.mp4' }, timings: RESULT.timings },
		});
		assert.equal(adminR2Detail({ r2: null }), null);
	});

	it('the detail shows what became of Studio\'s pre-encoded renditions: used, or why not, where and the message (#2557)', () => {
		const at = (prebuilt: unknown) => adminR2Detail({ r2: { status: 'ready', jobId: 'j', rev: 'r', access: 'pub', attempts: 1, queuedAt: 'q', result: { ...RESULT, prebuilt } } })!.result!.prebuilt;
		assert.deepEqual(at({ used: true }), { used: true });
		assert.deepEqual(at({ used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503' }), { used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503' });
		assert.deepEqual(at({ used: false, reason: 'content_mismatch', rung: '360p' }), { used: false, reason: 'content_mismatch', rung: '360p' });
		assert.equal(at(undefined), undefined);
	});
});

// The delivery switch on the watch response: test/media-playback.spec.ts

describe('daily cost inputs', () => {
	it('recovers both analytics reads after HTTP and GraphQL rate limits', async (t) => {
		const { collectDeliveryCosts } = await import('../src/lib/media/costs');
		const search = new SqliteD1();
		const calls: Array<{ account: boolean; at: number }> = [];
		t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
			assert.equal(url, 'https://api.cloudflare.com/client/v4/graphql');
			calls.push({ account: JSON.parse(init.body as string).query.includes('accounts('), at: Date.now() });
			if (calls.length === 1) return new Response('Too many requests', { status: 429 });
			if (calls.length === 3) return Response.json({ errors: [{ message: 'Rate limited. Please wait and consider throttling your request speed' }] });
			return Response.json({ data: { viewer: {
				accounts: [{ r2OperationsAdaptiveGroups: [{ sum: { requests: 42 }, dimensions: { actionType: 'GetObject' } }] }],
				zones: [{ httpRequestsAdaptiveGroups: [{ count: 23 }] }],
			} } });
		});
		await collectDeliveryCosts({ SEARCH_DB: search as never, MEDIA_ANALYTICS_TOKEN: 'test' }, new Date('2026-11-27T03:17:30Z'));
		assert.deepEqual(calls.map((call) => call.account), [true, true, false, false]);
		assert.ok(calls.slice(1).every((call, index) => call.at - calls[index].at >= 950));
		const rows = search.db.prepare("SELECT metric, value FROM delivery_cost_daily WHERE metric IN ('class_b_ops', 'cdn_requests') ORDER BY metric").all();
		assert.deepEqual(rows.map(({ metric, value }) => [metric, value]), [['cdn_requests', 23], ['class_b_ops', 42]]);
	});

	for (const { name, retryAfter, rateLimited, offsets } of [
		{ name: 'Retry-After seconds', retryAfter: '6', rateLimited: 1, offsets: [0, 6000, 7000] },
		{ name: 'Retry-After HTTP-date', retryAfter: 'Fri, 27 Nov 2026 03:17:37 GMT', rateLimited: 1, offsets: [0, 7000, 8000] },
		{ name: 'Retry-After beyond the retry window', retryAfter: '31', rateLimited: 1, offsets: [0] },
		{ name: 'retry exhaustion', retryAfter: null, rateLimited: Infinity, offsets: [0, 1000, 3000, 7000, 15000] },
	]) {
		it(`paces daily analytics through ${name}`, async (t) => {
			const { collectDeliveryCosts } = await import('../src/lib/media/costs');
			const search = new SqliteD1();
			const now = new Date('2026-11-27T03:17:30Z');
			let elapsed = 0;
			t.mock.method(Date, 'now', () => now.getTime() + elapsed);
			t.mock.method(Math, 'random', () => 0);
			t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
				elapsed += ms;
				callback();
			});
			const calls: Array<{ account: boolean; offset: number }> = [];
			t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
				assert.equal(url, 'https://api.cloudflare.com/client/v4/graphql');
				const account = JSON.parse(init.body as string).query.includes('accounts(');
				calls.push({ account, offset: elapsed });
				if (account && calls.length <= rateLimited) {
					return new Response(null, { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
				}
				return Response.json({ data: { viewer: {} } });
			});
			await collectDeliveryCosts({ SEARCH_DB: search as never, MEDIA_ANALYTICS_TOKEN: 'test' }, now);
			assert.deepEqual(calls.map((call) => call.offset), offsets);
			assert.deepEqual(calls.map((call) => call.account), offsets.map((_, index) => offsets.length === 1 || index < offsets.length - 1));
		});
	}

	it('turns records into per-source metrics with estimated cost', async () => {
		const { metricsFromRecords, PRICES } = await import('../src/lib/media/costs');
		const GB = 1024 ** 3;
		const m = metricsFromRecords({
			jobs: { containerSeconds: 600, bytes: 2 * GB, objects: 4000, videoSeconds: 1200, storedBytes: 30 * GB },
			qoe: [
				{ provider: 'r2', watchMs: 3_600_000, kbpsWatchS: 2000 * 3600 },
				{ provider: 'bunny', watchMs: 7_200_000, kbpsWatchS: 2000 * 7200 },
			],
			bunnyStoredBytes: 60 * GB,
		});
		const get = (p: string, k: string) => m.find((x) => x.provider === p && x.metric === k)?.value;
		assert.equal(get('r2', 'video_minutes'), 20);
		assert.equal(get('r2', 'viewer_hours'), 1);
		assert.equal(get('bunny', 'viewer_hours'), 2);
		assert.equal(get('r2', 'stored_gb'), 30);
		// 2000 kbps for 2 h = 1.8e9 bytes
		assert.ok(Math.abs(get('bunny', 'delivered_gb')! - 1.8e9 / GB) < 1e-3);
		const r2Cost = 600 * PRICES.containerInstanceSecond + 30 * (0.015 / 30) + (4000 / 1e6) * 4.5;
		assert.ok(Math.abs(get('r2', 'cost_usd')! - r2Cost) < 1e-5);
		assert.equal(get('r2', 'class_b_ops'), undefined, 'no analytics token: left out');
	});

	it('Class B reads of the originals bucket are real spend but never per-viewer playback reads', async () => {
		const { classBByKind, isPlaybackBucket, metricsFromRecords, PRICES } = await import('../src/lib/media/costs');
		assert.equal(isPlaybackBucket('al-ummah-now-media'), true);
		assert.equal(isPlaybackBucket('al-ummah-now-media-private-stage'), true);
		assert.equal(isPlaybackBucket('al-ummah-now-media-originals'), false);
		assert.equal(isPlaybackBucket('al-ummah-now-media-originals-qa'), false);
		const groups = [
			{ sum: { requests: 100 }, dimensions: { actionType: 'GetObject', bucketName: 'al-ummah-now-media' } },
			{ sum: { requests: 20 }, dimensions: { actionType: 'HeadObject', bucketName: 'al-ummah-now-media-private' } },
			{ sum: { requests: 3000 }, dimensions: { actionType: 'GetObject', bucketName: 'al-ummah-now-media-originals' } },
			{ sum: { requests: 50 }, dimensions: { actionType: 'PutObject', bucketName: 'al-ummah-now-media' } },
		];
		assert.deepEqual(classBByKind(groups), { playback: 120, originals: 3000 });
		const m = metricsFromRecords({ jobs: { containerSeconds: 0, bytes: 0, objects: 0, videoSeconds: 0, storedBytes: 0 }, qoe: [], r2ClassB: 120, r2ClassBOriginals: 3000 });
		const get = (k: string) => m.find((x) => x.provider === 'r2' && x.metric === k)?.value;
		assert.equal(get('class_b_ops'), 120);
		assert.ok(Math.abs(get('cost_usd')! - (3120 / 1e6) * PRICES.r2ClassBPerMillion) < 1e-6, 'the daily cost still counts both');
	});
});

describe('Bunny ready re-queues a failed R2 job', () => {
	it('queues a new job for a failed one, and leaves running or ready ones alone', async () => {
		const { requeueAfterBunnyReady } = await import('../src/lib/media/r2-delivery');
		const base = { jobId: 'old', rev: 'abcdefgh12345678', access: 'pub' as const, attempts: 3, queuedAt: '2026-11-12T15:52:17.306Z' };
		const failed = setup({ uploadStatus: 'ready', r2: { ...base, status: 'failed', error: 'container_stopped' } });
		assert.equal((await requeueAfterBunnyReady(failed.env, ID)).queued, true);
		assert.equal(failed.raw.TRANSCODE_QUEUE.messages.length, 1);
		assert.notEqual(failed.videos.read(ID).r2.jobId, 'old');
		const running = setup({ r2: { ...base, status: 'transcoding' } });
		assert.equal((await requeueAfterBunnyReady(running.env, ID)).queued, false);
		const none = setup();
		assert.equal((await requeueAfterBunnyReady(none.env, ID)).why, 'no R2 job');
	});
});

describe('failure details', () => {
	it('keeps the failure on the record and turns a final one into a readable Errors item', async () => {
		const { failureDetails } = await import('../src/lib/media/r2-delivery');
		const { env, raw, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const failure = { stage: 'encode' as const, stageDetail: '360p,480p,720p,1080p', error: 'ffmpeg exited 137', attempt: 3, elapsedMs: 95_000, at: '2026-11-12T16:00:00Z', source: { file: 'original', bytes: 734_003_200 }, exitCode: 137, instanceId: 'do-1', stderrTail: ['frame= 120 fps=30', 'Killed'] };
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', error: 'ffmpeg exited 137', final: true, attempt: 3, failure }));
		const r2 = videos.read(ID).r2;
		assert.equal(r2.status, 'failed');
		assert.equal(r2.failure.stage, 'encode');
		assert.equal(r2.failure.exitCode, 137);
		const d = failureDetails({ videoId: ID, jobId: job.jobId, attempt: 3, error: 'ffmpeg exited 137' }, failure);
		assert.equal(d.summary, 'Failed while encoding (360p,480p,720p,1080p): ffmpeg exited 137 (attempt 3, after 95 s)');
		assert.match(d.error.stack!, /source: original \(700\.0 MB\)/);
		assert.match(d.error.stack!, /exit code: 137/);
		assert.match(d.error.stack!, /ffmpeg \(last lines\):\nframe= 120 fps=30\nKilled/);
		assert.equal(d.extra.stage, 'encode');
		assert.ok(Object.keys(d.extra).length <= 12, 'Errors page keeps at most 12 extra keys');
	});

	it('says where an upload in parts stopped, on the Errors page item', async () => {
		const { failureDetails, multipartLine } = await import('../src/lib/media/r2-delivery');
		const { sanitizeFailure } = await import('@al-ummah/shared-types');
		const multipart = { file: '1080p/stream.mp4', state: 'aborted', bytes: 4_600_000_000, partBytes: 512 * 1024 ** 2, parts: 9, partsDone: 3, failedPart: 4, uploadId: 'abc' } as const;
		const failure = sanitizeFailure({ stage: 'upload', error: 'multipart part 4 HTTP 503', attempt: 2, elapsedMs: 1000, at: '2026-12-15T10:00:00.000Z', multipart: { ...multipart } });
		assert.deepEqual(failure.multipart, multipart);
		assert.equal(multipartLine(failure.multipart!), '1080p/stream.mp4 (4.6 GB): 3 of 9 parts of 512 MiB, part 4 failed, aborted');
		const d = failureDetails({ videoId: ID, jobId: 'j', attempt: 2, error: 'multipart part 4 HTTP 503' }, failure);
		assert.match(d.error.stack!, /upload in parts: 1080p\/stream\.mp4 \(4\.6 GB\): 3 of 9 parts of 512 MiB, part 4 failed, aborted/);
		// Malformed states are dropped, never trusted as sent
		for (const bad of [{ ...multipart, state: 'lost' }, { ...multipart, partsDone: 10 }, { ...multipart, parts: 10_001 }, { ...multipart, bytes: -1 }, null, 'x']) {
			assert.equal(sanitizeFailure({ stage: 'upload', error: 'e', attempt: 1, elapsedMs: 0, at: 'x', multipart: bad as never }).multipart, undefined, JSON.stringify(bad));
		}
	});

	const SHA = 'ab'.repeat(32);
	const AUDIO = { bytes: 13_654_915, container: 'mp4', zeroStartPercent: 1.2, zeroEndPercent: 0, sha256: SHA, format: 'mov,mp4,m4a', streams: [{ kind: 'audio', codec: 'aac' }, { kind: 'cover', codec: 'mjpeg' }], durationSeconds: 812 } as const;

	it('records what the container saw in the source, beside the job and never on the video record', async () => {
		const { env: base, raw, videos } = setup();
		const db = new SqliteD1();
		const env = { ...base, SEARCH_DB: db } as never;
		await enqueueTranscode(env, ID, 'upload');
		const first = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		const failed = (job: TranscodeJobMessage, over = {}) => ev(job, { type: 'failed', error: 'no_video_stream', final: true, failure: { stage: 'probe', error: 'no_video_stream', attempt: 1, elapsedMs: 3338, at: '2026-11-25T07:00:23.449Z', source: { file: 'original', bytes: AUDIO.bytes } }, sourceFacts: { ...AUDIO, streams: [...AUDIO.streams] }, ...over });
		await applyJobEvent(env, undefined, failed(first));
		const stored = async () => (await db.prepare('SELECT source_facts AS f FROM media_jobs WHERE video_id = ?').bind(ID).first<{ f: string | null }>())!.f;
		assert.deepEqual(JSON.parse((await stored())!), AUDIO);
		assert.ok(!JSON.stringify(videos.read(ID)).includes(SHA));
		// A new job has its own facts
		await enqueueTranscode(env, ID, 'retry', { force: true });
		assert.equal(await stored(), null);
		// Anything malformed is not stored, and never fails the event
		const second = raw.TRANSCODE_QUEUE.messages[1] as TranscodeJobMessage;
		assert.equal((await applyJobEvent(env, undefined, failed(second, { sourceFacts: { sha256: 'x' } }))).applied, true);
		assert.equal(await stored(), null);
	});

	it('an import carries its SHA-256 to the transcode; other bytes ask for the file again', async () => {
		const { env, raw, videos } = setup();
		const record = () => videos.read(ID);
		await raw.videos.put(ID, JSON.stringify({ ...record(), sourceSha256: SHA, media: { v: 1, primary: 'r2', providers: { r2: { ref: ID, status: 'processing' } } }, uploadStatus: 'processing' }));
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		assert.equal(job.sha256, SHA);
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', error: 'source_changed', final: true, failure: { stage: 'probe', error: 'source_changed', attempt: 1, elapsedMs: 10, at: '2026-11-25T07:00:00Z' } }));
		assert.equal(record().uploadStatus, 'failed');
		assert.equal(record().processingIssue.kind, 'needs_reupload');
		// Any other failure keeps its own kind, and a malformed hash is not sent
		await raw.videos.put(ID, JSON.stringify({ ...record(), sourceSha256: 'x', uploadStatus: 'processing', processingIssue: undefined }));
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const next = raw.TRANSCODE_QUEUE.messages[1] as TranscodeJobMessage;
		assert.equal(next.sha256, undefined);
		await applyJobEvent(env, undefined, ev(next, { type: 'failed', error: 'no_video_stream', final: true }));
		assert.equal(record().processingIssue.kind, 'encode_failed');
	});

	const BUNNY = 'b2859ed0-e618-4d04-8438-874a74a251dd';
	const FAIL = { type: 'failed' as const, error: 'source_changed', final: true };
	const dual = async (bunnyStatus: string, uploadStatus: string, over: object = {}) => {
		const s = setup({ uploadStatus });
		const record = () => s.videos.read(ID);
		await s.raw.videos.put(ID, JSON.stringify({ ...record(), sourceSha256: SHA, ...over, media: { providers: { bunny: { ref: BUNNY, status: bunnyStatus, libraryId: 123 }, r2: { ref: ID, status: 'pending' } } } }));
		await enqueueTranscode(s.env, ID, 'upload');
		return { ...s, record, job: (i: number) => s.raw.TRANSCODE_QUEUE.messages[i] as TranscodeJobMessage };
	};

	it('other bytes while a copy is ready: nothing is taken down or deleted', async () => {
		for (const [bunny, status] of [['ready', 'ready'], ['ready', 'processing'], ['processing', 'ready']] as const) {
			const { env, raw, record, job } = await dual(bunny, status);
			const before = record();
			await applyJobEvent(env, undefined, ev(job(0), FAIL));
			const after = record();
			assert.deepEqual([after.uploadStatus, after.processingIssue, after.media.providers.bunny, after.sourceSha256], [status, undefined, before.media.providers.bunny, SHA]);
			assert.equal(after.r2.status, 'failed');
			assert.equal(raw.PROCESSING_CHECK_QUEUE.messages.length, 0);
		}
		// An earlier R2 rendition counts too
		const { env, record, job, raw } = await dual('pending', 'processing');
		await applyJobEvent(env, undefined, ev(job(0), { type: 'ready', result: RESULT }));
		await enqueueTranscode(env, ID, 'retry', { force: true });
		const status = record().uploadStatus;
		await applyJobEvent(env, undefined, ev(raw.TRANSCODE_QUEUE.messages[1] as TranscodeJobMessage, FAIL));
		assert.equal(record().uploadStatus, status);
		assert.equal(record().processingIssue, undefined);
	});

	it('other bytes before anything is ready: failed until the file comes again; Bunny\'s copy goes only once that plays', async () => {
		const { syncVideoFromBunny, startProcessingLoop } = await import('../src/lib/processing/loop');
		const { uploadsToBunny } = await import('../src/lib/media/ingest');
		const { sourceCandidates } = await import('../src/lib/media/r2-delivery');
		const { env, raw, record, job } = await dual('processing', 'processing');
		await applyJobEvent(env, undefined, ev(job(0), FAIL));
		assert.deepEqual([record().uploadStatus, record().processingIssue.kind, record().processingIssue.code], ['failed', 'needs_reupload', 'source_changed']);
		// Bunny finishes its encode: the video is not made of it, checked against it or transcoded from it
		const sync = await syncVideoFromBunny(env as never, ID, { bunny: { status: 4, availableResolutions: '720p' } as never });
		assert.equal(sync.changed, false);
		assert.equal((await startProcessingLoop(env as never, ID, { reason: 't' })).started, false);
		assert.deepEqual(await sourceCandidates(env, ID, record()), []);
		assert.equal(record().uploadStatus, 'failed');
		assert.equal(record().media.providers.bunny.ref, BUNNY, 'still there');
		assert.equal(uploadsToBunny(record()), false, 'the file comes again to our own target');
		assert.equal(raw.PROCESSING_CHECK_QUEUE.messages.length, 0);
		// The file came again and its transcode is ready
		await raw.videos.put(ID, JSON.stringify({ ...record(), uploadStatus: 'processing', processingIssue: undefined }));
		await enqueueTranscode(env, ID, 'upload');
		assert.equal(job(1).sha256, SHA);
		await applyJobEvent(env, undefined, ev(job(1), { type: 'ready', result: RESULT }));
		assert.equal(record().uploadStatus, 'ready');
		assert.deepEqual(Object.keys(record().media.providers), ['r2']);
		assert.equal(record().bunnyRemoved.guid, BUNNY);
		assert.deepEqual(raw.PROCESSING_CHECK_QUEUE.messages.map((m: any) => [m.kind, m.videoId]), [['bunny-delete', BUNNY]]);
	});

	it('a hold keeps Bunny\'s copy even when the replacement plays', async () => {
		const { env, raw, record, job } = await dual('processing', 'processing', { suspensionHolds: [{ kind: 'csam' }] });
		await applyJobEvent(env, undefined, ev(job(0), FAIL));
		await enqueueTranscode(env, ID, 'retry', { force: true });
		await applyJobEvent(env, undefined, ev(job(1), { type: 'ready', result: RESULT }));
		assert.equal(record().media.providers.bunny.ref, BUNNY);
		assert.equal(raw.PROCESSING_CHECK_QUEUE.messages.length, 0);
	});

	it('the Errors page offers no "Transcode again" for other bytes', async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
			if (init?.body) bodies.push(JSON.parse(String(init.body)));
			return new Response('{}');
		}) as typeof fetch;
		try {
			for (const [error, sourceFacts] of [['source_changed', undefined], ['no_video_stream', undefined], ['no_video_stream', AUDIO]] as const) {
				const { env, raw } = setup();
				Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k' });
				await enqueueTranscode(env, ID, 'upload');
				const waits: Promise<unknown>[] = [];
				await applyJobEvent(env, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never, ev(raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage, { type: 'failed', error, final: true, ...(sourceFacts ? { sourceFacts } : {}) } as never));
				await Promise.all(waits);
				const text = JSON.stringify(bodies.splice(0));
				// Nor for a file that is the cause itself
				assert.equal(text.includes('Transcode again'), error !== 'source_changed' && !sourceFacts, text);
				assert.ok(text.includes(`/media/troubleshooting?video=${ID}`), 'the one place that says why');
			}
		} finally {
			globalThis.fetch = real;
		}
	});

	it('an audio-only upload is refused with its reason for the uploader, not flagged for an admin to retry (prod 11-25 → 12-01: 136 items)', async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
			if (init?.body) bodies.push(JSON.parse(String(init.body)));
			return new Response('{}');
		}) as typeof fetch;
		try {
			// The production case: matroska/webm, one opus stream, about 13 minutes, R2 the only copy
			const WEBM = { ...AUDIO, container: 'webm', format: 'matroska,webm', streams: [{ kind: 'audio', codec: 'opus' }], durationSeconds: 785 };
			const { env, raw, videos } = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' } } } });
			Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k' });
			await enqueueTranscode(env, ID, 'upload');
			const waits: Promise<unknown>[] = [];
			const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never;
			const failed = { type: 'failed', error: 'no_video_stream', final: true, failure: { stage: 'probe', error: 'no_video_stream', attempt: 1, elapsedMs: 4000, at: '2026-12-01T02:37:47.762Z' } } as const;
			assert.equal((await applyJobEvent(env, ctx, ev(raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage, { ...failed, sourceFacts: WEBM } as never))).applied, true);
			await Promise.all(waits);
			// The uploader's Studio: failed, "This file contains audio only. Upload a file with a picture." (code audio_only)
			const v = videos.read(ID);
			assert.equal(v.uploadStatus, 'failed');
			assert.equal(v.r2.status, 'failed');
			assert.deepEqual([v.processingIssue.kind, v.processingIssue.code], ['encode_failed', 'audio_only']);
			// No Errors page item; one left from an earlier attempt of this video is closed
			assert.equal(bodies.flatMap((b) => b.events ?? []).length, 0, JSON.stringify(bodies));
			assert.deepEqual(bodies.flatMap((b) => b.resolved ?? []), [{ key: `media-transcode:${ID}` }]);
			// Retry all failed R2 videos (onlyFailed) leaves it: the same bytes fail the same way
			assert.equal((await enqueueTranscode(env, ID, 'retry', { onlyFailed: true })).why, 'a replacement source is needed');

			// A file that has a picture but still failed this way is ours to look at: flagged
			bodies.length = 0;
			const other = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' } } } });
			Object.assign(other.env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k' });
			await enqueueTranscode(other.env, ID, 'upload');
			await applyJobEvent(other.env, ctx, ev(other.raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage, { ...failed, sourceFacts: { ...WEBM, streams: [{ kind: 'video', codec: 'vp9' }, { kind: 'audio', codec: 'opus' }] } } as never));
			await Promise.all(waits);
			assert.equal(bodies.flatMap((b) => b.events ?? []).filter((e: any) => e.kind === 'action').length, 1);
		} finally {
			globalThis.fetch = real;
		}
	});

	it('the transcoder\'s too_long is read from its error line, only for a final failure', () => {
		assert.deepEqual(tooLongRefusal({ type: 'failed', final: true, error: 'too_long: 5400 s, the plan allows 3600 s' }), { seconds: 5400, maxSeconds: 3600 });
		assert.deepEqual(tooLongRefusal({ type: 'failed', final: true, error: 'too_long' }), { seconds: null, maxSeconds: null });
		assert.equal(tooLongRefusal({ type: 'failed', final: false, error: 'too_long: 5400 s, the plan allows 3600 s' }), null);
		assert.equal(tooLongRefusal({ type: 'failed', final: true, error: 'encoder failed' }), null);
		assert.equal(tooLongRefusal({ type: 'ready', final: true, error: 'too_long' } as never), null);
	});

	it('a video longer than the plan allows (#1429) fails with its reason, Bunny\'s copy goes, the uploader is told, no Errors item', async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
			if (init?.body) bodies.push(JSON.parse(String(init.body)));
			return new Response('{}');
		}) as typeof fetch;
		try {
			const { env, raw, videos } = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' }, bunny: { ref: 'bunny-guid', status: 'processing' } } } });
			const queue = new MemoryQueue();
			Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k', queue });
			await enqueueTranscode(env, ID, 'upload');
			const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
			const waits: Promise<unknown>[] = [];
			const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never;
			const failed = { type: 'failed', final: true, error: 'too_long: 5400 s, the plan allows 3600 s' } as const;
			assert.deepEqual(await applyJobEvent(env, ctx, ev(job, failed)), { applied: true });
			await Promise.all(waits);
			const v = videos.read(ID);
			assert.equal(v.uploadStatus, 'failed');
			assert.deepEqual([v.processingIssue.kind, v.processingIssue.code, v.processingIssue.reason], ['encode_failed', 'too_long', TOO_LONG_REASON]);
			assert.deepEqual([v.media.providers.bunny.status, v.media.providers.bunny.error], ['failed', 'too_long']);
			assert.deepEqual(
				raw.PROCESSING_CHECK_QUEUE.messages.filter((m: any) => m.kind === 'bunny-delete').map((m: any) => [m.videoId, m.reason]),
				[['bunny-guid', 'too-long']],
			);
			assert.equal(queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed).length, 1);
			// A plan matter, not ours: no Errors page item, and one from an earlier attempt is closed
			assert.equal(bodies.flatMap((b) => b.events ?? []).length, 0, JSON.stringify(bodies));
			assert.deepEqual(bodies.flatMap((b) => b.resolved ?? []), [{ key: `media-transcode:${ID}` }]);
			// The same event again: refused once
			await applyJobEvent(env, ctx, ev(job, failed));
			await Promise.all(waits);
			assert.equal(raw.PROCESSING_CHECK_QUEUE.messages.filter((m: any) => m.kind === 'bunny-delete').length, 1);
			assert.equal(queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed).length, 1);
		} finally {
			globalThis.fetch = real;
		}
	});

	it('Bunny refused it as too long (#1429): R2\'s ready rendition never publishes it, and a later R2 failure keeps the reason', async () => {
		const { env, raw, videos } = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' }, bunny: { ref: 'bunny-guid', status: 'processing' } } } });
		const queue = new MemoryQueue();
		Object.assign(env, { queue });
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		// Bunny's length refused it while the transcode ran (lib/processing/loop.ts → refuseTooLong)
		const { refuseTooLong } = await import('../src/lib/uploads/too-long');
		assert.equal(await refuseTooLong(env as never, ID, { where: 'bunny', seconds: 5400, maxSeconds: 3600 }), true);
		const told = () => queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed || m.type === MessageType.VideoProcessingCompleted).length;
		const toldBefore = told();
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result: RESULT }));
		let v = videos.read(ID);
		assert.equal(v.uploadStatus, 'failed', 'R2 decides the state now that Bunny\'s copy failed, but never publishes a refused video');
		assert.equal(v.processingIssue.code, 'too_long');
		assert.equal(v.publishedAt, undefined);
		assert.equal(told(), toldBefore, 'no ready announcement');
		// The refused Bunny copy is deleted once (by the refusal), not again as a "replaced" changed source
		assert.deepEqual(raw.PROCESSING_CHECK_QUEUE.messages.filter((m: any) => m.kind === 'bunny-delete').map((m: any) => m.reason), ['too-long']);
		// A final R2 failure of another kind keeps "longer than your plan allows"
		await enqueueTranscode(env, ID, 'retry', { force: true });
		await applyJobEvent(env, undefined, ev(raw.TRANSCODE_QUEUE.messages.at(-1) as TranscodeJobMessage, { type: 'failed', final: true, error: 'encoder failed' }));
		v = videos.read(ID);
		assert.deepEqual([v.uploadStatus, v.processingIssue.code], ['failed', 'too_long']);
	});

	it('a retry of the only copy that fails again says why it failed now', async () => {
		const { env, raw, videos } = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' } } } });
		const fail = (sourceFacts: unknown, at: string) => applyJobEvent(env, undefined, ev(raw.TRANSCODE_QUEUE.messages.at(-1) as TranscodeJobMessage, { type: 'failed', error: 'no_video_stream', final: true, sourceFacts, at } as never));
		await enqueueTranscode(env, ID, 'upload');
		await fail(AUDIO, '2026-11-25T01:00:00.000Z');
		await enqueueTranscode(env, ID, 'retry', { force: true });
		await fail({ ...AUDIO, zeroEndPercent: 80 }, '2026-11-25T02:00:00.000Z');
		const { uploadStatus, processingIssue } = videos.read(ID);
		assert.deepEqual([uploadStatus, processingIssue.code, processingIssue.at], ['failed', 'half_written', '2026-11-25T02:00:00.000Z']);
	});

	it('a failed video says what its file is, as a code its creator\'s app words', async () => {
		const { uploaderFields } = await import('../src/lib/transformations');
		const codeOf = async (sourceFacts: unknown, error = 'no_video_stream') => {
			const { env, raw, videos } = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' } } } });
			await enqueueTranscode(env, ID, 'upload');
			await applyJobEvent(env, undefined, ev(raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage, { type: 'failed', error, final: true, sourceFacts } as never));
			assert.equal(videos.read(ID).processingIssue.kind, 'encode_failed');
			return videos.read(ID).processingIssue.code;
		};
		assert.equal(await codeOf(AUDIO), 'audio_only');
		assert.equal(await codeOf({ ...AUDIO, zeroEndPercent: 80 }), 'half_written');
		assert.equal(await codeOf({ ...AUDIO, streams: [] }), 'unreadable');
		assert.equal(await codeOf({ ...AUDIO, streams: [{ kind: 'video', codec: 'h264' }] }), undefined);
		assert.equal(await codeOf(undefined), undefined);
		assert.equal(await codeOf({ ...AUDIO, streams: [{ kind: 'video', codec: 'hevc' }] }, 'dolby_vision_5'), 'colour_unsupported');
		assert.equal(await codeOf({ ...AUDIO, streams: undefined }, 'source_read_failed: Original range unavailable (HTTP 503)'), undefined);
		const video = (code: string) => ({ userId: 'u1', processingIssue: { kind: 'encode_failed', code } });
		assert.equal(uploaderFields(video('audio_only'), null, 'u1').processingIssue?.code, 'audio_only');
		assert.equal(uploaderFields(video('x'), null, 'u1').processingIssue?.code, undefined);
		assert.deepEqual(uploaderFields(video('audio_only'), null, 'u2'), {});
	});

	it('tells an audio file from a damaged one on the Errors page, without the hash', async () => {
		const { failureDetails } = await import('../src/lib/media/r2-delivery');
		const about = (f: object) => failureDetails({ videoId: ID, jobId: 'j', attempt: 1, error: 'no_video_stream', sourceFacts: { ...AUDIO, ...f } as never }, undefined);
		const d = about({});
		assert.match(d.summary, /audio-only source \(no video stream\)/);
		assert.match(d.error.stack!, /source is: audio_only; mov,mp4,m4a: audio aac, cover mjpeg; 812 s; zeros 1\.2% at the start, 0% at the end/);
		assert.ok(!JSON.stringify([d.summary, d.error.stack, d.extra]).includes(SHA));
		assert.ok(Object.keys(d.extra).length <= 12, 'Errors page keeps at most 12 extra keys');
		const half = about({ zeroEndPercent: 100 });
		assert.match(half.summary, /incomplete source \(mostly zeros, no video stream\)/);
		assert.match(half.error.stack!, /source is: half_written/);
		const bad = about({ streams: undefined, format: undefined, container: 'unknown' });
		assert.match(bad.summary, /unreadable source \(no video stream\)/);
		assert.match(bad.error.stack!, /source is: unreadable; unknown: not readable by ffprobe/);
	});

	it('updates processingIssue to audio_only and resolves admin item when a non-source-changed failed video retries and proves audio-only', async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
			if (init?.body) bodies.push(JSON.parse(String(init.body)));
			return new Response('{}');
		}) as typeof fetch;
		try {
			const { env, raw, videos } = setup({
				uploadStatus: 'failed',
				processingIssue: { kind: 'needs_reupload', reason: 'Old reason', at: '2026-11-30T00:00:00.000Z' },
				media: { providers: { r2: { ref: ID, status: 'failed' } } },
			});
			Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k' });
			await enqueueTranscode(env, ID, 'retry', { force: true });
			const waits: Promise<unknown>[] = [];
			const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never;
			await applyJobEvent(env, ctx, ev(raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage, {
				type: 'failed',
				error: 'no_video_stream',
				final: true,
				sourceFacts: { ...AUDIO, streams: [...AUDIO.streams] },
			} as never));
			await Promise.all(waits);
			const v = videos.read(ID);
			assert.equal(v.uploadStatus, 'failed');
			assert.deepEqual([v.processingIssue.kind, v.processingIssue.code], ['encode_failed', 'audio_only']);
			assert.equal(bodies.flatMap((b) => b.events ?? []).length, 0);
			assert.deepEqual(bodies.flatMap((b) => b.resolved ?? []), [{ key: `media-transcode:${ID}` }]);
		} finally {
			globalThis.fetch = real;
		}
	});

	it('source_read_failed does not mark the upload unreadable and still offers Transcode again', async () => {
		const bodies: any[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
			if (init?.body) bodies.push(JSON.parse(String(init.body)));
			return new Response('{}');
		}) as typeof fetch;
		try {
			const { env, raw, videos } = setup({ uploadStatus: 'processing', media: { providers: { r2: { ref: ID, status: 'pending' } } } });
			Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k' });
			await enqueueTranscode(env, ID, 'upload');
			const waits: Promise<unknown>[] = [];
			const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never;
			await applyJobEvent(env, ctx, ev(raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage, {
				type: 'failed',
				error: 'source_read_failed: Original range unavailable (HTTP 503)',
				final: true,
				sourceFacts: { ...AUDIO, streams: undefined, format: undefined, container: 'unknown' },
			} as never));
			await Promise.all(waits);
			assert.equal(videos.read(ID).processingIssue.code, undefined);
			const text = JSON.stringify(bodies);
			assert.ok(text.includes('Transcode again'), text);
		} finally {
			globalThis.fetch = real;
		}
	});
});

describe('per-rung progress', () => {
	it('stores the rung states of progress and failed events, validated, and a new attempt clears them', async () => {
		const { env, raw, videos } = setup();
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'started' }));
		const rungs = [
			{ name: '360p', state: 'done' as const },
			{ name: '480p', state: 'uploading' as const, progress: 0.4567 },
			{ name: '720p', state: 'pending' as const },
			{ name: 'evil', state: 'done' as const },
		];
		await applyJobEvent(env, undefined, ev(job, { type: 'progress', progress: 0.99, rungs }));
		assert.deepEqual(videos.read(ID).r2.rungs, [{ name: '360p', state: 'done' }, { name: '480p', state: 'uploading', progress: 0.457 }, { name: '720p', state: 'pending' }]);
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', error: 'put HTTP 500', final: false, rungs: [{ name: '360p', state: 'done' }, { name: '480p', state: 'failed' }, { name: '720p', state: 'failed' }] }));
		assert.deepEqual(videos.read(ID).r2.rungs.map((r: { state: string }) => r.state), ['done', 'failed', 'failed']);
		const failedAttempt = await ownerR2View(env, videos.read(ID));
		assert.equal(failedAttempt?.status, 'transcoding');
		assert.equal(failedAttempt?.error, 'put HTTP 500');
		assert.deepEqual(failedAttempt?.failedRungs, ['480p', '720p']);
		await applyJobEvent(env, undefined, ev(job, { type: 'started', attempt: 2 }));
		assert.equal(videos.read(ID).r2.rungs, undefined);
	});

	it('carries compact rung states on the live job event, well under 2 KB', async () => {
		const { mediaJobEvent } = await import('../src/lib/media/r2-delivery');
		const rungs = [
			{ name: '360p', state: 'done' as const },
			{ name: '480p', state: 'done' as const },
			{ name: '720p', state: 'uploading' as const, progress: 0.4049 },
			{ name: '1080p', state: 'pending' as const },
		];
		const failure = { stage: 'upload' as const, error: 'x'.repeat(300), attempt: 2, elapsedMs: 1, at: 'x', stderrTail: Array.from({ length: 20 }, () => 'y'.repeat(240)) };
		const e = mediaJobEvent({ id: ID, r2: { status: 'transcoding', jobId: '0b3c2a1e-1111-2222-3333-444455556666', rev: 'r', access: 'pub', attempts: 2, queuedAt: 'q', progress: 0.99, rungs, failure } })!;
		assert.deepEqual(e.rungs, [['360p', 'done'], ['480p', 'done'], ['720p', 'uploading', 0.4], ['1080p', 'pending']]);
		const size = JSON.stringify(e).length;
		assert.ok(size < 1024, `job event is ${size} characters`);
		// The most it can carry: eight rungs, all with a %
		const most = mediaJobEvent({ id: ID, r2: { status: 'transcoding', jobId: 'j', rev: 'r', access: 'pub', attempts: 99, queuedAt: 'q', progress: 0.123456, failure, rungs: Array.from({ length: 12 }, (_, i) => ({ name: `${1000 + i}p`, state: 'uploading' as const, progress: 0.123456 })) } })!;
		assert.equal((most.rungs as unknown[]).length, 8);
		assert.ok(JSON.stringify(most).length < 1024);
		assert.equal(mediaJobEvent({ id: ID, r2: { status: 'queued', jobId: 'j', rev: 'r', access: 'pub', attempts: 0, queuedAt: 'q' } })!.rungs, undefined);
	});
});

describe('live admin updates (admin:media)', () => {
	it('sends small job events: failure reduced to stage, error and attempt', async () => {
		const { mediaJobEvent } = await import('../src/lib/media/r2-delivery');
		const failure = { stage: 'encode' as const, error: 'ffmpeg exited 137', attempt: 3, elapsedMs: 95_000, at: 'x', stderrTail: Array.from({ length: 20 }, (_, i) => `line ${i} `.repeat(20)) };
		const ev = mediaJobEvent({ id: ID, r2: { status: 'failed', jobId: 'j', rev: 'r', access: 'pub', attempts: 3, queuedAt: 'q', failure } })!;
		assert.equal(ev.kind, 'job');
		assert.equal(ev.key, `job:${ID}`);
		assert.deepEqual(ev.failure, { stage: 'encode', error: 'ffmpeg exited 137', attempt: 3 });
		assert.ok(JSON.stringify(ev).length < 2048, 'under the channel limit');
		assert.equal(mediaJobEvent({ id: ID }), null);
	});

	it('posts the job and the live figures to the realtime broadcast, once per 5 s for the figures', async () => {
		const { pushMediaLive } = await import('../src/lib/media/r2-delivery');
		const posted: { url: string; body: any }[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			posted.push({ url: String(url), body: JSON.parse(String(init.body)) });
			return new Response('{}', { status: 200 });
		}) as typeof fetch;
		try {
			const db = { prepare: () => ({ first: async () => ({ transcoding: 1, queued: 2, oldest: '2026-11-12T16:00:00Z' }) }) };
			const env = { WEBSOCKET_URL: 'https://realtime.qa.alummahnow.net', INTERNAL_API_KEY: 'k', SEARCH_DB: db, MEDIA_TRANSCODE_CEILING: '2', videos: {} } as never;
			const waits: Promise<unknown>[] = [];
			const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
			const video = { id: ID, r2: { status: 'transcoding' as const, jobId: 'j', rev: 'r', access: 'pub' as const, attempts: 1, queuedAt: 'q', progress: 0.5 } };
			pushMediaLive(env, ctx, video);
			pushMediaLive(env, ctx, video);
			await Promise.all(waits);
			assert.equal(posted.length, 2);
			assert.match(posted[0]!.url, /^https:\/\/realtime\.qa\.alummahnow\.net\/broadcast$/);
			const events = (b: any) => b.items[0].message.data.events.map((e: any) => e.kind);
			// The two publishes run concurrently: compare without order
			assert.deepEqual(posted.map((p) => events(p.body).join('+')).sort(), ['job', 'job+live'], 'live figures throttled to one');
			const withLive = posted.find((p) => events(p.body).includes('live'))!;
			const live = withLive.body.items[0].message.data.events[1];
			assert.deepEqual([live.transcoding, live.queued, live.rangeMin, live.rangeMax], [1, 2, 2, 2]);
			assert.equal(withLive.body.items[0].channel, 'admin:media');
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('does nothing without a realtime URL', async () => {
		const { pushMediaLive } = await import('../src/lib/media/r2-delivery');
		let called = false;
		pushMediaLive({ videos: {} } as never, { waitUntil: () => { called = true; } }, { id: ID });
		assert.equal(called, false);
	});
});

describe('pre-publication review media (docs/specs/VIDEO-REVIEW.md §5)', () => {
	const reviewOn = (raw: Record<string, any>, mode = 'enforce') => {
		raw.global_settings.store.set(VIDEO_REVIEW_SETTINGS_KEY, JSON.stringify({ mode }));
		raw.VIDEO_REVIEW_ALLOWED = 'true';
		raw.MODERATION_QUEUE = new MemoryQueue();
	};
	beforeEach(() => clearVideoReviewSettingsCache());

	it('an upload transcode asks for review media only where review runs', async () => {
		const off = setup();
		await enqueueTranscode(off.env, ID, 'upload');
		assert.equal((off.raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage).review, undefined, 'mode off: no extraction');
		clearVideoReviewSettingsCache();
		const on = setup();
		reviewOn(on.raw);
		await enqueueTranscode(on.env, ID, 'upload');
		assert.deepEqual((on.raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage).review, { frameIntervalSeconds: 2, sceneThreshold: 0.3, maxFrames: 1200 });
	});

	it('the ready event with the manifest queues the scan for the checking video', async () => {
		const { env, raw } = setup({ review: { status: 'checking', reviewId: 'r1', timing: 'pre', since: 'x' } });
		reviewOn(raw);
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result: { ...RESULT, review: { manifestKey: `review/${ID}/${job.rev}/manifest.json` } } }));
		const scans = raw.MODERATION_QUEUE.messages.filter((m: any) => m.type === MessageType.VideoReviewScan);
		assert.equal(scans.length, 1);
		assert.equal(scans[0].payload.manifestKey, `review/${ID}/${job.rev}/manifest.json`);
	});

	it('a video refused as too long (#1429) is never scanned: no paid AI review of a video that will not be published', async () => {
		const { env, raw } = setup({ review: { status: 'checking', reviewId: 'r1', timing: 'pre', since: 'x' } });
		reviewOn(raw);
		Object.assign(env, { queue: new MemoryQueue() });
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', final: true, error: 'too_long: 5400 s, the plan allows 3600 s' }));
		assert.equal(raw.MODERATION_QUEUE.messages.filter((m: any) => m.type === MessageType.VideoReviewScan).length, 0);
	});

	it('a final transcode failure still checks a gated video (partial: held for a person)', async () => {
		const { env, raw } = setup({ review: { status: 'checking', reviewId: 'r1', timing: 'pre', since: 'x' } });
		reviewOn(raw);
		await enqueueTranscode(env, ID, 'upload');
		const job = raw.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'failed', final: true, error: 'boom' }));
		const scans = raw.MODERATION_QUEUE.messages.filter((m: any) => m.type === MessageType.VideoReviewScan);
		assert.equal(scans.length, 1);
		assert.equal(scans[0].payload.manifestKey, undefined);
	});
});

// 2026-12-01 production: an upload whose transcode could not be queued (R2 write error 10043) sat in Processing for
// hours with no job, no failure and no Errors item
describe('lost transcode', () => {
	const now = Date.parse('2026-12-01T14:00:00.000Z');
	const lost = (over: Record<string, unknown> = {}) => ({ uploadStatus: 'processing', channelId: 'c1', uploadCompletedAt: '2026-12-01T05:55:40.000Z', media: { providers: { r2: { ref: ID, status: 'pending' } } }, ...over });

	it('is an upload R2 must transcode with no job, after a grace period', () => {
		assert.equal(lostTranscode({ id: ID, ...lost() } as never, now), 'lost');
		assert.equal(lostTranscode({ id: ID, ...lost({ uploadCompletedAt: new Date(now - LOST_JOB_MS + 1000).toISOString() }) } as never, now), 'waiting');
		assert.equal(lostTranscode({ id: ID, ...lost({ r2: { status: 'queued' } }) } as never, now), null);
		assert.equal(lostTranscode({ id: ID, ...lost({ uploadStatus: 'ready' }) } as never, now), null);
		// Bunny holds a copy that still counts: its loop decides
		assert.equal(lostTranscode({ id: ID, ...lost({ media: { providers: { r2: { status: 'pending' }, bunny: { status: 'processing' } } } }) } as never, now), null);
		assert.equal(lostTranscode({ id: ID, ...lost({ media: { providers: { r2: { status: 'pending' }, bunny: { status: 'failed' } } } }) } as never, now), 'lost');
	});

	it('queues the lost transcode', async () => {
		const { env, raw, videos } = setup(lost());
		assert.equal(await recoverLostTranscode(env as never, videos.read(ID), now), 'queued');
		assert.equal(raw.TRANSCODE_QUEUE.messages.length, 1);
		assert.equal(videos.read(ID).r2.status, 'queued');
	});

	it('still impossible after the give-up time: the video failed (stalled), Failed in Studio, Errors item with Retry', async (t) => {
		const reports: unknown[] = [];
		t.mock.method(globalThis, 'fetch', async (_u: string, init?: RequestInit) => {
			if (init?.body) reports.push(JSON.parse(String(init.body)));
			return new Response('{}');
		});
		const { env, videos } = setup(lost());
		Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.example.com/ingest', INTERNAL_API_KEY: 'k', TRANSCODE_QUEUE: { send: async () => { throw new Error('queue down'); } } });
		const early = Date.parse('2026-12-01T05:55:40.000Z') + LOST_JOB_GIVE_UP_MS - 60_000;
		assert.equal(await recoverLostTranscode(env as never, videos.read(ID), early), 'waiting');
		assert.equal(videos.read(ID).uploadStatus, 'processing');
		const waits: Promise<unknown>[] = [];
		assert.equal(await recoverLostTranscode(env as never, videos.read(ID), now, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never), 'failed');
		await Promise.all(waits);
		const video = videos.read(ID);
		assert.deepEqual([video.uploadStatus, video.processingIssue.kind], ['failed', 'stalled']);
		assert.equal(studioVideoStatus(video), 'failed');
		const why = toVideoFailure(ID, video, null);
		assert.deepEqual([why?.where, why?.reason, why?.cause], ['r2', 'stalled', 'ours']);
		const text = JSON.stringify(reports);
		assert.match(text, /"retry":\{"kind":"service","service":"api-videos","path":"\/internal\/media\/retry","body":\{"videoId":"[^"]+",("onlyFailed":true,)?"studioChannelId":"c1"\}/);
		// Idempotent: a later sweep leaves it alone
		assert.equal(await recoverLostTranscode(env as never, videos.read(ID), now + 1000), null);
	});
});

describe('media prices from the admin-managed rates', () => {
	it('collectDeliveryCosts prices the day with global_settings/ops/cost-rates.json when present, the built-in rates otherwise', async (t) => {
		const { collectDeliveryCosts, mediaPricesOn, PRICES } = await import('../src/lib/media/costs');
		const { COST_RATES_R2_KEY } = await import('@al-ummah/shared-types');
		t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { viewer: {} } }));
		const now = new Date('2026-12-08T03:00:00Z');
		const day = '2026-12-07';
		const seed = (search: SqliteD1) => {
			search.db.prepare("INSERT INTO media_jobs (job_id, video_id, status, access, queued_at, ready_at, updated_at, container_seconds, bytes, objects, duration_seconds) VALUES ('j1', 'v1', 'ready', 'pub', ?, ?, ?, 1000, 0, 0, 60)").run(`${day}T01:00:00.000Z`, `${day}T02:00:00.000Z`, `${day}T02:00:00.000Z`);
		};
		const costOf = (search: SqliteD1) => (search.db.prepare("SELECT value FROM delivery_cost_daily WHERE provider = 'r2' AND metric = 'cost_usd'").get() as { value: number }).value;

		const plain = new SqliteD1();
		seed(plain);
		await collectDeliveryCosts({ SEARCH_DB: plain as never }, now);
		assert.ok(Math.abs(costOf(plain) - 1000 * PRICES.containerInstanceSecond) < 1e-6);

		const keys: string[] = [];
		const bucket = { get: async (key: string) => (keys.push(key), { text: async () => JSON.stringify({ overrides: { containers_vcpu_s: 0.00004 }, scheduled: [] }) }) };
		const managed = new SqliteD1();
		seed(managed);
		await collectDeliveryCosts({ SEARCH_DB: managed as never, global_settings: bucket as never }, now);
		assert.deepEqual(keys, [COST_RATES_R2_KEY]);
		assert.ok(Math.abs(costOf(managed) - 1000 * (4 * 0.00004 + 12 * 0.0000025 + 20 * 0.00000007)) < 1e-6);

		// An unreadable mirror is the built-in rates, never a failed run
		const broken = new SqliteD1();
		seed(broken);
		await collectDeliveryCosts({ SEARCH_DB: broken as never, global_settings: { get: async () => { throw new Error('R2 down'); } } as never }, now);
		assert.ok(Math.abs(costOf(broken) - 1000 * PRICES.containerInstanceSecond) < 1e-6);

		// The built-in schedule: R2 storage $0.0185 from 2027-03-15
		assert.equal(mediaPricesOn('2027-03-14').r2GbMonth, 0.015);
		assert.equal(mediaPricesOn('2027-03-15').r2GbMonth, 0.0185);
	});
});

// #2436 round 3 S2: a video refused as too long, retried after a plan upgrade, is carried by R2 alone
describe('retrying a video refused as too long', () => {
	const ISSUE = { kind: 'encode_failed', reason: TOO_LONG_REASON, at: '2026-12-08T10:00:00.000Z', code: 'too_long' };
	async function refusedSetup(video: Record<string, unknown>) {
		const s = setup({ uploadStatus: 'failed', processingIssue: ISSUE, processingAnnounced: 'failed', ...video });
		const originals = new MemoryBucket({ [originalManifestKey(ID)]: { size: 10 } });
		Object.assign(s.env, { MEDIA_ORIGINALS: originals, queue: new MemoryQueue(), channels: new MemoryBucket() });
		return s;
	}

	it('a Bunny-only record gets an R2 provider, so the retried rendition makes it ready', async () => {
		const { env, raw, videos } = await refusedSetup({ media: { providers: { bunny: { ref: 'bunny-guid', status: 'failed', error: 'too_long' } } } });
		assert.equal((await retryVideo(env as never, ID)).outcome, 'transcode_queued');
		let v = videos.read(ID);
		assert.equal(v.media.providers.r2.ref, ID, 'R2 carries it now');
		assert.deepEqual([v.media.providers.bunny.ref, v.media.providers.bunny.status, v.media.providers.bunny.error], ['bunny-guid', 'failed', 'too_long']);
		assert.deepEqual([v.uploadStatus, v.processingIssue, v.r2.status], ['processing', undefined, 'queued']);
		const job = raw.TRANSCODE_QUEUE.messages.at(-1) as TranscodeJobMessage;
		await applyJobEvent(env, undefined, ev(job, { type: 'ready', result: RESULT }));
		v = videos.read(ID);
		assert.deepEqual([v.uploadStatus, v.r2.status], ['ready', 'ready']);
	});

	it('a legacy record (no media; Bunny\'s GUID is the video id) retries on R2, not on Bunny\'s deleted copy', async () => {
		const { env, raw, videos } = await refusedSetup({});
		const before = videos.read(ID);
		assert.equal(before.media, undefined);
		assert.deepEqual([bunnyCopyRefused(before), usableBunnyRef(before), hasBunnyCopy(before)], [true, null, false]);
		assert.equal(planFor(before, Date.now()).path, 'r2');
		assert.equal((await retryVideo(env as never, ID)).outcome, 'transcode_queued');
		assert.equal(raw.PROCESSING_CHECK_QUEUE.messages.filter((m: any) => m.kind !== 'bunny-delete').length, 0, 'Bunny\'s check loop is not asked');
		let v = videos.read(ID);
		assert.equal(v.media.providers.r2.ref, ID);
		assert.deepEqual([v.media.providers.bunny.status, v.media.providers.bunny.error], ['failed', 'too_long']);
		await applyJobEvent(env, undefined, ev(raw.TRANSCODE_QUEUE.messages.at(-1) as TranscodeJobMessage, { type: 'ready', result: RESULT }));
		v = videos.read(ID);
		assert.equal(v.uploadStatus, 'ready');
	});

	it('a rendition R2 made before the refusal is no `previous`: the retry is held to the plan\'s length again', async () => {
		const d1 = new SqliteD1();
		d1.db.prepare('UPDATE creator_tiers SET max_duration_minutes = 60').run();
		const r2 = { status: 'ready', jobId: 'j0', rev: 'r0rev0r0rev0r0re', access: 'pub', attempts: 1, queuedAt: '2026-12-08T09:00:00.000Z', readyAt: '2026-12-08T09:30:00.000Z', result: RESULT };
		const media = { providers: { r2: { ref: ID, status: 'ready' }, bunny: { ref: 'bunny-guid', status: 'failed', error: 'too_long' } } };
		const { env, raw, videos } = await refusedSetup({ media, r2 });
		Object.assign(env, { SEARCH_DB: d1 });
		assert.equal((await enqueueTranscode(env, ID, 'retry', { force: true })).queued, true);
		const job = raw.TRANSCODE_QUEUE.messages.at(-1) as TranscodeJobMessage;
		assert.equal(job.maxDurationSeconds, 3600);
		const v = videos.read(ID);
		assert.equal(v.r2.previous, undefined);
		assert.equal(lengthLimitApplies(v, 'sweep'), true, 'a requeue of this job is held to it too');
		// #2436 round 4 N1: the dropped rendition is retired (deleted after the grace period), and the provider no longer says ready
		assert.deepEqual(v.r2.retired.map((r: any) => [r.rev, r.access]), [[r2.rev, 'pub']]);
		assert.deepEqual(raw.PROCESSING_CHECK_QUEUE.messages.filter((m: any) => m.kind === 'media-retire').map((m: any) => m.rev), [r2.rev]);
		assert.notEqual(v.media.providers.r2.status, 'ready');

		// Not refused: the published rendition stays the fallback, as before
		const kept = setup({ uploadStatus: 'processing', media, r2 });
		Object.assign(kept.env, { SEARCH_DB: d1 });
		await enqueueTranscode(kept.env, ID, 'retry', { force: true });
		assert.equal(kept.videos.read(ID).r2.previous.rev, r2.rev);
	});

	// #2436 round 4 N2: Retry processing reopens the video in the job's own write, and puts it back if the send fails
	it('Retry processing reopens the failed video with its queued job; a failed send leaves it failed as it was', async () => {
		const { env, raw, videos } = await refusedSetup({ media: { providers: { bunny: { ref: 'bunny-guid', status: 'failed', error: 'too_long' } } } });
		const before = videos.read(ID);
		const refusing = { ...env, TRANSCODE_QUEUE: { send: async () => { throw new Error('queue down'); } } } as typeof env;
		assert.equal((await retryVideo(refusing as never, ID)).outcome, 'error');
		let v = videos.read(ID);
		assert.deepEqual([v.uploadStatus, v.processingIssue, v.processingAnnounced, v.r2, v.media], [before.uploadStatus, before.processingIssue, 'failed', before.r2, before.media]);
		let seen: any;
		const watching = { ...env, TRANSCODE_QUEUE: { send: async (job: unknown) => { seen = videos.read(ID); return raw.TRANSCODE_QUEUE.send(job as never); } } } as typeof env;
		assert.equal((await retryVideo(watching as never, ID)).outcome, 'transcode_queued');
		assert.deepEqual([seen.uploadStatus, seen.processingIssue, seen.processingAnnounced, seen.r2.status], ['processing', undefined, undefined, 'queued'], 'reopened before the job is sent');
		v = videos.read(ID);
		assert.deepEqual([v.uploadStatus, v.processingIssue, v.r2.status], ['processing', undefined, 'queued']);
	});
});
