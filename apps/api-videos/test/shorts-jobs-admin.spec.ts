/**
 * The videos admin's Shorts jobs page (search migration 0159): the range's numbers, the lists with
 * their tabs, filters and keyset pages, a run's detail and log, an admin's Retry (a free new round of
 * the same run) and Cancel, and the Errors page items of runs that gave up. Every test builds its own
 * database and buckets.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { captionDraftKey, shortsMonthKey, type CaptionDraft, type VideoObject } from '@al-ummah/shared-types';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { listShortsJobs, shortsJobDetail, shortsJobFullLog, shortsJobsSummary, statusesFor } from '../src/lib/shorts/adminJobs';
import { adminCancelShortSuggestionRun, adminRetryShortSuggestionRun, resumeShortSuggestionRuns } from '../src/lib/shorts/suggestions';
import { createShortsInternalRouter } from '../src/endpoints/shorts/suggestionsInternal';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);
const MONTH = shortsMonthKey(NOW);
const RANGE = { from: new Date(NOW.getTime() - 6 * 86_400_000).toISOString().slice(0, 10), to: TODAY, days: 7 };
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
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
const queue = () => {
	const sent: unknown[] = [];
	return { sent, async send(m: unknown) { sent.push(m); } };
};
const draft = (): CaptionDraft => ({
	v: 1, videoId: 'v1', language: 'ar', version: 3, kind: 'source', origin: 'transcription', edited: false,
	cues: [{ id: 'c1', startMs: 0, endMs: 5000, segments: [{ type: 'speech', text: 'بسم الله' }] }],
	createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', updatedBy: 'owner',
});
const lecture = (over: Record<string, unknown> = {}) =>
	({ id: 'v1', userId: 'owner', channelId: 'ch1', title: 'A lecture', duration: 3600, uploadStatus: 'ready', language: 'ar', r2: { status: 'ready', rev: REV, access: 'pub' }, ...over }) as unknown as VideoObject;

let posted: Array<{ events?: Array<{ action?: { key?: string; retry?: unknown } }>; resolved?: Array<{ key: string }> }> = [];
const realFetch = globalThis.fetch;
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
const flagged = () => posted.flatMap((p) => p.events ?? []).map((e) => e.action?.key).filter(Boolean);

interface Run {
	id: string;
	status: string;
	video?: string;
	channel?: string;
	owner?: string;
	trigger?: 'manual' | 'auto';
	error?: string | null;
	createdMin?: number;
	tookSec?: number;
	duration?: number;
	minutes?: number;
	made?: number | null;
	neurons?: number;
}

async function setup() {
	const d1 = new SqliteD1() as unknown as D1Database;
	await saveTier(d1, 'shorts', { name: 'Shorts', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, shortsSuggestHoursPerMonth: 10, shortsSuggestAutoHoursPerMonth: 2, shortsExtractPerMonth: 5 } as never, 'admin-1', { create: true });
	await assignTier(d1, 'owner', 'shorts', 'admin-1');
	const env = {
		SEARCH_DB: d1,
		subtitles: new Bucket({ [captionDraftKey('v1', 'ar')]: JSON.stringify(draft()) }),
		MEDIA_PRIVATE: new Bucket(),
		queue: queue(),
		TRANSCODE_QUEUE: queue(),
		global_settings: new Bucket(),
		ERRORS_INGEST_URL: 'https://admin.example/internal/errors',
		INTERNAL_API_KEY: 'k',
	};
	const addRun = async (r: Run) => {
		const created = ago(r.createdMin ?? 60);
		const done = r.status === 'ready' || r.status === 'failed' ? new Date(Date.parse(created) + (r.tookSec ?? 120) * 1000).toISOString() : null;
		await d1
			.prepare(
				`INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, source_rev, trigger, status, error, duration_sec, model, neurons_used, counted_minutes, counted_month,
				   created_at, updated_at, completed_at, suggestions_made, prompt_version, caption_job_id)
				 VALUES (?, ?, ?, ?, 'owner', ?, ?, ?, ?, ?, '@cf/google/gemma', ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
			)
			.bind(r.id, r.channel ?? 'ch1', r.owner ?? 'owner', r.video ?? `v-${r.id}`, REV, r.trigger ?? 'manual', r.status, r.error ?? null, r.duration ?? 600, r.neurons ?? 1000, r.minutes ?? 0, MONTH,
				created, done ?? created, done, r.made === undefined ? null : r.made, r.status === 'waiting_captions' ? 'cj-1' : null)
			.run();
	};
	const addSuggestion = async (id: string, runId: string, status: 'new' | 'extracted' | 'dismissed') =>
		d1
			.prepare(`INSERT INTO short_suggestions (id, run_id, channel_id, video_id, start_sec, end_sec, duration_sec, title_en, title_ar, hook_quote, reason, score, status, created_at, updated_at)
				VALUES (?, ?, 'ch1', 'v', 10, 70, 60, 'Patience', 'الصبر', 'h', 'r', 70, ?, ?, ?)`)
			.bind(id, runId, status, NOW.toISOString(), NOW.toISOString())
			.run();
	const row = async (id: string) => (await d1.prepare('SELECT * FROM short_suggestion_runs WHERE id = ?').bind(id).first<Record<string, unknown>>())!;
	const log = async (id: string) =>
		(await d1.prepare("SELECT round, event, detail, actor_id FROM shorts_job_log WHERE job_kind = 'suggest' AND job_id = ? ORDER BY id").bind(id).all<{ round: number; event: string; detail: string | null; actor_id: string | null }>()).results ?? [];
	return { d1, env, addRun, addSuggestion, row, log };
}

describe('Shorts jobs admin: the numbers', () => {
	it('counts runs, success, reasons, times, minutes, suggestions and their use for the range only', async () => {
		const t = await setup();
		await t.addRun({ id: 'r1', status: 'ready', tookSec: 60, duration: 1200, minutes: 20, made: 6 });
		await t.addRun({ id: 'r2', status: 'ready', tookSec: 180, duration: 600, minutes: 10, made: 4, trigger: 'auto' });
		await t.addRun({ id: 'r3', status: 'ready', tookSec: 120, duration: 600, minutes: 10, made: 2 });
		await t.addRun({ id: 'r4', status: 'failed', error: 'ai_failed' });
		await t.addRun({ id: 'r5', status: 'failed', error: 'ai_failed' });
		await t.addRun({ id: 'r6', status: 'failed', error: 'budget_exhausted' });
		await t.addRun({ id: 'r7', status: 'analyzing' });
		await t.addRun({ id: 'old', status: 'ready', createdMin: 60 * 24 * 30, made: 8 });
		await t.addSuggestion('s1', 'r1', 'extracted');
		await t.addSuggestion('s2', 'r1', 'extracted');
		await t.addSuggestion('s3', 'r1', 'dismissed');
		await t.addSuggestion('s4', 'r2', 'new');

		const s = await shortsJobsSummary(t.env as never, RANGE, NOW);
		assert.deepEqual({ runs: s.suggest.runs, ready: s.suggest.ready, failed: s.suggest.failed, active: s.suggest.active, manual: s.suggest.manual, auto: s.suggest.auto }, { runs: 7, ready: 3, failed: 3, active: 1, manual: 6, auto: 1 });
		assert.equal(s.suggest.successRate, 0.5);
		assert.deepEqual(s.suggest.failuresByReason, [{ reason: 'ai_failed', count: 2 }, { reason: 'budget_exhausted', count: 1 }]);
		assert.equal(s.suggest.medianSeconds, 120);
		assert.equal(s.suggest.avgSeconds, 120);
		assert.equal(s.suggest.minutesAnalysed, 40);
		assert.equal(s.suggest.suggestionsMade, 12);
		assert.equal(s.suggest.suggestionsPerRun, 4);
		assert.equal(s.suggest.suggestionsUsed, 2);
		assert.equal(s.suggest.usedShare, 0.1667);
		assert.equal(s.suggest.neurons, 7000);
		// At the Workers AI list price from the Costs price list ($0.011 per 1,000)
		assert.equal(s.suggest.estimatedUsd, 0.077);
		// This month's use against the owner's tier (10 h on presses, 2 h automatic; the 'old' run is this month too)
		assert.deepEqual(s.allowances.suggest, [{ ownerId: 'owner', tierId: 'shorts', unlimited: false, manualMinutes: 30, autoMinutes: 10, manualLimitMinutes: 600, autoLimitMinutes: 120 }]);
		assert.deepEqual(s.switches, { shortsSuggest: false, shortsSuggestAuto: false, shortsExtract: false });
		assert.equal(s.extract.total, 0);
		assert.equal(s.extract.successRate, null);
	});
});

describe('Shorts jobs admin: the list and a run', () => {
	it('lists by tab, channel and range, newest first, a page at a time with tab counts', async () => {
		const t = await setup();
		for (let i = 0; i < 5; i++) await t.addRun({ id: `f${i}`, status: 'failed', error: 'ai_failed', createdMin: 10 + i });
		await t.addRun({ id: 'c1', status: 'failed', error: 'cancelled', createdMin: 30 });
		await t.addRun({ id: 'a1', status: 'waiting_audio', createdMin: 40, channel: 'ch2' });
		await t.addRun({ id: 'x1', status: 'ready', createdMin: 60 * 24 * 20 });

		const first = await listShortsJobs(t.env as never, { kind: 'suggest', state: 'failed', range: RANGE, limit: 4 });
		assert.deepEqual(first.jobs.map((j) => j.id), ['f0', 'f1', 'f2', 'f3']);
		assert.deepEqual(first.counts, { active: 1, failed: 6, ready: 0, cancelled: 1, all: 7 });
		const second = await listShortsJobs(t.env as never, { kind: 'suggest', state: 'failed', range: RANGE, limit: 4, cursor: first.nextCursor });
		assert.deepEqual(second.jobs.map((j) => j.id), ['f4', 'c1']);
		assert.equal(second.nextCursor, null);
		assert.deepEqual((await listShortsJobs(t.env as never, { kind: 'suggest', state: 'cancelled', range: RANGE })).jobs.map((j) => j.id), ['c1']);
		assert.deepEqual((await listShortsJobs(t.env as never, { kind: 'suggest', state: 'all', range: RANGE, channelId: 'ch2' })).jobs.map((j) => j.id), ['a1']);
		assert.deepEqual(statusesFor('suggest', 'active'), ['waiting_captions', 'waiting_audio', 'analyzing']);
		await assert.rejects(listShortsJobs(t.env as never, { kind: 'suggest', state: 'all', range: RANGE, cursor: '%%%' }), (e: { status?: number }) => e.status === 400);
	});

	it('details a run with its cost, suggestions and the current round\'s log', async () => {
		const t = await setup();
		await t.addRun({ id: 'r1', status: 'ready', neurons: 2000, made: 3 });
		await t.addSuggestion('s1', 'r1', 'extracted');
		await t.addSuggestion('s2', 'r1', 'new');
		await t.addSuggestion('s3', 'r1', 'dismissed');
		const d = await shortsJobDetail(t.env as never, 'suggest', 'r1');
		assert.equal(d.job.kind, 'suggest');
		if (d.job.kind !== 'suggest') return;
		assert.equal(d.job.costUsd, 0.022);
		assert.deepEqual({ made: d.job.suggestionsMade, kept: d.job.suggestionsKept, used: d.job.suggestionsUsed }, { made: 3, kept: 2, used: 1 });
		assert.equal(d.suggestions!.length, 3);
		await assert.rejects(shortsJobDetail(t.env as never, 'suggest', 'nope'), (e: { status?: number }) => e.status === 404);
	});
});

describe('Shorts jobs admin: Retry and Cancel', () => {
	const loader = (video: VideoObject | null) => async () => video;

	it('runs a failed run again as a free new round, once, and keeps the earlier round behind the history', async () => {
		const t = await setup();
		await t.addRun({ id: 'r1', status: 'failed', error: 'ai_failed', video: 'v1' });
		const out = await adminRetryShortSuggestionRun(t.env as never, 'r1', loader(lecture()), 'admin-7', NOW);
		assert.equal(out.state, 'retried');
		const fresh = await t.row('r1');
		assert.deepEqual({ status: fresh.status, round: fresh.round, charge: fresh.charge, counted: fresh.counted_minutes, error: fresh.error }, { status: 'waiting_audio', round: 2, charge: 0, counted: 0, error: null });
		assert.equal(t.env.TRANSCODE_QUEUE.sent.length, 1, 'the audio profile is asked for once');

		const again = await adminRetryShortSuggestionRun(t.env as never, 'r1', loader(lecture()), 'admin-7', NOW);
		assert.equal(again.state, 'already_running');
		assert.equal(t.env.TRANSCODE_QUEUE.sent.length, 1, 'a second click queues nothing');
		assert.deepEqual((await t.log('r1')).map((l) => `${l.round}:${l.event}`), ['2:retried', '2:waiting_audio']);
		assert.equal((await t.log('r1'))[0]!.actor_id, 'admin-7');
		const full = await shortsJobFullLog(t.env as never, 'suggest', 'r1');
		assert.equal(full.lines.length, 2);
	});

	it('refuses what cannot run again: ready, replaced, gone or without subtitles', async () => {
		const t = await setup();
		await t.addRun({ id: 'ready', status: 'ready', video: 'v1', createdMin: 50 });
		await assert.rejects(adminRetryShortSuggestionRun(t.env as never, 'ready', loader(lecture()), null), (e: { status?: number; code?: string }) => e.status === 409 && e.code === 'run_not_failed');
		await t.addRun({ id: 'older', status: 'failed', error: 'ai_failed', video: 'v1', createdMin: 90 });
		await assert.rejects(adminRetryShortSuggestionRun(t.env as never, 'older', loader(lecture()), null), (e: { status?: number; code?: string }) => e.status === 404 && e.code === 'newer_run');
		await t.addRun({ id: 'gone', status: 'failed', error: 'ai_failed', video: 'v9' });
		await assert.rejects(adminRetryShortSuggestionRun(t.env as never, 'gone', loader(null), null), (e: { code?: string }) => e.code === 'video_gone');
		await t.addRun({ id: 'moved', status: 'failed', error: 'ai_failed', video: 'v8' });
		await assert.rejects(adminRetryShortSuggestionRun(t.env as never, 'moved', loader(lecture({ id: 'v8', channelId: 'ch-other' })), null), (e: { code?: string }) => e.code === 'video_gone', 'a video now on another channel');
		await t.addRun({ id: 'bare', status: 'failed', error: 'no_transcript', video: 'v2' });
		await assert.rejects(adminRetryShortSuggestionRun(t.env as never, 'bare', loader(lecture({ id: 'v2' })), null), (e: { code?: string }) => e.code === 'needs_captions');
	});

	it('cancels a working run, gives its hours back and keeps it off the Errors page', async () => {
		const t = await setup();
		await t.addRun({ id: 'r1', status: 'analyzing', minutes: 60 });
		const run = await adminCancelShortSuggestionRun(t.env as never, 'r1', 'admin-7', NOW);
		assert.deepEqual({ status: run.status, error: run.error, counted: run.counted_minutes }, { status: 'failed', error: 'cancelled', counted: 0 });
		await assert.rejects(adminCancelShortSuggestionRun(t.env as never, 'r1', 'admin-7', NOW), (e: { status?: number }) => e.status === 409);
		assert.deepEqual((await t.log('r1')).map((l) => l.event), ['cancelled']);
		await flushed();
		assert.deepEqual(flagged(), []);
	});

	it('flags a run whose captions failed on the Errors page with a Run again', async () => {
		const t = await setup();
		await t.addRun({ id: 'r1', status: 'waiting_captions', video: 'v1' });
		await resumeShortSuggestionRuns(t.env as never, { id: 'cj-1', videoId: 'v1', language: 'ar', ok: false }, NOW);
		await flushed();
		assert.deepEqual(flagged(), ['short-suggest:r1']);
		const item = posted.flatMap((p) => p.events ?? []).find((e) => e.action?.key === 'short-suggest:r1');
		assert.deepEqual(item!.action!.retry, { kind: 'service', service: 'api-videos', path: '/internal/shorts/runs/retry', body: { runId: 'r1' } });
		assert.deepEqual((await t.log('r1')).map((l) => `${l.event}:${l.detail}`), ['failed:captions_failed']);
	});

	it('answers the Errors page\'s Retry, 404 when there is nothing left to retry', async () => {
		const t = await setup();
		const app = createShortsInternalRouter();
		const env = { ...t.env, videos: new Bucket({ v1: JSON.stringify(lecture()) }) };
		const post = (body: unknown) => app.request('/runs/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env as never);
		assert.equal((await post({ runId: 'nope' })).status, 404);
		assert.equal((await post({})).status, 400);
		await t.addRun({ id: 'r1', status: 'failed', error: 'ai_failed', video: 'v1' });
		const res = await post({ runId: 'r1' });
		assert.equal(res.status, 200);
		assert.deepEqual(((await res.json()) as { result: unknown }).result, { state: 'retried', status: 'waiting_audio' });
		const extract = await app.request('/extracts/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ extractId: 'nope' }) }, env as never);
		assert.equal(extract.status, 404);
	});
});
