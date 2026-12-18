/**
 * Suggested Shorts (AUN-SHORTS-SUGGEST; search migration 0153): the switch, roles and monthly hours,
 * reusing a stored answer, the audio-profile hand-off to the media worker and its report, waiting on
 * a caption job, the channel-wide list and the dismiss / extracted / bulk-dismiss actions. Every
 * test builds its own database and buckets.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { MessageType, captionDraftKey, shortsAudioProfileKey, shortsMonthKey, type CaptionDraft } from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { ShortSuggestSettingsGet, ShortSuggestSettingsPut, ShortSuggestionDismiss, ShortSuggestionExtracted, ShortSuggestionsBulkDismiss, ShortSuggestionsCreate, ShortSuggestionsGet, ShortSuggestionsList } from '../src/endpoints/shorts/suggestions';
import { createShortsInternalRouter } from '../src/endpoints/shorts/suggestionsInternal';
import { AUTO_SUGGEST_REQUESTER, maybeAutoSuggestShorts, resumeShortSuggestionRuns } from '../src/lib/shorts/suggestions';
import { memberMayActAs } from '../src/lib/channelAccess';
import worker from '../src/index';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, buildApp } from './helpers';

const NOW = new Date();
const MONTH = NOW.toISOString().slice(0, 7);
const REV = 'r20261208a';

class Bucket {
	constructor(public objects: Record<string, string> = {}) {}
	async get(key: string) {
		const body = this.objects[key];
		return body === undefined ? null : { text: async () => body, json: async () => JSON.parse(body) };
	}
	async head(key: string) {
		return key in this.objects ? {} : null;
	}
}
function queue() {
	const sent: any[] = [];
	return { sent, async send(m: unknown) { sent.push(m); } };
}

const lecture = (over: Record<string, unknown> = {}) => ({
	id: 'v1', userId: 'owner', channelId: 'ch1', title: 'A lecture', duration: 3600, uploadStatus: 'ready', language: 'ar',
	r2: { status: 'ready', rev: REV, access: 'pub' }, ...over,
});
const draft = (version = 3): CaptionDraft => ({
	v: 1, videoId: 'v1', language: 'ar', version, kind: 'source', origin: 'transcription', edited: false,
	cues: [{ id: 'c1', startMs: 0, endMs: 5000, segments: [{ type: 'speech', text: 'بسم الله' }] }],
	createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', updatedBy: 'owner',
});

async function setup(opts: { hours?: number; unlimited?: boolean; draft?: boolean; profile?: boolean; video?: Record<string, unknown> } = {}) {
	const d1 = new SqliteD1() as unknown as D1Database;
	await saveTier(d1, 'shorts', { name: 'Shorts', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, shortsSuggestHoursPerMonth: opts.hours ?? 10, ...(opts.unlimited ? { unlimited: true } : {}) } as never, 'admin-1', { create: true });
	await assignTier(d1, 'owner', 'shorts', 'admin-1');
	const channels = new Bucket({
		ch1: JSON.stringify({ id: 'ch1', userId: 'owner', members: [{ userId: 'editor', role: 'editor' }, { userId: 'mod', role: 'moderator' }] }),
		ch2: JSON.stringify({ id: 'ch2', userId: 'other' }),
	});
	const videos = new Bucket({
		v1: JSON.stringify(lecture(opts.video)),
		v2: JSON.stringify(lecture({ id: 'v2' })),
		short1: JSON.stringify({ id: 'short1', channelId: 'ch1', duration: 60 }),
		shortOther: JSON.stringify({ id: 'shortOther', channelId: 'ch2', duration: 60 }),
	});
	const subtitles = new Bucket(opts.draft === false ? {} : { [captionDraftKey('v1', 'ar')]: JSON.stringify(draft()) });
	const media = new Bucket(opts.profile ? { [shortsAudioProfileKey('v1', REV)]: '{}' } : {});
	const env = { SEARCH_DB: d1, channels, videos, subtitles, MEDIA_PRIVATE: media, queue: queue(), TRANSCODE_QUEUE: queue() };
	const raw = (d1 as unknown as SqliteD1);
	const runs = async () => (await d1.prepare('SELECT * FROM short_suggestion_runs ORDER BY created_at').all<any>()).results;
	return { env, d1, raw, runs };
}

const studio = (userId: string) =>
	buildApp((router) => {
		router.post('/api/studio/projects/:videoId/short-suggestions', ShortSuggestionsCreate);
		router.get('/api/studio/projects/:videoId/short-suggestions', ShortSuggestionsGet);
		router.get('/api/studio/short-suggestions', ShortSuggestionsList);
		router.post('/api/studio/short-suggestions/bulk-dismiss', ShortSuggestionsBulkDismiss);
		router.post('/api/studio/short-suggestions/:id/dismiss', ShortSuggestionDismiss);
		router.post('/api/studio/short-suggestions/:id/extracted', ShortSuggestionExtracted);
	}, { userId });

const post = (app: Hono, path: string, env: unknown, body: unknown = {}) =>
	app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env as never);
const json = async (res: Response) => (await res.json()) as any;

async function seedSuggestion(d1: D1Database, row: Partial<Record<string, unknown>> & { id: string }) {
	const r = { run_id: 'run-old', channel_id: 'ch1', video_id: 'v1', start_sec: 10, end_sec: 70, duration_sec: 60, title_en: 'T', title_ar: 'ع', hook_quote: 'h', reason: 'r', score: 50, status: 'new', created_at: '2026-12-01T00:00:00.000Z', ...row };
	await d1
		.prepare('INSERT INTO short_suggestions (id, run_id, channel_id, video_id, start_sec, end_sec, duration_sec, title_en, title_ar, hook_quote, reason, score, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
		.bind(r.id, r.run_id, r.channel_id, r.video_id, r.start_sec, r.end_sec, r.duration_sec, r.title_en, r.title_ar, r.hook_quote, r.reason, r.score, r.status, r.created_at, r.created_at)
		.run();
}

describe('suggested Shorts API', () => {
	it('every route answers 404 feature_off while the switch is off, before auth and validation', async () => {
		const env = { FEATURES_FORCE_OFF: 'shortsSuggest', ENVIRONMENT: 'test' };
		const ctx = { waitUntil() {}, passThroughOnException() {} };
		for (const [method, path] of [['POST', '/api/studio/projects/v1/short-suggestions'], ['GET', '/api/studio/projects/v1/short-suggestions'], ['GET', '/api/studio/short-suggestions'], ['POST', '/api/studio/short-suggestions/s1/dismiss'], ['POST', '/api/studio/short-suggestions/s1/extracted'], ['POST', '/api/studio/short-suggestions/bulk-dismiss']]) {
			const res = await worker.fetch(new Request(`https://videos.api.example${path}`, { method }), env as never, ctx as never);
			assert.equal(res.status, 404, `${method} ${path}`);
			const body = await json(res);
			assert.equal(body.code, 'feature_off');
			assert.equal(body.feature, 'shortsSuggest');
		}
	});

	it('needs video.edit on the video\'s channel (403), and an existing video (404)', async () => {
		const { env } = await setup();
		assert.equal((await post(studio('stranger'), '/api/studio/projects/v1/short-suggestions', env)).status, 403);
		assert.equal((await post(studio('mod'), '/api/studio/projects/v1/short-suggestions', env)).status, 403, 'a moderator cannot edit videos');
		assert.equal((await studio('stranger').request('/api/studio/projects/v1/short-suggestions', {}, env as never)).status, 403);
		assert.equal((await post(studio('owner'), '/api/studio/projects/nope/short-suggestions', env)).status, 404);
		assert.equal((await post(studio('editor'), '/api/studio/projects/v1/short-suggestions', env)).status, 201, 'an editor may');
	});

	it('refuses videos that are not ready, live or already Short-length (422)', async () => {
		for (const video of [{ uploadStatus: 'processing' }, { isLive: true }, { duration: 180 }]) {
			const { env } = await setup({ video });
			const res = await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env);
			assert.equal(res.status, 422, JSON.stringify(video));
			assert.equal((await json(res)).code, 'not_eligible');
		}
	});

	it('the owner\'s monthly hours: 402 with the limit, what is used and the reset date', async () => {
		const none = await setup({ hours: 0 });
		const refused = await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', none.env);
		assert.equal(refused.status, 402);
		assert.equal((await json(refused)).code, 'shorts_suggest_quota');

		const one = await setup({ hours: 1, video: { duration: 2 * 3600 } });
		const body = await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', one.env));
		assert.equal(body.code, 'shorts_suggest_quota');
		assert.equal(body.limitMinutes, 60);
		assert.equal(body.neededMinutes, 120);
		assert.match(body.resetsAt, /^\d{4}-\d{2}-01T00:00:00.000Z$/);

		// 10 h, 9.5 h used this month by an earlier run: a 1-hour video does not fit
		const used = await setup({ hours: 10 });
		await used.d1.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, counted_minutes, counted_month, created_at, updated_at) VALUES ('old', 'ch1', 'owner', 'v2', 'owner', 'manual', 'ready', 570, ?, ?, ?)").bind(MONTH, NOW.toISOString(), NOW.toISOString()).run();
		assert.equal((await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', used.env)).status, 402);

		const unlimited = await setup({ hours: 0, unlimited: true });
		assert.equal((await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', unlimited.env)).status, 201);
	});

	it('no cached audio profile: asks the media worker, whose report queues the analysis', async () => {
		const { env, runs } = await setup();
		const res = await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env);
		assert.equal(res.status, 201);
		const out = (await json(res)).data;
		assert.equal(out.state, 'started');
		assert.equal(out.run.status, 'waiting_audio');
		assert.equal(out.run.transcriptSource, 'draft');
		assert.equal(out.run.countedMinutes, 60, 'the hour is held from the start');
		assert.deepEqual(env.TRANSCODE_QUEUE.sent, [{ kind: 'audio_profile', jobId: out.run.id, videoId: 'v1', rev: REV, out: `shorts-audio/v1/${REV}/`, queuedAt: env.TRANSCODE_QUEUE.sent[0].queuedAt }]);
		assert.equal(env.queue.sent.length, 0);

		// A second press joins the running run
		const again = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data;
		assert.equal(again.state, 'existing');
		assert.equal(again.run.id, out.run.id);
		assert.equal((await runs()).length, 1);

		const internal = new Hono().route('/internal/shorts', createShortsInternalRouter() as never);
		const report = (body: unknown, jobId = out.run.id) => internal.request(`/internal/shorts/jobs/${jobId}/audio-profile`, { method: 'POST', body: JSON.stringify(body) }, env as never);
		assert.equal((await report({ ok: true, profileKey: 'shorts-audio/v2/x/profile.v1.json', source: 'review', durationSec: 3600, ms: 900 })).status, 409, 'another video\'s profile is refused with 409 so media stops retrying');
		assert.equal((await report({ ok: true }, 'not-a-run-1')).status, 400);
		const unknownRes = await report({ ok: false, error: 'x' }, '00000000-0000-4000-8000-000000000000');
		assert.equal(unknownRes.status, 200, 'stale/unknown run acks 200 so media does not retry');
		assert.equal((await json(unknownRes)).result.status, 'ignored');
		const ok = await report({ ok: true, profileKey: shortsAudioProfileKey('v1', REV), source: 'review', durationSec: 3600, ms: 900 });
		assert.equal(ok.status, 200);
		assert.equal((await json(ok)).result.status, 'analyzing');
		assert.equal(env.queue.sent.length, 1);
		const msg = env.queue.sent[0];
		assert.equal(msg.type, MessageType.ShortsSuggest);
		assert.deepEqual(msg.payload, {
			runId: out.run.id, videoId: 'v1', channelId: 'ch1', trigger: 'manual',
			transcript: { source: 'draft', language: 'ar', key: 'v1/drafts/ar.json' },
			profileKey: shortsAudioProfileKey('v1', REV), durationSec: 3600, requestedAt: msg.payload.requestedAt,
		});
		// A repeated report changes nothing
		await report({ ok: true, profileKey: shortsAudioProfileKey('v1', REV), source: 'review', durationSec: 3600, ms: 900 });
		assert.equal(env.queue.sent.length, 1);
	});

	it('a failed profile still analyses, on subtitles alone', async () => {
		const { env } = await setup();
		const run = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data.run;
		const internal = new Hono().route('/internal/shorts', createShortsInternalRouter() as never);
		const res = await internal.request(`/internal/shorts/jobs/${run.id}/audio-profile`, { method: 'POST', body: JSON.stringify({ ok: false, error: 'no_audio', retryable: false }) }, env as never);
		assert.equal((await json(res)).result.status, 'analyzing');
		assert.equal(env.queue.sent[0].payload.profileKey, null);
	});

	it('a cached audio profile queues the analysis at once; a stored answer is reused for free unless forced', async () => {
		const { env, d1, runs } = await setup({ profile: true });
		const first = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data;
		assert.equal(first.run.status, 'analyzing');
		assert.equal(env.TRANSCODE_QUEUE.sent.length, 0);
		assert.equal(env.queue.sent.length, 1);
		assert.equal(env.queue.sent[0].payload.profileKey, shortsAudioProfileKey('v1', REV));

		// The processor finished it
		await d1.prepare("UPDATE short_suggestion_runs SET status = 'ready' WHERE id = ?").bind(first.run.id).run();
		await seedSuggestion(d1, { id: 's1', run_id: first.run.id, score: 90 });
		await seedSuggestion(d1, { id: 's2', run_id: first.run.id, score: 40, status: 'dismissed' });

		const cached = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data;
		assert.equal(cached.state, 'cached');
		assert.equal(cached.run.id, first.run.id);
		assert.deepEqual(cached.suggestions.map((s: any) => s.id), ['s1']);
		assert.equal((await runs()).length, 1, 'no new run, no new cost');
		assert.equal(env.queue.sent.length, 1);

		// A new transcript version is a new input
		env.subtitles.objects[captionDraftKey('v1', 'ar')] = JSON.stringify(draft(4));
		const changed = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data;
		assert.equal(changed.state, 'started');
		await d1.prepare("UPDATE short_suggestion_runs SET status = 'ready' WHERE id = ?").bind(changed.run.id).run();

		const forced = await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env, { force: true });
		assert.equal(forced.status, 201);
		assert.equal((await json(forced)).data.state, 'started');
		assert.equal((await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env, { force: 'yes' })).status, 400);

		// GET: the latest run, and while it works the last finished run's suggestions
		const view = (await json(await studio('owner').request('/api/studio/projects/v1/short-suggestions', {}, env as never))).data;
		assert.equal(view.run.status, 'analyzing');
		assert.deepEqual(view.suggestions, []);
		const all = (await json(await studio('owner').request('/api/studio/projects/v1/short-suggestions?includeDismissed=1', {}, env as never))).data;
		assert.equal(all.run.id, (await runs()).at(-1).id);
	});

	it('no subtitles: needs_captions, or waits on a running caption job and resumes when it ends', async () => {
		const { env, d1, runs } = await setup({ draft: false, profile: true });
		const needs = await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env);
		assert.equal(needs.status, 200);
		assert.deepEqual((await json(needs)).data, { state: 'needs_captions', run: null, suggestions: [] });
		assert.equal((await runs()).length, 0);

		await d1
			.prepare("INSERT INTO caption_jobs (id, idempotency_key, video_id, subject_id, requested_by, kind, language, provider, model, status, created_at, updated_at) VALUES ('job1', 'k1', 'v1', 's', 'owner', 'transcribe', 'ar', 'workers-ai', 'm', 'transcribing', ?, ?)")
			.bind(NOW.toISOString(), NOW.toISOString())
			.run();
		const waiting = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data;
		assert.equal(waiting.run.status, 'waiting_captions');
		assert.equal(waiting.run.countedMinutes, 0, 'no hours held while waiting');
		assert.equal(env.queue.sent.length, 0);

		env.subtitles.objects[captionDraftKey('v1', 'ar')] = JSON.stringify(draft());
		assert.equal(await resumeShortSuggestionRuns(env as never, { id: 'job1', videoId: 'v1', language: 'ar', ok: true }), 1);
		const resumed = (await runs())[0];
		assert.equal(resumed.status, 'analyzing');
		assert.equal(resumed.counted_minutes, 60);
		assert.equal(resumed.transcript_key, 'v1/drafts/ar.json');
		assert.equal(env.queue.sent[0].type, MessageType.ShortsSuggest);

		// A failed caption job fails the runs waiting on it
		const other = await setup({ draft: false });
		await other.d1.prepare("INSERT INTO caption_jobs (id, idempotency_key, video_id, subject_id, requested_by, kind, language, provider, model, status, created_at, updated_at) VALUES ('job2', 'k2', 'v1', 's', 'owner', 'transcribe', 'ar', 'workers-ai', 'm', 'queued', ?, ?)").bind(NOW.toISOString(), NOW.toISOString()).run();
		await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', other.env);
		await resumeShortSuggestionRuns(other.env as never, { id: 'job2', videoId: 'v1', language: 'ar', ok: false });
		assert.deepEqual([(await other.runs())[0].status, (await other.runs())[0].error], ['failed', 'captions_failed']);
	});

	it('the channel-wide list: filters, both sorts and cursor pages, only for the channel\'s editors', async () => {
		const { env, d1 } = await setup();
		await seedSuggestion(d1, { id: 'a', score: 90, duration_sec: 45, created_at: '2026-12-01T00:00:00.000Z' });
		await seedSuggestion(d1, { id: 'b', score: 80, duration_sec: 100, created_at: '2026-12-03T00:00:00.000Z' });
		await seedSuggestion(d1, { id: 'c', score: 80, video_id: 'v2', duration_sec: 170, created_at: '2026-12-02T00:00:00.000Z' });
		await seedSuggestion(d1, { id: 'd', score: 70, status: 'dismissed' });
		await seedSuggestion(d1, { id: 'e', score: 99, channel_id: 'ch2' });
		const list = async (qs: string, user = 'owner') => studio(user).request(`/api/studio/short-suggestions?channelId=ch1${qs}`, {}, env as never);
		const ids = async (qs: string) => (await json(await list(qs))).data.items.map((s: any) => s.id);

		assert.deepEqual(await ids(''), ['a', 'b', 'c'], 'new ones by score; another channel never shows');
		assert.deepEqual(await ids('&sort=recent'), ['b', 'c', 'a']);
		assert.deepEqual(await ids('&status=dismissed'), ['d']);
		assert.deepEqual(await ids('&videoId=v2'), ['c']);
		assert.deepEqual(await ids('&minSec=60&maxSec=120'), ['b']);
		assert.deepEqual(await ids('&maxSec=60'), ['a']);

		const page1 = (await json(await list('&limit=2'))).data;
		assert.deepEqual(page1.items.map((s: any) => s.id), ['a', 'b']);
		const page2 = (await json(await list(`&limit=2&cursor=${page1.nextCursor}`))).data;
		assert.deepEqual(page2.items.map((s: any) => s.id), ['c']);
		assert.equal(page2.nextCursor, null);
		const recent1 = (await json(await list('&limit=1&sort=recent'))).data;
		assert.deepEqual((await json(await list(`&limit=5&sort=recent&cursor=${recent1.nextCursor}`))).data.items.map((s: any) => s.id), ['c', 'a']);

		assert.equal((await list('&cursor=%%%')).status, 400);
		assert.equal((await list('&minSec=120&maxSec=60')).status, 400);
		assert.equal((await studio('owner').request('/api/studio/short-suggestions', {}, env as never)).status, 400, 'a channel is needed');
		assert.equal((await list('', 'stranger')).status, 403);
	});

	it('dismiss, extracted and bulk dismiss', async () => {
		const { env, d1 } = await setup();
		await seedSuggestion(d1, { id: 's1' });
		await seedSuggestion(d1, { id: 's2' });
		await seedSuggestion(d1, { id: 's3' });
		await seedSuggestion(d1, { id: 'x1', channel_id: 'ch2' });
		const app = studio('owner');

		const dismissed = await post(app, '/api/studio/short-suggestions/s1/dismiss', env);
		assert.equal(dismissed.status, 200);
		assert.equal((await json(dismissed)).data.status, 'dismissed');
		assert.equal((await post(studio('stranger'), '/api/studio/short-suggestions/s2/dismiss', env)).status, 403);
		assert.equal((await post(app, '/api/studio/short-suggestions/nope/dismiss', env)).status, 404);

		assert.equal((await post(app, '/api/studio/short-suggestions/s2/extracted', env, { shortVideoId: 'shortOther' })).status, 422, 'a Short of another channel');
		assert.equal((await post(app, '/api/studio/short-suggestions/s2/extracted', env, { shortVideoId: 'missing' })).status, 422);
		const extracted = await post(app, '/api/studio/short-suggestions/s2/extracted', env, { shortVideoId: 'short1' });
		assert.equal(extracted.status, 200);
		assert.deepEqual([(await json(extracted)).data.status, (await json(await post(app, '/api/studio/short-suggestions/s2/extracted', env, { shortVideoId: 'short1' }))).data.extractedVideoId], ['extracted', 'short1']);
		await d1.prepare("INSERT INTO short_suggestions (id, run_id, channel_id, video_id, start_sec, end_sec, duration_sec, title_en, title_ar, hook_quote, reason, score, status, created_at, updated_at) VALUES ('s9', 'r', 'ch1', 'v1', 1, 61, 60, 't', 'ع', 'h', 'r', 1, 'extracted', 'x', 'x')").run();
		await d1.prepare("UPDATE short_suggestions SET extracted_video_id = 'shortA' WHERE id = 's9'").run();
		assert.equal((await post(app, '/api/studio/short-suggestions/s9/extracted', env, { shortVideoId: 'short1' })).status, 409, 'already made into another Short');

		assert.equal((await post(app, '/api/studio/short-suggestions/bulk-dismiss', env, { ids: ['s3', 'x1'] })).status, 403, 'every channel must be the caller\'s');
		assert.equal((await post(app, '/api/studio/short-suggestions/bulk-dismiss', env, { ids: ['s3', 'gone'] })).status, 404);
		assert.equal((await post(app, '/api/studio/short-suggestions/bulk-dismiss', env, { ids: [] })).status, 400);
		const bulk = await post(app, '/api/studio/short-suggestions/bulk-dismiss', env, { ids: ['s1', 's2', 's3'] });
		assert.equal((await json(bulk)).data.dismissed, 1, 'only s3 was still new: s1 was dismissed, s2 extracted');
		const statuses = (await d1.prepare("SELECT id, status FROM short_suggestions WHERE channel_id = 'ch1' ORDER BY id").all<any>()).results.map((r: any) => `${r.id}:${r.status}`);
		assert.deepEqual(statuses, ['s1:dismissed', 's2:extracted', 's3:dismissed', 's9:extracted']);
	});

	it('B4 & S5: queue failure on audio report acks 200 with failed status; stuck active run >2h is recovered on next request', async () => {
		const { env, d1, runs } = await setup();
		const run = (await json(await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env))).data.run;
		// Simulate queue failure when the audio profile report arrives (B4)
		env.queue.send = async () => { throw new Error('queue_down'); };
		const internal = new Hono().route('/internal/shorts', createShortsInternalRouter() as never);
		const res = await internal.request(
			`/internal/shorts/jobs/${run.id}/audio-profile`,
			{ method: 'POST', body: JSON.stringify({ ok: true, profileKey: shortsAudioProfileKey('v1', REV), source: 'review', durationSec: 3600, ms: 500 }) },
			env as never,
		);
		assert.equal(res.status, 200, 'failed run acks 200 so media worker stops retrying');
		assert.equal((await json(res)).result.status, 'failed');

		// Simulate a stranded waiting_audio run older than 2 hours (S5)
		const h2 = await setup({ profile: true });
		const staleAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
		await h2.d1
			.prepare(
				`INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, source_rev, caption_hash, trigger, status, duration_sec, counted_minutes, counted_month, created_at, updated_at)
				 VALUES ('stale-run', 'ch1', 'owner', 'v1', 'owner', ?, 'h', 'manual', 'waiting_audio', 3600, 60, ?, ?, ?)`,
			)
			.bind(REV, shortsMonthKey(new Date()), staleAt, staleAt)
			.run();
		const recovered = await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', h2.env);
		assert.equal(recovered.status, 201);
		const recoveredData = (await json(recovered)).data;
		assert.equal(recoveredData.state, 'started');
		assert.notEqual(recoveredData.run.id, 'stale-run');
		const staleRow = await h2.d1.prepare("SELECT status, counted_minutes FROM short_suggestion_runs WHERE id = 'stale-run'").first<{ status: string; counted_minutes: number }>();
		assert.equal(staleRow?.status, 'failed');
		assert.equal(staleRow?.counted_minutes, 0, 'refunded held minutes on stuck run');
		assert.equal((await runs()).length, 1);
	});
});

// --- Phase 2: the channel's automatic setting and automatic runs ------------------------------------

/** Switch on shortsSuggestAuto and the switches it needs (shortsSuggest → shortsExtract → upload). */
const AUTO_ON = (d1: D1Database) => {
	for (const key of ['upload', 'shortsExtract', 'shortsSuggest', 'shortsSuggestAuto']) {
		(d1 as unknown as SqliteD1).db
			.prepare("INSERT OR REPLACE INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES (?, 1, 1, 'test', '2026-12-08T00:00:00Z')")
			.run(key);
	}
};

