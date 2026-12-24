/**
 * Caption jobs whose queue message or worker was lost (issue #2737; lib/captions/lost.ts): silent for longer than its
 * state allows, a job is sent again once as a new run and then ended, its minutes back exactly once, on the Errors page
 * with a Retry that works, and a new request goes through. A living job is left alone, and nothing an older run says
 * changes anything.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CAPTION_JOB_ERRORS, CAPTION_JOB_LOST_IN_LINE_MS, CAPTION_JOB_LOST_MS, CAPTION_JOB_LOST_WAITING_MS, JOB_SOURCES, KIDS_CHECK_REQUESTER, MessageType, captionDraftKey, captionPublishedSourceKey, captionWorkPrefix, captionWorkTranscriptKey, type VideoObject } from '@al-ummah/shared-types';
import { createCaptionJobsInternalRouter } from '../src/endpoints/captions/captionJobsInternal';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { cancelJob, finishJob, listJobs, onProgress, requestCaptionJob, requestTranslationJob, retryJob, type CaptionJobsEnv } from '../src/lib/captions/jobs';
import { LOST_JOBS_PER_RUN, sweepLostCaptionJobs } from '../src/lib/captions/lost';
import { captionSubject, readUsage } from '../src/lib/captions/minutes';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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
	return { sent, fail: false, during: null as null | (() => Promise<unknown>), async send(m: any, options?: { delaySeconds?: number }) { if (this.fail) throw new Error('queue down'); await this.during?.(); sent.push({ ...m, delaySeconds: options?.delaySeconds }); } };
};

let reports: any[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
	reports = [];
	globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => { reports.push(JSON.parse(String(init?.body ?? '{}'))); return new Response('{}'); }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });
const flagged = () => reports.flatMap((r) => r.events ?? []).filter((e: any) => e.action).map((e: any) => ({ message: e.message, ...e.action }));

const video = (over: Record<string, unknown> = {}) => ({ id: 'v1', userId: 'alice', channelId: 'c1', title: 'A talk', duration: 600, uploadStatus: 'ready', ...over }) as unknown as VideoObject;

async function setup() {
	const db = new SqliteD1();
	const d1 = db as unknown as D1Database;
	await saveTier(d1, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, captionMinutesMonth: 100 }, 'admin-1', { create: true });
	await assignTier(d1, 'alice', 'captions', 'admin-1');
	const env = {
		SEARCH_DB: d1, MEDIA_PRIVATE: bucket(), subtitles: bucket(), global_settings: bucket(), videos: bucket({ v1: JSON.stringify(video()) }), queue: queue(), TRANSCODE_QUEUE: queue(),
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k',
	};
	const asEnv = env as unknown as CaptionJobsEnv;
	const row = (id: string) => db.db.prepare('SELECT * FROM caption_jobs WHERE id = ?').get(id) as any;
	return {
		db, d1, env, asEnv, row,
		remaining: async (now = NOW) => (await readUsage(d1, await captionSubject(d1, { userId: 'alice' }), now)).remaining,
		ledger: (id: string) => (db.db.prepare('SELECT kind, minutes FROM caption_minute_ledger WHERE hold_id = ? ORDER BY kind DESC').all(id) as any[]).map((l) => `${l.kind} ${l.minutes}`),
		sweep: (now: Date) => sweepLostCaptionJobs(asEnv, undefined, now),
		/** A worker's report over HTTP, as it comes in. */
		report: async (id: string, step: string, body: Record<string, unknown>) => {
			const res = await createCaptionJobsInternalRouter().request(`/jobs/${id}/${step}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env as never);
			return { status: res.status, error: ((await res.json()) as { error?: string }).error };
		},
		all: () => [...env.queue.sent, ...env.TRANSCODE_QUEUE.sent],
	};
}
type T = Awaited<ReturnType<typeof setup>>;

const ask = async (t: T, over: Partial<Parameters<typeof requestCaptionJob>[1]> = {}, now = NOW) => {
	const out = await requestCaptionJob(t.asEnv, { video: video(), userId: 'alice', language: 'ar', replace: false, ...over }, now);
	assert.ok('job' in out);
	return out;
};
const askTranslation = async (t: T, over: Partial<Parameters<typeof requestTranslationJob>[1]> = {}, now = NOW) => {
	t.env.subtitles.objects[captionDraftKey('v1', 'ar')] = JSON.stringify({ v: 1, videoId: 'v1', language: 'ar', version: 3, kind: 'source', cues: [{ id: 'a', startMs: 0, endMs: 1000, segments: [{ type: 'speech', text: 'كلام' }] }] });
	const out = await requestTranslationJob(t.asEnv, { video: video(), userId: 'alice', sourceLanguage: 'ar', language: 'en', replace: false, ...over }, now);
	assert.ok('job' in out);
	return out;
};
/** The job as it stood when its worker was lost; its audio was taken unless it is still being extracted. */
function stand(t: T, id: string, status: string, over: { done?: number; total?: number } = {}) {
	const manifest = `${captionWorkPrefix(id)}manifest.json`;
	const audio = status !== 'extracting' && t.row(id).kind === 'transcribe';
	if (audio) t.env.MEDIA_PRIVATE.objects[manifest] = '{}';
	t.db.db.prepare('UPDATE caption_jobs SET status = ?, audio_manifest_key = ?, progress_done = ?, progress_total = ? WHERE id = ?').run(status, audio ? manifest : null, over.done ?? null, over.total ?? null, id);
}
const clear = (t: T) => { t.env.queue.sent.length = 0; t.env.TRANSCODE_QUEUE.sent.length = 0; };

const STATES = [
	['queued', CAPTION_JOB_LOST_MS, CAPTION_JOB_LOST_MS],
	['waiting_budget', CAPTION_JOB_LOST_WAITING_MS, CAPTION_JOB_LOST_MS],
	['extracting', CAPTION_JOB_LOST_MS, CAPTION_JOB_LOST_IN_LINE_MS],
	['transcribing', CAPTION_JOB_LOST_MS, CAPTION_JOB_LOST_MS],
	['translating', CAPTION_JOB_LOST_MS, CAPTION_JOB_LOST_MS],
	['postprocessing', CAPTION_JOB_LOST_MS, CAPTION_JOB_LOST_MS],
] as const;

describe('a job that went silent', () => {
	for (const [status, first, second] of STATES) {
		it(`${status}: left alone until then, sent again once, then ended with its minutes back`, async () => {
			const t = await setup();
			const translate = status === 'translating';
			const { job } = translate ? await askTranslation(t) : await ask(t);
			stand(t, job.id, status, { done: 2, total: 5 });
			if (status === 'extracting') t.db.db.prepare('UPDATE caption_jobs SET progress_done = NULL').run();
			clear(t);
			assert.equal(await t.remaining(), 90);

			assert.deepEqual(await t.sweep(at(first - MINUTE)), { resent: 0, ended: 0 }, 'slow is not lost');
			assert.deepEqual([t.row(job.id).status, t.all().length], [status, 0]);

			const resentAt = first + MINUTE;
			assert.deepEqual(await t.sweep(at(resentAt)), { resent: 1, ended: 0 });
			const [message, ...more] = t.all();
			assert.equal(more.length, 0);
			assert.equal((message.payload ?? message).run, 2);
			assert.equal(message.type ?? message.kind, translate ? MessageType.CaptionTranslate : status === 'extracting' ? 'caption_audio' : MessageType.CaptionJob);
			// What was transcribed is kept: the processor goes on from there
			if (message.type === MessageType.CaptionJob) assert.deepEqual([message.payload.resume, message.payload.audioManifestKey], [true, `captions-work/${job.id}/manifest.json`]);
			const again = t.row(job.id);
			assert.deepEqual([again.status, again.attempts, again.error, again.finished_at], [status === 'extracting' ? 'extracting' : 'queued', 2, null, null]);
			assert.equal(await t.remaining(), 90, 'still the one hold');
			assert.equal(flagged().length, 0, 'nobody is asked yet');

			assert.deepEqual(await t.sweep(at(resentAt + second - MINUTE)), { resent: 0, ended: 0 });
			assert.deepEqual(await t.sweep(at(resentAt + second + MINUTE)), { resent: 0, ended: 1 });
			assert.deepEqual([t.row(job.id).status, t.row(job.id).minutes_charged], ['failed', 0]);
			assert.equal(await t.remaining(), 100);
			assert.deepEqual(t.ledger(job.id), ['start 10', 'refund -10']);
			assert.equal(t.all().length, 1, 'never a second time by itself');
			assert.deepEqual(await t.sweep(at(resentAt + 2 * second)), { resent: 0, ended: 0 });
			assert.deepEqual(t.ledger(job.id), ['start 10', 'refund -10'], 'and the minutes once');

			// An admin sees why, and can retry; the creator sees one of the usual texts, and can ask again
			const [item, ...others] = flagged();
			assert.equal(others.length, 0);
			assert.equal(item.key, `caption-job:${job.id}`);
			assert.match(item.message, /stopped answering/);
			assert.deepEqual(item.retry, { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: job.id } });
			const shown = (await listJobs(t.asEnv, 'v1'))[0];
			assert.equal(shown.error, translate ? 'translation_failed' : 'transcription_failed');
			assert.ok((CAPTION_JOB_ERRORS as readonly string[]).includes(shown.error!));
			const fresh = translate ? await askTranslation(t, {}, at(resentAt + 2 * second)) : await ask(t, {}, at(resentAt + 2 * second));
			assert.equal(fresh.existing, false);
			assert.notEqual(fresh.job.id, job.id);
		});
	}

	it('is the same rule whoever started it', async () => {
		const free = { waive: true };
		const origins: Array<[string, (t: T) => Promise<{ job: { id: string } }>, number]> = [
			['creator', (t) => ask(t), 90],
			['automatic', (t) => ask(t, { userId: 'system:auto-captions', ...free }), 100],
			['bulk', (t) => ask(t, { bulkRun: true }), 90],
			['import', (t) => askTranslation(t, { origin: 'import', ...free }), 100],
			['translation', (t) => askTranslation(t), 90],
			['kids_check', (t) => ask(t, { userId: KIDS_CHECK_REQUESTER, origin: 'kids_check', detect: true, ...free }), 100],
		];
		for (const [origin, start, held] of origins) {
			reports = [];
			const t = await setup();
			const { job } = await start(t);
			assert.equal(await t.remaining(), held, origin);
			assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE)), { resent: 1, ended: 0 }, origin);
			assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + CAPTION_JOB_LOST_IN_LINE_MS + 2 * MINUTE)), { resent: 0, ended: 1 }, origin);
			assert.equal(await t.remaining(), 100, origin);
			assert.deepEqual(flagged().map((a) => a.key), [`caption-job:${job.id}`], origin);
		}
	});

	it('that keeps reporting is never touched, however long it takes', async () => {
		const t = await setup();
		const { job } = await ask(t);
		stand(t, job.id, 'waiting_budget');
		clear(t);
		for (let h = 12; h <= 24 * 30; h += 12) {
			assert.ok(await onProgress(t.asEnv, job.id, { status: 'waiting_budget', done: 0, total: 5, run: 1 }, at(h * HOUR)));
			assert.deepEqual(await t.sweep(at(h * HOUR + 11 * HOUR)), { resent: 0, ended: 0 });
		}
		assert.deepEqual([t.row(job.id).status, t.row(job.id).attempts, t.all().length], ['waiting_budget', 1, 0]);
	});

	it('the media worker’s sign of life counts; only while the job’s audio is being taken', async () => {
		const t = await setup();
		const { job } = await ask(t);
		assert.ok(await onProgress(t.asEnv, job.id, { status: 'extracting', run: 1 }, at(20 * HOUR)));
		assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE)), { resent: 0, ended: 0 });
		assert.deepEqual(await t.report(job.id, 'progress', { status: 'extracting', run: 2 }), { status: 409, error: 'job_superseded' });
		stand(t, job.id, 'transcribing');
		assert.deepEqual(await t.report(job.id, 'progress', { status: 'extracting', run: 1 }), { status: 409, error: 'job_not_active' });
		assert.equal(t.row(job.id).status, 'transcribing');
	});

	it('that never got as far as its audio uses the review’s when it is there', async () => {
		const t = await setup();
		t.env.videos.objects.v1 = JSON.stringify(video({ review: { manifestKey: 'review/v1/3/manifest.json' } }));
		const { job } = await ask(t);
		t.db.db.prepare("UPDATE caption_jobs SET status = 'queued', audio_manifest_key = NULL").run();
		t.env.MEDIA_PRIVATE.objects['review/v1/3/manifest.json'] = '{}';
		clear(t);
		await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE));
		assert.equal(t.env.queue.sent[0].payload.audioManifestKey, 'review/v1/3/manifest.json');
		assert.equal(t.row(job.id).audio_manifest_key, 'review/v1/3/manifest.json');
	});

	it('whose audio is gone is not transcribed, and paid for, from the start again: it ends', async () => {
		const t = await setup();
		const { job } = await ask(t);
		stand(t, job.id, 'transcribing', { done: 2, total: 5 });
		t.env.MEDIA_PRIVATE.objects = {};
		clear(t);
		t.env.MEDIA_PRIVATE.head = async () => null;
		assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE)), { resent: 0, ended: 1 });
		assert.equal(t.all().length, 0);
		assert.equal(await t.remaining(), 100);
		assert.equal(flagged().length, 1);
	});

	it('a translation of a published track keeps its copy; without one, and the track gone, it ends', async () => {
		for (const copy of [true, false]) {
			reports = [];
			const t = await setup();
			const { job } = await askTranslation(t);
			t.db.db.prepare("UPDATE caption_jobs SET source_kind = 'published'").run();
			if (copy) t.env.MEDIA_PRIVATE.objects[captionPublishedSourceKey(job.id)] = 'WEBVTT copy';
			clear(t);
			assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE)), copy ? { resent: 1, ended: 0 } : { resent: 0, ended: 1 });
			if (copy) assert.equal(t.env.MEDIA_PRIVATE.objects[captionPublishedSourceKey(job.id)], 'WEBVTT copy');
			else assert.deepEqual([await t.remaining(), flagged().length], [100, 1]);
		}
	});

	it('of a deleted video just ends: there is nobody to retry it for', async () => {
		for (const stored of [undefined, video({ isDeleted: true })]) {
			const t = await setup();
			const { job } = await ask(t);
			clear(t);
			if (stored) t.env.videos.objects.v1 = JSON.stringify(stored);
			else delete t.env.videos.objects.v1;
			assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE)), { resent: 0, ended: 1 });
			assert.deepEqual([t.row(job.id).status, t.row(job.id).error, t.all().length, flagged().length], ['failed', 'video_gone', 0, 0]);
			assert.equal(await t.remaining(), 100);
		}
	});

	it('its history has the lost run with its reason, then the new one', async () => {
		const t = await setup();
		const { job } = await ask(t);
		stand(t, job.id, 'transcribing', { done: 2, total: 5 });
		t.db.db.prepare('DELETE FROM job_outbox').run();
		await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE));
		await t.sweep(at(3 * CAPTION_JOB_LOST_MS));
		const history = (t.db.db.prepare("SELECT snap FROM job_outbox WHERE src = 'caption' AND id = ? ORDER BY rowid").all(job.id) as any[]).map((r) => JSON.parse(r.snap));
		assert.deepEqual(history.map((s) => [s.status, s.attempts, s.error]), [['failed', 1, 'stalled'], ['queued', 2, null], ['failed', 2, 'stalled']]);
		const shown = history.map((s) => JOB_SOURCES.caption.read!(s, job.id, 0)!);
		assert.deepEqual(shown.map((s) => [s.state, s.run, s.reason]), [['failed', '1', 'stalled'], ['queued', '2', null], ['failed', '2', 'stalled']]);
	});
});

describe('Retry of a job that was given up on', () => {
	it('runs it again free of charge, and a message of the runs before changes nothing', async () => {
		const t = await setup();
		const { job } = await ask(t);
		await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE));
		await t.sweep(at(6 * CAPTION_JOB_LOST_MS));
		clear(t);
		const retried = await retryJob(t.asEnv, job.id, video(), at(6 * CAPTION_JOB_LOST_MS + HOUR));
		assert.equal(retried.status, 'extracting');
		assert.equal(t.env.TRANSCODE_QUEUE.sent[0].run, 3);
		const manifestKey = `captions-work/${job.id}/manifest.json`;
		for (const run of [1, 2]) assert.equal((await t.report(job.id, 'audio', { ok: true, manifestKey, run })).status, 409);
		for (const run of [1, 2]) assert.deepEqual(await t.report(job.id, 'finish', { outcome: 'failed', error: 'audio_unavailable', run }), { status: 409, error: 'job_superseded' });
		assert.equal(t.row(job.id).status, 'extracting');
		assert.equal((await t.report(job.id, 'audio', { ok: true, manifestKey, run: 3 })).status, 200);
		assert.equal((await t.report(job.id, 'finish', { outcome: 'ready', minutesUsed: 10, run: 3 })).status, 200);
		assert.deepEqual([t.row(job.id).status, t.row(job.id).minutes_charged], ['ready', 0]);
		assert.equal(await t.remaining(), 100);
		// It may be sent again by itself once more
		assert.equal(t.row(job.id).lost_resends, 0);
	});
});

describe('late messages and reports', () => {
	const REPORTS: Array<[string, Record<string, unknown>]> = [
		['progress', { status: 'transcribing', done: 3, total: 5 }],
		['progress', { status: 'postprocessing', done: 5, total: 5 }],
		['progress', { status: 'transcribing', done: 0, total: 5, language: 'en' }],
		['progress', { status: 'extracting' }],
		['finish', { outcome: 'ready', minutesUsed: 10 }],
		['finish', { outcome: 'failed', error: 'transcription_failed' }],
	];

	it('of a job that was ended are refused and change nothing, from an older worker too', async () => {
		const t = await setup();
		const { job } = await ask(t);
		await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE));
		await t.sweep(at(6 * CAPTION_JOB_LOST_MS));
		const ended = t.row(job.id);
		clear(t);
		reports = [];
		const manifestKey = `captions-work/${job.id}/manifest.json`;
		for (const run of [undefined, 1, 2]) {
			for (const [step, body] of [...REPORTS, ['audio', { ok: true, manifestKey }] as const, ['audio', { ok: false, error: 'x' }] as const]) {
				assert.equal((await t.report(job.id, step, { ...body, ...(run ? { run } : {}) })).status, 409, `${step} ${JSON.stringify(body)} ${run}`);
			}
		}
		assert.deepEqual(t.row(job.id), ended);
		assert.deepEqual(t.ledger(job.id), ['start 10', 'refund -10']);
		assert.deepEqual([t.all().length, flagged().length, Object.keys(t.env.subtitles.objects).length], [0, 0, 0]);
	});

	it('of the run before the job was sent again are refused; its files and the new run stay', async () => {
		const t = await setup();
		const { job } = await ask(t);
		stand(t, job.id, 'transcribing', { done: 2, total: 5 });
		t.env.MEDIA_PRIVATE.objects[captionWorkTranscriptKey(job.id)] = '{}';
		await t.sweep(at(CAPTION_JOB_LOST_MS + MINUTE));
		const now = t.row(job.id);
		for (const [step, body] of REPORTS) assert.deepEqual(await t.report(job.id, step, { ...body, run: 1 }), { status: 409, error: 'job_superseded' }, `${step} ${JSON.stringify(body)}`);
		assert.deepEqual(t.row(job.id), now);
		assert.ok(captionWorkTranscriptKey(job.id) in t.env.MEDIA_PRIVATE.objects);
		assert.equal((await t.report(job.id, 'progress', { status: 'transcribing', done: 2, total: 5, run: 2 })).status, 200);
	});

	it('audio that comes after the job ended does not bring it back, whenever the end falls', async () => {
		const t = await setup();
		const { job } = await ask(t);
		clear(t);
		const manifestKey = `captions-work/${job.id}/manifest.json`;
		// The end falls while the report is being handled
		const get = t.env.global_settings.get.bind(t.env.global_settings);
		t.env.global_settings.get = async (key: string) => { await cancelJob(t.asEnv, 'v1', job.id, NOW); return get(key); };
		assert.equal((await t.report(job.id, 'audio', { ok: true, manifestKey, run: 1 })).status, 409);
		assert.deepEqual([t.row(job.id).status, t.env.queue.sent.length], ['cancelled', 0]);
	});

	it('audio whose job cannot be sent on is reported again', async () => {
		const t = await setup();
		const { job } = await ask(t);
		const manifestKey = `captions-work/${job.id}/manifest.json`;
		t.env.queue.fail = true;
		assert.equal((await t.report(job.id, 'audio', { ok: true, manifestKey, run: 1 })).status, 500);
		assert.equal(t.row(job.id).status, 'extracting');
		t.env.queue.fail = false;
		assert.equal((await t.report(job.id, 'audio', { ok: true, manifestKey, run: 1 })).status, 200);
		assert.deepEqual([t.row(job.id).status, t.env.queue.sent.length], ['queued', 1]);
	});
});

describe('at the same moment', () => {
	const lostAgain = async (t: T) => {
		const { job } = await ask(t);
		stand(t, job.id, 'transcribing', { done: 2, total: 5 });
		t.db.db.prepare('UPDATE caption_jobs SET lost_resends = 1').run();
		clear(t);
		return job.id;
	};
	const LATE = at(CAPTION_JOB_LOST_MS + MINUTE);

	it('two sweeps send it again once', async () => {
		const t = await setup();
		const { job } = await ask(t);
		clear(t);
		const outs = await Promise.all([t.sweep(LATE), t.sweep(LATE)]);
		assert.equal(outs[0].resent + outs[1].resent, 1);
		assert.deepEqual([t.all().length, t.row(job.id).attempts], [1, 2]);
	});

	it('two sweeps end it once: one refund, one item', async () => {
		const t = await setup();
		const id = await lostAgain(t);
		const outs = await Promise.all([t.sweep(LATE), t.sweep(LATE)]);
		assert.equal(outs[0].ended + outs[1].ended, 1);
		assert.deepEqual(t.ledger(id), ['start 10', 'refund -10']);
		assert.equal(flagged().length, 1);
	});

	it('it finishes, is cancelled or is given up on: exactly one of them, with that one’s minutes', async () => {
		const others: Array<[string, (t: T, id: string) => Promise<unknown>, string[]]> = [
			['ready', (t, id) => finishJob(t.asEnv, id, { outcome: 'ready', minutesUsed: 10 }, undefined, LATE, 1), ['start 10', 'settle 0']],
			['cancelled', (t, id) => cancelJob(t.asEnv, 'v1', id, LATE), ['start 10', 'cancel -6']],
		];
		for (const [name, act, ledger] of others) {
			for (const sweepFirst of [true, false]) {
				reports = [];
				const t = await setup();
				const id = await lostAgain(t);
				const both = sweepFirst ? [t.sweep(LATE), act(t, id)] : [act(t, id), t.sweep(LATE)];
				await Promise.allSettled(both);
				const { status, minutes_charged } = t.row(id);
				assert.ok(status === 'failed' || status === name, status);
				assert.deepEqual(t.ledger(id), status === 'failed' ? ['start 10', 'refund -10'] : ledger, `${name}, ${status}`);
				assert.equal(await t.remaining(), 100 - minutes_charged);
				assert.equal(flagged().length, status === 'failed' ? 1 : 0);
			}
		}
	});

	it('a balance that changes meanwhile delays the end, and loses nothing', async () => {
		const t = await setup();
		const id = await lostAgain(t);
		await Promise.all([t.sweep(LATE), ask(t, { language: 'en' }, LATE), ask(t, { language: 'fr' }, LATE)]);
		assert.equal(t.row(id).status, 'failed');
		assert.equal(await t.remaining(), 80);
	});

	it('it speaks up while it is being sent again: it goes on, and the new message is refused', async () => {
		const t = await setup();
		const { job } = await ask(t);
		stand(t, job.id, 'transcribing', { done: 2, total: 5 });
		clear(t);
		t.env.queue.during = () => onProgress(t.asEnv, job.id, { status: 'transcribing', done: 3, total: 5, run: 1 }, at(CAPTION_JOB_LOST_MS + 2 * MINUTE));
		assert.deepEqual(await t.sweep(LATE), { resent: 0, ended: 0 });
		assert.deepEqual([t.row(job.id).status, t.row(job.id).attempts, t.row(job.id).progress_done], ['transcribing', 1, 3]);
		assert.deepEqual(await t.report(job.id, 'progress', { status: 'transcribing', run: t.env.queue.sent[0].payload.run }), { status: 409, error: 'job_superseded' });
	});

	it('a report between reading it as lost and ending it keeps it, and its minutes', async () => {
		const t = await setup();
		const id = await lostAgain(t);
		// The end is planned (the first batch reads the balance) after the row was read
		const batch = t.db.batch.bind(t.db);
		let reported = 0;
		t.db.batch = async (statements) => {
			if (!reported++) assert.ok(await onProgress(t.asEnv, id, { status: 'transcribing', done: 3, total: 5 }, LATE));
			return batch(statements);
		};
		assert.deepEqual(await t.sweep(LATE), { resent: 0, ended: 0 });
		assert.ok(reported > 1);
		assert.equal(t.row(id).status, 'transcribing');
		assert.deepEqual(t.ledger(id), ['start 10']);
		assert.equal((t.db.db.prepare('SELECT state FROM caption_minute_holds WHERE hold_id = ?').get(id) as any).state, 'reserved');
		assert.equal(flagged().length, 0);
	});

	it('the queue is down: the job stays as it was, is reported, and is sent the next minute', async () => {
		const t = await setup();
		const { job } = await ask(t);
		const before = t.row(job.id);
		clear(t);
		t.env.TRANSCODE_QUEUE.fail = true;
		await assert.rejects(t.sweep(LATE), /queue down/);
		assert.deepEqual(t.row(job.id), before);
		t.env.TRANSCODE_QUEUE.fail = false;
		assert.deepEqual(await t.sweep(at(CAPTION_JOB_LOST_MS + 2 * MINUTE)), { resent: 1, ended: 0 });
		assert.equal(t.row(job.id).attempts, 2);
	});

	it('the Worker dies between taking the job and sending it: it ends at its next silence, never stays', async () => {
		const t = await setup();
		const { job } = await ask(t);
		t.db.db.prepare('UPDATE caption_jobs SET lost_resends = 1, updated_at = ?').run(LATE.toISOString());
		assert.deepEqual(await t.sweep(at(6 * CAPTION_JOB_LOST_MS)), { resent: 0, ended: 1 });
		assert.equal(t.row(job.id).status, 'failed');
	});
});

describe('the sweep', () => {
	it('looks after a page at a time, the longest silent first, and one bad job does not stop the rest', async () => {
		const t = await setup();
		const insert = t.db.db.prepare(
			`INSERT INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, replace_draft, provider, model, status, minutes_reserved, waived, attempts, created_at, updated_at)
			 VALUES (?, ?, ?, 'c1', 'alice', 'alice', 'transcribe', 'ar', 0, 'workers-ai', '@cf/openai/whisper-large-v3-turbo', 'extracting', 1, 1, 1, ?, ?)`,
		);
		for (let i = 0; i < LOST_JOBS_PER_RUN + 5; i++) {
			const then = at(i * 1000).toISOString();
			insert.run(`job-${String(i).padStart(4, '0')}`, `k${i}`, i === 3 ? 'broken' : 'v1', then, then);
		}
		const get = t.env.videos.get.bind(t.env.videos);
		t.env.videos.get = async (key: string) => { if (key === 'broken') throw new Error('storage'); return get(key); };
		const now = at(CAPTION_JOB_LOST_MS + HOUR);
		await assert.rejects(t.sweep(now), /storage/);
		assert.deepEqual(t.all().map((m) => m.jobId), Array.from({ length: LOST_JOBS_PER_RUN }, (_, i) => `job-${String(i).padStart(4, '0')}`).filter((id) => id !== 'job-0003'));
		await assert.rejects(t.sweep(now), /storage/);
		assert.equal(t.all().length, LOST_JOBS_PER_RUN + 4);
	});

	it('reads the index of jobs at work, and nothing else when all is well', async () => {
		const t = await setup();
		await ask(t);
		t.db.trace = [];
		await t.sweep(NOW);
		const [read, ...others] = t.db.trace;
		t.db.trace = null;
		assert.equal(others.length, 0);
		const plan = t.db.plan(read);
		assert.ok(plan.some((d) => /SEARCH caption_jobs USING INDEX idx_caption_jobs_lost \(status=\? AND updated_at<\?\)/.test(d)), plan.join('\n'));
		assert.ok(!plan.some((d) => /SCAN/.test(d)), plan.join('\n'));
	});
});
