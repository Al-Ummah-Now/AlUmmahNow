/**
 * The kids check's own transcripts: a video we never listened to is transcribed for the check alone, on the
 * platform's budget and behind people's jobs; it is never a caption, a draft or a message; the check goes on when it
 * ends; it is asked for once; and an admin's switch, a changed or gone video and a long queue are all respected.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	KIDS_CHECK_REQUESTER,
	CAPTION_JOB_LOST_IN_LINE_MS,
	CAPTION_JOB_LOST_MS,
	CAPTION_JOB_LOST_WAITING_MS,
	MessageType,
	captionDraftKey,
	captionDraftsPrefix,
	finishKidsRun,
	getKidsCheck,
	kidsContentKey,
	kidsTranscriptKey,
	parkKidsRun,
	decideKidsCheck,
	requeueKidsCheck,
	sendDueKidsChecks,
	resetVideoCategories,
	startKidsRun,
	syncSearchDocument,
	writeFeatureSwitch,
	type SearchDb,
	type VideoObject,
} from '@al-ummah/shared-types';
import { KIDS_WRONG_MEDIA_RETRY_MINUTES, adoptDetectedLanguage, finishJob, listJobs, onAudioReport, onProgress, requestCaptionJob, retryJob, writeCaptionSettings, type CaptionJobsEnv } from '../src/lib/captions/jobs';
import { captionSubject, readUsage } from '../src/lib/captions/minutes';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { forgetFeatureCaches } from '../src/lib/features';
import { CaptionJobCancel } from '../src/endpoints/captions/captionJobs';
import { createCaptionJobsInternalRouter } from '../src/endpoints/captions/captionJobsInternal';
import { createKidsCheckInternalRouter } from '../src/endpoints/video/kidsCheckInternal';
import { deleteVideoSideRecords } from '../src/lib/videoSideRecords';
import { sendKidsChecks } from '../src/lib/kidsChecks';
import { KIDS_TRANSCRIPTS_AT_ONCE, kidsTranscript, sweepKidsTranscripts } from '../src/lib/kidsTranscripts';
import { buildApp, videoFixture } from './helpers';
import { runWrote } from './caption-fixtures';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2026-12-23T12:00:00.000Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const EDIT = '3f2b1c4d-0000-4000-8000-0123456789ab';

function bucket(objects: Record<string, string> = {}) {
	return {
		objects,
		async get(key: string) { return key in objects ? { text: async () => objects[key], json: async () => JSON.parse(objects[key]) } : null; },
		async put(key: string, value: string) { objects[key] = value; return {}; },
		async head(key: string) { return key in objects ? {} : null; },
		async list({ prefix }: { prefix: string }) { return { objects: Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }; },
		async delete(keys: string | string[]) { for (const k of [keys].flat()) delete objects[k]; },
	};
}
const queue = () => {
	const sent: any[] = [];
	const delays: Array<number | undefined> = [];
	return { sent, delays, fail: false, async send(m: unknown, options?: { delaySeconds?: number }) { if (this.fail) throw new Error('queue down'); sent.push(m); delays.push(options?.delaySeconds); }, async sendBatch(m: any[]) { sent.push(...m.map((x) => x.body)); } };
};

let reports: any[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
	reports = [];
	globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => { reports.push(JSON.parse(String(init?.body ?? '{}'))); return new Response('{}'); }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; resetVideoCategories(); forgetFeatureCaches(); });
const flagged = () => reports.flatMap((r) => r.events ?? []).map((e: any) => e.action).filter(Boolean);

const kid = (over: Record<string, unknown> = {}) => videoFixture({ id: 'k1', title: 'Counting', userId: 'alice', channelId: 'c1', category: 'islamic_kids', duration: 600, uploadStatus: 'ready', ...over }) as VideoObject;

async function setup(...videos: VideoObject[]) {
	const db = new SqliteD1();
	const d1 = db as unknown as D1Database;
	await saveTier(d1, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, captionMinutesMonth: 100 }, 'admin-1', { create: true });
	await assignTier(d1, 'alice', 'captions', 'admin-1');
	const env = {
		SEARCH_DB: d1, MEDIA_PRIVATE: bucket(), subtitles: bucket(), global_settings: bucket(), videos: bucket(), queue: queue(), TRANSCODE_QUEUE: queue(), MODERATION_QUEUE: queue(),
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k',
	};
	const search = db as unknown as SearchDb;
	const store = async (v: VideoObject, version = 1) => {
		env.videos.objects[v.id] = JSON.stringify(v);
		await syncSearchDocument(search, 'video', v.id, v, { version, now: NOW.getTime() });
	};
	for (const v of videos.length ? videos : [kid()]) await store(v);
	const asEnv = env as unknown as CaptionJobsEnv;
	/** The check as the processor runs it: it finds nothing we heard, asks, and waits as it was told. */
	const check = async (v: VideoObject = kid(), now = NOW) => {
		const run = { videoId: v.id, runId: crypto.randomUUID(), contentKey: await kidsContentKey(v) };
		assert.ok(await startKidsRun(search, { ...run, version: 1, attempt: 1, log: [], now: now.getTime() }), 'the check runs');
		const answer = await kidsTranscript(asEnv, v, undefined, now);
		if (answer.state === 'waiting' || answer.state === 'in_line') await parkKidsRun(search, run, { wait: 'transcript', nextAt: answer.state === 'waiting' ? now.getTime() + 6 * 3_600_000 : null, transcriptJob: 'jobId' in answer ? answer.jobId : null }, [], now.getTime());
		else await finishKidsRun(search, run, { state: 'needs_person', reasons: [{ code: 'transcript_failed', level: 'possible' }], checked: { text: true, picture: true, transcript: false, frames: 4 }, model: 'm', log: [], transcriptJob: 'jobId' in answer ? answer.jobId : null }, now.getTime());
		return answer;
	};
	const jobs = () => db.db.prepare('SELECT * FROM caption_jobs ORDER BY created_at, id').all() as any[];
	const row = async (id = 'k1') => (await getKidsCheck(search, id))!;
	return { env, asEnv, db, search, store, check, jobs, row };
}
const jobId = (a: Awaited<ReturnType<typeof kidsTranscript>>) => ('jobId' in a ? a.jobId : assert.fail(`no job: ${JSON.stringify(a)}`));

