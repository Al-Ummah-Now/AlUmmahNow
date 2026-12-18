import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
	captionDraftKey,
	forgetFeatureSwitches,
	originalPartKey,
	shortsMonthKey,
	studioExportFailureKey,
	studioExportFileKey,
	studioExportHeartbeatKey,
	studioExportSpecKey,
	studioExportSpecSchema,
	writeFeatureSwitch,
	type CaptionDraft,
	type StudioRenderJob,
	type SubtitleMetadata,
} from '@al-ummah/shared-types';
import { runWithErrorTrail } from '@al-ummah/shared-types/error-trail';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { forgetFeatureCaches } from '../src/lib/features';
import { channelIdMiddleware } from '../src/middleware/auth';
import { errorEnvelope } from '../src/middleware/error-envelope';
import { StudioShortCreate, StudioShortDelete, StudioShortGet, StudioShortRetry, StudioShortsList } from '../src/endpoints/studio/shorts';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import { publishRenderedDraft } from '../src/lib/studio/publish';
import { adminCancelShortExtraction, adminRetryShortExtraction, getShortExtraction, noteExtractTransition, reconcileShortExtraction } from '../src/lib/studio/shorts';
import { shortsJobDetail } from '../src/lib/shorts/adminJobs';
import { StudioProjectError } from '../src/lib/studio/projects';
import { buildApp, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

// Cloudflare Workers global used by `stageDraftOriginal`; in Node unit tests a pass-through TransformStream mirrors it.
if (typeof (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream === 'undefined') {
	(globalThis as unknown as { FixedLengthStream: unknown }).FixedLengthStream = class extends TransformStream<Uint8Array, Uint8Array> {
		constructor(_expectedLength: number) {
			super();
		}
	};
}

/**
 * In-memory R2 bucket with byte size and ReadableStream support so `stageDraftOriginal`
 * and `completeOriginal` run end-to-end during `publishRenderedDraft`.
 */
class StreamBucket extends MemoryBucket {
	private bytes = new Map<string, Uint8Array>();

	override async head(key: string) {
		const meta = await super.head(key);
		if (!meta) return null;
		const buf = this.bytes.get(key) ?? Buffer.from(this.store.get(key) ?? '');
		return { ...meta, size: buf.byteLength };
	}

	override async get(key: string) {
		const obj = await super.get(key);
		if (!obj) return null;
		const buf = this.bytes.get(key) ?? Buffer.from(this.store.get(key) ?? '');
		const copy = new Uint8Array(buf);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(copy);
				controller.close();
			},
		});
		return { ...obj, size: buf.byteLength, body };
	}

	override async put(
		key: string,
		value: string | ReadableStream<Uint8Array> | Uint8Array,
		options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string }; customMetadata?: Record<string, string>; httpMetadata?: Record<string, string> },
	) {
		let text: string;
		let rawBytes: Uint8Array;
		if (typeof value === 'string') {
			text = value;
			rawBytes = new TextEncoder().encode(value);
		} else if (value instanceof Uint8Array) {
			rawBytes = value;
			text = new TextDecoder().decode(value);
		} else {
			const chunks: Uint8Array[] = [];
			const reader = value.getReader();
			for (;;) {
				const { done, value: chunk } = await reader.read();
				if (done) break;
				if (chunk) chunks.push(chunk);
			}
			const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
			rawBytes = new Uint8Array(total);
			let offset = 0;
			for (const c of chunks) {
				rawBytes.set(c, offset);
				offset += c.byteLength;
			}
			text = new TextDecoder().decode(rawBytes);
		}
		const res = await super.put(key, text, options);
		if (res) this.bytes.set(key, rawBytes);
		return res;
	}

	override async list(opts: { limit?: number; cursor?: string; prefix?: string; startAfter?: string } = {}) {
		const page = await super.list(opts);
		return {
			...page,
			objects: page.objects.map((o) => ({
				...o,
				size: (this.bytes.get(o.key) ?? Buffer.from(this.store.get(o.key) ?? '')).byteLength,
			})),
		};
	}
}

const CHANNEL_ID = 'ch-shorts-1';
const SOURCE_ID = 'vid-source-1';
const OWNER_ID = 'owner-1';
const EDITOR_ID = 'editor-1';
const MOD_ID = 'mod-1';
const STRANGER_ID = 'stranger-1';
const QURAN_MARK = '\uE000Q|t|2:153\uE001';

