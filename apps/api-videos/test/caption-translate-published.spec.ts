/**
 * What a translation starts from (TA-20, wiki AUN-CAPTIONS §5.7): the version viewers see (made here,
 * or a file the creator or an import brought), else the newest; source_missing only when the language
 * has none. The text goes with the job as it was when it was asked for; Quran markers stay references.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
	MessageType,
	captionCuesFromVtt,
	captionDraftKey,
	captionPublishedSourceKey,
	captionSourceWorkKey,
	captionVersionKey,
	renderCaptionVtt,
	type CaptionDraft,
	type SubtitleMetadata,
	type SubtitleTrack,
	type VideoObject,
} from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { CaptionJobHttpError, finishJob, requestTranslationJob, resolveTranslationSource, retryJob, type CaptionJobsEnv } from '../src/lib/captions/jobs';
import { captionSubject, readUsage } from '../src/lib/captions/minutes';
import { ensureVersions } from '../src/lib/captions/versionAdopt';
import { CaptionTranslateCreate } from '../src/endpoints/captions/captionJobs';
import adminInternalRouter from '../src/routers/admin.router';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { runWrote } from './caption-fixtures';
import { SqliteD1 } from './search-sqlite-d1';

const NOV = new Date('2026-11-22T12:00:00.000Z');
const ADMIN = 'usr_' + 'a'.repeat(32);

/** An imported sidecar as the subtitle store keeps it (converted to WebVTT, right-to-left marks). */
const SIDECAR_VTT = ['WEBVTT', '', '1', '00:00:00.000 --> 00:00:04.000', '‏بسم الله نبدأ الدرس', '', '2', '00:00:04.500 --> 00:00:09.000', '‏<i>الصبر</i> &amp; الشكر', ''].join('\n');

const sourceDraft = (over: Partial<CaptionDraft> = {}): CaptionDraft => ({
	v: 1,
	videoId: 'v1',
	language: 'ar',
	version: 3,
	kind: 'source',
	origin: 'transcription',
	edited: true,
	cues: [{ id: 'c1', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'قال الله تعالى' }, { type: 'quran', range: '112:1:1-112:2:2', status: 'accepted' }] }],
	createdAt: NOV.toISOString(),
	updatedAt: NOV.toISOString(),
	updatedBy: 'alice',
	...over,
});

const track = (over: Partial<SubtitleTrack> = {}): SubtitleTrack =>
	({ id: 't-ar', language: 'ar', label: 'العربية', kind: 'subtitles', isDefault: true, origin: 'upload', uploadedBy: 'alice', uploadedAt: NOV.toISOString(), fileSize: 100, format: 'vtt', url: 'https://api/v1/ar', status: 'ready', ...over }) as SubtitleTrack;

const video = (over: Partial<VideoObject> = {}): VideoObject =>
	({ id: 'v1', userId: 'alice', channelId: 'c1', title: 'Patience', duration: 125, uploadStatus: 'ready', ...over }) as VideoObject;

