/**
 * "Transcribe videos without captions" (shared-types bulk-transcribe.ts): what the preview counts, one
 * idempotent run that starts ordinary caption jobs within the channel owner's minutes, live states,
 * Retry of failed videos, who may run it and the feature switch.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BULK_TRANSCRIBE_PAGE, captionDraftKey, planBulkTranscribe, syncOwnership, type BulkTranscribeRequest, type BulkTranscribeResponse, type BulkTranscribeRun, type MessageType } from '@al-ummah/shared-types';
import { BulkTranscribe } from '../src/endpoints/video/bulkTranscribe';
import { cancelJob as cancelAdminJob, getJob } from '../src/lib/admin/jobs';
import { adoptDetectedLanguage, finishJob, onAudioReport, requestCaptionJob, retryJob, toJob } from '../src/lib/captions/jobs';
import { captionSubject, readUsage } from '../src/lib/captions/minutes';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { forgetFeatureSettings } from '../src/lib/features';
import adminRouter from '../src/routers/admin.router';
import { JobsQueue, MemoryBucket, buildApp, drainJobs } from './helpers';
import { runWrote } from './caption-fixtures';
import { SqliteD1 } from './search-sqlite-d1';

const OWNER = 'usr_' + 'a'.repeat(32);
const EDITOR = 'usr_' + 'b'.repeat(32);
const STRANGER = 'usr_' + 'c'.repeat(32);
const CHANNEL = 'channel-one';

class Queue {
	sent: any[] = [];
	fail = false;
	/** What happens elsewhere while a job is being sent */
	onSend?: () => unknown;
	async send(message: unknown) {
		if (this.fail) throw new Error('queue down');
		await this.onSend?.();
		this.sent.push(message);
	}
}

let reports: Array<{ events?: Array<{ action?: { key?: string; retry?: unknown } }>; resolved?: Array<{ key: string }> }> = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
	reports = [];
	forgetFeatureSettings();
	globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
		reports.push(JSON.parse(String(init?.body ?? '{}')));
		return new Response('{}');
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});
const flagged = () => reports.flatMap((r) => r.events ?? []).map((e) => e.action?.key).filter(Boolean);

