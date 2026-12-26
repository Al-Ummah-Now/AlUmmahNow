import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ALL_SQL, LATEST_EVENT_SQL, ERROR_REF_SQL, RECENT_REFS_SQL, REPORTS_D1, REVIEW_CHECKS_SQL, REVIEW_DECIDED_SQL, REVIEW_RECORDED_SQL, REVIEW_WAITING_SQL, TEXT_CHECKS_SQL, adminWebRefsLine, endedLines, errorRefLookupLine, failureKind, originLine, reviewFailures, reviewLines, scriptsFor, textLines, topFrames, uaFamily } from '../prod-errors.ts';
import { pathOf } from '../restricted.ts';

test('every statement is a bounded SELECT on indexed columns, no LIKE', () => {
	for (const sql of ALL_SQL) {
		assert.match(sql, /^\s*SELECT\b/i);
		assert.match(sql, /\bLIMIT \d+/);
		assert.doesNotMatch(sql, /\bLIKE\b|\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE)\b/i);
	}
});

test('reads only the reports D1 of production and stage', () => {
	assert.deepEqual(Object.keys(REPORTS_D1).sort(), ['production', 'stage']);
});

test('stage scripts carry -stage, production none', () => {
	for (const s of Object.values(scriptsFor('production')).flat()) assert.doesNotMatch(s, /stag/);
	for (const [app, s] of Object.entries(scriptsFor('stage'))) assert.ok(s.every((x) => /-stag(e|ing)$/.test(x)), app);
	assert.ok(scriptsFor('production').auth!.includes('al-ummah-now-auth'));
});

test('topFrames prefers app frames', () => {
	const stack = 'Error: x\n    at node_modules/hono/a.js:1\n    at handler (src/index.ts:10:5)\n    at y (src/lib/z.ts:2:1)';
	assert.deepEqual(topFrames(stack, 2), ['at handler (src/index.ts:10:5)', 'at y (src/lib/z.ts:2:1)']);
	assert.deepEqual(topFrames(null), []);
});

test('originLine prints the origin compactly', () => {
	assert.equal(originLine(JSON.stringify({ surface: 'android', appVersion: '1.4.0', device: 'phone', country: 'EG', source: 'search:google', referrerHost: 'www.google.com', entry: '/:locale/video/:id' })), 'android 1.4.0 · phone · EG · search:google (www.google.com) · /:locale/video/:id');
	assert.equal(originLine('nope'), '–');
});

test('--paths prints a path without host, query or fragment', () => {
	assert.equal(pathOf('https://auth.alummahnow.net/passkeys/register/verify?lang=ar#x'), '/passkeys/register/verify');
	assert.equal(pathOf('/account/passkeys'), '/account/passkeys');
	assert.equal(pathOf(undefined), '');
});

test('--paths prints the browser family only, never the User-Agent', () => {
	assert.equal(uaFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'Safari/iOS');
	assert.equal(uaFamily('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'), 'Chrome/Android');
	assert.equal(uaFamily('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge/Windows');
	assert.equal(uaFamily(undefined), '');
});

test('the sealed report lists validated admin-web references, including those with no saved sample', () => {
	assert.equal(adminWebRefsLine([{ ref: 'ERR-P5J8-RT66' }, { ref: 'ERR-X1W2-P3Q4' }, { ref: 'not a reference' }]),
	  '- recent references: ERR-P5J8-RT66, ERR-X1W2-P3Q4');
	assert.equal(adminWebRefsLine([]), null);
});

test('a stored Delivery boundary reference is searchable in the sealed report without an event sample', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(readFileSync(new URL('../../../apps/admin-api/migrations/0012_error_groups.sql', import.meta.url), 'utf8'));
		db.exec('ALTER TABLE error_events ADD COLUMN context_json TEXT');
		const seen = '2026-12-01T01:53:05.841Z';
		db.prepare(`INSERT INTO error_groups (id, fingerprint, environment, app, kind, message, route, first_seen, last_seen, updated_at)
		 VALUES ('eg_0000000000000001', 'fingerprint', 'production', 'admin-web', 'boundary', 'Error in input stream', '/delivery', ?, ?, ?)`).run(seen, seen, seen);
		db.prepare("INSERT INTO error_refs (ref, group_id, created_at) VALUES (?, 'eg_0000000000000001', ?)").run('ERR-P5J8-RT66', seen);
		assert.equal(adminWebRefsLine(db.prepare(RECENT_REFS_SQL).all('eg_0000000000000001', seen)), '- recent references: ERR-P5J8-RT66');
		const match = db.prepare(ERROR_REF_SQL);
		assert.match(errorRefLookupLine(match.get('ERR-P5J8-RT66', 'production')) ?? '', /ERR-P5J8-RT66.*admin-web.*boundary on \/delivery/);
		assert.equal(errorRefLookupLine(match.get('ERR-P5J8-RT66', 'stage')), null);
		db.exec("UPDATE error_groups SET route = '/api/csam/private'");
		assert.equal(errorRefLookupLine(match.get('ERR-P5J8-RT66', 'production')), null);
	} finally {
		db.close();
	}
});