async function autoSetup(opts: { autoHours?: number; unlimited?: boolean; settings?: { auto: boolean; includePrivate?: boolean } | null; video?: Record<string, unknown>; draft?: boolean; switchOn?: boolean } = {}) {
	const d1 = new SqliteD1() as unknown as D1Database;
	if (opts.switchOn !== false) AUTO_ON(d1);
	await saveTier(d1, 'auto', { name: 'Auto', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, shortsSuggestHoursPerMonth: 0, shortsSuggestAutoHoursPerMonth: opts.autoHours ?? 10, ...(opts.unlimited ? { unlimited: true } : {}) } as never, 'admin-1', { create: true });
	await assignTier(d1, 'owner', 'auto', 'admin-1');
	const settings = opts.settings === undefined ? { auto: true, includePrivate: false } : opts.settings;
	const channels = new MemoryBucket({
		ch1: { id: 'ch1', userId: 'owner', members: [{ userId: 'editor', role: 'editor' }, { userId: 'mod', role: 'moderator' }, { userId: 'chadmin', role: 'admin' }], ...(settings ? { shortSuggestSettings: settings } : {}) },
	});
	const video = { ...lecture({ isPublic: true }), ...opts.video } as any;
	const subtitles = new Bucket(opts.draft === false ? {} : { [captionDraftKey('v1', 'ar')]: JSON.stringify(draft()) });
	const env = { SEARCH_DB: d1, channels, videos: new Bucket({ v1: JSON.stringify(video) }), subtitles, MEDIA_PRIVATE: new Bucket({ [shortsAudioProfileKey('v1', REV)]: '{}' }), queue: queue(), TRANSCODE_QUEUE: queue() };
	const runs = async () => (await d1.prepare('SELECT * FROM short_suggestion_runs ORDER BY created_at').all<any>()).results;
	return { env, d1, channels, video, runs };
}

