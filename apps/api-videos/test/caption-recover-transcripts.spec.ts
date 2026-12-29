/**
 * On-device transcripts whose claim the caption worker dropped (v2026.12.28.5) are queued again once,
 * each to the version it belongs to; the worker's own code makes the captions here.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { QURAN_CURRENT_KEY, QuranIndex, captionVersionKey, onDeviceTranscriptKey, quranIndexKey, type CaptionVersionFile, type VideoObject } from '@al-ummah/shared-types';
import { miniQuranRows } from '../../processor/src/__tests__/fixtures/quran-mini';
import { processCaptionClaimMessages } from '../../processor/src/captions/claim';
import { startClaim } from '../src/lib/captions/claim';
import { requestTranslationJob } from '../src/lib/captions/jobs';
import { RECOVER_TRANSCRIPTS_JOB_ID, runTranscriptRecoveryStep, startTranscriptRecoveryOnce } from '../src/lib/captions/recover-transcripts';
import { ensureVersions } from '../src/lib/captions/versionAdopt';
import { versionRow } from '../src/lib/captions/versions';
import { RecordBucket } from './caption-fixtures';
import { MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const logger = { debug() {}, info() {}, warn() {}, error() {}, job() {} } as never;
const HOUR = 3600_000;
const NOW = new Date();
const LOST_AT = new Date(NOW.getTime() - 5 * HOUR);
const video = (id: string, over: Partial<VideoObject> = {}) => JSON.stringify({ id, userId: 'alice', channelId: 'c1', title: 'A talk', duration: 125, uploadStatus: 'ready', ...over });
const transcript = (videoId: string, text: string) => JSON.stringify({ videoId, segments: [{ startMs: 0, endMs: 3000, text }] });

function setup() {
	const at = NOW.toISOString();
	const rows = miniQuranRows();
	const env = {
		SEARCH_DB: new SqliteD1() as unknown as D1Database,
		MEDIA_PRIVATE: new RecordBucket({
			[QURAN_CURRENT_KEY]: JSON.stringify({ v: 1, version: 'v-test', syncedAt: at, builtAt: at, surahs: 6, words: rows.length }),
			[quranIndexKey('v-test')]: JSON.stringify(QuranIndex.build(rows, 'v-test', at)),
		}),
		subtitles: new RecordBucket(),
		videos: new RecordBucket({ v1: video('v1') }),
		global_settings: new RecordBucket(),
		queue: new MemoryQueue(),
		ADMIN_JOBS_QUEUE: new MemoryQueue(),
	};
	/** As the faulty release left it: the transcript at the language's place, a version, and a message nobody took */
	const lose = async (videoId: string, text: string, at = LOST_AT, language = 'ar') => {
		const row = await startClaim(env as never, { videoId, language, requestedBy: 'admin-1', requestId: `press-${videoId}-${text}`, from: { source: 'on_device', transcript: transcript(videoId, text), engine: { provider: 'whisper.cpp', model: 'large' } } }, at);
		const own = onDeviceTranscriptKey(videoId, language, row.id);
		const shared = onDeviceTranscriptKey(videoId, language);
		if (!(shared in env.subtitles.objects)) {
			env.subtitles.objects[shared] = env.subtitles.objects[own]!;
			delete env.subtitles.objects[own];
		}
		env.queue.messages.length = 0;
		return row;
	};
	const run = async (now = NOW) => {
		let params: Record<string, unknown> = {};
		const outcomes = [];
		for (let i = 0; i < 20; i++) {
			const out = (await runTranscriptRecoveryStep(env as never, { params }, now)) as any;
			outcomes.push(out);
			if (out.done || out.retryError) break;
			params = out.params;
		}
		return outcomes;
	};
	/** The caption worker takes what is queued */
	const work = () => processCaptionClaimMessages(env.queue.messages.splice(0).map((body: any) => ({ body: JSON.parse(JSON.stringify(body)), attempts: 1, ack() {}, retry() {} })), { REVIEW_MEDIA: env.MEDIA_PRIVATE, subtitles: env.subtitles } as never, undefined, logger);
	const text = (videoId: string, id: string) => {
		const file = env.subtitles.read(captionVersionKey(videoId, 'ar', id)) as CaptionVersionFile | null;
		return file?.cues.flatMap((c) => c.segments).map((s) => (s as { text?: string }).text).join(' ');
	};
	const state = async (videoId: string, id: string) => (await versionRow(env as never, videoId, id))?.state;
	return { env, lose, run, work, text, state };
}