async function setupEnv(opts: {
	switchOn?: boolean;
	shortsExtractPerMonth?: number;
	unlimited?: boolean;
	perHour?: number;
	perDay?: number;
	uploadRateLimit?: 'on' | 'off';
	videoOverrides?: Record<string, unknown>;
	channelOverrides?: Record<string, unknown>;
} = {}) {
	const sqlite = new SqliteD1();
	const db = sqlite as unknown as D1Database;
	const videos = new StreamBucket();
	const channels = new StreamBucket();
	const mediaPrivate = new StreamBucket();
	const mediaOriginals = new StreamBucket();
	const subtitles = new StreamBucket();
	const transcodeQueue = new MemoryQueue();
	const appQueue = new MemoryQueue();

	if (opts.unlimited) {
		await saveTier(db, 'unlimited', { name: 'Unlimited', unlimited: true }, 'test');
		await assignTier(db, OWNER_ID, 'unlimited', 'test');
	} else {
		await saveTier(
			db,
			'shorts-tier',
			{
				name: 'Shorts tier',
				perHour: opts.perHour ?? 20,
				perDay: opts.perDay ?? 100,
				maxConcurrent: 5,
				maxChannels: 5,
				shortsExtractPerMonth: opts.shortsExtractPerMonth ?? 10,
			},
			'test',
			{ create: true },
		);
		await assignTier(db, OWNER_ID, 'shorts-tier', 'test');
	}

	await channels.put(
		CHANNEL_ID,
		JSON.stringify({
			id: CHANNEL_ID,
			userId: OWNER_ID,
			name: 'Knowledge Channel',
			members: [
				{ userId: EDITOR_ID, role: 'editor', addedBy: OWNER_ID, addedAt: '2026-01-01T00:00:00.000Z' },
				{ userId: MOD_ID, role: 'moderator', addedBy: OWNER_ID, addedAt: '2026-01-01T00:00:00.000Z' },
			],
			...opts.channelOverrides,
		}),
	);

	await videos.put(
		SOURCE_ID,
		JSON.stringify(
			videoFixture({
				id: SOURCE_ID,
				userId: OWNER_ID,
				channelId: CHANNEL_ID,
				title: 'Full Lecture on Patience',
				description: 'A long lecture about patience and gratitude.',
				duration: 300,
				width: 1920,
				height: 1080,
				uploadStatus: 'ready',
				isPublic: true,
				isLive: false,
				category: 'lectures',
				tags: ['patience', 'lecture'],
				...opts.videoOverrides,
			}),
		),
	);

	const env = {
		SEARCH_DB: db,
		videos: videos as unknown as R2Bucket,
		channels: channels as unknown as R2Bucket,
		MEDIA_PRIVATE: mediaPrivate as unknown as R2Bucket,
		MEDIA_ORIGINALS: mediaOriginals as unknown as R2Bucket,
		subtitles: subtitles as unknown as R2Bucket,
		TRANSCODE_QUEUE: transcodeQueue as unknown as Queue,
		queue: appQueue as unknown as Queue,
		ENVIRONMENT: 'test',
		UPLOAD_RATE_LIMIT: opts.uploadRateLimit ?? 'off',
		'bunny-stream-key': '',
		bunny_stream_library_id: '',
	};

	if (opts.switchOn !== false) {
		await writeFeatureSwitch(env, { key: 'shortsExtract', enabled: true, expectedVersion: 0, actorId: 'admin-1', currentStored: false });
		forgetFeatureCaches();
	}

	const appFor = (auth: { userId: string; roles?: string[] } | null, useChannelMiddleware = false) =>
		buildApp((router) => {
			router.use('*', errorEnvelope);
			if (useChannelMiddleware) router.use('/api/*', channelIdMiddleware);
			router.post('/api/studio/projects/:videoId/shorts', StudioShortCreate);
			router.get('/api/studio/projects/:videoId/shorts', StudioShortsList);
			router.get('/api/studio/projects/:videoId/shorts/:extractId', StudioShortGet);
			router.post('/api/studio/projects/:videoId/shorts/:extractId/retry', StudioShortRetry);
			router.delete('/api/studio/projects/:videoId/shorts/:extractId', StudioShortDelete);
			router.get('/api/videos/:id', VideoFetch);
		}, auth);

	return { sqlite, db, videos, channels, mediaPrivate, mediaOriginals, subtitles, transcodeQueue, appQueue, env, appFor };
}

beforeEach(() => {
	forgetFeatureSwitches();
	forgetFeatureCaches();
});
afterEach(() => {
	forgetFeatureSwitches();
	forgetFeatureCaches();
});

const validBody = (over: Record<string, unknown> = {}) => ({
	startSec: 60,
	endSec: 90,
	framing: { mode: 'crop', aspect: '9:16', cropX: 0.4 },
	title: 'On Patience',
	description: 'Short clip from the lecture',
	visibility: 'draft',
	includeSourceLink: true,
	copyCaptions: true,
	...over,
});

