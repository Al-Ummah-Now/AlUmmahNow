/**
 * Admin Tools sidecars (wiki TOOLS-ADMIN TA-6, lib/admin/importAttach.ts): validation, captions and the
 * playlist at once, chapters / thumbnail / schedule only once the video is processed (waiting with a
 * delay), the owner's rules kept (thumbnail shape, never over a custom one), each part done once, and
 * the staged payload removed at the end.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SUBTITLE_FILE_SIZE, captionVersionVttKey, type AdminJob } from '@al-ummah/shared-types';
import { ATTACH_MAX_WAITS, ATTACH_WAIT_SECONDS, MAX_THUMBNAIL_BYTES, resumeImportAttachments, runImportAttach, stageImportSidecars, validateSidecars } from '../src/lib/admin/importAttach';
import { SubtitleFileError, SubtitleService } from '../src/lib/subtitles';
import { errorEnvelope } from '../src/middleware/error-envelope';
import { ADMIN_JOB_MAX_ATTEMPTS, getJob, retryJob } from '../src/lib/admin/jobs';
import { ensureVersions } from '../src/lib/captions/versionAdopt';
import { storeSubtitleTrack } from '../src/lib/subtitles/store';
import { importStatus } from '../src/lib/admin/importStatus';
import { SqliteD1 } from './search-sqlite-d1';
import { clearMediaSettingsCache } from '../src/lib/media/settings';
import { buildApp, deliverScheduledJobs, MemoryBucket, MemoryQueue } from './helpers';
import { attachExistingSidecar } from '../src/lib/admin/importExistingSidecar';
import { Hono } from 'hono';
import adminInternalRouter from '../src/routers/admin.router';
import { SubtitlesUpload } from '../src/endpoints/video/subtitlesUpload';

const OWNER = 'usr_' + 'b'.repeat(32);
const ADMIN = 'usr_' + 'a'.repeat(32);
const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nبسم الله\n';
const SRT = '1\n00:00:00,000 --> 00:00:02,000\nHello\n';

function png(width: number, height: number): Uint8Array {
	const b = new Uint8Array(33);
	b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	new DataView(b.buffer).setUint32(16, width);
	new DataView(b.buffer).setUint32(20, height);
	return b;
}
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

function harness(video: Record<string, unknown>) {
	const env = {
		videos: new MemoryBucket(),
		subtitles: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		playlists: new MemoryBucket(),
		channels: new MemoryBucket(),
		MEDIA: new MemoryBucket(),
		MEDIA_PUBLIC_HOST: 'media.test',
		queue: new MemoryQueue(),
		'scheduled-videos': new MemoryBucket(),
		Audience: 'https://videos.api.test/',
		SEARCH_DB: new SqliteD1(),
	};
	const v = { id: 'vid-1', userId: OWNER, channelId: 'ch1', title: 'Lesson', isPublic: false, uploadStatus: 'processing', ...video };
	return {
		env,
		async init(sidecars: unknown) {
			await env.videos.put('vid-1', JSON.stringify(v));
			await env.global_settings.put('ops/media-delivery.json', JSON.stringify({ version: 2, providers: { bunny: { enabled: true }, r2: { enabled: true } }, thumbnails: { store: 'r2' } }));
			const checked = validateSidecars(sidecars);
			assert.ok(checked.ok);
			await env.global_settings.put('admin-import/sidecars/vid-1/k.json', JSON.stringify((checked as { value: unknown }).value));
		},
		job(params: Record<string, unknown> = {}): AdminJob {
			return { id: 'job-1', kind: 'import.attach', targetKind: 'video', targetId: 'vid-1', params: { videoId: 'vid-1', key: 'admin-import/sidecars/vid-1/k.json', done: [], waits: 0, warnings: [], ...params }, status: 'running', attempts: 1, lastError: null, result: null, actorId: ADMIN, createdAt: '', updatedAt: '', finishedAt: null } as AdminJob;
		},
		video: () => JSON.parse(env.videos.store.get('vid-1')!),
	};
}

describe('validateSidecars', () => {
	it('normalizes multipart tags, detects equivalent duplicates and counts Arabic UTF-8 bytes', () => {
		for (const [language, expected] of [['zh-Hans-CN', 'zh-hans-cn'], ['en-US-orig', 'en-us-orig'], ['ar_EG', 'ar-eg']]) {
			const checked = validateSidecars({ captions: [{ language, content: VTT }] });
			assert.ok(checked.ok);
			assert.equal(checked.value.captions?.[0].language, expected);
		}
		assert.equal(validateSidecars({ captions: ['ar_EG', 'ar-eg'].map(language => ({ language, content: VTT })) }).ok, false);
		const speech = 'ب'.repeat(MAX_SUBTITLE_FILE_SIZE / 2);
		assert.equal(validateSidecars({ captions: [{ language: 'ar', content: speech }] }).ok, true);
		const oversized = validateSidecars({ captions: [{ language: 'ar', content: speech + 'a' }] });
		assert.ok(!oversized.ok);
		assert.equal(oversized.code, 'invalid_caption');
	});

	it('accepts each kind and refuses what cannot be attached', () => {
		assert.equal(validateSidecars({}).ok, false);
		assert.deepEqual(validateSidecars({ captions: [{ language: 'en', content: '  ' }] }), { ok: false, error: 'the en captions are empty or contain only whitespace' });
		assert.equal(validateSidecars({ captions: [{ language: 'ar', content: VTT }, { language: 'ar', content: VTT }] }).ok, false, 'two tracks of one language');
		assert.equal(validateSidecars({ captions: [{ language: 'Arabic', content: VTT }] }).ok, false);
		assert.equal(validateSidecars({ thumbnail: { data: 'x', mimeType: 'image/gif' } }).ok, false);
		assert.equal(validateSidecars({ publishAt: 'soon' }).ok, false);
		assert.equal(validateSidecars({ playlistId: '../x' }).ok, false);
		const ok = validateSidecars({ captions: [{ language: 'en', content: SRT, label: ' English ' }], chapters: '0:00 Intro', publishAt: '2030-01-01T10:00:00+02:00', extra: 1 });
		assert.deepEqual(ok, { ok: true, value: { captions: [{ language: 'en', content: SRT, label: 'English' }], chapters: '0:00 Intro', publishAt: '2030-01-01T08:00:00.000Z' } });
	});
});

describe('attachExistingSidecar', () => {
	beforeEach(() => clearMediaSettingsCache());
	afterEach(() => clearMediaSettingsCache());
	const thumbnail = { thumbnail: { data: b64(png(1280, 720)), mimeType: 'image/png' } };
	const ready = { uploadStatus: 'ready', width: 1280, height: 720 };
	const operation = 'a'.repeat(32);

	it('adds a thumbnail and a missing caption, reports additions on replay, and leaves them alone on another run', async () => {
		const h = harness({ ...ready, thumbnailUrl: 'https://media.test/generated.jpg', thumbnailType: 'auto', thumbnailSource: 'generated' });
		await h.init(thumbnail);
		const en = { caption: { language: 'en', content: SRT } };
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), thumbnail, operation, ADMIN), 'added');
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), en, operation, ADMIN), 'added');
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), thumbnail, operation, ADMIN), 'added');
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), en, operation, ADMIN), 'added');
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), en, 'b'.repeat(32), ADMIN), 'unchanged');
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), thumbnail, 'b'.repeat(32), ADMIN), 'kept');
		assert.deepEqual(h.video().subtitleLanguages, ['en']);
		assert.equal(h.video().thumbnailType, 'custom');
		assert.equal(h.env.MEDIA.store.size, 1);
	});

	it('keeps custom, manually selected and legacy images; a caption file no track lists stays as a version of its own', async () => {
		for (const flags of [{ thumbnailType: 'custom' }, { thumbnailType: 'auto', thumbnailSource: 'selected' }, { thumbnailType: 'auto' }, {}]) {
			const h = harness({ ...ready, ...flags, thumbnailUrl: 'https://img/own.jpg' });
			await h.init(thumbnail);
			assert.equal(await attachExistingSidecar(h.env as never, h.video(), thumbnail, operation, ADMIN), 'kept');
			assert.equal(h.video().thumbnailUrl, 'https://img/own.jpg');
			assert.equal(h.env.MEDIA.store.size, 0);
			await h.env.subtitles.put('vid-1/ar.vtt', VTT);
			assert.equal(await attachExistingSidecar(h.env as never, h.video(), { caption: { language: 'ar', content: SRT } }, operation, ADMIN), 'added');
			assert.match(h.env.subtitles.store.get('vid-1/ar.vtt')!, /Hello/);
			const rows = await ensureVersions(h.env as never, 'vid-1');
			assert.deepEqual(rows.map((r) => [r.kind, Number(r.published)]).sort(), [['import', 1], ['upload', 0]]);
			const kept = rows.find((r) => r.kind === 'upload')!;
			assert.equal(h.env.subtitles.store.get(captionVersionVttKey('vid-1', 'ar', kept.id)), VTT);
		}
	});

	it('fills an empty thumbnail and preserves one saved by hand during a concurrent import', async () => {
		const empty = harness(ready);
		await empty.init(thumbnail);
		assert.equal(await attachExistingSidecar(empty.env as never, empty.video(), thumbnail, operation, ADMIN), 'added');

		const race = harness(ready);
		await race.init(thumbnail);
		const put = race.env.MEDIA.put.bind(race.env.MEDIA);
		race.env.MEDIA.put = async (...args) => {
			await race.env.videos.put('vid-1', JSON.stringify({ ...race.video(), thumbnailType: 'custom', thumbnailUrl: 'https://img/own.jpg' }));
			return put(...args);
		};
		assert.equal(await attachExistingSidecar(race.env as never, race.video(), thumbnail, operation, ADMIN), 'kept');
		assert.equal(race.video().thumbnailUrl, 'https://img/own.jpg');
	});

	it('does not overwrite a caption a creator publishes while a duplicate import is checking it', async () => {
		const h = harness(ready);
		await h.init(thumbnail);
		const put = h.env.subtitles.put.bind(h.env.subtitles);
		h.env.subtitles.put = async (key, value, options) => {
			if (key.startsWith('vid-1/versions/ar/')) {
				h.env.subtitles.put = put;
				await storeSubtitleTrack(h.env as never, h.video(), { file: VTT, language: 'ar', userId: OWNER });
			}
			return put(key, value, options);
		};
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), { caption: { language: 'ar', content: SRT } }, operation, ADMIN), 'added_beside');
		assert.match(h.env.subtitles.store.get('vid-1/ar.vtt')!, /بسم الله/);
	});

	it('retries a caption after interruption between writing its bytes and registering its metadata', async () => {
		const h = harness(ready);
		await h.init(thumbnail);
		const put = h.env.subtitles.put.bind(h.env.subtitles);
		h.env.subtitles.put = async (key, value, options) => {
			if (key.endsWith('metadata.json')) throw new Error('temporary storage failure');
			return put(key, value, options);
		};
		const fr = { caption: { language: 'fr', content: SRT } };
		await assert.rejects(attachExistingSidecar(h.env as never, h.video(), fr, operation, ADMIN), /temporary storage failure/);
		h.env.subtitles.put = put;
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), fr, operation, ADMIN), 'added');
		assert.deepEqual(h.video().subtitleLanguages, ['fr']);
	});
});

describe('existing-sidecar HTTP 422 diagnostics', () => {
	const app = new Hono();
	app.use('*', errorEnvelope);
	app.route('/internal/admin', adminInternalRouter as never);

	async function rejection(sidecar: Record<string, unknown>, expectedCode: string) {
		const h = harness({ uploadStatus: 'ready', width: 1920, height: 1080 });
		await h.init({ chapters: '0:00 Intro' });
		const res = await app.request('/internal/admin/import/videos/vid-1/existing-sidecar', {
			method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': ADMIN },
			body: JSON.stringify({ operationId: 'a'.repeat(32), channelId: 'ch1', ...sidecar }),
		}, h.env as never);
		assert.equal(res.status, 422);
		const { code, error } = await res.json() as { code: string; error: string };
		assert.equal(code, expectedCode);
		assert.ok(error.length <= 300);
		assert.doesNotMatch(error, /[\p{Cc}\u2028\u2029]|PRIVATE/u);
		return error;
	}
	const captionError = (content: string) => rejection({ captions: [{ language: 'en', content }] }, 'invalid_caption');
	const thumbnailError = (data: string, code = 'thumbnail_unreadable') => rejection({ thumbnail: { data, mimeType: 'image/png' } }, code);

	it('identifies the cue and its invalid times', async () => {
		assert.match(await captionError(SRT + '\n2\n00:03 --> 00:02\nPRIVATE'), /cue 2: start=3s, end=2s/);
	});

	it('explains unrecognized formats using only structural details', async () => {
		assert.match(await captionError('PRIVATE\nPRIVATE'), /15 UTF-8 bytes.*WEBVTT.*timestamp/);
		assert.match(await captionError('P\0R\0I\0V\0A\0T\0E\0'), /NUL bytes.*UTF-16.*UTF-8/);
		assert.match(await captionError('1\n00:00:01,000 --> 00:00:02,000\nPRIVATE\0'), /NUL bytes.*UTF-16.*UTF-8/);
		await assert.rejects(new SubtitleService().processSubtitle(' \n', 'en', ADMIN), /empty or contains only whitespace/);
	});

	it('bounds and flattens validation errors and hides unexpected parser failures', async (t) => {
		const process = t.mock.method(SubtitleService.prototype, 'processSubtitle', async () => {
			throw new SubtitleFileError('invalid_request', 'First line\0\r\n' + 'more '.repeat(100));
		});
		assert.match(await captionError(SRT), /^First line more/);
		process.mock.mockImplementation(async () => { throw new Error('PRIVATE parser failure'); });
		assert.equal(await captionError(SRT), 'The caption file could not be read as SRT, VTT, or SBV');
	});

	it('distinguishes invalid base64, unreadable image dimensions and size limits', async () => {
		assert.match(await thumbnailError('%%%'), /not valid base64/);
		assert.match(await thumbnailError(btoa('PRIVATE')), /JPEG, PNG, or WebP dimensions/);
		// An exact 6 MiB PNG passes the encoded-length guard and attaches cleanly.
		const exactLimit = Buffer.alloc(MAX_THUMBNAIL_BYTES);
		exactLimit.set(png(1920, 1080));
		const exactHarness = harness({ uploadStatus: 'ready', width: 1920, height: 1080 });
		await exactHarness.init({ chapters: '0:00 Intro' });
		const exactRes = await app.request('/internal/admin/import/videos/vid-1/existing-sidecar', {
			method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': ADMIN },
			body: JSON.stringify({ operationId: 'b'.repeat(32), channelId: 'ch1', thumbnail: { data: exactLimit.toString('base64'), mimeType: 'image/png' } }),
		}, exactHarness.env as never);
		assert.equal(exactRes.status, 200);
		assert.equal((await exactRes.json() as { result: { outcome: string } }).result.outcome, 'added');

		// Any payload even 1 byte over 6 MiB is rejected by the encoded-length guard before decoding.
		for (const over of [1, 2, 3, 4]) {
			assert.match(await thumbnailError(Buffer.alloc(MAX_THUMBNAIL_BYTES + over).toString('base64')), /6 MiB/);
		}
		// Direct attachExistingSidecar call also reports exact byte counts if an oversized payload reaches decode.
		const overLimit = Buffer.alloc(MAX_THUMBNAIL_BYTES + 1);
		overLimit.set(png(1920, 1080));
		const directHarness = harness({ uploadStatus: 'ready', width: 1920, height: 1080 });
		await directHarness.init({ chapters: '0:00 Intro' });
		const directOversize = await attachExistingSidecar(directHarness.env as never, directHarness.video(), { thumbnail: { data: overLimit.toString('base64'), mimeType: 'image/png' } }, 'c'.repeat(32), ADMIN);
		assert.equal(directOversize.outcome, 'thumbnail_unreadable');
		assert.match(directOversize.detail ?? '', /6291457 bytes.*6291456 bytes/);
	});

	it('reports both video and thumbnail dimensions for a shape mismatch', async () => {
		assert.match(await thumbnailError(b64(png(720, 1280)), 'thumbnail_shape'), /video.*1920x1080.*image.*720x1280/);
	});
});

describe('existing-sidecar with a date', () => {
	const app = new Hono();
	app.use('*', errorEnvelope);
	app.route('/internal/admin', adminInternalRouter as never);
	const send = async (h: ReturnType<typeof harness>, sidecar: Record<string, unknown>) => {
		const res = await app.request('/internal/admin/import/videos/vid-1/existing-sidecar', {
			method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': ADMIN },
			body: JSON.stringify({ operationId: 'a'.repeat(32), channelId: 'ch1', ...sidecar }),
		}, h.env as never);
		return { status: res.status, body: await res.json() as { code?: string; result?: { outcome: string } } };
	};
	const uploaded = async (video: Record<string, unknown> = {}) => {
		const h = harness({ uploadStatus: 'ready', isPublic: true, publishedAt: '2026-12-01T00:00:00.000Z', ...video });
		await h.init({ chapters: '0:00 Intro' });
		return h;
	};
	const DATE = '2019-03-04T00:00:00.000Z';

	it('gives an uploaded video its original date, once', async () => {
		const h = await uploaded();
		assert.equal((await send(h, { publishAt: DATE })).body.result?.outcome, 'added');
		assert.equal(h.video().publishedAt, DATE);
		assert.equal((await send(h, { publishAt: DATE })).body.result?.outcome, 'unchanged');
		assert.equal((await send(h, { publishAt: '2020-01-01T00:00:00.000Z' })).body.result?.outcome, 'kept');
		assert.equal(h.video().publishedAt, DATE);
	});

	it('keeps the date of a schedule a person set here', async () => {
		const h = await uploaded({ publishedViaSchedule: true });
		assert.equal((await send(h, { publishAt: DATE })).body.result?.outcome, 'kept');
		assert.equal(h.video().publishedAt, '2026-12-01T00:00:00.000Z');
	});

	it('refuses a date ahead, one before YouTube, and a date sent with another part', async () => {
		const h = await uploaded();
		for (const publishAt of [new Date(Date.now() + 86_400_000).toISOString(), '1999-01-01T00:00:00.000Z']) {
			const { status, body } = await send(h, { publishAt });
			assert.deepEqual([status, body.code], [422, 'invalid_date']);
		}
		assert.equal((await send(h, { publishAt: DATE, captions: [{ language: 'en', content: SRT }] })).status, 400);
		assert.equal(h.video().publishedAt, '2026-12-01T00:00:00.000Z');
	});
});

describe('runImportAttach', () => {
	beforeEach(() => clearMediaSettingsCache());
	afterEach(() => clearMediaSettingsCache());

	it('adds captions at once, then waits for processing before chapters and the thumbnail', async () => {
		const h = harness({});
		await h.init({ captions: [{ language: 'ar', content: VTT }, { language: 'en', content: SRT }], chapters: '0:00 Intro\n0:30 Part two\n1:00 End', thumbnail: { data: b64(png(1280, 720)), mimeType: 'image/png' } });
		const first = await runImportAttach(h.env as never, h.job());
		assert.equal(first.done, false);
		assert.equal((first as any).delaySeconds, ATTACH_WAIT_SECONDS);
		assert.deepEqual((first as any).params.done, ['captions']);
		assert.equal((first as any).params.waits, 1);
		assert.deepEqual(h.video().subtitleLanguages.sort(), ['ar', 'en']);
		assert.ok(h.env.subtitles.store.has('vid-1/en.vtt'), 'srt converted to WebVTT');
		// Processed: the rest goes on, captions are not added twice
		await h.env.videos.put('vid-1', JSON.stringify({ ...h.video(), uploadStatus: 'ready', duration: 120, width: 1920, height: 1080 }));
		const second = await runImportAttach(h.env as never, h.job((first as any).params));
		assert.equal(second.done, true);
		assert.deepEqual((second as any).result.done, ['captions', 'chapters', 'thumbnail']);
		assert.deepEqual((second as any).result.warnings, []);
		const v = h.video();
		assert.equal(v.chapters.chapters.length, 3);
		assert.equal(v.thumbnailType, 'custom');
		assert.match(v.thumbnailUrl, /^https:\/\/media\.test\//);
		assert.equal(h.env.global_settings.store.has('admin-import/sidecars/vid-1/k.json'), false, 'staged payload removed');
	});

	it('keeps good captions and other sidecars when one language fails, and retries only that language', async () => {
		const h = harness({});
		const queue = new MemoryQueue();
		const env = { ...h.env, SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: queue };
		const sidecars = {
			captions: [{ language: 'ar', content: 'broken caption' }, { language: 'en', content: SRT }],
			chapters: '0:00 Intro',
			thumbnail: { data: b64(png(1280, 720)), mimeType: 'image/png' },
			publishAt: new Date(Date.now() + 3 * 86400_000).toISOString(),
		};
		await h.init(sidecars);
		const { jobId } = await stageImportSidecars(env as never, 'vid-1', sidecars, ADMIN);
		const retries: number[] = [];
		const alerts: string[] = [];
		const deliver = (index: number, attempts: number) => deliverScheduledJobs({ messages: [{
			body: queue.messages[index], attempts, ack() {}, retry: ({ delaySeconds } = {}) => retries.push(delaySeconds ?? 0),
		}] }, env as never, { 'import.attach': (e, job) => runImportAttach(e as never, job) }, async (_job, error) => { alerts.push(error); });

		await deliver(0, 1);
		assert.deepEqual(h.video().subtitleLanguages, ['en']);
		await env.videos.put('vid-1', JSON.stringify({ ...h.video(), uploadStatus: 'ready', duration: 120, width: 1280, height: 720 }));
		await deliver(1, 1);
		assert.deepEqual(retries, [10]);
		assert.equal(h.video().hasChapters, true);
		assert.equal(h.video().thumbnailType, 'custom');
		assert.equal(h.video().scheduledPublishStatus, 'scheduled');

		await deliver(1, ADMIN_JOB_MAX_ATTEMPTS);
		const failed = await getJob(env as never, jobId);
		assert.equal(failed?.status, 'failed');
		assert.equal(alerts.length, 1);
		assert.match(alerts[0], /ar: Unsupported subtitle format/);
		const [status] = await importStatus(env as never, [{ videoId: 'vid-1', attachJobId: jobId }]);
		assert.deepEqual(status.attach?.captionFailures?.map(({ language }) => language), ['ar']);
		assert.match(status.attach!.captionFailures![0].reason, /Unsupported subtitle format/);
		assert.deepEqual(status.attach?.done, ['chapters', 'thumbnail', 'schedule']);

		const key = failed!.params.key as string;
		assert.ok(await env.global_settings.get(key));
		await env.global_settings.put(key, JSON.stringify({ ...sidecars, captions: [{ language: 'ar', content: VTT }, { language: 'en', content: 'would fail if replayed' }] }));
		await retryJob(env as never, jobId);
		await deliver(2, 1);
		assert.equal((await getJob(env as never, jobId))?.status, 'succeeded');
		assert.deepEqual(h.video().subtitleLanguages.sort(), ['ar', 'en']);
		assert.equal(env['scheduled-videos'].store.size, 1);
		assert.equal(await env.global_settings.get(key), null);
	});

	it('keeps the owner\'s rules: wrong-shape thumbnail and an existing custom one are left, with warnings', async () => {
		const shape = harness({ uploadStatus: 'ready', duration: 60, width: 1080, height: 1920 });
		await shape.init({ thumbnail: { data: b64(png(1280, 720)), mimeType: 'image/png' }, chapters: 'no times here' });
		const res = await runImportAttach(shape.env as never, shape.job());
		assert.deepEqual((res as any).result.warnings, ['chapters_invalid', 'thumbnail_shape']);
		assert.equal(shape.video().thumbnailType, undefined);
		const custom = harness({ uploadStatus: 'ready', duration: 60, width: 1280, height: 720, thumbnailType: 'custom', thumbnailUrl: 'https://img/own.jpg' });
		await custom.init({ thumbnail: { data: b64(png(1280, 720)), mimeType: 'image/png' } });
		const kept = await runImportAttach(custom.env as never, custom.job());
		assert.deepEqual((kept as any).result.warnings, ['thumbnail_kept_existing']);
		assert.equal(custom.video().thumbnailUrl, 'https://img/own.jpg');
	});

	it('adds to a playlist of the video\'s own channel only', async () => {
		const own = harness({ uploadStatus: 'ready', duration: 60 });
		await own.env.playlists.put('pl-other', JSON.stringify({ id: 'pl-other', channelId: 'ch2', videos: [] }));
		await own.init({ playlistId: 'pl-other' });
		const refused = await runImportAttach(own.env as never, own.job());
		assert.deepEqual((refused as any).result.warnings, ['playlist_other_channel']);
		assert.deepEqual(JSON.parse(own.env.playlists.store.get('pl-other')!).videos, []);
		const missing = harness({ uploadStatus: 'ready', duration: 60 });
		await missing.init({ playlistId: 'pl-none' });
		assert.deepEqual(((await runImportAttach(missing.env as never, missing.job())) as any).result.warnings, ['playlist_missing']);
	});

	it('schedules a private video for its publish date', async () => {
		const h = harness({ uploadStatus: 'ready', duration: 60 });
		const at = new Date(Date.now() + 3 * 86400_000).toISOString();
		await h.init({ publishAt: at });
		await runImportAttach(h.env as never, h.job());
		assert.equal(h.video().scheduledPublishStatus, 'scheduled');
		assert.equal(h.video().scheduledPublishDate, at);
		assert.equal(h.env['scheduled-videos'].store.size, 1);
	});

	const ORIGINAL = '2020-01-01T00:00:00.000Z';

	it('a past date is the original publish date: a public video takes it at once, also while it is processed', async () => {
		const h = harness({ isPublic: true, uploadStatus: 'ready', duration: 60, publishedAt: '2026-12-20T10:00:00.000Z' });
		await h.init({ publishAt: ORIGINAL });
		const res = (await runImportAttach(h.env as never, h.job())) as any;
		assert.deepEqual([res.done, res.result.done, res.result.warnings], [true, ['original_date'], []]);
		assert.equal(h.video().publishedAt, ORIGINAL);
		assert.equal(h.video().originalPublishedAt, ORIGINAL);
		assert.equal(h.video().scheduledPublishStatus, undefined);

		const processing = harness({ isPublic: true });
		await processing.init({ publishAt: ORIGINAL, chapters: '0:00 Intro' });
		const waiting = (await runImportAttach(processing.env as never, processing.job())) as any;
		assert.equal(waiting.done, false, 'the chapters still wait');
		assert.deepEqual(waiting.result.done, ['original_date']);
		assert.equal(processing.video().originalPublishedAt, ORIGINAL);
		assert.equal(processing.video().publishedAt, undefined, 'nobody can see it yet');
	});

	it('a past date never replaces the date of a premiere', async () => {
		const at = '2026-12-20T10:00:00.000Z';
		const h = harness({ isPublic: true, uploadStatus: 'ready', duration: 60, publishedAt: at });
		await h.init({ publishAt: ORIGINAL });
		h.env.SEARCH_DB.db.prepare("INSERT INTO live_stream_metadata (stream_id, channel_id, kind, premiere_video_id, status) VALUES ('s', 'ch1', 'premiere', 'vid-1', 'ended')").run();
		const res = (await runImportAttach(h.env as never, h.job())) as any;
		assert.deepEqual([res.done, res.result.done], [true, ['original_date']]);
		assert.deepEqual([h.video().publishedAt, h.video().originalPublishedAt], [at, ORIGINAL]);
	});

	it('a private video keeps the date for when it becomes public, and stays private', async () => {
		const h = harness({ uploadStatus: 'ready', duration: 60 });
		await h.init({ publishAt: ORIGINAL });
		await runImportAttach(h.env as never, h.job());
		assert.equal(h.video().isPublic, false);
		assert.equal(h.video().originalPublishedAt, ORIGINAL);
		assert.equal(h.video().publishedAt, undefined);
	});

	it('leaves the date a person scheduled here', async () => {
		const h = harness({ isPublic: true, uploadStatus: 'ready', duration: 60, publishedAt: '2026-12-20T10:00:00.000Z', publishedViaSchedule: true });
		await h.init({ publishAt: ORIGINAL });
		await runImportAttach(h.env as never, h.job());
		assert.equal(h.video().publishedAt, '2026-12-20T10:00:00.000Z');
		assert.equal(h.video().originalPublishedAt, ORIGINAL);
	});

	it('a date before YouTube existed is left out with a warning; so is a schedule that passed while the video was processed', async () => {
		const old = harness({ isPublic: true, uploadStatus: 'ready', duration: 60, publishedAt: '2026-12-20T10:00:00.000Z' });
		await old.init({ publishAt: '2005-02-13T23:59:59Z' });
		assert.deepEqual(((await runImportAttach(old.env as never, old.job())) as any).result.warnings, ['original_date_too_old']);
		assert.equal(old.video().publishedAt, '2026-12-20T10:00:00.000Z');
		assert.equal(old.video().originalPublishedAt, undefined);

		const late = harness({ uploadStatus: 'ready', duration: 60 });
		await late.init({ publishAt: new Date(Date.now() - 60_000).toISOString() });
		const job = { ...late.job(), createdAt: new Date(Date.now() - 3600_000).toISOString() };
		assert.deepEqual(((await runImportAttach(late.env as never, job)) as any).result.warnings, ['schedule_too_soon']);
		assert.equal(late.video().originalPublishedAt, undefined);
	});


	it('settles a terminal dependency once, waits for an active retry, and bounds the wait for an incomplete upload', async () => {
		const failed = harness({ uploadStatus: 'failed' });
		await failed.init({ chapters: '0:00 Intro' });
		const blocked = await runImportAttach(failed.env as never, failed.job());
		assert.ok('dependencyFailed' in blocked);
		assert.match(blocked.dependencyFailed, /failed to process/);
		assert.ok(await failed.env.global_settings.get('admin-import/sidecars/vid-1/k.json'));
		await failed.env.videos.put('vid-1', JSON.stringify({ ...failed.video(), r2: { status: 'queued' } }));
		const retry = await runImportAttach(failed.env as never, failed.job({ waits: ATTACH_MAX_WAITS }));
		assert.ok('params' in retry && !('dependencyFailed' in retry));
		assert.equal(retry.delaySeconds, ATTACH_WAIT_SECONDS);
		const slow = harness({ uploadStatus: 'uploading' });
		await slow.init({ chapters: '0:00 Intro' });
		await assert.rejects(runImportAttach(slow.env as never, slow.job({ waits: ATTACH_MAX_WAITS })), /12 hours/);
		const gone = harness({ isDeleted: true });
		await gone.init({ chapters: '0:00 Intro' });
		const res = await runImportAttach(gone.env as never, gone.job());
		assert.equal((res as any).result.skipped, 'video_deleted');
		assert.equal(gone.env.global_settings.store.has('admin-import/sidecars/vid-1/k.json'), false);
	});
});

it('acks an import blocked by video failure, then resumes it once without a second alert', async () => {
	const h = harness({ uploadStatus: 'failed', duration: 50 });
	const queue = new MemoryQueue();
	const env = { ...h.env, SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: queue };
	await h.init({ chapters: '0:00 Intro' });
	const { jobId } = await stageImportSidecars(env as never, 'vid-1', { chapters: '0:00 Intro' }, ADMIN);
	let acks = 0;
	let alerts = 0;
	const deliver = async (body: unknown) => deliverScheduledJobs({ messages: [{
		body, attempts: 1, ack: () => { acks++; }, retry: () => assert.fail('dependency failure must not retry or dead-letter'),
	}] }, env as never, { 'import.attach': (e, job) => runImportAttach(e as never, job) }, async () => { alerts++; });
	await deliver(queue.messages[0]);
	await deliver(queue.messages[0]);
	assert.equal(acks, 2);
	assert.equal(alerts, 0);
	assert.equal((await getJob(env as never, jobId))?.status, 'failed');
	assert.equal(queue.messages.length, 1);
	await env.videos.put('vid-1', JSON.stringify({ ...h.video(), uploadStatus: 'ready' }));
	await Promise.all([resumeImportAttachments(env as never, 'vid-1'), resumeImportAttachments(env as never, 'vid-1')]);
	assert.equal(queue.messages.length, 2);
	await deliver(queue.messages[1]);
	assert.equal((await getJob(env as never, jobId))?.status, 'succeeded');
	assert.equal(h.video().hasChapters, true);
});

// prod 2026-12-01 01:10Z: "put: We encountered an internal error. Please try again. (10001)" on the
// staged sidecars made the Admin Tools import a 500. The key is fresh, so the put is tried again.
describe('stageImportSidecars on a busy store', () => {
	const r2Busy = () => new Error('put: We encountered an internal error. Please try again. (10001)');

	it('tries the put again when R2 fails it for a moment, and queues the job', async () => {
		const h = harness({ uploadStatus: 'ready' });
		const env = { ...h.env, SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new MemoryQueue() };
		const put = env.global_settings.put.bind(env.global_settings);
		let fails = 1;
		(env.global_settings as { put: unknown }).put = async (...a: Parameters<typeof put>) => {
			if (fails-- > 0) throw r2Busy();
			return put(...a);
		};
		const { jobId } = await stageImportSidecars(env as never, 'vid-1', { chapters: '0:00 Intro' }, ADMIN);
		assert.ok(jobId);
		assert.equal([...env.global_settings.store.keys()].filter((k) => k.startsWith('admin-import/sidecars/vid-1/')).length, 1);
	});

	it('still failing after the retries, it is a TransientStorageError (the router answers 503)', async () => {
		const h = harness({ uploadStatus: 'ready' });
		const env = { ...h.env, SEARCH_DB: new SqliteD1(), ADMIN_JOBS_QUEUE: new MemoryQueue() };
		(env.global_settings as { put: unknown }).put = async () => { throw r2Busy(); };
		await assert.rejects(stageImportSidecars(env as never, 'vid-1', { chapters: '0:00 Intro' }, ADMIN), { name: 'TransientStorageError' });
	});
});

describe('POST /internal/admin/import/videos/:id/sidecars on a busy store', () => {
	it('answers 503 busy with Retry-After (an expected answer), never a 500', async () => {
		const h = harness({ uploadStatus: 'ready' });
		(h.env.videos as { get: unknown }).get = async () => { throw new Error('get: We encountered an internal error. Please try again. (10001)'); };
		const app = new Hono();
		app.route('/internal/admin', adminInternalRouter as never);
		const res = await app.request('/internal/admin/import/videos/vid-1/sidecars', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': ADMIN }, body: JSON.stringify({ chapters: '0:00 Intro' }) }, h.env as never);
		assert.equal(res.status, 503);
		assert.equal(res.headers.get('Retry-After'), '5');
		assert.equal(res.headers.get('X-Error-Expected'), 'busy');
		assert.equal(((await res.json()) as { code: string }).code, 'busy');
	});
});

// "Invalid subtitle file: Timing overlap between cues 94 and 95" (prod 2026-12-01): overlapping SRT cues
// are accepted as written (a warning), on the queued job and on the existing-video endpoint alike.
describe('overlapping caption cues', () => {
	beforeEach(() => clearMediaSettingsCache());
	afterEach(() => clearMediaSettingsCache());
	const cue = (n: number, start: string, end: string) => `${n}\n00:04:${start} --> 00:04:${end}\nLine ${n}\n`;
	const OVERLAP = [cue(93, '38,000', '40,500'), cue(94, '42,000', '46,200'), cue(95, '45,000', '47,900')].join('\n');
	const BACKWARDS = cue(1, '05,000', '04,000');

	it('the queued job attaches them; on a file that really is broken it fails and keeps the payload for Try again', async () => {
		const broken = harness({ uploadStatus: 'ready' });
		await broken.init({ captions: [{ language: 'en', content: BACKWARDS }] });
		const failed = await runImportAttach(broken.env as never, broken.job());
		assert.ok('retryError' in failed);
		assert.match(failed.retryError, /Invalid subtitle file: Invalid timing for cue 1/);
		assert.ok(broken.env.global_settings.store.has('admin-import/sidecars/vid-1/k.json'), 'payload kept, so Try again runs the captions again');

		const h = harness({ uploadStatus: 'ready' });
		await h.init({ captions: [{ language: 'en', content: OVERLAP }] });
		const out = await runImportAttach(h.env as never, h.job());
		assert.equal(out.done, true);
		assert.deepEqual((out as any).result.done, ['captions']);
		assert.deepEqual(h.video().subtitleLanguages, ['en']);
		const vtt = h.env.subtitles.store.get('vid-1/en.vtt')!;
		assert.ok(vtt.includes('00:04:42.000 --> 00:04:46.200\nLine 94'));
		assert.ok(vtt.includes('00:04:45.000 --> 00:04:47.900\nLine 95'));
	});

	it('the admin sidecars endpoint adds them to an existing video', async () => {
		const h = harness({ uploadStatus: 'ready', width: 1280, height: 720 });
		await h.init({ chapters: '0:00 Intro' });
		assert.equal(await attachExistingSidecar(h.env as never, h.video(), { caption: { language: 'en', content: OVERLAP } }, 'c'.repeat(32), ADMIN), 'added');
		assert.deepEqual(await attachExistingSidecar(h.env as never, h.video(), { caption: { language: 'ar', content: BACKWARDS } }, 'c'.repeat(32), ADMIN), {
			outcome: 'invalid_caption', detail: 'Invalid subtitle file: Invalid timing for cue 1: start=245s, end=244s',
		});
		assert.deepEqual(h.video().subtitleLanguages, ['en']);
	});
});

it('stores both separatorless SRT cues through queued and existing-video imports', async () => {
	const text = 'word '.repeat(1200).trim();
	const caption = { language: 'en', content: `\uFEFF1\r0:00:01.5 --> 0:00:03\r${text}\r2\r0:00:03 --> 0:00:05\r${text}` };
	const expected = `WEBVTT\n\n1\n00:00:01.500 --> 00:00:03.000\n${text}\n\n2\n00:00:03.000 --> 00:00:05.000\n${text}\n`;
	const queued = harness({ uploadStatus: 'ready' });
	await queued.init({ captions: [caption] });
	assert.equal((await runImportAttach(queued.env as never, queued.job())).done, true);
	assert.equal(queued.env.subtitles.store.get('vid-1/en.vtt'), expected);

	const existing = harness({ uploadStatus: 'ready' });
	await existing.init({ captions: [caption] });
	assert.equal(await attachExistingSidecar(existing.env as never, existing.video(), { caption }, 'c'.repeat(32), ADMIN), 'added');
	assert.equal(existing.env.subtitles.store.get('vid-1/en.vtt'), expected);
});

it('rejects a misplaced WEBVTT header on an existing video and on direct multipart upload', async () => {
	const h = harness({ uploadStatus: 'ready' });
	await h.init({ chapters: '0:00 Intro' });
	const caption = { language: 'en', content: 'junk\nWEBVTT' };
	const rejected = await attachExistingSidecar(h.env as never, h.video(), { caption }, 'c'.repeat(32), ADMIN);
	assert.ok(typeof rejected === 'object' && rejected.outcome === 'invalid_caption');

	const app = buildApp(router => router.post('/videos/:videoId/subtitles', SubtitlesUpload), { userId: OWNER });
	const form = new FormData();
	form.set('subtitle', new File([caption.content], 'track.vtt'));
	form.set('language', caption.language);
	const response = await app.request('/videos/vid-1/subtitles', { method: 'POST', body: form }, h.env);
	assert.equal(response.status, 400);
	assert.equal((await response.json() as { code: string }).code, 'invalid_request');
	assert.equal(h.env.subtitles.store.size, 0);
});

it('normalizes a long caption through upload, existing-video import and queued import', async () => {
	const h = harness({ uploadStatus: 'ready' });
	await h.init({ chapters: '0:00 Intro' });
	const speech = 'word '.repeat(2181).trim();
	assert.equal(speech.length, 10904);
	const caption = { language: 'en', content: `1\n00:00:01,000 --> 00:10:00,000\n${speech}` };
	const app = buildApp(router => router.post('/videos/:videoId/subtitles', SubtitlesUpload), { userId: OWNER });
	const form = new FormData();
	form.set('subtitle', new File([caption.content], 'track.srt'));
	form.set('language', caption.language);
	const response = await app.request('/videos/vid-1/subtitles', { method: 'POST', body: form }, h.env);
	assert.equal(response.status, 200);
	assert.equal((await response.json() as { data: { track: { longCuesSplit: number } } }).data.track.longCuesSplit, 1);
	const stored = h.env.subtitles.store.get('vid-1/en.vtt');
	assert.ok(stored && stored.split('-->').length > 3);
	const original = [...h.env.subtitles.store.keys()].find((k) => /^vid-1\/versions\/en\/cv_\w+\/original\.srt$/.test(k));
	assert.equal(h.env.subtitles.store.get(original!), caption.content);
	assert.equal(await attachExistingSidecar(h.env as never, h.video(), { caption: { ...caption, language: 'ar' } }, 'c'.repeat(32), ADMIN), 'added');
	assert.equal(h.env.subtitles.store.get('vid-1/ar.vtt'), stored);

	const queued = harness({ uploadStatus: 'ready' });
	await queued.init({ captions: [caption] });
	assert.equal((await runImportAttach(queued.env as never, queued.job())).done, true);
	assert.equal(queued.env.subtitles.store.get('vid-1/en.vtt'), stored);
});
