/**
 * What api-videos queues for the caption worker, the processor must take: the real messages of this
 * side go through the processor's own checks and work. Each side's other tests stand in for the
 * other, so a rule changed on one side alone fails only here.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType, QURAN_CURRENT_KEY, QuranIndex, captionClaimStateKey, captionDraftKey, captionVersionKey, onDeviceTranscriptKey, quranIndexKey, type CaptionVersionFile, type VideoObject } from '@al-ummah/shared-types';
import { miniQuranRows } from '../../processor/src/__tests__/fixtures/quran-mini';
import { claimFromRetryBody, isClaimPayload, processCaptionClaimMessages, runCaptionClaim } from '../../processor/src/captions/claim';
import { isCaptionJobPayload } from '../../processor/src/captions/job';
import { isCaptionTranslatePayload } from '../../processor/src/captions/translate';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { startClaim, type ClaimInput } from '../src/lib/captions/claim';
import { AUTO_CAPTIONS_REQUESTER, finishJob, requestCaptionJob, requestTranslationJob, retryJob, type CaptionJobsEnv } from '../src/lib/captions/jobs';
import { ensureVersions } from '../src/lib/captions/versionAdopt';
import { RecordBucket, runWrote } from './caption-fixtures';
import { MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const logger = { debug() {}, info() {}, warn() {}, error() {}, job() {} } as never;
const ENGINE = { provider: 'whisper.cpp', model: 'large-v3-turbo-q5_0' };
const REVIEW = 'review/v1/3/transcript.json';
const RECITED = 'قل هو الله احد الله الصمد لم يلد ولم يولد ولم يكن له كفوا احد';
const transcript = (text: string) => JSON.stringify({ videoId: 'v1', segments: [{ startMs: 0, endMs: 3000, text }, { startMs: 3000, endMs: 9000, text: RECITED }] });

const video = (over: Partial<VideoObject> = {}): VideoObject => ({ id: 'v1', userId: 'alice', channelId: 'c1', title: 'A talk', duration: 125, uploadStatus: 'ready', ...over }) as VideoObject;

/** One set of buckets, seen by both workers as in a deployment. */
async function setup() {
	const db = new SqliteD1() as unknown as D1Database;
	await saveTier(db, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 9, maxChannels: 1, captionMinutesMonth: 100 }, 'admin-1', { create: true });
	await assignTier(db, 'alice', 'captions', 'admin-1');
	const now = new Date().toISOString();
	const rows = miniQuranRows();
	const media = new RecordBucket({
		[QURAN_CURRENT_KEY]: JSON.stringify({ v: 1, version: 'v-test', syncedAt: now, builtAt: now, surahs: 6, words: rows.length }),
		[quranIndexKey('v-test')]: JSON.stringify(QuranIndex.build(rows, 'v-test', now)),
		[REVIEW]: transcript('from the review'),
	});
	const env = { SEARCH_DB: db, MEDIA_PRIVATE: media, subtitles: new RecordBucket(), videos: new RecordBucket({ v1: JSON.stringify(video()) }), global_settings: new RecordBucket(), queue: new MemoryQueue(), TRANSCODE_QUEUE: new MemoryQueue() };
	return { env, asEnv: env as unknown as CaptionJobsEnv, processor: { REVIEW_MEDIA: media, subtitles: env.subtitles } as never };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const claim = (t: Setup, from: ClaimInput['from'], requestId: string) => startClaim(t.env as never, { videoId: 'v1', language: 'ar', requestedBy: 'alice', requestId, from });
const device = (text: string): ClaimInput['from'] => ({ source: 'on_device', transcript: transcript(text), engine: ENGINE });
const last = (t: Setup) => t.env.queue.messages.at(-1) as { id: string; type: MessageType; payload: any };
/** As it arrives: through JSON, so an undefined field is no field */
const arrived = (t: Setup) => JSON.parse(JSON.stringify(last(t).payload));
const speech = (file: CaptionVersionFile) => file.cues.flatMap((c) => c.segments).filter((s) => s.type === 'speech').map((s) => (s as { text: string }).text).join(' ');