async function harness(minutes = 100) {
	const db = new SqliteD1() as unknown as D1Database;
	await saveTier(db, 'captions', { name: 'Captions', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, captionMinutesMonth: minutes }, 'admin-1', { create: true });
	await assignTier(db, OWNER, 'captions', 'admin-1');
	const env = {
		videos: new MemoryBucket(), channels: new MemoryBucket(), subtitles: new MemoryBucket(), global_settings: new MemoryBucket(), MEDIA_PRIVATE: new MemoryBucket(),
		SEARCH_DB: db, queue: new Queue(), TRANSCODE_QUEUE: new Queue(), ADMIN_JOBS_QUEUE: new JobsQueue(),
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors', INTERNAL_API_KEY: 'k',
	} as any;
	await env.channels.put(CHANNEL, JSON.stringify({ id: CHANNEL, userId: OWNER, members: [{ userId: EDITOR, role: 'editor', addedAt: '2026-01-01T00:00:00.000Z', addedBy: OWNER }] }));
	let at = 0;
	const put = async (id: string, over: Record<string, unknown> = {}) => {
		const created = new Date(Date.UTC(2026, 0, 1) - at++ * 60_000).toISOString();
		await env.videos.put(id, JSON.stringify({ id, title: `Title ${id}`, channelId: CHANNEL, userId: OWNER, duration: 125, uploadStatus: 'ready', dateCreated: created, dateModified: created, ...over }));
		await syncOwnership(db as never, 'video', id, env.videos.read(id), Date.now());
	};
	const as = (userId: string, roles?: string[]) => {
		const app = buildApp((router) => router.post('/bulk', BulkTranscribe), { userId, roles });
		return (body: BulkTranscribeRequest) => app.request('/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env);
	};
	const call = async (body: BulkTranscribeRequest, userId = OWNER) => {
		const response = await as(userId)(body);
		assert.equal(response.status, 200, await response.clone().text());
		return ((await response.json()) as { result: BulkTranscribeResponse }).result;
	};
	const start = async (over: { operationId?: string; language?: string; userId?: string; videoIds?: string[] } = {}) =>
		call({ action: 'start', channelId: CHANNEL, operationId: over.operationId ?? crypto.randomUUID(), language: over.language ?? 'auto', ...(over.videoIds ? { videoIds: over.videoIds } : {}) }, over.userId);
	const status = async (jobId?: string) => (await call({ action: 'status', channelId: CHANNEL, ...(jobId ? { jobId } : {}) })).run!;
	const captionJobs = async () => (await db.prepare('SELECT * FROM caption_jobs ORDER BY video_id, created_at').all<Record<string, any>>()).results;
	const remaining = async () => (await readUsage(db, await captionSubject(db, { userId: OWNER }))).remaining;
	const stateOf = (run: BulkTranscribeRun, id: string) => run.items.find((item) => item.videoId === id)?.state;
	const admin = (path: string, init: RequestInit = {}) => adminRouter.request(path, { ...init, headers: { 'Content-Type': 'application/json', 'X-Admin-Actor': 'usr_admin', 'X-Internal-Key': 'k' } }, env);
	return { env, db, put, as, call, start, status, captionJobs, remaining, stateOf, admin };
}

describe('planBulkTranscribe', () => {
	it('fits the videos in order and lists the rest as skipped', () => {
		const items = [{ id: 'a', minutes: 4 }, { id: 'b', minutes: 9 }, { id: 'c', minutes: 2 }];
		const plan = planBulkTranscribe(items, { unlimited: false, remaining: 7 });
		assert.deepEqual([plan.fit.map((i) => i.id), plan.skipped.map((i) => i.id), plan.minutes, plan.totalMinutes], [['a', 'c'], ['b'], 6, 15]);
		assert.equal(planBulkTranscribe(items, { unlimited: true, remaining: null }).fit.length, 3);
		assert.equal(planBulkTranscribe(items, { unlimited: false, remaining: -3 }).fit.length, 0, 'an overdrawn balance fits nothing');
	});
});

describe('bulk transcribe', () => {
	it('previews only videos with no track, no draft in any language and no job at work, Shorts included', async () => {
		const h = await harness();
		await h.put('plain');
		await h.put('short', { duration: 40, encodedWidth: 1080, encodedHeight: 1920 });
		await h.put('track', { hasSubtitles: true });
		await h.put('draft');
		await h.env.subtitles.put(captionDraftKey('draft', 'fr'), '{}');
		await h.put('file');
		await h.env.subtitles.put('file/ar.vtt', 'WEBVTT');
		await h.put('claimed');
		await h.env.subtitles.put('claimed/claims/ar.json', JSON.stringify({ language: 'ar', status: 'queued', requestedAt: new Date().toISOString(), requestedBy: OWNER }));
		await h.put('processing', { uploadStatus: 'processing' });
		await h.put('deleted', { isDeleted: true });
		await h.put('busy');
		await requestCaptionJob(h.env, { video: h.env.videos.read('busy'), userId: OWNER, language: 'ar' });
		const { preview } = await h.call({ action: 'preview', channelId: CHANNEL });
		assert.deepEqual(preview!.items.map((i) => [i.videoId, i.minutes]), [['plain', 3], ['short', 1]]);
		assert.deepEqual([preview!.notReady, preview!.captioned, preview!.inProgress], [1, 4, 1]);
		assert.equal(preview!.nextCursor, null);
		assert.equal(preview!.usage.remaining, 97, 'the job at work already holds its minutes');
		assert.equal((await h.captionJobs()).length, 1, 'a preview starts nothing');
	});

	it('starts one run whose videos get ordinary caption jobs, skipping what does not fit and what got captions meanwhile', async () => {
		const h = await harness(7);
		for (const id of ['one', 'long', 'two', 'captioned']) await h.put(id, id === 'long' ? { duration: 20 * 60 } : {});
		await h.put('tracked', { hasSubtitles: true });
		await h.put('processing', { uploadStatus: 'processing' });
		await h.put('elsewhere', { channelId: 'another' });
		const operationId = crypto.randomUUID();
		const first = await h.start({ operationId });
		assert.deepEqual([first.existing, first.run!.checking, first.run!.active, first.run!.total], [false, true, true, 0]);
		assert.equal((await h.start({ operationId })).run!.id, first.run!.id, 'the same press twice');
		const second = await h.start({ userId: EDITOR });
		assert.deepEqual([second.existing, second.run!.id], [true, first.run!.id], 'one run per channel at a time');
		assert.equal(h.env.ADMIN_JOBS_QUEUE.sent.length, 1);
		h.env.TRANSCODE_QUEUE.onSend = () => h.env.subtitles.put(captionDraftKey('captioned', 'ar'), '{}');
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.status, run.checking, run.total], ['succeeded', false, 4]);
		assert.deepEqual(['one', 'long', 'two', 'captioned'].map((id) => h.stateOf(run, id)), ['running', 'no_minutes', 'running', 'has_captions']);
		assert.equal(run.items[0].videoId, 'long', 'problems first');
		assert.equal(run.active, true);
		const jobs = await h.captionJobs();
		assert.deepEqual(jobs.map((j) => [j.video_id, j.subject_id, j.requested_by, j.minutes_reserved, j.detect_language, j.waived]), [['one', OWNER, OWNER, 3, 1, 0], ['two', OWNER, OWNER, 3, 1, 0]]);
		assert.equal(await h.remaining(), 1);
		assert.deepEqual(flagged(), []);
	});

	it('a run’s jobs are bulk ones of the channel’s owner; one chosen video is a single job', async () => {
		const h = await harness();
		for (const id of ['one', 'two', 'three']) await h.put(id);
		const level = async (id: string) => {
			const row = (await h.captionJobs()).find((j) => j.video_id === id)!;
			return [toJob(row as never).origin, row.origin, row.bulk_run, row.subject_id, row.requested_by];
		};
		await h.start({ videoIds: ['one'], userId: EDITOR });
		await drainJobs(h.env);
		assert.deepEqual(await level('one'), ['person', 'person', 0, OWNER, EDITOR]);
		await h.start({ videoIds: ['two', 'three'], userId: EDITOR });
		await drainJobs(h.env);
		for (const id of ['two', 'three']) assert.deepEqual(await level(id), ['bulk', 'person', 1, OWNER, EDITOR]);
		// The whole channel is a bulk run, even when one video is all that is left
		await h.put('four');
		await h.start();
		await drainJobs(h.env);
		assert.deepEqual(await level('four'), ['bulk', 'person', 1, OWNER, OWNER]);
		// The message says so too, for a processor that cannot read the row; a Retry keeps the level
		const four = (await h.captionJobs()).find((j) => j.video_id === 'four')!;
		await onAudioReport(h.env, four.id, { ok: true, manifestKey: `captions-work/${four.id}/manifest.json` }, 'A talk', undefined);
		assert.equal(h.env.queue.sent.at(-1).payload.origin, 'bulk');
		await finishJob(h.env, four.id, { outcome: 'failed', error: 'failed' } as never, undefined);
		await retryJob(h.env, four.id, h.env.videos.read('four'));
		assert.equal((await level('four'))[0], 'bulk');
	});

	for (const how of ['the Unlimited tier', 'the super admin role'] as const) {
		it(`an owner with ${how} has no minutes to run out of, in the preview or the run`, async () => {
			const h = await harness(0);
			const roles = how === 'the super admin role' ? ['super_admin'] : undefined;
			if (!roles) await assignTier(h.db, OWNER, 'unlimited', 'admin-1');
			for (const id of ['one', 'long']) await h.put(id, id === 'long' ? { duration: 10 * 3600 } : {});
			const ask = async (body: BulkTranscribeRequest) => ((await (await h.as(OWNER, roles)(body)).json()) as { result: BulkTranscribeResponse }).result;
			const { preview } = await ask({ action: 'preview', channelId: CHANNEL });
			assert.deepEqual([preview!.usage.unlimited, preview!.usage.remaining], [true, null]);
			assert.deepEqual(planBulkTranscribe(preview!.items, preview!.usage).skipped, []);
			await ask({ action: 'start', channelId: CHANNEL, operationId: crypto.randomUUID(), language: 'auto' });
			await drainJobs(h.env);
			const { run } = await ask({ action: 'status', channelId: CHANNEL });
			assert.deepEqual([run!.counts.running, run!.counts.no_minutes], [2, 0]);
		});
	}

	it('detects each video’s language, and refunds one in a language captions are not offered in', async () => {
		const h = await harness();
		await h.put('en');
		await h.put('xx');
		await h.start();
		await drainJobs(h.env);
		const [en, xx] = await h.captionJobs();
		assert.equal((await h.status()).items[0].language, null, 'not known before the first chunk');
		for (const job of [en, xx]) await onAudioReport(h.env, job.id, { ok: true, manifestKey: `captions-work/${job.id}/manifest.json` }, 'A talk', undefined);
		assert.deepEqual(h.env.queue.sent.map((m: { type: MessageType; payload: { detectLanguage?: boolean } }) => m.payload.detectLanguage), [true, true]);
		assert.equal(await adoptDetectedLanguage(h.env, en.id, 'en'), true);
		assert.equal(await adoptDetectedLanguage(h.env, xx.id, 'zz'), false);
		await runWrote(h.env, en.id);
		await finishJob(h.env, en.id, { outcome: 'ready', minutesUsed: 3 }, undefined);
		const run = await h.status();
		assert.deepEqual(run.items.map((i) => [i.videoId, i.state, i.language, i.error]), [['xx', 'failed', null, 'language_unsupported'], ['en', 'ready', 'en', null]]);
		assert.equal(run.retryable, 0, 'it would only fail again');
		assert.equal(await h.remaining(), 97, 'the refused one cost nothing');
	});

	it('a chosen language is used as it is', async () => {
		const h = await harness();
		await h.put('one');
		await h.start({ language: 'ur' });
		await drainJobs(h.env);
		const [job] = await h.captionJobs();
		assert.deepEqual([job.language, job.detect_language], ['ur', 0]);
		assert.equal((await h.status()).items[0].language, 'ur');
	});

	it('retries failed transcriptions as a new run that keeps the others, once however often it is pressed', async () => {
		const h = await harness();
		await h.put('bad');
		await h.put('good');
		const first = (await h.start()).run!;
		await drainJobs(h.env);
		const [bad, good] = await h.captionJobs();
		await finishJob(h.env, bad.id, { outcome: 'failed', error: 'transcription_failed' }, undefined);
		await runWrote(h.env, good.id);
		await finishJob(h.env, good.id, { outcome: 'ready', minutesUsed: 3 }, undefined);
		assert.equal((await h.status()).retryable, 1);
		const retry = () => h.call({ action: 'retry', channelId: CHANNEL, jobId: first.id }, EDITOR);
		const again = (await retry()).run!;
		assert.notEqual(again.id, first.id);
		assert.equal((await retry()).run!.id, again.id);
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.id, run.total, h.stateOf(run, 'bad'), h.stateOf(run, 'good')], [again.id, 2, 'running', 'ready']);
		assert.equal((await h.captionJobs()).length, 3);
	});

	it('follows an admin’s free retry of one video’s job', async () => {
		const h = await harness();
		await h.put('one');
		await h.start();
		await drainJobs(h.env);
		const [job] = await h.captionJobs();
		await finishJob(h.env, job.id, { outcome: 'failed', error: 'failed' }, undefined);
		await retryJob(h.env, job.id, h.env.videos.read('one'));
		assert.equal((await h.status()).items[0].state, 'running');
	});

	it('tries videos that could not be started again, then fails, flags the admin with Retry and goes on from there', async () => {
		const h = await harness();
		await h.put('one');
		h.env.TRANSCODE_QUEUE.fail = true;
		const started = (await h.start()).run!;
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.status, run.counts.failed, run.retryable], ['failed', 1, 1]);
		assert.equal((await h.captionJobs()).length, 0, 'runs that never started leave nothing');
		assert.equal(await h.remaining(), 100, 'nothing charged');
		assert.deepEqual(flagged(), [`admin-job:${started.id}`]);
		h.env.TRANSCODE_QUEUE.fail = false;
		const again = (await h.call({ action: 'retry', channelId: CHANNEL, jobId: started.id })).run!;
		assert(reports.some((r) => r.resolved?.some((item) => item.key === `admin-job:${started.id}`)));
		await drainJobs(h.env);
		assert.equal((await h.status(again.id)).items[0].state, 'running');
	});

	it('goes through every page of the channel, however many videos it has', async () => {
		const h = await harness(1000);
		// Three pages, most of them captioned; two videos share a creation time across a page's edge
		const ids = Array.from({ length: BULK_TRANSCRIBE_PAGE * 2 + 13 }, (_, i) => `v${String(i).padStart(3, '0')}`);
		const same = { dateCreated: '2025-06-01T00:00:00.000Z', dateModified: '2025-06-01T00:00:00.000Z' };
		for (const [i, id] of ids.entries()) await h.put(id, { ...(i % 5 ? { hasSubtitles: true } : {}), ...(i >= BULK_TRANSCRIBE_PAGE - 2 ? same : {}) });
		const missing = ids.filter((_, i) => i % 5 === 0);
		const seen: string[] = [];
		let checked = 0;
		let pages = 0;
		for (let cursor: string | undefined, more = true; more; pages++) {
			const { preview } = await h.call({ action: 'preview', channelId: CHANNEL, ...(cursor ? { cursor } : {}) });
			seen.push(...preview!.items.map((item) => item.videoId));
			checked += preview!.checked;
			cursor = preview!.nextCursor ?? undefined;
			more = !!cursor;
		}
		assert.deepEqual([pages, checked, seen], [3, ids.length, missing]);

		await h.start();
		await drainJobs(h.env, 1);
		const early = await h.status();
		assert.deepEqual([early.checking, early.total, early.counts.waiting], [true, 10, 10], 'the first page');
		// Uploaded meanwhile: the place in the channel holds
		await h.env.videos.put('newest', '{}');
		await h.put(ids[0], { hasSubtitles: true });
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.status, run.total, run.counts.running, run.counts.has_captions, run.items.length, run.nextOffset], ['succeeded', missing.length, missing.length - 1, 1, 20, 20]);
		const rest = (await h.call({ action: 'status', channelId: CHANNEL, offset: 20 })).run!;
		assert.deepEqual([rest.items.length, rest.nextOffset], [missing.length - 20, null]);
		assert.deepEqual([...run.items, ...rest.items].map((item) => item.videoId).sort(), missing);
	});

	it('Retry goes on with the channel when the run ended before it was through', async () => {
		const h = await harness(1000);
		const total = BULK_TRANSCRIBE_PAGE + 5;
		for (let i = 0; i < total; i++) await h.put(`v${i}`);
		const started = (await h.start()).run!;
		await drainJobs(h.env, 1);
		await cancelAdminJob(h.env, started.id);
		await drainJobs(h.env);
		const stopped = await h.status();
		assert.deepEqual([stopped.checking, stopped.active, stopped.retryable], [true, false, BULK_TRANSCRIBE_PAGE]);
		const again = (await h.call({ action: 'retry', channelId: CHANNEL, jobId: started.id })).run!;
		assert.deepEqual([again.checking, again.active, again.total], [true, true, BULK_TRANSCRIBE_PAGE]);
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.checking, run.total, run.counts.running], [false, total, total]);
	});

	it('a selection: the preview and the run take the chosen videos, captioned ones too, over more than one page, and Retry keeps to them', async () => {
		const h = await harness(1000);
		const ids = Array.from({ length: BULK_TRANSCRIBE_PAGE + 10 }, (_, i) => `v${i}`);
		for (const id of ids) await h.put(id, id === 'v1' ? { hasSubtitles: true } : {});
		await h.put('elsewhere', { channelId: 'another' });
		await h.put('other');
		const videoIds = [...ids, 'elsewhere'];
		const first = (await h.call({ action: 'preview', channelId: CHANNEL, videoIds })).preview!;
		const second = (await h.call({ action: 'preview', channelId: CHANNEL, videoIds, cursor: first.nextCursor! })).preview!;
		assert.deepEqual([first.items.length + second.items.length, first.captioned, first.checked, second.checked, second.nextCursor], [ids.length, 0, BULK_TRANSCRIBE_PAGE, 10, null]);
		const started = (await h.start({ videoIds })).run!;
		await drainJobs(h.env, 1);
		await cancelAdminJob(h.env, started.id);
		await h.call({ action: 'retry', channelId: CHANNEL, jobId: started.id });
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.status, run.total, run.counts.running], ['succeeded', ids.length, ids.length]);
		assert.ok(!(await h.captionJobs()).some((job) => ['other', 'elsewhere'].includes(job.video_id)));
		assert.equal((await h.as(OWNER)({ action: 'start', channelId: CHANNEL, operationId: crypto.randomUUID(), language: 'auto', videoIds: [] })).status, 400);
	});

	it('a run that finds nothing ends with no videos', async () => {
		const h = await harness();
		await h.put('one', { hasSubtitles: true });
		await h.start();
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.status, run.total, run.active, run.retryable], ['succeeded', 0, false, 0]);
	});

	it('stops when transcription is switched off, and Retry goes on with the videos not reached', async () => {
		const h = await harness();
		await h.put('one');
		const started = (await h.start()).run!;
		await drainJobs(h.env, 1);
		const transcode = h.env.TRANSCODE_QUEUE;
		delete h.env.TRANSCODE_QUEUE;
		await drainJobs(h.env);
		assert.equal((await getJob(h.env, started.id))!.status, 'failed');
		const off = await h.as(OWNER)({ action: 'status', channelId: CHANNEL });
		assert.equal(off.status, 404);
		assert.equal(((await off.json()) as { code: string }).code, 'feature_off');
		h.env.TRANSCODE_QUEUE = transcode;
		const run = await h.status();
		assert.deepEqual([run.items[0].state, run.retryable], ['failed', 1]);
		assert.equal((await h.captionJobs()).length, 0);
	});

	it('a cancelled run keeps what it started and can go on with the rest', async () => {
		const h = await harness();
		await h.put('one');
		const started = (await h.start()).run!;
		await drainJobs(h.env, 1);
		await cancelAdminJob(h.env, started.id);
		await drainJobs(h.env);
		const run = await h.status();
		assert.deepEqual([run.items[0].state, run.active, run.retryable], ['cancelled', false, 1]);
	});

	it('needs a role that edits videos, the owner’s plan to have minutes, and a real request', async () => {
		const h = await harness(0);
		const preview = { action: 'preview', channelId: CHANNEL } as const;
		assert.equal((await h.as(STRANGER, ['super_admin'])(preview)).status, 403, 'a site role is no channel role');
		assert.equal((await h.as(OWNER)(preview)).status, 404, 'no caption minutes in the plan: feature_off');
		const on = await harness();
		assert.equal((await on.as(EDITOR)(preview)).status, 200);
		assert.equal((await on.call({ action: 'status', channelId: CHANNEL })).run, null);
		assert.equal((await on.as(OWNER)({ action: 'start', channelId: CHANNEL, operationId: crypto.randomUUID(), language: 'zz' })).status, 400);
		assert.equal((await on.as(OWNER)({ action: 'retry', channelId: CHANNEL, jobId: 'f'.repeat(64) })).status, 404);
	});

	it('an editor who lost the role meanwhile starts nothing', async () => {
		const h = await harness();
		await h.put('one');
		await h.start({ userId: EDITOR });
		await h.env.channels.put(CHANNEL, JSON.stringify({ id: CHANNEL, userId: OWNER }));
		await drainJobs(h.env);
		assert.equal((await h.status()).items[0].state, 'unavailable');
	});

	it('the videos admin runs it on any channel with the owner’s minutes', async () => {
		const h = await harness(3);
		await h.put('one');
		await h.put('two');
		const path = `/channels/${CHANNEL}/transcribe-missing`;
		const read = async (response: Response) => {
			assert.equal(response.status, 200, await response.clone().text());
			return ((await response.json()) as { result: BulkTranscribeResponse }).result;
		};
		const { preview } = await read(await h.admin(`${path}/preview`));
		assert.deepEqual([preview!.items.length, preview!.usage.remaining], [2, 3]);
		const { run } = await read(await h.admin(path, { method: 'POST', body: JSON.stringify({ operationId: crypto.randomUUID(), language: 'auto' }) }));
		await drainJobs(h.env);
		const after = (await read(await h.admin(`${path}?jobId=${run!.id}`))).run!;
		assert.deepEqual([h.stateOf(after, 'one'), h.stateOf(after, 'two')], ['running', 'no_minutes']);
		const [job] = await h.captionJobs();
		assert.deepEqual([job.subject_id, job.requested_by], [OWNER, 'usr_admin']);
		assert.equal((await h.status()).id, run!.id, 'the channel sees the same run');
		assert.equal((await h.admin('/channels/nope/transcribe-missing')).status, 404);
	});
});