describe('asking for a transcript', () => {
	it('starts one job of its own, on the platform’s budget and behind people’s jobs, and says to wait for it', async () => {
		const t = await setup();
		const before = await readUsage(t.asEnv.SEARCH_DB as D1Database, await captionSubject(t.asEnv.SEARCH_DB as D1Database, { userId: 'alice' }), NOW);
		const answer = await t.check();
		assert.equal(answer.state, 'waiting');
		const [job, ...others] = t.jobs();
		assert.equal(others.length, 0);
		assert.deepEqual([job.id, job.requested_by, job.waived, job.detect_language, job.kids_media, job.status], [jobId(answer), KIDS_CHECK_REQUESTER, 1, 1, '', 'extracting']);
		assert.deepEqual(t.env.TRANSCODE_QUEUE.sent.map((m) => [m.kind, m.jobId, m.studioSource]), [['caption_audio', job.id, undefined]]);
		// Its audio is there: the message tells the processor what it is for, and gives the model no title to repeat
		await onAudioReport(t.asEnv, job.id, { ok: true, manifestKey: `captions-work/${job.id}/manifest.json` }, 'Counting', undefined, NOW);
		const { payload } = t.env.queue.sent[0];
		assert.deepEqual([payload.origin, payload.kidsMedia, payload.detectLanguage, payload.prompt], ['kids_check', '', true, undefined]);
		const after = await readUsage(t.asEnv.SEARCH_DB as D1Database, await captionSubject(t.asEnv.SEARCH_DB as D1Database, { userId: 'alice' }), NOW);
		assert.equal(after.remaining, before.remaining, 'the creator’s minutes are untouched');
	});

	it('asked twice, or by a repeated message, it is still one job', async () => {
		const t = await setup();
		const [a, b] = await Promise.all([kidsTranscript(t.asEnv, kid(), undefined, NOW), kidsTranscript(t.asEnv, kid(), undefined, NOW)]);
		const c = await kidsTranscript(t.asEnv, kid(), undefined, later(1));
		assert.deepEqual(new Set([jobId(a), jobId(b), jobId(c)]).size, 1);
		assert.equal(t.jobs().length, 1);
	});

	it('waits for a transcription the creator started, and starts none', async () => {
		const t = await setup();
		const out = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, NOW);
		assert.ok('job' in out);
		assert.deepEqual(await t.check(), { state: 'waiting', jobId: out.job.id });
		assert.equal(t.jobs().length, 1);
		// It failed: that was the creator's, so the check now has its own made
		await finishJob(t.asEnv, out.job.id, { outcome: 'failed', error: 'transcription_failed' }, undefined, later(5));
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(6))).woken, 1);
		const own = await t.check(kid(), later(6));
		assert.equal(own.state, 'waiting');
		assert.notEqual(jobId(own), out.job.id);
	});

	it('does not stand in the way of the creator’s own captions', async () => {
		const t = await setup();
		const own = jobId(await t.check());
		const out = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, later(1));
		assert.ok('job' in out && !out.existing && out.job.id !== own);
	});

	it('a creator’s job in the very language it guessed is still theirs, and the other way round', async () => {
		const t = await setup();
		const own = jobId(await t.check());
		const theirs = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: t.jobs()[0].language, replace: false }, later(1));
		assert.ok('job' in theirs && !theirs.existing && theirs.job.id !== own);
		const u = await setup();
		const first = await requestCaptionJob(u.asEnv, { video: kid(), userId: 'alice', language: t.jobs()[0].language, replace: false }, NOW);
		const second = await requestCaptionJob(u.asEnv, { video: kid(), userId: KIDS_CHECK_REQUESTER, language: t.jobs()[0].language, replace: false, waive: true, origin: 'kids_check' }, NOW);
		assert.ok('job' in first && 'job' in second && !second.existing && first.job.id !== second.job.id);
	});

	it('that could not be sent leaves no job behind: the check tries again', async () => {
		const t = await setup();
		t.env.TRANSCODE_QUEUE.fail = true;
		await assert.rejects(kidsTranscript(t.asEnv, kid(), undefined, NOW));
		assert.equal(t.jobs().length, 0);
		t.env.TRANSCODE_QUEUE.fail = false;
		assert.equal((await kidsTranscript(t.asEnv, kid(), undefined, later(1))).state, 'waiting');
	});

	it('listens to the Studio edit that plays, not to the original', async () => {
		const edited = kid({ studioMedia: { active: EDIT }, review: { status: 'approved', manifestKey: 'review/k1/r1/manifest.json' } });
		const t = await setup(edited);
		t.env.MEDIA_PRIVATE.objects['review/k1/r1/manifest.json'] = '{}';
		await t.check(edited);
		assert.equal(t.jobs()[0].kids_media, EDIT);
		assert.equal(t.env.queue.sent.length, 0, 'the review’s audio is of the original');
		assert.equal(t.env.TRANSCODE_QUEUE.sent[0].studioSource, EDIT);
		// The rendition brought its own review audio: no extraction is needed
		const kept = { ...edited, r2: { result: { review: { manifestKey: 'review/k1/r2/manifest.json' } } } } as unknown as VideoObject;
		const u = await setup(kept);
		u.env.MEDIA_PRIVATE.objects['review/k1/r2/manifest.json'] = '{}';
		await u.check(kept);
		assert.equal(u.env.queue.sent[0].payload.audioManifestKey, 'review/k1/r2/manifest.json');
	});
});