test('the sealed report reads the upstream hop from the stored import error sample', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(readFileSync(new URL('../../../apps/admin-api/migrations.schema.snapshot.sql', import.meta.url), 'utf8'));
		db.exec("PRAGMA foreign_keys = OFF");
		db.prepare(`INSERT INTO error_events (id, group_id, ref, kind, occurred_at, received_at, message, route, status, context_json)
			VALUES ('sample', 'group', 'ref', 'http', 'now', 'now', 'HTTP 503', '/api/admin/import/items/item', 503, ?)`)
			.run(JSON.stringify({ upstream: { service: 'r2', status: 503 } }));
		const row = db.prepare(LATEST_EVENT_SQL).get('group');
		assert.equal(row?.import_hop, 'r2');
		assert.equal(row?.upstream_status, 503);
	} finally {
		db.close();
	}
});

test('runs the runtime ended are listed with their time; normal ends and closed connections are not', () => {
	const row = (status: string, requests: number) => ({ dimensions: { scriptName: 'w', status, datetimeHour: '2026-12-24T21:00:00Z' }, sum: { requests }, quantiles: { cpuTimeP99: 30_000_400, wallTimeP99: 61_000_000 } });
	assert.deepEqual(endedLines([row('success', 900), row('clientDisconnected', 5), row('exceededResources', 4)]), [
		'- 2026-12-24T21:00:00Z w exceededResources ×4 (cpu p99 30000 ms, wall p99 61000 ms)',
	]);
});