const settingsApp = (userId: string) =>
	buildApp((router) => {
		router.get('/api/studio/short-suggest-settings', ShortSuggestSettingsGet);
		router.put('/api/studio/short-suggest-settings', ShortSuggestSettingsPut);
	}, { userId });

const put = (app: Hono, path: string, env: unknown, body: unknown) =>
	app.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env as never);

describe('suggested Shorts Phase 2: channel setting', () => {
	it('both routes answer 404 feature_off while shortsSuggestAuto is off', async () => {
		const ctx = { waitUntil() {}, passThroughOnException() {} };
		for (const off of ['shortsSuggestAuto', 'shortsSuggest']) {
			for (const method of ['GET', 'PUT']) {
				const res = await worker.fetch(new Request('https://videos.api.example/api/studio/short-suggest-settings?channelId=ch1', { method }), { FEATURES_FORCE_OFF: off, ENVIRONMENT: 'test' } as never, ctx as never);
				assert.equal(res.status, 404, `${method} with ${off} off`);
				assert.equal((await json(res)).code, 'feature_off');
			}
		}
	});

	it('owners and channel admins only (channel.edit): 403 for an editor, a moderator and a stranger', async () => {
		const { env } = await autoSetup({ settings: null });
		for (const who of ['editor', 'mod', 'stranger']) {
			assert.equal((await settingsApp(who).request('/api/studio/short-suggest-settings?channelId=ch1', {}, env as never)).status, 403, `GET as ${who}`);
			assert.equal((await put(settingsApp(who), '/api/studio/short-suggest-settings?channelId=ch1', env, { auto: true })).status, 403, `PUT as ${who}`);
		}
		assert.equal((await settingsApp('owner').request('/api/studio/short-suggest-settings', {}, env as never)).status, 400, 'a channel is needed');
		// The channelId header path: the member middleware lets only channel.edit write it
		assert.equal(memberMayActAs('editor', 'PUT', '/api/studio/short-suggest-settings'), false);
		assert.equal(memberMayActAs('moderator', 'PUT', '/api/studio/short-suggest-settings'), false);
		assert.equal(memberMayActAs('admin', 'PUT', '/api/studio/short-suggest-settings'), true);
	});

	it('defaults off, persists auto and includePrivate on the channel record, and reports the automatic month', async () => {
		const { env, channels, d1 } = await autoSetup({ settings: null, autoHours: 40 });
		const first = await json(await settingsApp('owner').request('/api/studio/short-suggest-settings?channelId=ch1', {}, env as never));
		assert.deepEqual(first.data, { auto: false, includePrivate: false, usedMinutes: 0, limitMinutes: 2400 });

		const saved = await put(settingsApp('owner'), '/api/studio/short-suggest-settings?channelId=ch1', env, { auto: true, includePrivate: true });
		assert.equal(saved.status, 200);
		assert.deepEqual((await json(saved)).data, { auto: true, includePrivate: true, usedMinutes: 0, limitMinutes: 2400 });
		assert.deepEqual(JSON.parse(channels.store.get('ch1')!).shortSuggestSettings, { auto: true, includePrivate: true });
		assert.equal(JSON.parse(channels.store.get('ch1')!).userId, 'owner', 'the rest of the record is kept');

		// A channel admin may change it; leaving includePrivate out keeps it
		const byAdmin = await put(settingsApp('chadmin'), '/api/studio/short-suggest-settings?channelId=ch1', env, { auto: false });
		assert.equal(byAdmin.status, 200);
		assert.deepEqual(JSON.parse(channels.store.get('ch1')!).shortSuggestSettings, { auto: false, includePrivate: true });

		// Only automatic runs count against the automatic month
		await d1.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, counted_minutes, counted_month, created_at, updated_at) VALUES ('a', 'ch1', 'owner', 'v2', 'x', 'auto', 'ready', 90, ?, ?, ?), ('m', 'ch1', 'owner', 'v3', 'x', 'manual', 'ready', 30, ?, ?, ?)")
			.bind(MONTH, NOW.toISOString(), NOW.toISOString(), MONTH, NOW.toISOString(), NOW.toISOString())
			.run();
		assert.equal((await json(await settingsApp('chadmin').request('/api/studio/short-suggest-settings?channelId=ch1', {}, env as never))).data.usedMinutes, 90);
	});

	it('refuses a malformed body (strict schema)', async () => {
		const { env } = await autoSetup();
		for (const body of [{}, { auto: 'yes' }, { auto: true, extra: 1 }]) {
			assert.equal((await put(settingsApp('owner'), '/api/studio/short-suggest-settings?channelId=ch1', env, body)).status, 400, JSON.stringify(body));
		}
	});
});