describe('the transcript', () => {
	it('is ready: the check goes on by itself, and nothing else happens', async () => {
		const t = await setup();
		await writeCaptionSettings(t.asEnv, { translation: { languages: [{ code: 'en', auto: true }, { code: 'fr', auto: true }] } }, 'usr_admin1');
		const id = jobId(await t.check());
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(1))).woken, 0, 'not before it is done');
		assert.deepEqual([(await t.row()).wait_reason, (await t.row()).transcript_job], ['transcript', id]);
		await onProgress(t.asEnv, id, { status: 'transcribing', done: 0, total: 1 }, later(2));
		const app = createCaptionJobsInternalRouter();
		const sentBefore = t.env.queue.sent.length;
		const res = await app.request(`/jobs/${id}/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome: 'ready', minutesUsed: 10 }) }, t.env as never);
		assert.equal(res.status, 200);
		assert.equal(t.env.queue.sent.length, sentBefore, 'no translation, no index, no message to anyone');
		assert.deepEqual(Object.keys(t.env.subtitles.objects).filter((k) => k.startsWith(captionDraftsPrefix('k1'))), [], 'no draft');
		assert.equal(t.jobs().length, 1, 'no job follows from it');
		assert.deepEqual(await listJobs(t.asEnv, 'k1'), [], 'Studio does not list it');
		assert.deepEqual(flagged(), []);
		assert.equal((JSON.parse(t.env.videos.objects.k1) as VideoObject).subtitles?.length ?? 0, 0);
		// The next minute's cron sends the check again
		assert.equal(await sendKidsChecks({ ...t.env } as never), 1);
		assert.deepEqual(t.env.MODERATION_QUEUE.sent.map((m) => [m.type, m.payload.videoId]), [[MessageType.KidsCheck, 'k1']]);
	});

	it('of a video without any sound is an empty one, not a failure', async () => {
		const t = await setup();
		const id = jobId(await t.check());
		await onAudioReport(t.asEnv, id, { ok: false, error: 'no_audio', retryable: false }, 'Counting', undefined, later(1));
		assert.equal(t.jobs()[0].status, 'ready');
		assert.deepEqual(flagged(), []);
		const file = JSON.parse(t.env.subtitles.objects[kidsTranscriptKey('k1', '')]);
		assert.deepEqual([file.jobId, file.media, file.cues], [id, '', []]);
	});

	it('takes whatever language was heard, also one the creator has a draft in', async () => {
		const t = await setup();
		const id = jobId(await t.check());
		t.env.subtitles.objects[captionDraftKey('k1', 'fr')] = '{"mine":true}';
		assert.equal(await adoptDetectedLanguage(t.asEnv, id, 'fr', NOW), true);
		assert.equal(await adoptDetectedLanguage(t.asEnv, id, 'haw', NOW), true, 'also one we offer no captions in');
		assert.equal(t.jobs()[0].status, 'extracting');
		assert.equal(t.env.subtitles.objects[captionDraftKey('k1', 'fr')], '{"mine":true}');
	});

	it('starts no automatic translation, also of captions the creator has in that language', async () => {
		const t = await setup();
		await writeCaptionSettings(t.asEnv, { translation: { languages: [{ code: 'fr', auto: true }] } }, 'usr_admin1');
		const id = jobId(await t.check());
		const { language } = t.jobs()[0];
		t.env.subtitles.objects[captionDraftKey('k1', language)] = JSON.stringify({ v: 1, videoId: 'k1', language, version: 1, kind: 'source', origin: 'creator', edited: true, cues: [{ id: 'c1', startMs: 0, endMs: 900, segments: [{ type: 'speech', text: 'one two' }] }], updatedAt: NOW.toISOString() });
		const finish = (job: string) => createCaptionJobsInternalRouter().request(`/jobs/${job}/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome: 'ready', minutesUsed: 10 }) }, t.env as never);
		assert.equal((await finish(id)).status, 200);
		assert.deepEqual(t.jobs().map((j) => j.kind), ['transcribe']);
		// The same draft after a creator's own job is translated: the test would see it
		const theirs = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language, replace: true }, later(1));
		assert.ok('job' in theirs);
		await runWrote(t.env, theirs.job.id);
		assert.equal((await finish(theirs.job.id)).status, 200);
		assert.deepEqual(t.jobs().map((j) => j.kind).sort(), ['transcribe', 'transcribe', 'translate']);
	});

	it('moves no Short suggestions on, and starts none', async () => {
		const t = await setup();
		const id = jobId(await t.check());
		const run = t.db.db.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, caption_job_id, trigger, status, created_at, updated_at) VALUES (?, 'c1', 'alice', 'k1', 'alice', ?, 'manual', 'waiting_captions', ?, ?)");
		run.run('run1', id, NOW.toISOString(), NOW.toISOString());
		let read = 0;
		const { get } = t.env.videos;
		t.env.videos.get = async (key: string) => { read++; return get(key); };
		await finishJob(t.asEnv, id, { outcome: 'ready', minutesUsed: 10 }, undefined, later(5));
		assert.equal((t.db.db.prepare("SELECT status FROM short_suggestion_runs WHERE id = 'run1'").get() as any).status, 'waiting_captions');
		assert.equal(read, 0, 'the video is not even looked at for automatic ones');
	});

	it('cannot be stopped by the creator: to them there is no such job', async () => {
		const t = await setup();
		const id = jobId(await t.check());
		const app = buildApp((r: any) => r.delete('/api/videos/:videoId/captions/jobs/:jobId', CaptionJobCancel), { userId: 'alice' });
		const cancel = (job: string) => app.request(`/api/videos/k1/captions/jobs/${job}`, { method: 'DELETE' }, t.env as never);
		const res = await cancel(id);
		assert.deepEqual([res.status, ((await res.json()) as any).error], [404, 'job_not_found']);
		assert.equal(t.jobs()[0].status, 'extracting');
		const theirs = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, later(1));
		assert.ok('job' in theirs);
		assert.equal((await cancel(theirs.job.id)).status, 200, 'their own they can');
	});

	it('is named for what it is on the jobs dashboard', async () => {
		const t = await setup();
		await t.check();
		await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, NOW);
		const kinds = t.db.db.prepare("SELECT DISTINCT json_extract(snap, '$.kind') AS kind FROM job_outbox WHERE src = 'caption' ORDER BY kind").all().map((r: any) => r.kind);
		assert.deepEqual(kinds, ['transcribe', 'transcribe-kids']);
	});
});