describe('Studio Shorts extraction API (AUN-SHORTS-EXTRACT)', () => {
	it('returns 404 feature_off when shortsExtract switch is off', async () => {
		const h = await setupEnv({ switchOn: false });
		const app = h.appFor({ userId: OWNER_ID });
		const res = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
			h.env as never,
		);
		assert.equal(res.status, 404);
		const json = (await res.json()) as Record<string, unknown>;
		assert.equal(json.code, 'feature_off');
		assert.equal(json.feature, 'shortsExtract');

		const listRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, {}, h.env as never);
		assert.equal(listRes.status, 404);
		assert.equal(((await listRes.json()) as Record<string, unknown>).code, 'feature_off');
	});

	it('enforces RBAC: owner and editor allowed; moderator, stranger, and suspended/deleted channels get 403', async () => {
		const h = await setupEnv();
		for (const [userId, expected] of [
			[OWNER_ID, 201],
			[EDITOR_ID, 201],
			[MOD_ID, 403],
			[STRANGER_ID, 403],
		] as const) {
			const app = h.appFor({ userId }, true);
			const res = await app.request(
				`/api/studio/projects/${SOURCE_ID}/shorts`,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json', channelId: CHANNEL_ID },
					body: JSON.stringify(validBody({ title: `By ${userId}` })),
				},
				h.env as never,
			);
			assert.equal(res.status, expected, `userId=${userId}`);
		}

		// Suspended channel is refused with 403
		const suspended = await setupEnv({ channelOverrides: { isSuspended: true } });
		const susRes = await suspended.appFor({ userId: OWNER_ID }).request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
			suspended.env as never,
		);
		assert.equal(susRes.status, 403);

		// Deleted channel is refused with 403
		const deleted = await setupEnv({ channelOverrides: { isDeleted: true } });
		const delRes = await deleted.appFor({ userId: OWNER_ID }).request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
			deleted.env as never,
		);
		assert.equal(delRes.status, 403);
	});

	it('validates range (400/422), source state (422), and framing (rejects original on landscape, allows on portrait/square)', async () => {
		const h = await setupEnv();
		const app = h.appFor({ userId: OWNER_ID });
		const post = (body: Record<string, unknown>) =>
			app.request(
				`/api/studio/projects/${SOURCE_ID}/shorts`,
				{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
				h.env as never,
			);

		// Too short (< 5 s) -> 400 schema validation
		assert.equal((await post(validBody({ startSec: 0, endSec: 3 }))).status, 400);
		// Too long (> 180 s) -> 400 schema validation
		assert.equal((await post(validBody({ startSec: 0, endSec: 185 }))).status, 400);
		// Past source duration (source is 300 s) -> 422 range_invalid
		const pastEnd = await post(validBody({ startSec: 250, endSec: 320 }));
		assert.equal(pastEnd.status, 422);
		assert.equal(((await pastEnd.json()) as Record<string, unknown>).code, 'range_invalid');

		// Original framing on 1920x1080 landscape source -> 422 framing_not_allowed
		const origLandscape = await post(validBody({ framing: { mode: 'original' } }));
		assert.equal(origLandscape.status, 422);
		assert.equal(((await origLandscape.json()) as Record<string, unknown>).code, 'framing_not_allowed');

		// Blur fit 1:1 on landscape -> 201 and spec has 1080x1080 + reframe
		const blurSquare = await post(validBody({ framing: { mode: 'blur_fit', aspect: '1:1' } }));
		assert.equal(blurSquare.status, 201);
		const blurData = ((await blurSquare.json()) as { data: { id: string } }).data;
		const storedSpec = studioExportSpecSchema.parse(await (await h.mediaPrivate.get(studioExportSpecKey(SOURCE_ID, blurData.id)))!.json());
		assert.equal(storedSpec.width, 1080);
		assert.equal(storedSpec.height, 1080);
		assert.deepEqual(storedSpec.reframe, { mode: 'blur_fit', aspect: '1:1' });

		// Original framing on portrait source (1080x1920) -> 201
		const portrait = await setupEnv({ videoOverrides: { width: 1080, height: 1920 } });
		const origPortrait = await portrait.appFor({ userId: OWNER_ID }).request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ framing: { mode: 'original' } })) },
			portrait.env as never,
		);
		assert.equal(origPortrait.status, 201);

		// Not ready source -> 422 source_not_ready
		const notReady = await setupEnv({ videoOverrides: { uploadStatus: 'processing' } });
		const nrRes = await notReady.appFor({ userId: OWNER_ID }).request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
			notReady.env as never,
		);
		assert.equal(nrRes.status, 422);
		assert.equal(((await nrRes.json()) as Record<string, unknown>).code, 'source_not_ready');

		// Live video -> 422 source_blocked
		const live = await setupEnv({ videoOverrides: { isLive: true } });
		const liveRes = await live.appFor({ userId: OWNER_ID }).request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
			live.env as never,
		);
		assert.equal(liveRes.status, 422);
		assert.equal(((await liveRes.json()) as Record<string, unknown>).code, 'source_blocked');
	});

	it('enforces max 3 concurrent active extractions per channel (429 too_many_running)', async () => {
		const h = await setupEnv({ shortsExtractPerMonth: 20 });
		const app = h.appFor({ userId: OWNER_ID });
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const res = await app.request(
				`/api/studio/projects/${SOURCE_ID}/shorts`,
				{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ title: `Short ${i + 1}` })) },
				h.env as never,
			);
			assert.equal(res.status, 201);
			ids.push(((await res.json()) as { data: { id: string } }).data.id);
		}

		// 4th concurrent extraction is rejected with 429
		const fourth = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ title: 'Short 4' })) },
			h.env as never,
		);
		assert.equal(fourth.status, 429);
		assert.equal(((await fourth.json()) as Record<string, unknown>).code, 'too_many_running');

		// Cancelling one frees a slot
		const cancel = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${ids[0]}`, { method: 'DELETE' }, h.env as never);
		assert.equal(cancel.status, 200);
		const retry4th = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ title: 'Short 4 after cancel' })) },
			h.env as never,
		);
		assert.equal(retry4th.status, 201);
	});

	it('enforces monthly tier quota (402 upgrade_required) and bypasses it for unlimited tier and Super Admin', async () => {
		const h = await setupEnv({ shortsExtractPerMonth: 2 });
		const app = h.appFor({ userId: OWNER_ID });
		const thisMonth = shortsMonthKey(new Date());

		// Seed 2 ready extractions counted this month and 1 from a previous month (should not count)
		for (const [id, month] of [
			[crypto.randomUUID(), thisMonth],
			[crypto.randomUUID(), thisMonth],
			[crypto.randomUUID(), '2025-01'],
		] as const) {
			await h.db
				.prepare(
					`INSERT INTO short_extractions (id, channel_id, source_video_id, created_by, owner_id, start_ms, end_ms, framing, options, status, counted_month, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, 0, 30000, '{"mode":"crop"}', '{"title":"Old"}', 'ready', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
				)
				.bind(id, CHANNEL_ID, SOURCE_ID, OWNER_ID, OWNER_ID, month)
				.run();
		}

		// Exhausted -> 402 upgrade_required
		const blocked = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
			h.env as never,
		);
		assert.equal(blocked.status, 402);
		const body = (await blocked.json()) as Record<string, unknown>;
		assert.equal(body.code, 'upgrade_required');
		assert.equal(body.entitlement, 'studio.shortsExtract.perMonth');
		assert.equal(body.limit, 2);
		assert.equal(body.used, 2);

		// Super Admin bypasses quota
		const superApp = h.appFor({ userId: OWNER_ID, roles: ['Super Admin'] });
		const superRes = await superApp.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ title: 'Super Admin Short' })) },
			h.env as never,
		);
		assert.equal(superRes.status, 201);

		// Unlimited tier bypasses quota even with shortsExtractPerMonth = 0
		const unl = await setupEnv({ unlimited: true });
		const unlRes = await unl.appFor({ userId: OWNER_ID }).request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ title: 'Unlimited Short' })) },
			unl.env as never,
		);
		assert.equal(unlRes.status, 201);
	});

	it('happy path: create -> list -> rendering -> publishRenderedDraft -> sliced captions (preserving Quran markers) -> counted_month set', async () => {
		const h = await setupEnv({ shortsExtractPerMonth: 10 });
		// Seed published Arabic captions (overlapping [60, 90] with a Quran marker) and English captions (outside [60, 90])
		const arVtt = [
			'WEBVTT',
			'',
			'c1',
			'00:00:10.000 --> 00:00:20.000',
			'خارج المقطع',
			'',
			'c2',
			'00:01:05.000 --> 00:01:15.000',
			`\u200fيا أيها الذين آمنوا ${QURAN_MARK}`,
			'',
			'c3',
			'00:01:25.000 --> 00:01:40.000',
			'نهاية المقطع',
			'',
		].join('\n');
		const enVtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nOnly in intro\n';
		await h.subtitles.put(`${SOURCE_ID}/ar.vtt`, arVtt, { customMetadata: { quran: '1' } });
		await h.subtitles.put(`${SOURCE_ID}/en.vtt`, enVtt);
		const subMeta: SubtitleMetadata = {
			videoId: SOURCE_ID,
			tracks: [
				{
					id: 't-ar',
					language: 'ar',
					label: 'Arabic',
					kind: 'subtitles',
					isDefault: true,
					isAutoGenerated: true,
					origin: 'machine_edited',
					version: 2,
					hasQuranText: true,
					uploadedBy: OWNER_ID,
					uploadedAt: '2026-01-01T00:00:00.000Z',
					fileSize: arVtt.length,
					format: 'vtt',
					url: `/api/videos/${SOURCE_ID}/subtitles/ar`,
					status: 'ready',
				},
				{
					id: 't-en',
					language: 'en',
					label: 'English',
					kind: 'subtitles',
					isDefault: false,
					isAutoGenerated: false,
					uploadedBy: OWNER_ID,
					uploadedAt: '2026-01-01T00:00:00.000Z',
					fileSize: enVtt.length,
					format: 'vtt',
					url: `/api/videos/${SOURCE_ID}/subtitles/en`,
					status: 'ready',
				},
			],
		};
		await h.subtitles.put(`${SOURCE_ID}/metadata.json`, JSON.stringify(subMeta));

		// Seed a French draft (overlapping [60, 90] with Quran segment) and a Spanish draft (outside range)
		const frDraft: CaptionDraft = {
			v: 1,
			videoId: SOURCE_ID,
			language: 'fr',
			version: 3,
			kind: 'translation',
			sourceLanguage: 'ar',
			origin: 'translation',
			edited: true,
			cues: [
				{ id: 'c1', startMs: 5_000, endMs: 10_000, segments: [{ type: 'speech', text: 'Intro' }] },
				{ id: 'c2', startMs: 65_000, endMs: 75_000, segments: [{ type: 'quran', range: '2:153', status: 'accepted' }] },
			],
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
			updatedBy: OWNER_ID,
			publishedVersion: 2,
		};
		const esDraft: CaptionDraft = {
			...frDraft,
			language: 'es',
			cues: [{ id: 'c1', startMs: 1_000, endMs: 4_000, segments: [{ type: 'speech', text: 'Fuera' }] }],
		};
		await h.subtitles.put(captionDraftKey(SOURCE_ID, 'fr'), JSON.stringify(frDraft));
		await h.subtitles.put(captionDraftKey(SOURCE_ID, 'es'), JSON.stringify(esDraft));

		const app = h.appFor({ userId: OWNER_ID }, true);
		const ch = { channelId: CHANNEL_ID };

		// 1. Create extraction
		const createRes = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json', ...ch }, body: JSON.stringify(validBody()) },
			h.env as never,
		);
		assert.equal(createRes.status, 201);
		const created = ((await createRes.json()) as { data: Record<string, unknown> }).data;
		const extractId = created.id as string;
		assert.equal(created.status, 'queued');
		assert.equal(created.targetVideoId, null);
		assert.deepEqual(created.framing, { mode: 'crop', aspect: '9:16', cropX: 0.4 });

		// Verify studio_export message queued and spec written
		assert.equal(h.transcodeQueue.messages.length, 1);
		const job = h.transcodeQueue.messages[0] as StudioRenderJob;
		assert.equal(job.kind, 'studio_export');
		assert.equal(job.videoId, SOURCE_ID);
		assert.equal(job.exportId, extractId);
		assert.ok(job.runId);
		const spec = studioExportSpecSchema.parse(await (await h.mediaPrivate.get(studioExportSpecKey(SOURCE_ID, extractId)))!.json());
		assert.deepEqual(spec.reframe, { mode: 'crop', aspect: '9:16', cropX: 0.4 });
		assert.deepEqual(spec.clips, [{ source: 0, inMs: 60_000, outMs: 90_000, timelineStartMs: 0, durationMs: 30_000, speed: 1, volume: 1 }]);

		// 2. List extractions
		const listRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, {}, h.env as never);
		assert.equal(listRes.status, 200);
		const listed = ((await listRes.json()) as { data: { items: Array<{ id: string }> } }).data.items;
		assert.equal(listed.length, 1);
		assert.equal(listed[0].id, extractId);

		// 3. Heartbeat -> status transitions to rendering with progress
		await h.mediaPrivate.put(studioExportHeartbeatKey(SOURCE_ID, extractId, job.runId), JSON.stringify({ progress: 55 }));
		const renderingRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, {}, h.env as never);
		assert.equal(renderingRes.status, 200);
		const rendering = ((await renderingRes.json()) as { data: { status: string; progress: number } }).data;
		assert.equal(rendering.status, 'rendering');
		assert.equal(rendering.progress, 55);

		// 4. Rendered MP4 appears -> status triggers publishRenderedDraft idempotently
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, extractId), 'fake-mp4-bytes-for-short');
		const handoffRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, { headers: ch }, h.env as never);
		assert.equal(handoffRes.status, 200);
		const handoff = ((await handoffRes.json()) as { data: { status: string; targetVideoId: string | null } }).data;
		assert.equal(handoff.status, 'processing');
		assert.equal(handoff.targetVideoId, extractId);

		// Verify D1 row has counted_month set
		const dbRow = await h.db.prepare('SELECT status, target_video_id, counted_month FROM short_extractions WHERE id = ?').bind(extractId).first<{ status: string; target_video_id: string; counted_month: string }>();
		assert.equal(dbRow?.status, 'processing');
		assert.equal(dbRow?.target_video_id, extractId);
		assert.equal(dbRow?.counted_month, shortsMonthKey(new Date()));

		// Verify staged original in MEDIA_ORIGINALS
		assert.ok(await h.mediaOriginals.head(originalPartKey(extractId, extractId, 0)));

		// Verify created Short video record
		const shortVideo = h.videos.read(extractId);
		assert.ok(shortVideo);
		assert.equal(shortVideo.format, 'short');
		assert.equal(shortVideo.title, 'On Patience');
		assert.equal(shortVideo.description, 'Short clip from the lecture');
		assert.equal(shortVideo.isDraft, true);
		assert.equal(shortVideo.isPublic, false);
		assert.equal(shortVideo.studioCopiedFrom, SOURCE_ID);
		assert.deepEqual(shortVideo.extractedFrom, { videoId: SOURCE_ID, startSec: 60, endSec: 90, includeSourceLink: true });
		assert.equal(shortVideo.uploadStatus, 'processing');

		// Verify sliced published Arabic track preserved Quran marker & metadata; empty English track omitted
		const copiedArObj = await h.subtitles.get(`${extractId}/ar.vtt`);
		assert.ok(copiedArObj);
		const copiedArVtt = await copiedArObj.text();
		assert.ok(copiedArVtt.includes('00:00:05.000 --> 00:00:15.000'));
		assert.ok(copiedArVtt.includes('00:00:25.000 --> 00:00:30.000'));
		assert.ok(copiedArVtt.includes(QURAN_MARK), 'Quran marker must survive slicing');
		assert.ok(!copiedArVtt.includes('خارج المقطع'));
		assert.equal(copiedArObj.customMetadata?.quran, '1');
		assert.equal(await h.subtitles.get(`${extractId}/en.vtt`), null, 'empty sliced track must not be attached');
		assert.deepEqual(shortVideo.subtitleLanguages, ['ar']);
		assert.equal(shortVideo.hasSubtitles, true);

		// Verify sliced French draft stayed a draft (no publishedVersion) & preserved Quran segment; empty Spanish draft omitted
		const copiedFrDraft = h.subtitles.read<CaptionDraft>(captionDraftKey(extractId, 'fr'));
		assert.ok(copiedFrDraft);
		assert.equal(copiedFrDraft.videoId, extractId);
		assert.equal(copiedFrDraft.publishedVersion, undefined, 'copied draft stays a draft');
		assert.deepEqual(copiedFrDraft.cues, [{ id: 'c1', startMs: 5_000, endMs: 15_000, segments: [{ type: 'quran', range: '2:153', status: 'accepted' }] }]);
		assert.equal(h.subtitles.read(captionDraftKey(extractId, 'es')), null);

		// 5. Polling again is idempotent, and transitions to ready once the Short finishes transcoding
		const pollAgain = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, {}, h.env as never);
		assert.equal(pollAgain.status, 200);
		assert.equal(((await pollAgain.json()) as { data: { status: string } }).data.status, 'processing');

		await h.videos.put(extractId, JSON.stringify({ ...shortVideo, uploadStatus: 'ready' }));
		const readyRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, {}, h.env as never);
		assert.equal(readyRes.status, 200);
		assert.equal(((await readyRes.json()) as { data: { status: string } }).data.status, 'ready');
	});

	it('publishRenderedDraft supports unlisted and public visibility and respects copyCaptions: false', async () => {
		const h = await setupEnv();
		await h.subtitles.put(`${SOURCE_ID}/ar.vtt`, 'WEBVTT\n\n00:00:05.000 --> 00:00:15.000\nHello\n');
		await h.subtitles.put(`${SOURCE_ID}/metadata.json`, JSON.stringify({
			videoId: SOURCE_ID,
			tracks: [{ id: 't1', language: 'ar', label: 'Arabic', kind: 'subtitles', isDefault: true, isAutoGenerated: false, uploadedBy: OWNER_ID, uploadedAt: '2026-01-01T00:00:00Z', fileSize: 50, format: 'vtt', url: '/u', status: 'ready' }],
		}));

		const app = h.appFor({ userId: OWNER_ID }, true);
		const createUnlisted = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json', channelId: CHANNEL_ID },
				body: JSON.stringify(validBody({ startSec: 0, endSec: 20, visibility: 'unlisted', copyCaptions: false })),
			},
			h.env as never,
		);
		assert.equal(createUnlisted.status, 201);
		const extractId = ((await createUnlisted.json()) as { data: { id: string } }).data.id;
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, extractId), 'mp4');
		const statusRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(statusRes.status, 200);

		const created = h.videos.read(extractId);
		assert.equal(created.isDraft, undefined);
		assert.equal(created.isPublic, false);
		assert.equal(created.isUnlisted, true);
		assert.equal(await h.subtitles.get(`${extractId}/ar.vtt`), null, 'copyCaptions: false must not copy captions');

		// Also verify direct publishRenderedDraft with visibility: 'public'
		const pubId = crypto.randomUUID();
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, pubId), 'mp4');
		const pubApp = buildApp((router) => {
			router.post('/pub', async (c) =>
				publishRenderedDraft(c as never, h.mediaPrivate as unknown as R2Bucket, h.videos.read(SOURCE_ID), OWNER_ID, OWNER_ID, pubId, {
					format: 'short',
					title: 'Public Short',
					visibility: 'public',
					extractedFrom: { videoId: SOURCE_ID, startSec: 0, endSec: 20, includeSourceLink: true },
				}),
			);
		}, { userId: OWNER_ID });
		const pubRes = await pubApp.request('/pub', { method: 'POST' }, h.env as never);
		assert.equal(pubRes.status, 200);
		const pubVideo = h.videos.read(pubId);
		assert.equal(pubVideo.isDraft, undefined);
		assert.equal(pubVideo.isPublic, true);
		assert.equal(pubVideo.isUnlisted, undefined);
		assert.equal(pubVideo.format, 'short');
	});

	it('supports retry of failed extractions, cancel of active extractions, dismiss of failed extractions, and logs channel_audit with agent origin', async () => {
		const h = await setupEnv();
		const app = h.appFor({ userId: EDITOR_ID });

		// Create inside an agent/assistant request origin so channel_audit records `origin`
		const createRes = await runWithErrorTrail(
			{
				requestId: 'req-1',
				origin: { kind: 'agent', clientId: 'studio-app', clientName: 'Studio', agentName: 'Studio Assistant', agentReported: true },
			},
			() =>
				app.request(
					`/api/studio/projects/${SOURCE_ID}/shorts`,
					{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) },
					h.env as never,
				),
		);
		assert.equal(createRes.status, 201);
		const extractId = ((await createRes.json()) as { data: { id: string } }).data.id;
		const firstRunId = (h.transcodeQueue.messages[0] as StudioRenderJob).runId!;

		// Cannot retry while still queued
		const earlyRetry = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}/retry`, { method: 'POST' }, h.env as never);
		assert.equal(earlyRetry.status, 409);

		// Simulate render failure -> GET updates status to failed
		await h.mediaPrivate.put(studioExportFailureKey(SOURCE_ID, extractId, firstRunId), '{}');
		const failedRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, {}, h.env as never);
		assert.equal(failedRes.status, 200);
		assert.equal(((await failedRes.json()) as { data: { status: string } }).data.status, 'failed');

		// Retry succeeds with new runId + supersedes
		const retryRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}/retry`, { method: 'POST' }, h.env as never);
		assert.equal(retryRes.status, 200);
		assert.equal(((await retryRes.json()) as { data: { status: string } }).data.status, 'queued');
		assert.equal(h.transcodeQueue.messages.length, 2);
		const secondRunId = (h.transcodeQueue.messages[1] as StudioRenderJob).runId!;
		assert.notEqual(secondRunId, firstRunId);
		const retriedSpec = studioExportSpecSchema.parse(await (await h.mediaPrivate.get(studioExportSpecKey(SOURCE_ID, extractId)))!.json());
		assert.deepEqual(retriedSpec.supersedes, [firstRunId]);

		// Cancel active extraction
		const cancelRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, { method: 'DELETE' }, h.env as never);
		assert.equal(cancelRes.status, 200);
		assert.equal(((await cancelRes.json()) as { data: { status: string } }).data.status, 'cancelled');

		// Cancelling again returns 409
		const cancelAgain = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, { method: 'DELETE' }, h.env as never);
		assert.equal(cancelAgain.status, 409);

		// Dismiss a failed extraction removes it from list
		const c2 = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody({ title: 'Will Fail' })) },
			h.env as never,
		);
		const failId = ((await c2.json()) as { data: { id: string } }).data.id;
		await h.db.prepare(`UPDATE short_extractions SET status = 'failed', error = 'render_failed' WHERE id = ?`).bind(failId).run();
		const dismissRes = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${failId}`, { method: 'DELETE' }, h.env as never);
		assert.equal(dismissRes.status, 200);
		assert.equal((await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${failId}`, {}, h.env as never)).status, 404);

		// Verify channel_audit rows recorded actions and agent `origin`
		const audits = (
			await h.db.prepare(`SELECT action, actor_id, origin FROM channel_audit WHERE channel_id = ? ORDER BY created_at ASC, id ASC`).bind(CHANNEL_ID).all<{ action: string; actor_id: string; origin: string | null }>()
		).results ?? [];
		assert.deepEqual(
			audits.map((a) => a.action),
			['short_extracted', 'short_extracted', 'short_extract_cancelled', 'short_extracted', 'short_extract_cancelled'],
		);
		assert.equal(audits[0].actor_id, EDITOR_ID);
		assert.ok(audits[0].origin, 'agent origin must be recorded on channel_audit');
		assert.equal(JSON.parse(audits[0].origin!).agentName, 'Studio Assistant');
		assert.equal(JSON.parse(audits[0].origin!).clientName, 'Studio');
	});

	it('viewer attribution (GET /api/videos/:id): exposes sourceVideo only for public/unlisted linked sources, never leaks private/draft/deleted/disabled', async () => {
		const h = await setupEnv();
		const app = h.appFor(null); // public anonymous viewer

		const putShort = async (id: string, extractedFrom: Record<string, unknown>) => {
			await h.videos.put(
				id,
				JSON.stringify(
					videoFixture({
						id,
						userId: OWNER_ID,
						channelId: CHANNEL_ID,
						title: `Short ${id}`,
						duration: 30,
						width: 1080,
						height: 1920,
						format: 'short',
						uploadStatus: 'ready',
						isPublic: true,
						extractedFrom,
					}),
				),
			);
		};

		// 1. Public source + includeSourceLink: true -> sourceVideo exposed, raw extractedFrom stripped
		await putShort('short-public', { videoId: SOURCE_ID, startSec: 60, endSec: 90, includeSourceLink: true });
		const resPublic = await app.request('/api/videos/short-public', {}, h.env as never);
		assert.equal(resPublic.status, 200);
		const viewPublic = (await resPublic.json()) as Record<string, unknown>;
		assert.deepEqual(viewPublic.sourceVideo, { id: SOURCE_ID, title: 'Full Lecture on Patience', startSec: 60, endSec: 90 });
		assert.equal('extractedFrom' in viewPublic, false);

		// 2. Unlisted source -> sourceVideo exposed
		await h.videos.put('src-unlisted', JSON.stringify(videoFixture({ id: 'src-unlisted', title: 'Unlisted Talk', isPublic: false, isUnlisted: true, uploadStatus: 'ready' })));
		await putShort('short-unlisted', { videoId: 'src-unlisted', startSec: 12.5, endSec: 45, includeSourceLink: true });
		const viewUnlisted = (await (await app.request('/api/videos/short-unlisted', {}, h.env as never)).json()) as Record<string, unknown>;
		assert.deepEqual(viewUnlisted.sourceVideo, { id: 'src-unlisted', title: 'Unlisted Talk', startSec: 12.5, endSec: 45 });

		// 3. Private source -> sourceVideo hidden
		await h.videos.put('src-private', JSON.stringify(videoFixture({ id: 'src-private', title: 'Secret Private', isPublic: false, uploadStatus: 'ready' })));
		await putShort('short-private', { videoId: 'src-private', startSec: 10, endSec: 20, includeSourceLink: true });
		const viewPrivate = (await (await app.request('/api/videos/short-private', {}, h.env as never)).json()) as Record<string, unknown>;
		assert.equal(viewPrivate.sourceVideo, undefined);
		assert.equal('extractedFrom' in viewPrivate, false);

		// 4. Draft source -> sourceVideo hidden
		await h.videos.put('src-draft', JSON.stringify(videoFixture({ id: 'src-draft', title: 'Unpublished Draft', isPublic: false, isDraft: true, uploadStatus: 'ready' })));
		await putShort('short-draft', { videoId: 'src-draft', startSec: 10, endSec: 20, includeSourceLink: true });
		const viewDraft = (await (await app.request('/api/videos/short-draft', {}, h.env as never)).json()) as Record<string, unknown>;
		assert.equal(viewDraft.sourceVideo, undefined);

		// 5. Deleted source -> sourceVideo hidden
		await h.videos.put('src-deleted', JSON.stringify(videoFixture({ id: 'src-deleted', title: 'Deleted Video', isPublic: true, isDeleted: true, uploadStatus: 'ready' })));
		await putShort('short-deleted', { videoId: 'src-deleted', startSec: 10, endSec: 20, includeSourceLink: true });
		const viewDeleted = (await (await app.request('/api/videos/short-deleted', {}, h.env as never)).json()) as Record<string, unknown>;
		assert.equal(viewDeleted.sourceVideo, undefined);

		// 6. includeSourceLink: false on public source -> sourceVideo hidden
		await putShort('short-disabled', { videoId: SOURCE_ID, startSec: 60, endSec: 90, includeSourceLink: false });
		const viewDisabled = (await (await app.request('/api/videos/short-disabled', {}, h.env as never)).json()) as Record<string, unknown>;
		assert.equal(viewDisabled.sourceVideo, undefined);
		assert.equal('extractedFrom' in viewDisabled, false);
	});

	it('B1: GET auto-publish enforces upload-session rate limits and Creator Terms', async () => {
		const h = await setupEnv({ perHour: 1, perDay: 1, uploadRateLimit: 'on' });
		const app = h.appFor({ userId: OWNER_ID }, true);
		const headers = { 'Content-Type': 'application/json', channelId: CHANNEL_ID };

		const create1 = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, { method: 'POST', headers, body: JSON.stringify(validBody({ title: 'First' })) }, h.env as never);
		const create2 = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, { method: 'POST', headers, body: JSON.stringify(validBody({ title: 'Second' })) }, h.env as never);
		assert.equal(create1.status, 201);
		assert.equal(create2.status, 201);
		const id1 = ((await create1.json()) as { data: { id: string } }).data.id;
		const id2 = ((await create2.json()) as { data: { id: string } }).data.id;
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, id1), 'mp4-1');
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, id2), 'mp4-2');

		// First GET auto-publish spends the single hourly/daily upload session -> processing
		const get1 = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${id1}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(get1.status, 200);
		assert.equal(((await get1.json()) as { data: { status: string } }).data.status, 'processing');
		assert.ok(h.videos.read(id1));

		// Second GET auto-publish is refused by upload-session limit (429): does not publish a 2nd Short
		const get2 = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${id2}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(get2.status, 200);
		assert.equal(((await get2.json()) as { data: { status: string } }).data.status, 'queued');
		assert.equal(h.videos.read(id2), null, 'rate-limited Short must not create a video record');

		// Enabling creatorTerms blocks unaccepted callers on POST create (403 terms_required) and GET handoff
		await writeFeatureSwitch(h.env, { key: 'creatorTerms', enabled: true, expectedVersion: 0, actorId: 'admin-1', currentStored: false });
		forgetFeatureCaches();
		const blockedCreate = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, { method: 'POST', headers, body: JSON.stringify(validBody({ title: 'No ToS' })) }, h.env as never);
		assert.equal(blockedCreate.status, 403);
		assert.equal(((await blockedCreate.json()) as { code: string }).code, 'terms_required');

		// Existing queued extraction fails cleanly with terms_required on GET handoff instead of bypassing ToS
		const termsGet = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts/${id2}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(termsGet.status, 200);
		const termsData = ((await termsGet.json()) as { data: { status: string; error: string | null } }).data;
		assert.equal(termsData.status, 'failed');
		assert.equal(termsData.error, 'terms_required');
		assert.equal(h.videos.read(id2), null);
	});

	it('S1: GET without channelId header stays read-only; editor with channelId publishes under channel owner tier', async () => {
		const h = await setupEnv({ uploadRateLimit: 'on' });
		const editorApp = h.appFor({ userId: EDITOR_ID }, true);
		const createRes = await editorApp.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json', channelId: CHANNEL_ID }, body: JSON.stringify(validBody()) },
			h.env as never,
		);
		assert.equal(createRes.status, 201);
		const extractId = ((await createRes.json()) as { data: { id: string } }).data.id;
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, extractId), 'mp4');

		// Polling without channelId header must NOT trigger publish
		const noHeaderRes = await editorApp.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, {}, h.env as never);
		assert.equal(noHeaderRes.status, 200);
		assert.equal(((await noHeaderRes.json()) as { data: { status: string } }).data.status, 'queued');
		assert.equal(h.videos.read(extractId), null);

		// Polling WITH channelId header triggers publish under the channel owner's tier (editor has no personal tier)
		const withHeaderRes = await editorApp.request(`/api/studio/projects/${SOURCE_ID}/shorts/${extractId}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(withHeaderRes.status, 200);
		assert.equal(((await withHeaderRes.json()) as { data: { status: string } }).data.status, 'processing');
		assert.ok(h.videos.read(extractId));
	});

	it('S2: cancelling concurrently during publish handoff soft-deletes the orphaned Short draft', async () => {
		const h = await setupEnv();
		const app = h.appFor({ userId: OWNER_ID }, true);
		const createRes = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json', channelId: CHANNEL_ID }, body: JSON.stringify(validBody()) },
			h.env as never,
		);
		const extractId = ((await createRes.json()) as { data: { id: string } }).data.id;
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, extractId), 'mp4');

		// Simulate a DELETE arriving mid-handoff right before publishRenderedDraft completes
		const raceApp = buildApp((router) => {
			router.use('/api/*', channelIdMiddleware);
			router.get('/api/race/:extractId', async (c) => {
				const data = await getShortExtraction(
					c as never,
					h.mediaPrivate as unknown as R2Bucket,
					h.videos.read(SOURCE_ID),
					c.req.param('extractId'),
					{
						admit: async (_ctx, next) => { await next(); },
						checkDraftAllowed: async () => null,
						completeOriginal: async () => true,
						markUploadComplete: async () => {
							// Concurrent DELETE cancels the row in D1 while handoff is in flight
							await h.db.prepare(`UPDATE short_extractions SET status = 'cancelled' WHERE id = ?`).bind(extractId).run();
							return true;
						},
					},
				);
				return c.json({ success: true, data });
			});
		}, { userId: OWNER_ID });

		const raceRes = await raceApp.request(`/api/race/${extractId}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(raceRes.status, 200);
		assert.equal(((await raceRes.json()) as { data: { status: string } }).data.status, 'cancelled');
		const orphan = h.videos.read(extractId);
		assert.ok(orphan, 'draft record was written before race');
		assert.equal(orphan.isDeleted, true, 'orphaned Short draft must be soft-deleted when extraction was cancelled');
	});

	it('S3: deterministic 4xx publish errors transition the extraction to failed instead of spinning', async () => {
		const h = await setupEnv();
		const app = h.appFor({ userId: OWNER_ID }, true);
		const createRes = await app.request(
			`/api/studio/projects/${SOURCE_ID}/shorts`,
			{ method: 'POST', headers: { 'Content-Type': 'application/json', channelId: CHANNEL_ID }, body: JSON.stringify(validBody()) },
			h.env as never,
		);
		const extractId = ((await createRes.json()) as { data: { id: string } }).data.id;
		await h.mediaPrivate.put(studioExportFileKey(SOURCE_ID, extractId), 'mp4');

		const failApp = buildApp((router) => {
			router.use('/api/*', channelIdMiddleware);
			router.get('/api/fail/:extractId', async (c) => {
				const data = await getShortExtraction(
					c as never,
					h.mediaPrivate as unknown as R2Bucket,
					h.videos.read(SOURCE_ID),
					c.req.param('extractId'),
					{
						admit: async () => { throw new StudioProjectError(422, 'invalid_export_file'); },
						checkDraftAllowed: async () => null,
						completeOriginal: async () => true,
						markUploadComplete: async () => true,
					},
				);
				return c.json({ success: true, data });
			});
		}, { userId: OWNER_ID });

		const res = await failApp.request(`/api/fail/${extractId}`, { headers: { channelId: CHANNEL_ID } }, h.env as never);
		assert.equal(res.status, 200);
		const view = ((await res.json()) as { data: { status: string; error: string | null } }).data;
		assert.equal(view.status, 'failed');
		assert.equal(view.error, 'invalid_export_file');
	});
});


