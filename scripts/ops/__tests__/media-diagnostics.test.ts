import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_SQL, CAPTIONS_SQL, captionSettingFacts, REPORTS_D1, SETTINGS_BUCKET, COST_INPUT_SQL, namesFor, percentile, SEARCH_D1, SLOWEST_STARTS_SQL, START_TIMES_SQL, startTimeSummary, STATUS_SQL, recordFacts } from '../media-diagnostics.ts';
import { readFileSync } from 'node:fs';

test('production names are the al-ummah media resources only', () => {
	const n = namesFor('production');
	assert.equal(n.media, 'al-ummah-now-media');
	assert.equal(n.queue, 'al-ummah-now-transcode');
	assert.equal(n.dlq, 'al-ummah-now-transcode-dlq');
	assert.equal(n.videos, 'videos');
	assert.equal(n.admin, 'al-ummah-admin-api');
});

test('stage names carry the -stage suffix', () => {
	const n = namesFor('stage');
	assert.equal(n.media, 'al-ummah-now-media-stage');
	assert.equal(n.queue, 'al-ummah-now-transcode-stage');
	assert.equal(n.dlq, 'al-ummah-now-transcode-dlq-stage');
});

test('start times: nearest-rank percentiles and a summary without ids', () => {
	assert.equal(percentile([], 50), null);
	assert.equal(percentile([1000, 2000, 3000, 4000], 50), 2000);
	assert.equal(percentile([1000, 2000, 3000, 4000], 95), 4000);
	assert.equal(startTimeSummary([4000, 1000, 2000, 3000]), '4 transcodes: p50 2.0 s, p95 4.0 s, fastest 1.0 s, slowest 4.0 s');
	assert.equal(startTimeSummary([]), 'no transcodes started in the last 30 days');
});

test('start times read only: one SELECT, first attempts, and the D1 ids are the api-videos search databases', () => {
	assert.match(START_TIMES_SQL, /^SELECT /);
	assert.match(SLOWEST_STARTS_SQL, /^SELECT [\s\S]* LIMIT 3$/);
	assert.doesNotMatch(SLOWEST_STARTS_SQL, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|title|user)/i);
	assert.doesNotMatch(START_TIMES_SQL, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|video_id|job_id)\b/i);
	const root = new URL('../../../apps/api-videos/', import.meta.url);
	const prod = readFileSync(new URL('wrangler.jsonc', root), 'utf8');
	assert.ok(prod.includes(SEARCH_D1.production) && prod.includes(SEARCH_D1.stage));
	assert.ok(readFileSync(new URL('wrangler.qa.jsonc', root), 'utf8').includes(SEARCH_D1.qa));
});

test('cost inputs are read-only aggregates without ids', () => {
	for (const sql of Object.values(COST_INPUT_SQL)) {
		assert.match(sql, /^SELECT /);
		assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|video_id|job_id|user)/i);
	}
});

test('status mode is read-only, bounded and names no person', () => {
	for (const [name, sql] of Object.entries(STATUS_SQL)) {
		assert.match(sql, /^SELECT /, name);
		assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|title|owner_id|channel_id|user)\b/i, name);
		if (name !== 'counts') assert.match(sql, /LIMIT \d+$/, name);
	}
});

test('a record is read for its processing state only', () => {
	const facts = recordFacts({ title: 'Secret title', userId: 'u1', channelId: 'c1', originalFilename: '/Users/x/a.mp4', uploadStatus: 'processing', r2: { status: 'queued', jobId: 'j', queuedAt: 't' }, media: { providers: { r2: { status: 'pending', ref: 'x' } } }, processingCheck: { outcome: 'pending', loopId: 'l' } });
	const text = JSON.stringify(facts);
	for (const hidden of ['Secret title', 'u1', 'c1', 'a.mp4', '"ref"', 'loopId']) assert.ok(!text.includes(hidden), hidden);
	assert.equal((facts.r2 as { status: string }).status, 'queued');
	assert.deepEqual(recordFacts(null), { record: 'missing' });
});

test('captions mode is read only: SELECTs through the status index and the day keys, on the right databases', () => {
	for (const sql of [...Object.values(CAPTIONS_SQL), ...Object.values(BUDGET_SQL)]) {
		assert.match(sql, /^SELECT /);
		assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|PRAGMA|title|email)\b/i);
	}
	// No full scan of caption_jobs: every query filters on status (idx_caption_jobs_status)
	for (const sql of Object.values(CAPTIONS_SQL)) assert.match(sql, /WHERE status (IN|NOT IN|=) /);
	for (const sql of Object.values(BUDGET_SQL)) assert.match(sql, /WHERE day >= date\('now', '-21 days'\)/);
	const root = new URL('../../../apps/', import.meta.url);
	const prod = readFileSync(new URL('processor/wrangler.jsonc', root), 'utf8');
	assert.ok(prod.includes(REPORTS_D1.production) && prod.includes(REPORTS_D1.stage));
	assert.ok(readFileSync(new URL('processor/wrangler.qa.jsonc', root), 'utf8').includes(REPORTS_D1.qa));
	const api = readFileSync(new URL('api-videos/wrangler.jsonc', root), 'utf8');
	assert.ok(api.includes(`"${SETTINGS_BUCKET.production}"`) && api.includes(`"${SETTINGS_BUCKET.stage}"`));
	assert.ok(readFileSync(new URL('api-videos/wrangler.qa.jsonc', root), 'utf8').includes(`"${SETTINGS_BUCKET.qa}"`));
});

test('caption settings facts: the budget numbers and switches only', () => {
	assert.deepEqual(captionSettingFacts({ monthlyBudgetUsd: 100, translation: { enabled: true, provider: 'deepl', model: 'm', deeplLanguages: ['en', 'fr'], secret: 'x' }, inline: { monthlyBudgetUsd: 20 } }), {
		monthlyBudgetUsd: 100, dailyBudgetUsd: 3.33, translation: { enabled: true, provider: 'deepl', model: 'm', deeplLanguages: 2 }, inlineMonthlyBudgetUsd: 20,
	});
	assert.match(String(captionSettingFacts(null).settings), /^missing/);
});