describe('a transcript that failed', () => {
	const failed = async () => {
		const t = await setup();
		const id = jobId(await t.check());
		await onAudioReport(t.asEnv, id, { ok: false, error: 'source unreadable', retryable: false }, 'Counting', undefined, later(1));
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(2))).woken, 1);
		assert.deepEqual(await t.check(kid(), later(2)), { state: 'failed', jobId: id });
		return { ...t, id };
	};

	it('is on the Errors page with Retry, goes to a person, and is never asked for again by itself', async () => {
		const t = await failed();
		assert.deepEqual(flagged().map((a: any) => [a.key, a.title, a.retry.path]), [[`caption-job:${t.id}`, 'Transcript for the kids check failed', '/internal/captions/jobs/retry']]);
		assert.equal((await t.row()).state, 'needs_person');
		// A new title starts a new check, not a new transcription
		const renamed = kid({ title: 'Counting to ten' });
		await t.store(renamed, 2);
		assert.deepEqual(await t.check(renamed, later(10)), { state: 'failed', jobId: t.id });
		assert.equal(t.jobs().length, 1);
	});

	it('Retry that works sends the video back to the check', async () => {
		const t = await failed();
		await retryJob(t.asEnv, t.id, kid(), later(20));
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(21))).stopped, 0, 'the retried job is wanted');
		await finishJob(t.asEnv, t.id, { outcome: 'ready', minutesUsed: 10 }, undefined, later(30));
		assert.deepEqual([(await t.row()).state, (await t.row()).wait_reason], ['waiting', 'queued']);
	});

	it('Retry does not undo what a person decided meanwhile', async () => {
		const t = await failed();
		assert.ok(await decideKidsCheck(t.search, { videoId: 'k1', suitable: false, contentKey: (await t.row()).content_key, userId: 'usr_admin1', now: later(3).getTime() }));
		await finishJob(t.asEnv, t.id, { outcome: 'ready', minutesUsed: 10 }, undefined, later(30));
		assert.deepEqual([(await t.row()).state, (await t.row()).decided_by], ['not_suitable', 'person']);
	});

	it('"Check again" tries a new one', async () => {
		const t = await failed();
		await requeueKidsCheck(t.search, 'k1', later(40).getTime());
		const again = await t.check(kid(), later(41));
		assert.equal(again.state, 'waiting');
		assert.notEqual(jobId(again), t.id);
	});

	it('a job that stopped answering is sent again after a day, one waiting for the budget after three; the next time it counts as failed', async () => {
		const t = await setup();
		const id = jobId(await t.check());
		const lost = new Date(NOW.getTime() + CAPTION_JOB_LOST_MS + 60_000);
		assert.equal((await sweepKidsTranscripts(t.asEnv, new Date(NOW.getTime() + CAPTION_JOB_LOST_MS - 60_000))).woken, 0);
		t.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
		assert.equal((await sweepKidsTranscripts(t.asEnv, lost)).woken, 0);
		assert.deepEqual(await kidsTranscript(t.asEnv, kid(), undefined, lost), { state: 'waiting', jobId: id });
		t.db.db.prepare("UPDATE caption_jobs SET status = 'extracting'").run();
		assert.equal((await sweepKidsTranscripts(t.asEnv, lost)).woken, 1, 'the check does not wait for its next look');
		assert.deepEqual(await t.check(kid(), lost), { state: 'waiting', jobId: id }, 'sent again: worth waiting for');
		assert.deepEqual([t.jobs()[0].status, t.jobs()[0].attempts, t.env.TRANSCODE_QUEUE.sent.at(-1).run, flagged().length], ['extracting', 2, 2, 0]);
		// It may be in the transcoder's line for as long as the queue keeps a message; the check is not woken meanwhile
		const inLine = new Date(lost.getTime() + CAPTION_JOB_LOST_IN_LINE_MS - 60_000);
		assert.equal((await sweepKidsTranscripts(t.asEnv, inLine)).woken, 0);
		assert.deepEqual(await kidsTranscript(t.asEnv, kid(), undefined, inLine), { state: 'waiting', jobId: id });
		const over = new Date(lost.getTime() + CAPTION_JOB_LOST_IN_LINE_MS + 60_000);
		assert.equal((await sweepKidsTranscripts(t.asEnv, over)).woken, 1);
		assert.deepEqual(await kidsTranscript(t.asEnv, kid(), undefined, over), { state: 'failed', jobId: id });
		assert.equal(t.jobs()[0].status, 'failed');
		assert.equal(flagged()[0].key, `caption-job:${id}`);
		// One that says it waits for the budget says so every day: three days of silence is no waiting
		const u = await setup();
		const quiet = jobId(await u.check());
		u.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
		const days = (n: number) => new Date(NOW.getTime() + n * CAPTION_JOB_LOST_WAITING_MS + 60_000);
		assert.deepEqual(await kidsTranscript(u.asEnv, kid(), undefined, days(1)), { state: 'waiting', jobId: quiet });
		assert.equal(u.jobs()[0].attempts, 2);
		u.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
		assert.deepEqual(await kidsTranscript(u.asEnv, kid(), undefined, new Date(days(2).getTime() + 60_000)), { state: 'failed', jobId: quiet });
	});

	it('someone else’s job that stopped answering is waited for no longer than a day; then ours starts beside it', async () => {
		for (const [status, silent] of [['extracting', CAPTION_JOB_LOST_MS], ['queued', CAPTION_JOB_LOST_MS], ['waiting_budget', CAPTION_JOB_LOST_WAITING_MS]] as const) {
			const t = await setup();
			const out = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, NOW);
			assert.ok('job' in out);
			t.db.db.prepare('UPDATE caption_jobs SET status = ?').run(status);
			await t.check();
			const before = new Date(NOW.getTime() + silent - 60_000);
			assert.equal((await sweepKidsTranscripts(t.asEnv, before)).woken, 0, status);
			assert.deepEqual(await kidsTranscript(t.asEnv, kid(), undefined, before), { state: 'waiting', jobId: out.job.id }, status);
			const after = new Date(NOW.getTime() + silent + 60_000);
			assert.equal((await sweepKidsTranscripts(t.asEnv, after)).woken, 1, status);
			const own = await t.check(kid(), after);
			assert.equal(own.state, 'waiting', status);
			assert.notEqual(jobId(own), out.job.id, status);
			assert.equal(t.jobs().find((j) => j.id === out.job.id).status, status, 'the creator’s job is left as it is');
			assert.equal((await sweepKidsTranscripts(t.asEnv, new Date(after.getTime() + 60_000))).woken, 0, 'and the check waits for ours');
		}
	});
});