describe('lost on-device transcripts', () => {
	it('one waiting, and one settled as failed already, become their versions; a second run queues nothing', async () => {
		const t = setup();
		t.env.videos.objects.v2 = video('v2');
		const waiting = await t.lose('v1', 'first words');
		const failed = await t.lose('v2', 'other words');
		await ensureVersions(t.env as never, 'v2');
		assert.deepEqual([await t.state('v1', waiting.id), await t.state('v2', failed.id)], ['in_progress', 'failed']);

		const outcomes = await t.run();
		assert.deepEqual(outcomes.map((o) => [o.done, o.delaySeconds, o.result]), [[false, 3600, { recovered: 2, gone: 0 }], [true, undefined, { recovered: 2, gone: 0 }]]);
		assert.equal(t.env.queue.messages.length, 2);
		assert.equal(t.env.queue.messages[0].payload.requestedBy, 'admin-1');
		// Looked at before the worker gets to it: at work, not failed again for its age
		assert.equal((await ensureVersions(t.env as never, 'v2'))[0]!.state, 'in_progress');

		await t.work();
		for (const [videoId, row, words] of [['v1', waiting, 'first words'], ['v2', failed, 'other words']] as const) {
			assert.equal((await ensureVersions(t.env as never, videoId))[0]!.state, 'ready');
			assert.equal(t.text(videoId, row.id), words);
		}
		assert.deepEqual(Object.keys(t.env.subtitles.objects).filter((k) => k.includes('/on-device/')), []);
		await t.run();
		assert.equal(t.env.queue.messages.length, 0);
	});

	it('is queued from the version’s own place, which a worker without the fix takes too', async () => {
		const t = setup();
		const row = await t.lose('v1', 'first words');
		await t.run();
		const { payload } = t.env.queue.messages[0];
		assert.deepEqual([payload.transcriptKey, payload.versionId], [onDeviceTranscriptKey('v1', 'ar', row.id), row.id]);
	});

	it('gives a transcript only to the version it came with', async () => {
		const t = setup();
		const first = await t.lose('v1', 'first words');
		// Found the place taken, and worked from its own
		const second = await t.lose('v1', 'second words', new Date(LOST_AT.getTime() + 1000));
		// One more whose own transcript is still there after its claim gave up: its Retry is on the Errors page
		const third = await t.lose('v1', 'third words', new Date(LOST_AT.getTime() + 2000));
		const own = onDeviceTranscriptKey('v1', 'ar', second.id);
		t.env.subtitles.objects[captionVersionKey('v1', 'ar', second.id)] = JSON.stringify({ v: 1, versionId: second.id, videoId: 'v1', language: 'ar', version: 4, kind: 'source', origin: 'on_device', edited: true, cues: [{ id: 'c1', startMs: 0, endMs: 1, segments: [{ type: 'speech', text: 'edited since' }] }], createdAt: second.created_at, updatedAt: second.created_at, updatedBy: '' });
		delete t.env.subtitles.objects[own];

		await t.run();
		assert.deepEqual(t.env.queue.messages.map((m: any) => m.payload.versionId), [first.id]);
		await t.work();
		await ensureVersions(t.env as never, 'v1');
		assert.deepEqual([t.text('v1', first.id), t.text('v1', second.id), t.text('v1', third.id)], ['first words', 'edited since', undefined]);
		assert.deepEqual([await t.state('v1', first.id), await t.state('v1', second.id), await t.state('v1', third.id)], ['ready', 'ready', 'failed']);
	});

	it('leaves deleted videos and what was sent a moment ago; counts what is not stored any more', async () => {
		const t = setup();
		t.env.videos.objects.v2 = video('v2', { isDeleted: true } as never);
		t.env.videos.objects.v3 = video('v3');
		await t.lose('v2', 'deleted video');
		await t.lose('v3', 'a moment ago', new Date(NOW.getTime() - 60_000));
		await t.lose('v1', 'not stored');
		delete t.env.subtitles.objects[onDeviceTranscriptKey('v1', 'ar')];
		const [first] = await t.run();
		assert.deepEqual(first.result, { recovered: 0, gone: 1 });
		assert.equal(t.env.queue.messages.length, 0);
		// The second look, an hour later
		await runTranscriptRecoveryStep(t.env as never, { params: { again: true } }, new Date(NOW.getTime() + HOUR));
		assert.deepEqual(t.env.queue.messages.map((m: any) => m.payload.videoId), ['v3']);
	});

	it('one the queue refuses does not hold up the rest, is tried again, and is not done twice when a step repeats', async () => {
		const t = setup();
		t.env.videos.objects.v2 = video('v2');
		const row = await t.lose('v1', 'first words');
		await t.lose('v2', 'other words');
		const send = t.env.queue.send.bind(t.env.queue);
		t.env.queue.send = async (m: any) => {
			if (m.payload.videoId === 'v1') throw new Error('queue down');
			return send(m);
		};
		const [out] = await t.run();
		assert.match(out.retryError, /^1 not queued again: v1: queue down$/);
		assert.equal(t.env.queue.messages.length, 1);
		t.env.queue.send = send;
		await t.run();
		assert.deepEqual(t.env.queue.messages.map((m: any) => m.payload.videoId), ['v2', 'v1']);
		// Stopped after sending, before the shared copy went: sent once more, and the text is written once
		t.env.subtitles.objects[onDeviceTranscriptKey('v1', 'ar')] = transcript('v1', 'first words');
		await t.run();
		await t.work();
		assert.equal((await ensureVersions(t.env as never, 'v1'))[0]!.state, 'ready');
		assert.equal(t.text('v1', row.id), 'first words');
	});

	it('the importer’s translation, asked for again and again, starts once its transcript is back', async () => {
		const t = setup();
		const row = await t.lose('v1', 'first words');
		const ask = () => requestTranslationJob(t.env as never, { video: JSON.parse(video('v1')), userId: 'admin-1', roles: null, sourceLanguage: 'ar', language: 'en', sourceVersionId: row.id, requestId: 'import-0001', waive: true, origin: 'import' });
		await assert.rejects(ask, { code: 'version_not_found' });
		await t.run();
		await assert.rejects(ask, { code: 'version_not_found' });
		await t.work();
		const out = await ask();
		assert.ok('job' in out && out.job.sourceVersionId === row.id);
	});

	it('the cron starts it once, however often it asks', async () => {
		const t = setup();
		await Promise.all([1, 2, 3].map(() => startTranscriptRecoveryOnce(t.env as never)));
		assert.equal(await startTranscriptRecoveryOnce(t.env as never), null);
		assert.equal(t.env.ADMIN_JOBS_QUEUE.messages.length, 1);
		await t.run();
		// Finished jobs are purged after their retention
		await t.env.SEARCH_DB.prepare('DELETE FROM admin_jobs WHERE id = ?').bind(RECOVER_TRANSCRIPTS_JOB_ID).run();
		assert.equal(await startTranscriptRecoveryOnce(t.env as never), null);
	});
});