test('the video review figures: what was held, by what a person decided, and never a reserved item', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(readFileSync(new URL('../../../apps/admin-api/migrations.schema.snapshot.sql', import.meta.url), 'utf8'));
		db.exec('PRAGMA foreign_keys = OFF');
		const review = (id: string, o: { decision?: string; route?: string; escalate?: number; at?: string; mode?: string; version?: string } = {}) => {
			const at = o.at ?? '2026-12-20T00:00:00Z';
			db.prepare(`INSERT INTO content_reviews (id, subject_type, subject_id, status, mode, route, hold_cause, escalate, checked_at, decision, decided_at, created_at, updated_at, prompt_version)
				VALUES (?, 'video', ?, ?, ?, ?, 'risk', ?, ?, ?, ?, ?, ?, ?)`).run(id, `v-${id}`, o.mode === 'shadow' ? 'shadow' : o.decision ? 'approved' : 'in_review', o.mode ?? 'enforce', o.route ?? 'hold', o.escalate ?? 0, at, o.decision ?? null, o.decision ? at : null, at, at, o.version ?? 'video-review-v1');
		};
		let n = 0;
		const finding = (review: string, source: string, category: string, score: number, model = 'first') =>
			db.prepare(`INSERT INTO content_review_findings (id, review_id, source, category, score, model, created_at) VALUES (?, ?, ?, ?, ?, ?, 'x')`).run(`f${n++}`, review, source, category, score, model);
		review('a', { decision: 'approve' });
		finding('a', 'frame', 'disturbing', 0.17);
		finding('a', 'frame', 'disturbing', 0.12);
		finding('a', 'transcript', 'sexual_explicit_language', 1, 'text');
		review('b', { decision: 'approve' });
		finding('b', 'frame', 'disturbing', 0.3);
		review('c', { decision: 'reject' });
		finding('c', 'frame', 'gore', 0.9);
		review('d');
		finding('d', 'frame', 'disturbing', 0.11);
		finding('d', 'frame', 'minor_present', 0.9);
		// Escalated: marked, for the sealed part
		review('x', { decision: 'approve', escalate: 1 });
		finding('x', 'transcript', 'violent_extremism', 0.5, 'text');
		// None of these count: about a minor, too old, let through, under a takedown
		review('e', { decision: 'approve', escalate: 1 });
		review('old', { decision: 'approve', at: '2026-01-01T00:00:00Z' });
		review('passed', { decision: 'approve', route: 'approve' });
		review('case', { decision: 'approve' });
		for (const id of ['e', 'old', 'passed', 'case']) finding(id, 'frame', 'sexual', 0.9);
		finding('e', 'frame', 'minor_present', 0.9);
		db.prepare(`INSERT INTO csam_cases (id, matched_url, url_key, source, status, item_type, item_id, detected_at, created_by, created_at, updated_at) VALUES ('t', 'u', 'u', 'paste', 'contained', 'video', 'v-case', 'x', 'x', 'x', 'x')`).run();

		const since = '2026-11-01T00:00:00Z';
		const decided = db.prepare(REVIEW_DECIDED_SQL).all(since).map((r) => ({ ...r }));
		assert.deepEqual(decided.find((r) => r.category === 'disturbing'), { decision: 'approve', escalate: 0, version: 'video-review-v1', source: 'frame', category: 'disturbing', model: 'first', n: 2, low: 1, mid: 1, high: 0, alone: 1 });
		assert.deepEqual(decided.map((r) => r.category).sort(), ['disturbing', 'gore', 'sexual_explicit_language', 'violent_extremism']);
		assert.equal(decided.find((r) => r.category === 'violent_extremism')?.escalate, 1);
		review('s1', { mode: 'shadow' });
		finding('s1', 'frame', 'disturbing', 0.17);
		review('s2', { mode: 'shadow', route: 'approve' });
		const recorded = db.prepare(REVIEW_RECORDED_SQL).all(since).map((r) => ({ ...r }));
		assert.deepEqual(recorded.map((r) => [r.decision, r.category, r.n, r.low, r.alone]), [['recorded', 'disturbing', 1, 1, 1]]);
		review('new', { mode: 'shadow', version: 'video-review-v3' });
		finding('new', 'frame', 'disturbing', 0.5);
		assert.deepEqual(db.prepare(REVIEW_RECORDED_SQL).all(since).map((r) => [r.version, r.n]).sort(), [['video-review-v1', 1], ['video-review-v3', 1]]);
		const waiting = db.prepare(REVIEW_WAITING_SQL).all().map((r) => ({ ...r }));
		assert.deepEqual(waiting.map((r) => [r.decision, r.category, r.n]), [['waiting', 'disturbing', 1]]);
		const checks = db.prepare(REVIEW_CHECKS_SQL).all(since).map((r) => ({ ...r }));
		assert.deepEqual(checks.map((r) => [r.mode, r.route, r.n]).sort(), [['enforce', 'approve', 1], ['enforce', 'hold', 1], ['enforce', 'hold', 4], ['shadow', 'approve', 1], ['shadow', 'hold', 1], ['shadow', 'hold', 1]]);
		assert.ok(reviewLines(checks, decided).includes('- approve: frame disturbing by first, version video-review-v1, 2 reviews; best score under 0.2: 1, 0.2 to 0.5: 1, from 0.5: 0; the only reason in 1'));

		for (const [sql, index] of [[REVIEW_CHECKS_SQL, 'idx_content_reviews_checked'], [REVIEW_DECIDED_SQL, 'idx_content_reviews_decided'], [REVIEW_RECORDED_SQL, 'idx_content_reviews_checked'], [REVIEW_WAITING_SQL, 'idx_content_reviews_queue']] as const) {
			const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes('?1') ? [since] : [])).map((r) => String(r.detail)).join('\n');
			assert.match(plan, new RegExp(`SEARCH r USING INDEX ${index}`), plan);
			assert.doesNotMatch(plan, /SCAN (r|f|m|tc)\b/, plan);
		}
	} finally {
		db.close();
	}
});