describe('audio of the wrong media', () => {
	const edited = kid({ studioMedia: { active: EDIT } });
	const report = async (t: Awaited<ReturnType<typeof setup>>, id: string, body: Record<string, unknown>) =>
		(await createCaptionJobsInternalRouter().request(`/jobs/${id}/audio`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, t.env as never)).status;
	const manifestKey = (id: string) => `captions-work/${id}/manifest.json`;

	it('an old media worker listened to the original: it is not used but asked for again, until the new one is there', async () => {
		const t = await setup(edited);
		const id = jobId(await t.check(edited));
		t.env.MEDIA_PRIVATE.objects[`captions-work/${id}/audio-000.mp3`] = 'the original';
		// No `source`: that worker does not know there is a choice. An original without sound is no answer either
		for (const [i, body] of [{ ok: true, manifestKey: manifestKey(id) }, { ok: false, error: 'no_audio', retryable: false }, { ok: true, manifestKey: manifestKey(id), source: '' }].entries()) {
			assert.equal(await report(t, id, body), 200);
			assert.deepEqual([t.jobs()[0].status, t.jobs()[0].kids_wrong_media], ['extracting', i + 1]);
		}
		assert.equal(t.env.queue.sent.length, 0, 'nothing is transcribed');
		assert.deepEqual([t.env.subtitles.objects, t.env.MEDIA_PRIVATE.objects, flagged()], [{}, {}, []]);
		assert.deepEqual(t.env.TRANSCODE_QUEUE.sent.map((m) => [m.jobId, m.studioSource, m.fromChunk]), Array(4).fill([id, EDIT, undefined]));
		assert.deepEqual(t.env.TRANSCODE_QUEUE.delays, [undefined, ...KIDS_WRONG_MEDIA_RETRY_MINUTES.slice(0, 3).map((m) => m * 60)]);
		// The new worker: the edit was heard
		assert.equal(await report(t, id, { ok: true, manifestKey: manifestKey(id), source: EDIT }), 200);
		assert.deepEqual(t.env.queue.sent.map((m) => [m.payload.jobId, m.payload.kidsMedia]), [[id, EDIT]]);
	});

	it('when it never gets better the job fails with Retry, and a person decides; Retry starts the count again', async () => {
		const t = await setup(edited);
		const id = jobId(await t.check(edited));
		for (let i = 0; i <= KIDS_WRONG_MEDIA_RETRY_MINUTES.length; i++) await onAudioReport(t.asEnv, id, { ok: true, manifestKey: manifestKey(id) }, 'Counting', undefined, later(i));
		assert.equal(t.env.TRANSCODE_QUEUE.sent.length, 1 + KIDS_WRONG_MEDIA_RETRY_MINUTES.length);
		assert.equal(t.jobs()[0].status, 'failed');
		assert.deepEqual(flagged().map((a: any) => [a.key, a.retry.path]), [[`caption-job:${id}`, '/internal/captions/jobs/retry']]);
		assert.deepEqual(await t.check(edited, later(10)), { state: 'failed', jobId: id });
		assert.equal(t.env.queue.sent.length, 0);
		await retryJob(t.asEnv, id, edited, later(20));
		assert.deepEqual([t.jobs()[0].status, t.jobs()[0].kids_wrong_media], ['extracting', 0]);
	});

	it('a repeated report asks once, and one that could not be sent is reported again', async () => {
		const t = await setup(edited);
		const id = jobId(await t.check(edited));
		const wrong = () => onAudioReport(t.asEnv, id, { ok: true, manifestKey: manifestKey(id) }, 'Counting', undefined, later(1));
		await Promise.all([wrong(), wrong()]);
		assert.equal(t.env.TRANSCODE_QUEUE.sent.length, 2);
		t.env.TRANSCODE_QUEUE.fail = true;
		assert.ok((await report(t, id, { ok: true, manifestKey: manifestKey(id) })) >= 500, 'the media worker keeps its message');
	});

	it('the original is what an old worker always read, and a creator’s job never asks', async () => {
		const t = await setup();
		const id = jobId(await t.check());
		assert.equal(await report(t, id, { ok: true, manifestKey: manifestKey(id) }), 200);
		const theirs = await requestCaptionJob(t.asEnv, { video: edited, userId: 'alice', language: 'en', replace: false }, NOW);
		assert.ok('job' in theirs);
		assert.equal(await report(t, theirs.job.id, { ok: true, manifestKey: manifestKey(theirs.job.id) }), 200);
		assert.equal(t.env.queue.sent.length, 2);
	});
});