const realFetch = globalThis.fetch;
beforeEach(() => {
	globalThis.fetch = (async () => new Response('{}')) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function setup(opts: { minutes?: number; draft?: CaptionDraft | null; published?: { vtt: string; track?: Partial<SubtitleTrack> } | null } = {}) {
	const d1 = new SqliteD1() as unknown as D1Database;
	await saveTier(d1, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, captionMinutesMonth: opts.minutes ?? 10 }, 'admin-1', { create: true });
	await assignTier(d1, 'alice', 'captions', 'admin-1');
	const subtitles = new MemoryBucket();
	if (opts.draft) await subtitles.put(captionDraftKey('v1', 'ar'), JSON.stringify(opts.draft));
	if (opts.published) {
		await subtitles.put('v1/ar.vtt', opts.published.vtt);
		await subtitles.put('v1/metadata.json', JSON.stringify({ videoId: 'v1', tracks: [track(opts.published.track)], defaultTrack: 'ar', lastModified: NOV.toISOString() } as SubtitleMetadata));
	}
	const env = {
		SEARCH_DB: d1,
		MEDIA_PRIVATE: new MemoryBucket(),
		subtitles,
		videos: new MemoryBucket({ v1: { ...video(), isPublic: true } }),
		global_settings: new MemoryBucket(),
		queue: new MemoryQueue(),
		TRANSCODE_QUEUE: new MemoryQueue(),
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
		INTERNAL_API_KEY: 'k',
	};
	const remaining = async () => (await readUsage(d1, await captionSubject(d1, { userId: 'alice' }), NOV)).remaining;
	return { env, d1, asEnv: env as unknown as CaptionJobsEnv, remaining };
}

const translate = (env: CaptionJobsEnv, over: Partial<{ language: string; sourceVersionId: string; waive: boolean }> = {}) =>
	requestTranslationJob(env, { video: video(), userId: 'alice', sourceLanguage: 'ar', language: over.language ?? 'en', sourceVersionId: over.sourceVersionId, waive: over.waive }, NOV);
/** The version a translation from `language` reads when none is named. */
const sourceOf = async (env: CaptionJobsEnv, language: string) => resolveTranslationSource(env, await ensureVersions(env as never, 'v1'), language);

describe('the source of a translation (TA-20)', () => {
	it('reads a legacy mixed-case regional key for a normalized translation request', async () => {
		const { env, asEnv } = await setup({ published: { vtt: SIDECAR_VTT, track: { language: 'ar-EG-orig' } } });
		await env.subtitles.put('v1/ar-EG-orig.vtt', SIDECAR_VTT);
		const result = await sourceOf(asEnv, 'ar-eg-orig');
		assert.deepEqual([result.kind, Number(result.published)], ['upload', 1]);
	});
	it('what viewers see comes before a newer draft; any version can be named', async () => {
		const { env, asEnv } = await setup({ draft: sourceDraft(), published: { vtt: SIDECAR_VTT } });
		assert.equal((await sourceOf(asEnv, 'ar')).kind, 'upload');
		const draft = (await ensureVersions(asEnv as never, 'v1')).find((r) => r.kind === 'transcribe')!;
		const out = await translate(asEnv, { sourceVersionId: draft.id });
		assert.ok('job' in out);
		assert.equal(out.job.sourceVersionId, draft.id);
		assert.equal(out.job.sourceVersion, 3);
		const copy = env.MEDIA_PRIVATE.store.get(captionSourceWorkKey(out.job.id))!;
		assert.match(copy, /قال الله تعالى/, 'its text as it was when asked for');
		assert.ok(!copy.includes('نبدأ'));
		await assert.rejects(translate(asEnv, { language: 'fr', sourceVersionId: 'cv_unknown' }), /version_not_found/);
	});

	it('no draft: the published track, copied into the job’s work prefix and sent as source published', async () => {
		const { env, asEnv } = await setup({ published: { vtt: SIDECAR_VTT } });
		assert.equal(Number((await sourceOf(asEnv, 'ar')).edit_version), 1, 'an upload without a version is 1');
		const out = await translate(asEnv);
		assert.ok('job' in out && !out.existing);
		assert.equal(out.job.kind, 'translate');
		assert.equal(out.job.source, 'published');
		assert.equal(out.job.sourceVersion, 1);
		assert.equal(env.MEDIA_PRIVATE.store.get(captionPublishedSourceKey(out.job.id)), SIDECAR_VTT, 'the track as it was when the job started');
		const msg = env.queue.messages[0];
		assert.equal(msg.type, MessageType.CaptionTranslate);
		assert.equal(msg.payload.source, 'published');
		assert.equal(msg.payload.sourceLanguage, 'ar');
		assert.equal(msg.payload.language, 'en');
		const row = await env.SEARCH_DB.prepare('SELECT source_kind FROM caption_jobs WHERE id = ?').bind(out.job.id).first<{ source_kind: string }>();
		assert.equal(row!.source_kind, 'published');
		// Sidecars stay where they are, untouched
		assert.equal(env.subtitles.store.get('v1/ar.vtt'), SIDECAR_VTT);
		assert.equal(env.subtitles.store.has(captionDraftKey('v1', 'ar')), false, 'no draft is made of the source');
	});

	// prod 2026-11-30 21:24Z: "get: We encountered an internal error. Please try again. (10001)" on a
	// caption read made the Admin Tools translation request a 500
	it('a caption read R2 fails for a moment is tried again: the translation is still requested', async () => {
		const { env, asEnv } = await setup({ published: { vtt: SIDECAR_VTT } });
		const get = env.subtitles.get.bind(env.subtitles);
		const failed = new Set<string>();
		(env.subtitles as { get: unknown }).get = async (key: string) => {
			if (!failed.has(key)) {
				failed.add(key);
				throw new Error('get: We encountered an internal error. Please try again. (10001)');
			}
			return get(key);
		};
		const out = await translate(asEnv);
		assert.ok('job' in out);
		assert.equal(out.job.source, 'published');
		assert.ok(failed.has('v1/metadata.json') && [...failed].some((k) => k.startsWith('v1/versions/ar/')), 'each read failed once first');
	});

	it('a draft with no cues counts as none: the published track is used', async () => {
		const { asEnv } = await setup({ draft: sourceDraft({ cues: [] }), published: { vtt: SIDECAR_VTT, track: { version: 4, origin: 'machine' } } });
		const source = await sourceOf(asEnv, 'ar');
		assert.deepEqual([Number(source.published), Number(source.edit_version)], [1, 4]);
	});

	it('no captions in the language, or only an empty file: source_missing', async () => {
		let s = await setup();
		await assert.rejects(translate(s.asEnv), (e: CaptionJobHttpError) => e.status === 404 && e.code === 'source_missing');
		s = await setup({ published: { vtt: 'WEBVTT\n\n' } });
		await assert.rejects(translate(s.asEnv), /source_missing/);
		assert.equal(await s.remaining(), 10, 'nothing reserved');
	});

	it('a published machine translation is not a source', async () => {
		const { asEnv } = await setup({ published: { vtt: SIDECAR_VTT, track: { origin: 'machine', machineTranslation: true, sourceLanguage: 'en' } } });
		await assert.rejects(translate(asEnv), (e: CaptionJobHttpError) => e.status === 409 && e.code === 'source_is_translation');
	});

	it('the same minutes: reserved per language, charged when it ends, back when it fails; 402 when none are left', async () => {
		const { env, asEnv, remaining } = await setup({ minutes: 10, published: { vtt: SIDECAR_VTT } });
		const a = await translate(asEnv);
		assert.ok('job' in a);
		assert.equal(a.job.minutesReserved, 3, '125 s = 3 minutes');
		assert.equal(await remaining(), 7);
		await runWrote(env, a.job.id);
		await finishJob(asEnv, a.job.id, { outcome: 'ready', minutesUsed: 0 }, undefined, NOV);
		assert.equal(await remaining(), 7);
		const b = await translate(asEnv, { language: 'fr' });
		assert.ok('job' in b);
		await finishJob(asEnv, b.job.id, { outcome: 'failed', error: 'translation_failed' }, undefined, NOV);
		assert.equal(await remaining(), 7);
		const none = await setup({ minutes: 0, published: { vtt: SIDECAR_VTT } });
		const refused = await translate(none.asEnv);
		assert.ok('refused' in refused && refused.refused === 'upgrade_required');
		assert.equal(none.env.MEDIA_PRIVATE.store.size, 0, 'nothing copied when refused');
	});

	it('captions the target language has are no refusal; translation_paused is', async () => {
		const { env, asEnv } = await setup({ published: { vtt: SIDECAR_VTT } });
		await env.subtitles.put(captionDraftKey('v1', 'en'), JSON.stringify(sourceDraft({ language: 'en', kind: 'translation' })));
		assert.ok('job' in (await translate(asEnv)));
		await env.global_settings.put('captions/settings.json', JSON.stringify({ translation: { enabled: false } }));
		await assert.rejects(translate(asEnv, { language: 'de' }), /translation_paused/);
	});

	it('an admin Retry copies the published track again (the failed job’s work was cleared)', async () => {
		const { env, asEnv } = await setup({ published: { vtt: SIDECAR_VTT } });
		const out = await translate(asEnv);
		assert.ok('job' in out);
		await finishJob(asEnv, out.job.id, { outcome: 'failed', error: 'translation_failed' }, undefined, NOV);
		assert.equal(env.MEDIA_PRIVATE.store.has(captionPublishedSourceKey(out.job.id)), false);
		const retried = await retryJob(asEnv, out.job.id, video(), NOV);
		assert.equal(retried.status, 'queued');
		assert.equal(retried.source, 'published');
		assert.equal(env.MEDIA_PRIVATE.store.get(captionPublishedSourceKey(out.job.id)), SIDECAR_VTT);
		assert.equal(env.queue.messages.at(-1).payload.source, 'published');
		// The version deleted since: the retry fails as source_missing
		await finishJob(asEnv, out.job.id, { outcome: 'failed', error: 'translation_failed' }, undefined, NOV);
		const [source] = await ensureVersions(asEnv as never, 'v1');
		await env.subtitles.delete(captionVersionKey('v1', 'ar', source!.id));
		await assert.rejects(retryJob(asEnv, out.job.id, video(), NOV), /source_missing/);
		const row = await env.SEARCH_DB.prepare('SELECT status, error FROM caption_jobs WHERE id = ?').bind(out.job.id).first<{ status: string; error: string }>();
		assert.deepEqual({ ...row }, { status: 'failed', error: 'source_missing' });
	});
});

describe('a published track as source cues (captionCuesFromVtt)', () => {
	it('reads a converted sidecar: times, plain text, no tags, entities or direction marks', () => {
		assert.deepEqual(captionCuesFromVtt(SIDECAR_VTT), [
			{ id: 'c1', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'بسم الله نبدأ الدرس' }] },
			{ id: 'c2', startMs: 4500, endMs: 9000, segments: [{ type: 'speech', text: 'الصبر & الشكر' }] },
		]);
	});

	it('Quran markers of a track published from a draft become references again, never text', () => {
		const draft = sourceDraft({
			cues: [
				{ id: 'c1', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'قال الله تعالى' }, { type: 'quran', range: '112:1:1-112:2:2', status: 'accepted' }] },
				{ id: 'c2', startMs: 4000, endMs: 8000, segments: [{ type: 'quran', range: '2:255:1-2:255:5', status: 'review' }] },
			],
		});
		const cues = captionCuesFromVtt(renderCaptionVtt(draft));
		assert.deepEqual(cues, [
			{ id: 'c1', startMs: 0, endMs: 4000, segments: [{ type: 'speech', text: 'قال الله تعالى' }, { type: 'quran', range: '112:1:1-112:2:2', status: 'accepted' }] },
			{ id: 'c2', startMs: 4000, endMs: 8000, segments: [{ type: 'quran', range: '2:255:1-2:255:5', status: 'review' }] },
		]);
	});

	it('never rebuilds markup from entities: escaped tags written as text lose their angle brackets', () => {
		const vtt = ['WEBVTT', '', '00:00.000 --> 00:02.000', '&lt;script&gt;alert(1)&lt;/script&gt; a &lt;b&gt;word&lt;/b&gt; <scr<b>ipt>x', ''].join('\n');
		const [cue] = captionCuesFromVtt(vtt);
		const text = (cue!.segments[0] as { text: string }).text;
		assert.equal(/[<>]/.test(text), false, text);
		assert.equal(text, 'scriptalert(1)/script a bword/b iptx');
	});

	it('skips the header, NOTE and STYLE blocks, bad timings and empty cues; accepts short and comma times', () => {
		const vtt = ['WEBVTT - imported', 'Kind: captions', '', 'NOTE a comment --> not a cue', '', 'STYLE', '::cue { color: red }', '', '00:01.000 --> 00:02,500 align:start', 'Hello', '', '00:05.000 --> 00:04.000', 'Backwards', '', '00:06.000 --> 00:07.000', '<b></b>', ''].join('\n');
		assert.deepEqual(captionCuesFromVtt(vtt), [{ id: 'c1', startMs: 1000, endMs: 2500, segments: [{ type: 'speech', text: 'Hello' }] }]);
	});
});