describe('Shorts jobs admin: exports (videos admin › Operations › Shorts jobs)', () => {
	const realFetch = globalThis.fetch;
	let posted: Array<{ events?: Array<{ action?: { key?: string; retry?: { path?: string; body?: unknown } } }>; resolved?: Array<{ key: string }> }> = [];
	beforeEach(() => {
		posted = [];
		globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
			posted.push(JSON.parse(String(init?.body ?? '{}')));
			return new Response('{}');
		}) as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});
	const flushed = () => new Promise((r) => setTimeout(r, 20));
	const reportEnv = (h: Awaited<ReturnType<typeof setupEnv>>) => ({ ...h.env, ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k' });

	async function failedExport(h: Awaited<ReturnType<typeof setupEnv>>) {
		const app = h.appFor({ userId: EDITOR_ID });
		const created = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) }, reportEnv(h) as never);
		assert.equal(created.status, 201);
		const extractId = ((await created.json()) as { data: { id: string } }).data.id;
		const runId = (h.transcodeQueue.messages[0] as StudioRenderJob).runId!;
		await h.mediaPrivate.put(studioExportFailureKey(SOURCE_ID, extractId, runId), '{}');
		return { app, extractId, runId };
	}
	const logOf = async (h: Awaited<ReturnType<typeof setupEnv>>, id: string) =>
		((await h.db.prepare("SELECT round, event, detail, actor_id FROM shorts_job_log WHERE job_kind = 'extract' AND job_id = ? ORDER BY id").bind(id).all<{ round: number; event: string; detail: string | null; actor_id: string | null }>()).results ?? []);

	it('settles a failed render on the admin\'s look, logs it and flags the Errors page with Retry', async () => {
		const h = await setupEnv();
		const { extractId } = await failedExport(h);
		const detail = await shortsJobDetail(reportEnv(h) as never, 'extract', extractId);
		assert.equal(detail.render, 'failed');
		assert.equal(detail.job.status, 'failed');
		assert.equal(detail.job.error, 'render_failed');
		assert.deepEqual((await logOf(h, extractId)).map((l) => l.event), ['created', 'queued', 'failed']);
		assert.deepEqual(detail.log.map((l) => l.event), ['created', 'queued', 'failed']);
		await flushed();
		const item = posted.flatMap((p) => p.events ?? []).find((e) => e.action?.key === `short-extract:${extractId}`);
		assert.ok(item, 'the failure reached the Errors page');
		assert.deepEqual(item!.action!.retry, { kind: 'service', service: 'api-videos', path: '/internal/shorts/extracts/retry', body: { extractId } });
		// A second look changes nothing and reports nothing again
		posted = [];
		await reconcileShortExtraction(reportEnv(h) as never, extractId);
		await flushed();
		assert.equal(posted.length, 0);
	});

	it('retries a failed export once for the owner, as the next attempt, and resolves the item when ready', async () => {
		const h = await setupEnv();
		const { extractId } = await failedExport(h);
		await reconcileShortExtraction(reportEnv(h) as never, extractId);
		const first = await adminRetryShortExtraction(reportEnv(h) as never, extractId, 'admin-7');
		assert.equal(first.state, 'retried');
		assert.equal(first.row.status, 'queued');
		assert.equal(first.row.attempts, 2);
		assert.equal(h.transcodeQueue.messages.length, 2);
		const again = await adminRetryShortExtraction(reportEnv(h) as never, extractId, 'admin-7');
		assert.equal(again.state, 'already_running', 'a second click queues nothing');
		assert.equal(h.transcodeQueue.messages.length, 2);
		const round2 = (await logOf(h, extractId)).filter((l) => l.round === 2);
		assert.deepEqual(round2.map((l) => l.event), ['retried', 'queued']);
		assert.equal(round2[0]!.actor_id, 'admin-7');
		const detail = await shortsJobDetail(reportEnv(h) as never, 'extract', extractId);
		assert.deepEqual(detail.log.map((l) => l.event), ['retried', 'queued'], 'only the current attempt');
		assert.equal(detail.earlierLogLines, 3);

		// The Short got made: the item and the media worker's render item are resolved, and the log says so
		const row = (await h.db.prepare('SELECT * FROM short_extractions WHERE id = ?').bind(extractId).first<never>())!;
		posted = [];
		await noteExtractTransition(reportEnv(h), undefined, row, { ...(row as object), status: 'ready' } as never, null, new Date());
		await flushed();
		assert.deepEqual(posted.flatMap((p) => p.resolved ?? []).map((r) => r.key), [`short-extract:${extractId}`, `studio-export:${extractId}`]);
		assert.equal((await logOf(h, extractId)).at(-1)!.event, 'ready');
	});

	it('refuses a retry past the owner\'s monthly allowance and cancels a working export', async () => {
		const h = await setupEnv({ shortsExtractPerMonth: 1 });
		const { extractId } = await failedExport(h);
		await reconcileShortExtraction(reportEnv(h) as never, extractId);
		await h.db.prepare(`INSERT INTO short_extractions (id, channel_id, source_video_id, created_by, owner_id, start_ms, end_ms, framing, options, status, attempts, counted_month, created_at, updated_at)
			VALUES ('made-1', ?, ?, ?, ?, 0, 30000, '{}', '{}', 'ready', 1, ?, ?, ?)`).bind(CHANNEL_ID, SOURCE_ID, OWNER_ID, OWNER_ID, shortsMonthKey(new Date()), new Date().toISOString(), new Date().toISOString()).run();
		await assert.rejects(adminRetryShortExtraction(reportEnv(h) as never, extractId, 'admin-7'), (e: { status?: number; code?: string }) => e.status === 402 && e.code === 'upgrade_required');

		const h2 = await setupEnv();
		const app = h2.appFor({ userId: EDITOR_ID });
		const created = await app.request(`/api/studio/projects/${SOURCE_ID}/shorts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validBody()) }, h2.env as never);
		const id = ((await created.json()) as { data: { id: string } }).data.id;
		const cancelled = await adminCancelShortExtraction(reportEnv(h2) as never, id, 'admin-7');
		assert.equal(cancelled.status, 'cancelled');
		await assert.rejects(adminCancelShortExtraction(reportEnv(h2) as never, id, 'admin-7'), (e: { status?: number }) => e.status === 409);
		assert.deepEqual((await logOf(h2, id)).map((l) => l.event), ['created', 'queued', 'cancelled']);
		await flushed();
		assert.equal(posted.flatMap((p) => p.events ?? []).filter((e) => e.action?.key === `short-extract:${id}`).length, 0, 'a cancel is not a failure');
	});
});