describe('a Worker from before the kids check (a rollback)', () => {
	it('takes none of these jobs: their model is named so that it refuses them, also in a message it builds itself', async () => {
		/** What every processor so far takes as a model */
		const accepted = /^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i;
		const t = await setup();
		const id = jobId(await t.check());
		assert.doesNotMatch(t.jobs()[0].model, accepted, 'the row an old api-videos builds its message from');
		await onAudioReport(t.asEnv, id, { ok: true, manifestKey: `captions-work/${id}/manifest.json`, source: '' }, 'Counting', undefined, NOW);
		assert.doesNotMatch(t.env.queue.sent[0].payload.model, accepted);
		const theirs = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, NOW);
		assert.ok('job' in theirs);
		assert.match(theirs.job.model, accepted);
		await finishJob(t.asEnv, id, { outcome: 'failed', error: 'failed' }, undefined, later(1));
		assert.match((await retryJob(t.asEnv, id, kid(), later(2))).model, accepted, 'what the admin sees is the model');
	});
});

describe('what an admin switched off', () => {
	it('transcription off, or no budget for it: none is made, and the check says so', async () => {
		const t = await setup();
		await writeFeatureSwitch(t.env as never, { key: 'captionsTranscribe', enabled: false, expectedVersion: 0, actorId: 'usr_admin1', currentStored: true });
		forgetFeatureCaches();
		assert.deepEqual(await kidsTranscript(t.asEnv, kid(), undefined, NOW), { state: 'off', why: 'switched_off' });
		const u = await setup();
		await writeCaptionSettings(u.asEnv, { monthlyBudgetUsd: 0 }, 'usr_admin1');
		assert.deepEqual(await kidsTranscript(u.asEnv, kid(), undefined, NOW), { state: 'off', why: 'switched_off' });
		assert.equal(t.jobs().length + u.jobs().length, 0);
	});

	it('the length limit holds here too, and a video of unknown length is not started', async () => {
		const t = await setup();
		await writeCaptionSettings(t.asEnv, { transcription: { maxVideoMinutes: 5 } }, 'usr_admin1');
		assert.deepEqual(await kidsTranscript(t.asEnv, kid(), undefined, NOW), { state: 'off', why: 'too_long' });
		assert.deepEqual(await kidsTranscript(t.asEnv, kid({ duration: 0 }), undefined, NOW), { state: 'off', why: 'not_ready' });
		assert.equal((await kidsTranscript(t.asEnv, kid({ duration: 290 }), undefined, NOW)).state, 'waiting');
	});

	it('while its job waits for the budget: the job stops, the check goes on, and later it may be asked for again', async () => {
		const noBudget = (t: Awaited<ReturnType<typeof setup>>) => writeCaptionSettings(t.asEnv, { monthlyBudgetUsd: 0 }, 'usr_admin1');
		const switchOff = async (t: Awaited<ReturnType<typeof setup>>) => {
			await writeFeatureSwitch(t.env as never, { key: 'captionsTranscribe', enabled: false, expectedVersion: 0, actorId: 'usr_admin1', currentStored: true });
			forgetFeatureCaches();
		};
		const shorter = (t: Awaited<ReturnType<typeof setup>>) => writeCaptionSettings(t.asEnv, { transcription: { maxVideoMinutes: 5 } }, 'usr_admin1');
		for (const [change, why] of [[noBudget, 'switched_off'], [switchOff, 'switched_off'], [shorter, 'too_long']] as const) {
			const t = await setup();
			const id = jobId(await t.check());
			t.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
			assert.equal((await sweepKidsTranscripts(t.asEnv, later(1))).woken, 0, 'the budget may come back');
			await change(t);
			assert.equal((await sweepKidsTranscripts(t.asEnv, later(2))).woken, 1, why);
			assert.deepEqual(await t.check(kid(), later(2)), { state: 'off', why });
			assert.deepEqual([t.jobs()[0].id, t.jobs()[0].status, t.jobs().length], [id, 'cancelled', 1]);
			assert.equal((await sweepKidsTranscripts(t.asEnv, later(3))).woken, 0, 'and that is the end of it');
			// Allowed again: stopping it was no failure
			await writeCaptionSettings(t.asEnv, { monthlyBudgetUsd: 50, transcription: { maxVideoMinutes: null } }, 'usr_admin1');
			t.db.db.prepare("DELETE FROM feature_switches").run();
			forgetFeatureCaches();
			assert.equal((await kidsTranscript(t.asEnv, kid(), undefined, later(5))).state, 'waiting', why);
		}
	});

	it('a creator’s job waiting for a budget that is 0 now is not waited for, and is left as it is', async () => {
		const t = await setup();
		const out = await requestCaptionJob(t.asEnv, { video: kid(), userId: 'alice', language: 'en', replace: false }, NOW);
		assert.ok('job' in out);
		t.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
		assert.deepEqual(await t.check(), { state: 'waiting', jobId: out.job.id });
		await writeCaptionSettings(t.asEnv, { monthlyBudgetUsd: 0 }, 'usr_admin1');
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(1))).woken, 1);
		assert.deepEqual(await t.check(kid(), later(1)), { state: 'off', why: 'switched_off' });
		assert.deepEqual(t.jobs().map((j) => j.status), ['waiting_budget']);
	});

	it('captions for new uploads off says nothing about this: it makes no captions', async () => {
		const t = await setup();
		await writeCaptionSettings(t.asEnv, { transcription: { autoTranscribe: false } }, 'usr_admin1');
		assert.equal((await t.check()).state, 'waiting');
	});
});