describe('claims: startClaim → the processor', () => {
	it('on-device transcripts wait each at its version’s own place, and become their own versions', async () => {
		const t = await setup();
		const first = await claim(t, device('first talk'), 'press-0001');
		const one = arrived(t);
		const second = await claim(t, device('second talk'), 'press-0002');
		const two = arrived(t);
		assert.deepEqual([one.transcriptKey, two.transcriptKey], [onDeviceTranscriptKey('v1', 'ar', first.id), onDeviceTranscriptKey('v1', 'ar', second.id)]);

		for (const [payload, row, text] of [[one, first, 'first talk'], [two, second, 'second talk']] as const) {
			assert.equal(isClaimPayload(payload), true, payload.transcriptKey);
			assert.equal((await runCaptionClaim(t.processor, payload)).status, 'drafted');
			const file = t.env.subtitles.read(captionVersionKey('v1', 'ar', row.id)) as CaptionVersionFile;
			assert.equal(speech(file), text);
			assert.equal(file.cues.flatMap((c) => c.segments).some((s) => s.type === 'quran'), true);
		}
		assert.deepEqual((await ensureVersions(t.env as never, 'v1')).map((r) => [r.id, r.state]), [[second.id, 'ready'], [first.id, 'ready']]);
	});

	it('so does one the release before left at its language’s own place', async () => {
		const t = await setup();
		const row = await claim(t, device('first talk'), 'press-0001');
		const shared = onDeviceTranscriptKey('v1', 'ar');
		t.env.subtitles.objects[shared] = t.env.subtitles.objects[arrived(t).transcriptKey]!;
		delete t.env.subtitles.objects[arrived(t).transcriptKey];
		const payload = { ...arrived(t), transcriptKey: shared };
		assert.equal(isClaimPayload(payload), true);
		assert.equal((await runCaptionClaim(t.processor, payload)).status, 'drafted');
		assert.equal(speech(t.env.subtitles.read(captionVersionKey('v1', 'ar', row.id))), 'first talk');
		assert.equal(shared in t.env.subtitles.objects, false);
	});

	it('the review’s transcript becomes a version', async () => {
		const t = await setup();
		const row = await claim(t, { source: 'review', transcriptKey: REVIEW }, 'press-0001');
		assert.equal(isClaimPayload(arrived(t)), true);
		assert.equal((await runCaptionClaim(t.processor, arrived(t))).status, 'drafted');
		assert.equal(speech(t.env.subtitles.read(captionVersionKey('v1', 'ar', row.id))), 'from the review');
	});

	it('the Errors page’s Retry of a claim that gave up passes the same check', async () => {
		const t = await setup();
		for (const requestId of ['press-0001', 'press-0002']) {
			await claim(t, device(requestId), requestId);
			const reports: any[] = [];
			const realFetch = globalThis.fetch;
			globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
				reports.push(JSON.parse(String(init?.body)));
				return new Response('{}');
			}) as typeof fetch;
			try {
				// No copy of the Quran text on the last attempt: it gives up
				const env = { REVIEW_MEDIA: new RecordBucket(), subtitles: t.env.subtitles, ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k' };
				await processCaptionClaimMessages([{ body: last(t), attempts: 4, ack() {}, retry() {} }], env as never, undefined, logger);
				await new Promise((r) => setTimeout(r, 0));
			} finally {
				globalThis.fetch = realFetch;
			}
			const again = claimFromRetryBody(reports[0].events[0].action.retry.body);
			assert.ok(again);
			const { requestedAt: _a, ...sent } = arrived(t);
			const { requestedAt: _b, ...retried } = again;
			assert.deepEqual(retried, sent);
			assert.equal(t.env.subtitles.read(captionClaimStateKey(sent)).status, 'failed');
		}
	});
});

describe('jobs: api-videos → the processor', () => {
	const ask = (t: Setup, over: Partial<Parameters<typeof requestCaptionJob>[1]> = {}) => requestCaptionJob(t.asEnv, { video: video({ review: { manifestKey: 'review/v1/3/manifest.json' } } as never), userId: 'alice', language: 'ar', ...over });
	const withAudio = async () => {
		const t = await setup();
		t.env.MEDIA_PRIVATE.objects['review/v1/3/manifest.json'] = '{}';
		return t;
	};

	it('every kind of transcription', async () => {
		const kinds: Array<[string, Partial<Parameters<typeof requestCaptionJob>[1]>]> = [
			['a person', {}],
			['no language chosen', { detect: true }],
			['a bulk run', { bulkRun: true, waive: true }],
			['automatic', { userId: AUTO_CAPTIONS_REQUESTER, waive: true }],
			['the kids check', { origin: 'kids_check', waive: true }],
		];
		for (const [name, over] of kinds) {
			const t = await withAudio();
			assert.ok('job' in (await ask(t, over)), name);
			assert.equal(last(t).type, MessageType.CaptionJob, name);
			assert.equal(isCaptionJobPayload(arrived(t)), true, `${name}: ${JSON.stringify(arrived(t))}`);
		}
	});

	it('a transcription sent again by a Retry', async () => {
		const t = await withAudio();
		const out = await ask(t);
		assert.ok('job' in out);
		await finishJob(t.asEnv, out.job.id, { outcome: 'failed', error: 'transcription_failed' }, undefined);
		await retryJob(t.asEnv, out.job.id, video({ review: { manifestKey: 'review/v1/3/manifest.json' } } as never));
		assert.equal(t.env.queue.messages.length, 2);
		assert.equal(isCaptionJobPayload(arrived(t)), true);
	});

	it('a translation of a transcript, of a draft from before versions, and one sent again', async () => {
		const t = await withAudio();
		const out = await ask(t);
		assert.ok('job' in out && out.job.id);
		await runWrote(t.env, out.job.id);
		await finishJob(t.asEnv, out.job.id, { outcome: 'ready', minutesUsed: 3 }, undefined);
		const translated = await requestTranslationJob(t.asEnv, { video: video(), userId: 'alice', sourceLanguage: 'ar', language: 'en' });
		assert.ok('job' in translated);
		assert.equal(last(t).type, MessageType.CaptionTranslate);
		assert.equal(isCaptionTranslatePayload(arrived(t)), true, JSON.stringify(arrived(t)));
		await finishJob(t.asEnv, translated.job.id, { outcome: 'failed', error: 'translation_failed' }, undefined);
		await retryJob(t.asEnv, translated.job.id, video());
		assert.equal(isCaptionTranslatePayload(arrived(t)), true);

		const old = await setup();
		old.env.subtitles.objects[captionDraftKey('v1', 'ar')] = JSON.stringify({ v: 1, videoId: 'v1', language: 'ar', version: 3, kind: 'source', origin: 'transcription', edited: false, cues: [{ id: 'c1', startMs: 0, endMs: 1000, segments: [{ type: 'speech', text: 'words' }] }], createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', updatedBy: 'alice' });
		assert.ok('job' in (await requestTranslationJob(old.asEnv, { video: video(), userId: 'alice', sourceLanguage: 'ar', language: 'en' })));
		assert.equal(isCaptionTranslatePayload(arrived(old)), true, JSON.stringify(arrived(old)));
	});
});
