/**
 * The videos admin's Captions jobs view (lib/captions/adminJobs.ts; search migration 0146):
 * status tabs with keyset pages, tab counts and duplicates over idx_caption_jobs_status only,
 * "Cancel duplicates" keeping the oldest job of each video, language and kind, and each job's
 * spend accumulated from the processor's reports.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { VideoObject } from '@al-ummah/shared-types';
import { adminCancelCaptionJob, adminRetryCaptionJob, cancelDuplicateCaptionJobs, decodeCursor, listAdminCaptionJobs, nextUtcMidnight, nextUtcMonth, statusesFor } from '../src/lib/captions/adminJobs';
import { onCost, readJob, type CaptionJobsEnv } from '../src/lib/captions/jobs';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2026-12-05T21:30:00.000Z');

function bucket(objects: Record<string, string> = {}) {
	return {
		objects,
		async get(key: string) {
			return key in objects ? { text: async () => objects[key] } : null;
		},
		async head(key: string) {
			return key in objects ? {} : null;
		},
		async put(key: string, value: string) {
			objects[key] = value;
		},
		async list({ prefix }: { prefix: string }) {
			return { objects: Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
		},
		async delete(keys: string | string[]) {
			for (const k of [keys].flat()) delete objects[k];
		},
	};
}

function setup() {
	const db = new SqliteD1();
	const sent: unknown[] = [];
	const env = {
		SEARCH_DB: db as unknown as D1Database,
		MEDIA_PRIVATE: bucket(),
		subtitles: bucket(),
		global_settings: bucket({ 'captions/settings.json': JSON.stringify({ monthlyBudgetUsd: 100 }) }),
		queue: { async send(m: unknown) { sent.push(m); } },
		TRANSCODE_QUEUE: { async send(m: unknown) { sent.push(m); } },
	};
	return { db, env, sent, asEnv: env as unknown as CaptionJobsEnv };
}

let n = 0;
function insert(db: SqliteD1, over: Partial<{ id: string; video: string; kind: string; language: string; status: string; provider: string; created: string; error: string | null; cost: number; requestedBy: string; waived: number; origin: string | null }> = {}) {
	const id = over.id ?? `job-${++n}`;
	db.db
		.prepare(
			`INSERT INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, source_language, source_version, replace_draft, provider, model, status, minutes_reserved, waived, origin, error, attempts, cost_usd, created_at, updated_at)
			 VALUES (?, ?, ?, 'c1', 'alice', ?, ?, ?, ?, ?, 0, ?, '@cf/openai/whisper-large-v3-turbo', ?, 0, ?, ?, ?, 1, ?, ?, ?)`,
		)
		.run(
			id,
			`${id}-key`,
			over.video ?? 'v1',
			over.requestedBy ?? 'alice',
			over.kind ?? 'translate',
			over.language ?? 'en',
			(over.kind ?? 'translate') === 'translate' ? 'ar' : null,
			(over.kind ?? 'translate') === 'translate' ? 1 : null,
			over.provider ?? 'workers-ai',
			over.status ?? 'waiting_budget',
			over.waived ?? 1,
			over.origin ?? null,
			over.error ?? null,
			over.cost ?? 0,
			over.created ?? '2026-12-01T00:00:00.000Z',
			over.created ?? '2026-12-01T00:00:00.000Z',
		);
	return id;
}

describe('admin captions jobs view', () => {
	it('lists a tab newest first in keyset pages, with counts, duplicates, the daily cap and the reset', async () => {
		const { db, asEnv } = setup();
		for (let i = 0; i < 5; i++) insert(db, { id: `w${i}`, video: `v${i}`, status: 'waiting_budget', created: `2026-12-0${i + 1}T00:00:00.000Z` });
		insert(db, { id: 'f1', status: 'failed', error: 'translation_failed', video: 'vf' });
		insert(db, { id: 'r1', status: 'ready', video: 'vr', cost: 0.0123 });
		insert(db, { id: 't1', status: 'translating', video: 'vt' });
		db.db.prepare(`INSERT INTO search_videos (id, payload) VALUES ('v4', ?)`).run(JSON.stringify({ title: 'Friday talk' }));

		const first = await listAdminCaptionJobs(asEnv, { filter: 'waiting_budget', limit: 2 }, NOW);
		assert.deepEqual(first.jobs.map((j) => j.id), ['w4', 'w3']);
		assert.equal(first.jobs[0]!.videoTitle, 'Friday talk');
		assert.equal(first.jobs[1]!.videoTitle, null);
		assert.ok(first.nextCursor && decodeCursor(first.nextCursor));
		const second = await listAdminCaptionJobs(asEnv, { filter: 'waiting_budget', limit: 2, cursor: first.nextCursor }, NOW);
		assert.deepEqual(second.jobs.map((j) => j.id), ['w2', 'w1']);
		const third = await listAdminCaptionJobs(asEnv, { filter: 'waiting_budget', limit: 2, cursor: second.nextCursor }, NOW);
		assert.deepEqual(third.jobs.map((j) => j.id), ['w0']);
		assert.equal(third.nextCursor, null);

		assert.deepEqual(first.counts, { waiting_budget: 5, failed: 1, ready: 1, translating: 1 });
		assert.equal(first.dailyCapUsd, 3.33, '$100 a month: $3.33 a day');
		assert.equal(first.monthlyBudgetUsd, 100);
		assert.equal(first.dailyShare, 30);
		assert.equal(first.resetsAt, '2026-12-06T00:00:00.000Z');

		const active = await listAdminCaptionJobs(asEnv, { filter: 'active' }, NOW);
		assert.deepEqual(active.jobs.map((j) => j.id).sort(), ['t1', 'w0', 'w1', 'w2', 'w3', 'w4']);
		const ready = await listAdminCaptionJobs(asEnv, { filter: 'ready' }, NOW);
		assert.equal(ready.jobs[0]!.costUsd, 0.0123);
		assert.equal(ready.jobs[0]!.attempts, 1);
		assert.equal((await listAdminCaptionJobs(asEnv, { filter: 'all' }, NOW)).jobs.length, 8);
		assert.equal((await listAdminCaptionJobs(asEnv, { filter: 'all', limit: 1000 }, NOW)).jobs.length, 8, 'a page is at most 100');
	});

	it('splits the jobs waiting for the budget by kind and who started them, a person’s first; each job says who started it', async () => {
		const { db, asEnv } = setup();
		// Imported translations from before the origin column (waived, by an admin)
		for (let i = 0; i < 3; i++) insert(db, { id: `imp${i}`, video: `old${i}`, requestedBy: 'usr_admin', waived: 1 });
		insert(db, { id: 'imp-new', video: 'old9', requestedBy: 'usr_admin', waived: 1, origin: 'import' });
		insert(db, { id: 'auto1', video: 'a1', kind: 'transcribe', requestedBy: 'system:auto-captions', waived: 1 });
		insert(db, { id: 'mine', video: 'new', kind: 'transcribe', requestedBy: 'usr_owner', waived: 0, origin: 'person' });
		insert(db, { id: 'done', video: 'd', kind: 'transcribe', requestedBy: 'usr_owner', waived: 0, origin: 'person', status: 'ready' });
		// A bulk run's jobs are stored as a person's and shown as their own level
		for (let i = 0; i < 2; i++) insert(db, { id: `run${i}`, video: `b${i}`, kind: 'transcribe', requestedBy: 'usr_owner', waived: 0, origin: 'person' });
		db.db.prepare("UPDATE caption_jobs SET bulk_run = 1 WHERE id LIKE 'run%'").run();
		const page = await listAdminCaptionJobs(asEnv, { filter: 'waiting_budget' }, NOW);
		assert.deepEqual(page.waitingByKind, [
			{ kind: 'transcribe', origin: 'person', count: 1 },
			{ kind: 'transcribe', origin: 'bulk', count: 2 },
			{ kind: 'transcribe', origin: 'auto', count: 1 },
			{ kind: 'translate', origin: 'import', count: 4 },
		]);
		const byId = Object.fromEntries(page.jobs.map((j) => [j.id, j]));
		assert.equal(byId.mine!.origin, 'person');
		assert.equal(byId.mine!.requestedBy, 'usr_owner');
		assert.equal(byId.run0!.origin, 'bulk');
		assert.equal(byId.imp0!.origin, 'import');
		assert.equal(byId.auto1!.origin, 'auto');
		// Nothing waits: no groups
		assert.deepEqual((await listAdminCaptionJobs(setup().asEnv, { filter: 'active' }, NOW)).waitingByKind, []);
	});

	it('with no daily limit (Captions & translation › Budget), the cap is the month and waiting jobs resume on the 1st', async () => {
		const { db, asEnv } = setup();
		db.db.prepare(`INSERT INTO caption_settings (path, value, updated_by, updated_at) VALUES ('budgetDailyShare', 'null', 'usr_admin1', '2026-12-01T00:00:00.000Z')`).run();
		const page = await listAdminCaptionJobs(asEnv, { filter: 'waiting_budget' }, NOW);
		assert.equal(page.dailyShare, null);
		assert.equal(page.dailyCapUsd, 100, 'the whole month');
		assert.equal(page.resetsAt, nextUtcMonth(NOW));
		assert.equal(nextUtcMonth(new Date('2026-12-31T23:59:00.000Z')), '2027-01-01T00:00:00.000Z');
	});

	it('a bad cursor starts from the top', async () => {
		const { db, asEnv } = setup();
		insert(db, { id: 'a' });
		assert.deepEqual((await listAdminCaptionJobs(asEnv, { filter: 'active', cursor: 'not-a-cursor' }, NOW)).jobs.map((j) => j.id), ['a']);
	});

	it('every query of the view reads the status index, never the whole table', async () => {
		const { db, asEnv } = setup();
		insert(db, { id: 'a', video: 'v1' });
		insert(db, { id: 'b', video: 'v1', provider: 'deepl', created: '2026-12-02T00:00:00.000Z' });
		db.trace = [];
		for (const filter of ['active', 'waiting_budget', 'failed', 'ready', 'cancelled', 'all'] as const) {
			const page = await listAdminCaptionJobs(asEnv, { filter, limit: 1 }, NOW);
			if (page.nextCursor) await listAdminCaptionJobs(asEnv, { filter, limit: 1, cursor: page.nextCursor }, NOW);
		}
		await cancelDuplicateCaptionJobs(asEnv, NOW);
		const listing = db.trace.filter((q) => /FROM caption_jobs\s+WHERE status IN/.test(q.sql));
		assert.ok(listing.length >= 12);
		for (const q of listing) {
			const plan = db.plan(q).join(' | ');
			// The tab queries read the status index; a group's own rows the video index
			assert.match(plan, /SEARCH caption_jobs USING (COVERING )?INDEX idx_caption_jobs_(status|video)/, `${q.sql}\n${plan}`);
			if (!/video_id = \?/.test(q.sql)) assert.match(plan, /idx_caption_jobs_status/, `${q.sql}\n${plan}`);
			assert.doesNotMatch(plan, /SCAN caption_jobs(?! USING)/, plan);
		}
	});

	it('Cancel duplicates keeps the oldest active job of each video, language and kind', async () => {
		const { db, asEnv } = setup();
		const oldest = insert(db, { video: 'v1', language: 'en', created: '2026-12-01T00:00:00.000Z' });
		const dupA = insert(db, { video: 'v1', language: 'en', provider: 'deepl', created: '2026-12-02T00:00:00.000Z' });
		const dupB = insert(db, { video: 'v1', language: 'en', status: 'queued', created: '2026-12-03T00:00:00.000Z' });
		const otherLang = insert(db, { video: 'v1', language: 'fr' });
		const otherKind = insert(db, { video: 'v1', language: 'en', kind: 'transcribe', status: 'transcribing' });
		const finished = insert(db, { video: 'v1', language: 'en', status: 'failed', created: '2026-11-01T00:00:00.000Z' });
		const writing = insert(db, { video: 'v2', language: 'en', created: '2026-12-01T00:00:00.000Z' });
		const writingDup = insert(db, { video: 'v2', language: 'en', status: 'postprocessing', created: '2026-12-02T00:00:00.000Z' });
		db.db.prepare('UPDATE caption_jobs SET updated_at = ? WHERE id = ?').run(NOW.toISOString(), writingDup);

		assert.equal((await listAdminCaptionJobs(asEnv, { filter: 'active' }, NOW)).duplicates, 3);
		const out = await cancelDuplicateCaptionJobs(asEnv, NOW);
		assert.deepEqual(out.jobIds.sort(), [dupA, dupB].sort());
		assert.equal(out.cancelled, 2);
		assert.equal(out.skipped, 1, 'a job writing its draft is too late to cancel');
		assert.equal(out.remaining, 0);
		for (const id of [oldest, otherLang, otherKind, writing]) assert.notEqual((await readJob(asEnv, id))!.status, 'cancelled', id);
		assert.equal((await readJob(asEnv, finished))!.status, 'failed');
		assert.equal((await readJob(asEnv, dupA))!.status, 'cancelled');
		assert.equal((await listAdminCaptionJobs(asEnv, { filter: 'active' }, NOW)).duplicates, 1);
	});

	it('Cancel and Retry of one job: cancel only active ones, retry only failed ones', async () => {
		const { db, env, asEnv } = setup();
		const active = insert(db, { status: 'waiting_budget' });
		const failed = insert(db, { status: 'failed', error: 'translation_failed', video: 'v9', language: 'de' });
		env.subtitles.objects['drafts/v9/ar.json'] = JSON.stringify({ version: 1 });
		assert.equal((await adminCancelCaptionJob(asEnv, active, NOW)).status, 'cancelled');
		await assert.rejects(adminCancelCaptionJob(asEnv, 'nope', NOW), /job_not_found/);
		await assert.rejects(adminRetryCaptionJob(asEnv, active, async () => null, NOW), /job_not_failed/);
		await assert.rejects(adminRetryCaptionJob(asEnv, failed, async () => null, NOW), /video_gone/);
		const video = { id: 'v9', userId: 'alice', channelId: 'c1', title: 'A talk' } as VideoObject;
		const retried = await adminRetryCaptionJob(asEnv, failed, async (id) => (id === 'v9' ? video : null), NOW);
		assert.equal(retried.status, 'queued');
	});

	it('adds each step\'s spend to the job, whatever its state', async () => {
		const { db, asEnv } = setup();
		const id = insert(db, { status: 'translating' });
		assert.equal(await onCost(asEnv, id, 0.0011), true);
		assert.equal(await onCost(asEnv, id, 0.0022), true);
		db.db.prepare("UPDATE caption_jobs SET status = 'cancelled' WHERE id = ?").run(id);
		assert.equal(await onCost(asEnv, id, 0.001), true, 'spent before the cancel reached the processor');
		const row = db.db.prepare('SELECT cost_usd FROM caption_jobs WHERE id = ?').get(id) as { cost_usd: number };
		assert.ok(Math.abs(row.cost_usd - 0.0043) < 1e-12);
		assert.equal(await onCost(asEnv, 'gone', 0.001), false);
		await assert.rejects(onCost(asEnv, id, -1), /invalid_cost/);
	});

	it('tabs name their statuses; the reset is the next 00:00 UTC', () => {
		assert.deepEqual([...statusesFor('active')], ['queued', 'waiting_budget', 'extracting', 'transcribing', 'translating', 'postprocessing']);
		assert.deepEqual([...statusesFor('failed')], ['failed']);
		assert.equal(statusesFor('all').length, 9);
		assert.equal(nextUtcMidnight(new Date('2026-12-31T23:59:59.000Z')), '2027-01-01T00:00:00.000Z');
		assert.equal(nextUtcMidnight(new Date('2026-12-05T00:00:00.000Z')), '2026-12-06T00:00:00.000Z');
	});
});