describe('the video changes while it waits', () => {
	it('its media was replaced: the old job stops and the new media is listened to', async () => {
		const t = await setup();
		const old = jobId(await t.check());
		const edited = kid({ studioMedia: { active: EDIT } });
		await t.store(edited, 2);
		const next = jobId(await t.check(edited, later(1)));
		assert.notEqual(next, old);
		assert.deepEqual(t.jobs().map((j) => [j.id === next, j.status, j.kids_media]), [[false, 'cancelled', ''], [true, 'extracting', EDIT]]);
	});

	it('going back to an earlier edit pays for nothing again: its transcript, or its failure, still stands', async () => {
		const [original, edited] = [kid(), kid({ studioMedia: { active: EDIT } })];
		const t = await setup();
		const first = jobId(await t.check(original));
		await finishJob(t.asEnv, first, { outcome: 'failed', error: 'audio_unavailable' }, undefined, later(1));
		await t.store(edited, 2);
		const second = jobId(await t.check(edited, later(2)));
		await onAudioReport(t.asEnv, second, { ok: false, error: 'no_audio', retryable: false, source: EDIT }, 'Counting', undefined, later(3));
		await t.store(original, 3);
		assert.deepEqual(await t.check(original, later(4)), { state: 'failed', jobId: first }, 'not the other media’s job');
		assert.equal(t.jobs().length, 2);
		// Each media has its file, under the video's own prefix like everything that is deleted with it
		assert.deepEqual([kidsTranscriptKey('k1', ''), kidsTranscriptKey('k1', EDIT)], ['k1/kids-check/original.json', `k1/kids-check/${EDIT}.json`]);
		assert.deepEqual(Object.keys(t.env.subtitles.objects), [kidsTranscriptKey('k1', EDIT)]);
		assert.ok((await deleteVideoSideRecords(t.env as never, 'k1')).includes(`subtitles/${kidsTranscriptKey('k1', EDIT)}`));
		assert.deepEqual(Object.keys(t.env.subtitles.objects), []);
	});

	it('moved, hidden, deleted or decided: the job stops; when the video comes back it is asked for again', async () => {
		for (const end of ['moved', 'hidden', 'deleted', 'decided'] as const) {
			const t = await setup();
			const id = jobId(await t.check());
			if (end === 'moved') await t.store(kid({ category: 'fiqh' }), 2);
			if (end === 'hidden') await t.store(kid({ isPublic: false }), 2);
			if (end === 'deleted') await syncSearchDocument(t.search, 'video', 'k1', null, { version: 2 });
			if (end === 'decided') await decideKidsCheck(t.search, { videoId: 'k1', suitable: true, contentKey: (await t.row()).content_key, userId: 'usr_admin1', now: later(1).getTime() });
			assert.equal((await sweepKidsTranscripts(t.asEnv, later(1))).stopped, 1, end);
			assert.deepEqual(t.jobs().map((j) => j.status), ['cancelled'], end);
			assert.deepEqual(flagged(), [], end);
			if (end !== 'moved') continue;
			await t.store(kid(), 3);
			const again = await t.check(kid(), later(5));
			assert.equal(again.state, 'waiting');
			assert.notEqual(jobId(again), id);
		}
	});
});