describe('suggested Shorts Phase 2: maybeAutoSuggestShorts', () => {
	it('starts an automatic run when everything allows it, counted against the automatic hours', async () => {
		const { env, video, runs } = await autoSetup();
		const out = await maybeAutoSuggestShorts(env as never, video);
		assert.deepEqual(out, { started: true, state: 'started' });
		const [run] = await runs();
		assert.equal(run.trigger, 'auto');
		assert.equal(run.requested_by, AUTO_SUGGEST_REQUESTER);
		assert.equal(run.counted_minutes, 60);
		assert.equal(env.queue.sent.length, 1, 'analysis queued (the audio profile was cached)');
		assert.equal(env.queue.sent[0].payload.trigger, 'auto');
	});

	it('skips when the switch, the channel setting or the visibility say no', async () => {
		const off = await autoSetup({ switchOn: false });
		assert.deepEqual(await maybeAutoSuggestShorts(off.env as never, off.video), { started: false, reason: 'switch_off' });
		const forced = await autoSetup();
		assert.deepEqual(await maybeAutoSuggestShorts({ ...forced.env, FEATURES_FORCE_OFF: 'shortsSuggestAuto' } as never, forced.video), { started: false, reason: 'switch_off' });

		const notSet = await autoSetup({ settings: null });
		assert.deepEqual(await maybeAutoSuggestShorts(notSet.env as never, notSet.video), { started: false, reason: 'auto_off' });
		const autoOff = await autoSetup({ settings: { auto: false, includePrivate: true } });
		assert.deepEqual(await maybeAutoSuggestShorts(autoOff.env as never, autoOff.video), { started: false, reason: 'auto_off' });

		for (const visibility of [{ isPublic: false }, { isPublic: false, isUnlisted: true }, { isDraft: true }]) {
			const h = await autoSetup({ video: visibility });
			assert.deepEqual(await maybeAutoSuggestShorts(h.env as never, h.video), { started: false, reason: 'not_public' }, JSON.stringify(visibility));
			assert.equal((await h.runs()).length, 0);
		}
		for (const visibility of [{ isPublic: false }, { isPublic: false, isUnlisted: true }]) {
			const h = await autoSetup({ video: visibility, settings: { auto: true, includePrivate: true } });
			assert.equal((await maybeAutoSuggestShorts(h.env as never, h.video)).started, true, `included: ${JSON.stringify(visibility)}`);
		}
		const draftIncluded = await autoSetup({ video: { isDraft: true }, settings: { auto: true, includePrivate: true } });
		assert.deepEqual(await maybeAutoSuggestShorts(draftIncluded.env as never, draftIncluded.video), { started: false, reason: 'not_public' }, 'drafts never, even when private videos are included');
	});

	it('skips Short-length, live, unready videos and videos without subtitles (never transcribes)', async () => {
		for (const video of [{ duration: 180 }, { duration: 90 }, { isLive: true }, { uploadStatus: 'processing' }, { isDeleted: true }]) {
			const h = await autoSetup({ video });
			assert.deepEqual(await maybeAutoSuggestShorts(h.env as never, h.video), { started: false, reason: 'not_eligible' }, JSON.stringify(video));
		}
		const bare = await autoSetup({ draft: false });
		assert.deepEqual(await maybeAutoSuggestShorts(bare.env as never, bare.video), { started: false, reason: 'no_transcript' });
		assert.equal((await bare.runs()).length, 0);
		assert.equal(bare.env.TRANSCODE_QUEUE.sent.length + bare.env.queue.sent.length, 0);
	});

	it('enforces the tier and shortsSuggestAutoHoursPerMonth (manual minutes do not count)', async () => {
		const noTier = await autoSetup({ autoHours: 0 });
		assert.deepEqual(await maybeAutoSuggestShorts(noTier.env as never, noTier.video), { started: false, reason: 'tier' });

		const h = await autoSetup({ autoHours: 2 });
		await h.d1.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, counted_minutes, counted_month, created_at, updated_at) VALUES ('m', 'ch1', 'owner', 'v9', 'x', 'manual', 'ready', 600, ?, ?, ?)").bind(MONTH, NOW.toISOString(), NOW.toISOString()).run();
		assert.equal((await maybeAutoSuggestShorts(h.env as never, h.video)).started, true, 'manual minutes are another allowance');

		const full = await autoSetup({ autoHours: 2 });
		await full.d1.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, counted_minutes, counted_month, created_at, updated_at) VALUES ('a', 'ch1', 'owner', 'v9', 'x', 'auto', 'ready', 61, ?, ?, ?)").bind(MONTH, NOW.toISOString(), NOW.toISOString()).run();
		assert.deepEqual(await maybeAutoSuggestShorts(full.env as never, full.video), { started: false, reason: 'allowance' }, '61 + 60 > 120');

		const unlimited = await autoSetup({ autoHours: 0, unlimited: true });
		await unlimited.d1.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, counted_minutes, counted_month, created_at, updated_at) VALUES ('a', 'ch1', 'owner', 'v9', 'x', 'auto', 'ready', 99999, ?, ?, ?)").bind(MONTH, NOW.toISOString(), NOW.toISOString()).run();
		assert.equal((await maybeAutoSuggestShorts(unlimited.env as never, unlimited.video)).started, true);
	});

	it('is idempotent: the same inputs return the stored answer and an active run is joined', async () => {
		const h = await autoSetup();
		assert.deepEqual(await maybeAutoSuggestShorts(h.env as never, h.video), { started: true, state: 'started' });
		assert.deepEqual(await maybeAutoSuggestShorts(h.env as never, h.video), { started: true, state: 'existing' });
		await h.d1.prepare("UPDATE short_suggestion_runs SET status = 'ready'").run();
		assert.deepEqual(await maybeAutoSuggestShorts(h.env as never, h.video), { started: true, state: 'cached' });
		assert.equal((await h.runs()).length, 1);
		assert.equal(h.env.queue.sent.length, 1);
	});

	it('never throws: a broken database is a skip', async () => {
		const h = await autoSetup();
		const broken = { ...h.env, SEARCH_DB: { prepare() { throw new Error('down'); } } };
		const out = await maybeAutoSuggestShorts(broken as never, h.video);
		assert.equal(out.started, false);
	});

	it('a press still counts only manual minutes (automatic runs do not eat the press allowance)', async () => {
		const { env, d1 } = await setup({ hours: 1, video: { duration: 3600 } });
		await d1.prepare("INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, trigger, status, counted_minutes, counted_month, created_at, updated_at) VALUES ('a', 'ch1', 'owner', 'v2', 'x', 'auto', 'ready', 500, ?, ?, ?)").bind(MONTH, NOW.toISOString(), NOW.toISOString()).run();
		assert.equal((await post(studio('owner'), '/api/studio/projects/v1/short-suggestions', env)).status, 201);
	});
});