test('the figures of titles and comments: by category and answer, nothing about a child or under a takedown', () => {
	const db = new DatabaseSync(':memory:');
	try {
		db.exec(readFileSync(new URL('../../../apps/admin-api/migrations.schema.snapshot.sql', import.meta.url), 'utf8'));
		db.exec('PRAGMA foreign_keys = OFF');
		let n = 0;
		const signal = (decision: string, scores: Record<string, number>, o: { status?: string; subject?: string; at?: string } = {}) =>
			db.prepare(`INSERT INTO moderation_signals (id, subject_type, subject_id, surface, language, categories_json, top_category, decision, review_status, created_at, prompt_version) VALUES (?, 'video', ?, 'video_metadata', 'ar', ?, ?, ?, ?, ?, 'mod-v1')`)
				.run(`s${n++}`, o.subject ?? `v${n}`, JSON.stringify(scores), Object.keys(scores)[0] ?? null, decision, o.status ?? 'pending', o.at ?? '2026-12-20T00:00:00Z');
		signal('would_flag', { S7: 1 }, { status: 'disagreed' });
		signal('would_flag', { S7: 1 });
		signal('none', { spam: 0.1 }, { status: 'n/a' });
		// None of these count: about a child, too old, under a takedown
		signal('would_flag', { S1: 1, S4: 1 });
		signal('would_flag', { S1: 1 }, { at: '2026-01-01T00:00:00Z' });
		signal('would_flag', { S1: 1 }, { subject: 'v-case' });
		db.prepare(`INSERT INTO csam_cases (id, matched_url, url_key, source, status, item_type, item_id, detected_at, created_by, created_at, updated_at) VALUES ('t', 'u', 'u', 'paste', 'contained', 'video', 'v-case', 'x', 'x', 'x', 'x')`).run();
		const since = '2026-11-01T00:00:00Z';
		const rows = db.prepare(TEXT_CHECKS_SQL).all(since).map((r) => ({ ...r }));
		assert.deepEqual(rows.map((r) => [r.outcome, r.category, r.answer, r.mode, r.n]).sort(), [['flagged', 'S7', 'waiting', 'recorded', 1], ['flagged', 'S7', 'wrong', 'recorded', 1], ['passed', null, null, 'acting', 1]]);
		assert.ok(textLines(rows).includes('- video_metadata ar: flagged S7 (recorded, wrong), version mod-v1 ×1'));
		const plan = db.prepare(`EXPLAIN QUERY PLAN ${TEXT_CHECKS_SQL}`).all(since).map((r) => String(r.detail)).join('\n');
		assert.match(plan, /SEARCH s USING INDEX idx_modsig_created/, plan);
	} finally {
		db.close();
	}
});

test('failed steps of the video review are counted by why and what followed, without their text', () => {
	const kinds: Array<[unknown, string]> = [
		['frames: no answer within 60 s', 'timeout'], ['@cf/a/b: 3046: Request timeout', 'timeout'], ['@cf/a/b: 3040: Capacity temporarily exceeded', 'rate_limit'], ['@cf/a/b: 429 Too Many Requests', 'rate_limit'],
		['@cf/a/b: 502 Bad Gateway', 'server_error'], ['Text policy returned an unreadable verdict', 'unreadable_answer'], ['frame could not be read', 'media'], [{ message: 'odd' }, 'other'], [undefined, 'other'],
	];
	for (const [error, kind] of kinds) assert.equal(failureKind(error), kind, String(error));
	const line = (msg: string, error?: string) => ({ source: { level: 'warn', app: 'processor', msg, error } });
	assert.deepEqual(
		reviewFailures([line('[Review] Check interrupted, will go on', 'audio: no answer within 180 s'), line('[Review] Check interrupted, will go on', 'frame: no answer within 60 s'), line('[Review] Check failed for good; held for a person', '502'), line('[Review] Checked'), { source: 'text' }]),
		[{ then: 'went_on', kind: 'timeout', n: 2 }, { then: 'gave_up', kind: 'server_error', n: 1 }],
	);
});