describe('POST /api/videos/:videoId/captions/translations (Studio)', () => {
	const post = (app: Hono, env: unknown, body: unknown) =>
		app.request('/api/videos/v1/captions/translations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env as never);
	const studio = () => buildApp((router) => router.post('/api/videos/:videoId/captions/translations', CaptionTranslateCreate), { userId: 'alice' });

	it('answers each job’s source and the version it makes, which `sourceVersionId` picks', async () => {
		let s = await setup({ published: { vtt: SIDECAR_VTT } });
		let res = await post(studio(), s.env, { sourceLanguage: 'ar', languages: ['en', 'fr'] });
		assert.equal(res.status, 202, await res.clone().text());
		let body = (await res.json()) as { data: { jobs: Array<{ language: string; source: string; kind: string; versionId?: string; sourceVersionId?: string }> } };
		assert.deepEqual(body.data.jobs.map((j) => [j.language, j.kind, j.source]), [['en', 'translate', 'published'], ['fr', 'translate', 'published']]);

		s = await setup({ draft: sourceDraft(), published: { vtt: SIDECAR_VTT } });
		const draft = (await ensureVersions(s.asEnv as never, 'v1')).find((r) => r.kind === 'transcribe')!;
		res = await post(studio(), s.env, { sourceLanguage: 'ar', languages: ['en'], sourceVersionId: draft.id });
		body = (await res.json()) as typeof body;
		const [job] = body.data.jobs;
		assert.equal(job!.sourceVersionId, draft.id);
		const made = (await ensureVersions(s.asEnv as never, 'v1')).find((r) => r.id === job!.versionId)!;
		assert.deepEqual([made.kind, made.language, made.source_version_id, made.source_number], ['translate', 'en', draft.id, draft.number]);
	});

	it('404 source_missing only when neither exists', async () => {
		const s = await setup();
		const res = await post(studio(), s.env, { sourceLanguage: 'ar', languages: ['en'] });
		assert.equal(res.status, 404);
		assert.deepEqual(await res.json(), { success: false, error: 'source_missing' });
	});
});

describe('POST /internal/admin/import/videos/:videoId/translations (Admin Tools, TA-13 sidecars)', () => {
	async function importer(opts: Parameters<typeof setup>[0]) {
		const s = await setup(opts);
		const app = new Hono();
		app.route('/internal/admin', adminInternalRouter as never);
		const post = async (body: unknown) => {
			const res = await app.request('/internal/admin/import/videos/v1/translations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': ADMIN }, body: JSON.stringify(body) }, s.env);
			return { status: res.status, body: (await res.json()) as any };
		};
		return { ...s, post };
	}

	it('translates the published sidecar, waived, and says so per result', async () => {
		const { env, post } = await importer({ minutes: 0, published: { vtt: SIDECAR_VTT } });
		const res = await post({ sourceLanguage: 'ar', languages: ['en'] });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		const [r] = res.body.result.results;
		assert.equal(r.language, 'en');
		assert.equal(r.source, 'published');
		assert.equal(r.status, 'queued');
		assert.ok(r.jobId);
		const row = await env.SEARCH_DB.prepare('SELECT waived, source_kind, origin FROM caption_jobs WHERE id = ?').bind(r.jobId).first<{ waived: number; source_kind: string; origin: string }>();
		// An import: it waits behind jobs people start (processor budget-order.ts)
		assert.deepEqual({ ...row }, { waived: 1, source_kind: 'published', origin: 'import' });
	});

	it('source_missing only when the language has no captions', async () => {
		const s = await importer({});
		assert.deepEqual((await s.post({ sourceLanguage: 'ar', languages: ['en'] })).body.result.results, [{ language: 'en', error: 'source_missing' }]);
	});
});