describe('many at once', () => {
	it('a few are transcribed at a time, the rest wait in line and start by themselves, oldest first', async () => {
		const many = Array.from({ length: KIDS_TRANSCRIPTS_AT_ONCE + 3 }, (_, i) => kid({ id: `k${String(i).padStart(2, '0')}` }));
		const t = await setup(...many);
		const states: string[] = [];
		for (const [i, v] of many.entries()) states.push((await t.check(v, new Date(NOW.getTime() + i))).state);
		assert.deepEqual(states, [...Array(KIDS_TRANSCRIPTS_AT_ONCE).fill('waiting'), 'in_line', 'in_line', 'in_line']);
		assert.equal(t.jobs().length, KIDS_TRANSCRIPTS_AT_ONCE);
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(1))).woken, 0, 'full: nobody is woken for nothing');
		// The caption budget is spent: the line stays as it is, for as long as it takes
		t.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(24 * 60))).woken, 0);
		for (const job of t.jobs().slice(0, 2)) await finishJob(t.asEnv, job.id, { outcome: 'ready', minutesUsed: 10 }, undefined, later(24 * 60 + 1));
		// Two whose transcript is there, and two from the line in their place
		assert.equal((await sweepKidsTranscripts(t.asEnv, later(24 * 60 + 2))).woken, 4);
		const due = t.db.db.prepare("SELECT video_id FROM kids_checks WHERE wait_reason = 'queued' ORDER BY video_id").all().map((r: any) => r.video_id);
		assert.deepEqual(due.slice(-2), ['k08', 'k09']);
	});

	it('asked for at the same moment, never more than that start', async () => {
		const many = Array.from({ length: 40 }, (_, i) => kid({ id: `k${String(i).padStart(2, '0')}` }));
		const t = await setup(...many);
		const states = (await Promise.all(many.map((v) => kidsTranscript(t.asEnv, v, undefined, NOW)))).map((a) => a.state);
		assert.equal(t.jobs().length, KIDS_TRANSCRIPTS_AT_ONCE);
		assert.deepEqual([states.filter((s) => s === 'waiting').length, states.filter((s) => s === 'in_line').length], [KIDS_TRANSCRIPTS_AT_ONCE, 40 - KIDS_TRANSCRIPTS_AT_ONCE]);
		// A creator is never held up by them
		assert.ok('job' in (await requestCaptionJob(t.asEnv, { video: many[39], userId: 'alice', language: 'en', replace: false }, NOW)));
	});

	it('one in line is sent only when a place is free, and again when that message got lost', async () => {
		const many = Array.from({ length: KIDS_TRANSCRIPTS_AT_ONCE + 1 }, (_, i) => kid({ id: `k${String(i).padStart(2, '0')}` }));
		const t = await setup(...many);
		for (const [i, v] of many.entries()) await t.check(v, new Date(NOW.getTime() + i));
		const last = many.at(-1)!.id;
		const realNow = Date.now;
		const cron = async (at: Date) => {
			Date.now = () => at.getTime();
			const before = t.env.MODERATION_QUEUE.sent.length;
			try {
				await sweepKidsTranscripts(t.asEnv, at);
				await sendDueKidsChecks(t.search, t.env.MODERATION_QUEUE, { limit: 100, now: at.getTime() });
			} finally { Date.now = realNow; }
			return t.env.MODERATION_QUEUE.sent.slice(before).map((m) => m.payload.videoId as string).filter((v) => v === last);
		};
		t.db.db.prepare("UPDATE caption_jobs SET status = 'transcribing', updated_at = ?").run(later(20 * 60).toISOString());
		for (const hours of [1, 7, 13, 19]) assert.deepEqual(await cron(later(hours * 60)), [], `nothing to look at after ${hours} hours`);
		await finishJob(t.asEnv, t.jobs()[0].id, { outcome: 'ready', minutesUsed: 1 }, undefined, later(20 * 60));
		assert.deepEqual(await cron(later(20 * 60 + 1)), [last], 'a place is free');
		assert.deepEqual(await cron(later(20 * 60 + 2)), []);
		assert.deepEqual(await cron(later(22 * 60)), [last], 'nobody took the message: it is sent again');
	});

	it('reads only by index, and finds the waiting ones by the index made for it', async () => {
		const t = await setup();
		await t.check();
		t.db.db.prepare("UPDATE caption_jobs SET status = 'waiting_budget'").run();
		t.db.trace = [];
		await sweepKidsTranscripts(t.asEnv, later(1));
		assert.ok(t.db.trace.length >= 3);
		for (const query of t.db.trace) for (const step of t.db.plan(query)) assert.doesNotMatch(step, /^SCAN (kids_checks|k|caption_jobs|j)(?! USING (COVERING )?INDEX idx_(kids_checks|caption_jobs_kids))/, `${step} in ${query}`);
		const updates = t.db.trace.filter((q) => /^\s*UPDATE kids_checks/.test(q.sql) && /transcript_job/.test(q.sql));
		assert.equal(updates.length, 2, 'whose job ended, and who is next in line');
		for (const query of updates) assert.ok(t.db.plan(query).some((step) => /^SEARCH kids_checks USING (COVERING )?INDEX idx_kids_checks_transcript \(transcript_job[=>]/.test(step)), `${t.db.plan(query)} in ${query.sql}`);
	});
});

describe('POST /internal/kids-check/:id/transcript', () => {
	it('answers for a stored video and 404 for one that is gone', async () => {
		const t = await setup();
		const app = createKidsCheckInternalRouter();
		const res = await app.request('/k1/transcript', { method: 'POST' }, t.env as never);
		assert.equal(res.status, 200);
		assert.equal(((await res.json()) as any).result.state, 'waiting');
		assert.equal((await app.request('/gone/transcript', { method: 'POST' }, t.env as never)).status, 404);
	});
});
