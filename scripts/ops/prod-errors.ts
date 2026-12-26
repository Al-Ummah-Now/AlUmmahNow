/**
 * Read-only report of the errors one environment recorded (production or stage).
 *
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node --experimental-strip-types scripts/ops/prod-errors.ts \
 *     --env production [--hours 72] [--paths /passkeys/,/account/passkeys] [--ref ERR-XXXX-XXXX] [--sealed report.sealed.json] [--summary summary.json]
 *
 * --paths: also list every request whose path contains one of the
 * comma-separated substrings (time, method, path without query, status,
 * outcome, browser family) with the log lines of those requests (sealed report
 * only). The workflow input itself is public: never put an id or a name in it.
 *
 * Two outputs:
 *  - stdout (the workflow log and summary, which are public): the allow list of public-report.ts only, i.e. app,
 *    group id, kind, error class, route template, status, counts and times;
 *  - --sealed <file>: the full report, encrypted (seal.ts; open-report.ts opens it). Without --sealed it is
 *    dropped. It holds the error groups with their latest sample, the open "needs action" items, failed cost
 *    runs, and warn/error lines from Workers Observability; credentials, emails and addresses are scrubbed.
 *
 * D1 is read through the Cloudflare API with SELECT-only statements on indexed columns
 * (error_groups.last_seen, error_events (group_id, occurred_at), error_actions (status, updated_at),
 * content_reviews.checked_at, .decided_at and .status, content_review_findings.review_id, moderation_signals.created_at),
 * each bounded by LIMIT. No app endpoint is called and nothing is changed.
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { publicErrors, publicSummary, type ErrorsData, type ReviewAgreementRow, type ReviewFailureRow, type TextCheckRow } from './public-report.ts';
import { type LeftOut, leftOutLine, messageTemplate, placed, placeLog, requestPath, restrictedPath, unrestricted } from './restricted.ts';
import { clip, scrub } from './scrub.ts';
import { safeReleaseReason } from '../../apps/admin-api/src/lib/release-notes-reason.ts';
import { noCaseAboutReviewSql, noCaseAboutSignalSql } from '../../packages/shared-types/src/csam.ts';
import { seal } from './seal.ts';

const API = 'https://api.cloudflare.com/client/v4';

export type EnvName = 'production' | 'stage';

/** admin-api's reports D1 (error tables), from apps/admin-api/wrangler.jsonc. */
export const REPORTS_D1: Record<EnvName, string> = {
	production: '2fe2689c-3728-4838-955c-1cbea4656514',
	stage: '22941095-7728-4d99-9612-a353007584f4',
};

/** cost-monitor's D1 (collector runs, cost jobs), from apps/cost-monitor/wrangler.jsonc. */
export const COSTS_D1: Record<EnvName, string> = {
  production: 'c5b83896-a02c-4d72-b9d6-8103874e8f2b',
  stage: '5e8e148e-f445-44f7-bcc2-f66d846603fb',
};

/** Failed or partial collector runs (idx_collector_runs_started); detail holds counts and error text only. */
export const COLLECTOR_RUNS_SQL = `SELECT kind, started_at, status, queries, rows_written, substr(detail, 1, 700) AS detail FROM collector_runs
 WHERE started_at >= ?1 AND status IN ('failed', 'partial') ORDER BY started_at DESC LIMIT 12`;

/** Failed cost jobs (idx_cost_job_runs_started). */
export const COST_JOB_RUNS_SQL = `SELECT job, started_at, status, attempts, substr(detail, 1, 400) AS detail FROM cost_job_runs
 WHERE started_at >= ?1 AND status = 'failed' ORDER BY started_at DESC LIMIT 20`;

/** Worker script names per environment (apps/* wrangler configs and AlUmmahNowAuth apps/*). */
export function scriptsFor(env: EnvName): Record<string, string[]> {
	const s = env === 'stage' ? '-stage' : '';
	return {
		web: env === 'stage' ? ['al-ummah-now-stage', 'al-ummah-now-staging'] : ['al-ummah-now-production'],
		'admin-web': [`al-ummah-admin-web${s}`],
		'api-videos': [`videos${s}`],
		'admin-api': [`al-ummah-admin-api${s}`],
		media: [`al-ummah-now-media${s}`],
		processor: [`al-ummah-now-processor${s}`],
		websocket: [`al-ummah-now-comms${s}`],
		scheduler: [`al-ummah-scheduler${s}`],
		auth: [`al-ummah-now-auth${s}`, `al-ummah-now-auth-admin${s}`, `al-ummah-now-profile${s}`],
	};
}

/** Items of child safety reports and cases (shared-types isChildSafetyErrorKey): never in this report. */
const SUPER_ADMINS_ONLY = "cs.item_key GLOB 'child-safety-*' OR cs.item_key GLOB 'csam[-:]*'";

/** SELECT-only, indexed (idx_error_groups_last_seen), bounded. */
export const GROUPS_SQL = `SELECT id, app, kind, name, message, culprit, route, status, occurrences, users, first_seen, last_seen,
 first_release, last_release, test FROM error_groups g WHERE last_seen >= ?1 AND environment = ?2
 AND NOT EXISTS (SELECT 1 FROM error_actions cs WHERE cs.group_id = g.id AND (${SUPER_ADMINS_ONLY})) ORDER BY last_seen DESC LIMIT 200`;

/** The latest sample of one group (idx_error_events_group). */
export const LATEST_EVENT_SQL = `SELECT occurred_at, release, worker_version, route, method, status, request_id, name, message,
 substr(coalesce(symbolicated_stack, stack), 1, 1500) AS stack, substr(extra_json, 1, 800) AS extra,
 json_extract(context_json, '$.origin') AS origin,
 CASE WHEN status = 503 AND route GLOB '/api/admin/import/*'
 AND json_extract(context_json, '$.upstream.service') IN ('api-videos', 'r2', 'timeout')
 THEN json_extract(context_json, '$.upstream.service') END AS import_hop,
 json_extract(context_json, '$.upstream.status') AS upstream_status FROM error_events
 WHERE group_id = ?1 ORDER BY occurred_at DESC LIMIT 1`;

const ERROR_REF_PATTERN = /^ERR-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

/** Recover the most recent exhausted delivery even when the group has an older sample.
 * A later retry or successful recovery must not replace the failed delivery's attempts.
 */
export const RELEASE_ATTEMPTS_SQL = `SELECT l.attempt, l.reason FROM release_notes_job_log l
 JOIN (SELECT f.job_id, f.seq FROM error_actions a JOIN release_notes_job_log f ON f.job_id = a.item_id
   WHERE a.group_id = ?1 AND a.item_type = 'release-notes'
   AND f.state = 'failed' AND f.created_at >= ?2 ORDER BY f.seq DESC LIMIT 1) failed
 ON failed.job_id = l.job_id WHERE l.state = 'retrying' AND l.seq < failed.seq
 AND l.seq > COALESCE((SELECT MAX(seq) FROM release_notes_job_log
   WHERE job_id = failed.job_id AND seq < failed.seq AND state = 'running' AND attempt = 1), 0)
 ORDER BY l.seq DESC LIMIT 5`;

/** References are retained even when the event was not sampled (idx_error_refs_group). */
export const RECENT_REFS_SQL = `SELECT r.ref, e.route, e.message, e.stack, e.symbolicated_stack, e.extra_json, e.context_json
 FROM error_refs r LEFT JOIN error_events e ON e.id = r.event_id
 WHERE r.group_id = ?1 AND r.created_at >= ?2 ORDER BY r.created_at DESC, r.ref LIMIT 25`;

/** Exact lookup by the error_refs primary key, including older references that are still retained. */
export const ERROR_REF_SQL = `SELECT r.ref, r.created_at, g.id AS group_id, g.app, g.kind, g.route, g.message, g.culprit,
 e.route AS event_route, e.message AS event_message, e.stack, e.symbolicated_stack, e.extra_json, e.context_json, e.request_id
 FROM error_refs r JOIN error_groups g ON g.id = r.group_id LEFT JOIN error_events e ON e.id = r.event_id
 WHERE r.ref = ?1 AND g.environment = ?2
 AND NOT EXISTS (SELECT 1 FROM error_actions cs WHERE cs.group_id = g.id AND (${SUPER_ADMINS_ONLY}))
 LIMIT 1`;

/** Open needs-action items (idx_error_actions_status). */
export const ACTIONS_SQL = `SELECT app, source, title, detail, item_type, item_id, status, occurrences, attempts, updated_at
 FROM error_actions cs WHERE status = 'open' AND updated_at >= ?1 AND environment = ?2 AND NOT (${SUPER_ADMINS_ONLY}) ORDER BY updated_at DESC LIMIT 100`;

/** How many the two above leave out (the same indexes). */
export const GROUPS_LEFT_OUT_SQL = `SELECT COUNT(*) AS n FROM error_groups g WHERE last_seen >= ?1 AND environment = ?2
 AND EXISTS (SELECT 1 FROM error_actions cs WHERE cs.group_id = g.id AND (${SUPER_ADMINS_ONLY})) LIMIT 1`;
export const ACTIONS_LEFT_OUT_SQL = `SELECT COUNT(*) AS n FROM error_actions cs WHERE status = 'open' AND updated_at >= ?1 AND environment = ?2 AND (${SUPER_ADMINS_ONLY}) LIMIT 1`;

/** How far back the video review figures go: a week of decisions is too few to judge a category by. */
export const REVIEW_DAYS = 60;

/**
 * What the automatic check of videos and pictures decided (idx_content_reviews_checked), newest 2,000 checks.
 * Items under a takedown, and escalations about a minor, are in none of the review figures. Other escalations
 * (extremism) are in the sealed part only.
 */
const RESERVED = "('minor_present', 'child_safety', 'S4')";
const REVIEW_SHOWN = `${noCaseAboutReviewSql('r')}
 AND NOT (escalate = 1 AND EXISTS (SELECT 1 FROM content_review_findings m WHERE m.review_id = r.id AND m.category IN ${RESERVED}))`;
export const REVIEW_CHECKS_SQL = `SELECT mode, video, route, hold_cause, escalate, version, COUNT(*) AS n FROM (SELECT mode, subject_type IN ('video', 'livestream') AS video, route, hold_cause, escalate, prompt_version AS version FROM content_reviews r
 WHERE checked_at >= ?1 AND route IS NOT NULL AND ${REVIEW_SHOWN} ORDER BY checked_at DESC LIMIT 2000) GROUP BY mode, video, route, hold_cause, escalate, version LIMIT 200`;

/**
 * The findings of what was held, by what a person said: per version of the check, source, category and model, how many reviews had one
 * how high its best score was, and in how many it was the only one. One statement per index: decided
 * (idx_content_reviews_decided), still waiting (idx_content_reviews_queue), and "recorded": what would have been
 * held while the checks only record (idx_content_reviews_checked). Each reads the newest 500 reviews and their
 * findings (at most 200 a review).
 */
const reviewFindingsSql = (held: string) => `SELECT decision, escalate, version, source, category, model, COUNT(*) AS n,
 SUM(best < 0.2) AS low, SUM(best >= 0.2 AND best < 0.5) AS mid, SUM(best >= 0.5) AS high, SUM(kinds = 1) AS alone
 FROM (SELECT h.decision, h.escalate, h.version, f.source, f.category, f.model, MAX(f.score) AS best, COUNT(*) OVER (PARTITION BY h.id) AS kinds FROM (${held}) h
 JOIN content_review_findings f ON f.review_id = h.id WHERE f.category NOT IN ${RESERVED}
 GROUP BY h.id, f.source, f.category, f.model) GROUP BY decision, escalate, version, source, category, model ORDER BY n DESC LIMIT 400`;
export const REVIEW_DECIDED_SQL = reviewFindingsSql(`SELECT id, decision, escalate, prompt_version AS version FROM content_reviews r WHERE decided_at >= ?1 AND route = 'hold'
 AND decision IN ('approve', 'reject') AND ${REVIEW_SHOWN} ORDER BY decided_at DESC LIMIT 500`);
export const REVIEW_WAITING_SQL = reviewFindingsSql(`SELECT id, 'waiting' AS decision, escalate, prompt_version AS version FROM content_reviews r WHERE status = 'in_review' AND route = 'hold'
 AND ${REVIEW_SHOWN} LIMIT 500`);

export const REVIEW_RECORDED_SQL = reviewFindingsSql(`SELECT id, 'recorded' AS decision, escalate, prompt_version AS version FROM content_reviews r WHERE checked_at >= ?1 AND mode = 'shadow'
 AND route = 'hold' AND decision IS NULL AND ${REVIEW_SHOWN} ORDER BY checked_at DESC LIMIT 500`);

/**
 * The checks of written text (titles with their description, comments, posts, chat), newest 5,000: what was flagged per
 * category and what people answered. Nothing with a child-safety score or under a takedown is in it. A passed text
 * has no category here, whatever small score it got.
 */
export const TEXT_CHECKS_SQL = `SELECT surface, language, outcome, category, answer, mode, version, COUNT(*) AS n, SUM(missed) AS missed FROM (
 SELECT surface, language, CASE WHEN decision = 'none' THEN 'passed' WHEN decision = 'skipped' THEN 'not_checked' ELSE 'flagged' END AS outcome,
 CASE WHEN decision IN ('none', 'skipped') THEN NULL ELSE top_category END AS category,
 CASE WHEN decision IN ('none', 'skipped') THEN NULL WHEN review_status = 'agreed' THEN 'right' WHEN review_status = 'disagreed' THEN 'wrong' ELSE 'waiting' END AS answer,
 CASE WHEN decision IN ('would_flag', 'would_hide') THEN 'recorded' ELSE 'acting' END AS mode, missed_category IS NOT NULL AS missed, prompt_version AS version
 FROM moderation_signals s WHERE created_at >= ?1 AND COALESCE(json_extract(categories_json, '$.S4'), 0) = 0 AND ${noCaseAboutSignalSql('s')}
 ORDER BY created_at DESC LIMIT 5000) GROUP BY surface, language, outcome, category, answer, mode, version ORDER BY n DESC LIMIT 800`;

/** Every statement this script sends: SELECT only. */
export const ALL_SQL = [TEXT_CHECKS_SQL, REVIEW_CHECKS_SQL, REVIEW_DECIDED_SQL, REVIEW_WAITING_SQL, REVIEW_RECORDED_SQL, GROUPS_SQL, GROUPS_LEFT_OUT_SQL, ACTIONS_LEFT_OUT_SQL, LATEST_EVENT_SQL, RELEASE_ATTEMPTS_SQL, RECENT_REFS_SQL, ERROR_REF_SQL, ACTIONS_SQL, COLLECTOR_RUNS_SQL, COST_JOB_RUNS_SQL];

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

async function post(path: string, payload: unknown): Promise<{ ok: boolean; status: number; body: any }> {
	const res = await fetch(`${API}${path}`, { method: 'POST', headers, body: JSON.stringify(payload) });
	const body = await res.json().catch(() => null);
	return { ok: res.ok && body?.success !== false, status: res.status, body };
}

function errs(r: { status: number; body: any }): string {
	const b = r.body ?? {};
	return `HTTP ${r.status} ${clip(JSON.stringify(b.errors?.length ? b.errors : b), 600)}`;
}

/** "android 1.4.0 · phone · EG · search:google (www.google.com) · /:locale/video/:id" from context.origin JSON. */
export function originLine(json: string): string {
	try {
		const o = JSON.parse(json) as Record<string, string>;
		const app = [o.surface, o.appVersion].filter(Boolean).join(' ');
		const source = o.campaign ? `${o.source} (${o.campaign})` : o.referrerHost ? `${o.source} (${o.referrerHost})` : o.source;
		return [app, o.device, o.country, source, o.entry].filter(Boolean).join(' · ');
	} catch {
		return '–';
	}
}

/** The first `n` stack frames (lines starting with "at "), app frames first. */
export function topFrames(stack: string | null | undefined, n = 4): string[] {
	if (!stack) return [];
	const frames = stack.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('at '));
	const app = frames.filter((f) => !/node_modules|node:internal|<anonymous>/.test(f));
	return (app.length ? app : frames).slice(0, n);
}

const out: string[] = [];
/** What the public part is made of */
const data: Pick<ErrorsData, 'groups' | 'actions' | 'collectorFailures' | 'logs' | 'reviews' | 'texts' | 'reviewFailures'> = { groups: null, actions: null, collectorFailures: null, logs: [], reviews: null, texts: null, reviewFailures: null };
const p = (s = '') => out.push(scrub(s));

const left: LeftOut = { lines: 0, groups: null, items: null };

async function leftOutBySql(env: EnvName, sql: string, since: Date): Promise<number | null> {
	const r = await d1(env, sql, [since.toISOString(), env]);
	const n = Number(r.rows[0]?.n);
	return r.ok && Number.isSafeInteger(n) ? n : null;
}

async function d1(env: EnvName, sql: string, params: unknown[], db = REPORTS_D1[env]): Promise<{ ok: boolean; rows: any[]; error?: string }> {
	if (!/^\s*SELECT\b/i.test(sql)) throw new Error('SELECT only');
	const r = await post(`/accounts/${account}/d1/database/${db}/query`, { sql, params });
	if (!r.ok) return { ok: false, rows: [], error: errs(r) };
	return { ok: true, rows: r.body?.result?.[0]?.results ?? [] };
}

/** References live in the sealed report only. Apply the same restrictions as for event samples. */
export function adminWebRefsLine(rows: { ref?: unknown }[]): string | null {
	const refs = unrestricted(rows).rows.map((row) => row.ref).filter((ref) => typeof ref === 'string' && ERROR_REF_PATTERN.test(ref));
	return refs.length ? `- recent references: ${refs.join(', ')}` : null;
}

export function errorRefLookupLine(row: Record<string, unknown> | undefined): string | null {
	if (!row || typeof row.ref !== 'string' || !ERROR_REF_PATTERN.test(row.ref) || !unrestricted([row]).rows.length) return null;
	return `- ${row.ref}: [${row.app}] ${row.kind} on ${row.event_route ?? row.route ?? '–'}, group ${row.group_id}, recorded ${row.created_at}, request ${row.request_id ?? '–'}`;
}

async function lookupRef(env: EnvName, ref: string): Promise<void> {
	p('## Reference lookup');
	if (!ERROR_REF_PATTERN.test(ref)) return p('- Expected an error reference in ERR-XXXX-XXXX format.'), p();
	const result = await d1(env, ERROR_REF_SQL, [ref, env]);
	if (!result.ok) return p('- Reference lookup unavailable.'), p();
	p(errorRefLookupLine(result.rows[0]) ?? '- No matching reference available in this environment.');
	p();
}

async function groups(env: EnvName, since: Date): Promise<void> {
	p('## Error groups seen in the window');
	const g = await d1(env, GROUPS_SQL, [since.toISOString(), env]);
	if (!g.ok) return p(`- not readable: ${g.error}`), p();
	// Each with its latest sample, which can say more than the group's own row
	const read: { row: any; ev: any; error?: true }[] = [];
	for (const row of g.rows) {
		const e = await d1(env, LATEST_EVENT_SQL, [row.id]);
		read.push({ row, ev: e.rows[0], ...(e.ok ? {} : { error: true }) });
	}
	const kept = unrestricted(read);
	const bySql = await leftOutBySql(env, GROUPS_LEFT_OUT_SQL, since);
	p(`${kept.rows.length} groups (test = only release-E2E controlled errors)`);
	left.groups = bySql === null ? null : bySql + kept.leftOut;
	data.groups = kept.rows.map((x) => x.row);
	p();
	for (const { row, ev, error } of kept.rows) {
		if (error) {
			// Its sample could not be checked, so only what cannot say anything about an area
			p(`### [${row.app}] ${row.kind}: group ${row.id}, ×${row.occurrences}, last ${row.last_seen}`);
			p('- latest sample not readable');
			p();
			continue;
		}
		p(`### [${row.app}] ${row.kind} ${row.name ?? ''}: ${clip(row.message, 300)}`);
		p(`- group ${row.id}, status ${row.status}${row.test ? ', test' : ''}, ×${row.occurrences}, users ${row.users}`);
		p(`- route ${row.route ?? '–'}, culprit ${row.culprit ?? '–'}`);
		p(`- first ${row.first_seen} (${row.first_release ?? '–'}), last ${row.last_seen} (${row.last_release ?? '–'})`);
		if (ev) {
			row.http_status = ev.status;
			p(`- latest: ${ev.occurred_at} ${ev.method ?? ''} ${ev.route ?? ''} → ${ev.status ?? '–'}, release ${ev.release ?? '–'}, version ${ev.worker_version ?? '–'}, request ${ev.request_id ?? '–'}`);
			if (ev.message && ev.message !== row.message) p(`- latest message: ${clip(ev.message, 400)}`);
			if (row.app === 'admin-api' && ev.import_hop) p(`- import upstream: ${ev.import_hop}, ${Number.isInteger(ev.upstream_status) ? ev.upstream_status : 'no HTTP response'}`);
			if (ev.origin) p(`- origin: ${originLine(ev.origin)}`);
			for (const f of topFrames(ev.stack)) p(`  - ${clip(f, 240)}`);
			if (ev.extra) p(`- extra: ${ev.extra}`);
		}
		if (row.app === 'admin-api' && row.culprit === 'dlq · release-notes') {
			const history = await d1(env, RELEASE_ATTEMPTS_SQL, [row.id, since.toISOString()]);
			if (history.ok && history.rows.length) {
				const reasons = history.rows.reverse().map(r => `${Number(r.attempt)} ${safeReleaseReason(r.reason)}`);
				p(`- latest exhausted indexing job: ${reasons.join(', ')}`);
			}
		}
		if (row.app === 'admin-web' && (row.kind === 'boundary' || row.kind === 'caught')) {
			const refs = await d1(env, RECENT_REFS_SQL, [row.id, since.toISOString()]);
			const line = refs.ok ? adminWebRefsLine(refs.rows) : '- recent references not readable';
			if (line) p(line);
		}
		p();
	}
}

async function actions(env: EnvName, since: Date): Promise<void> {
	p('## Open needs-action items');
	const a = await d1(env, ACTIONS_SQL, [since.toISOString(), env]);
	if (!a.ok) return p(`- not readable: ${a.error}`), p();
	const { rows, leftOut } = unrestricted(a.rows);
	const bySql = await leftOutBySql(env, ACTIONS_LEFT_OUT_SQL, since);
	p(`${rows.length} open`);
	left.items = bySql === null ? null : bySql + leftOut;
	data.actions = rows;
	for (const r of rows) p(`- ${r.updated_at} [${r.app}/${r.source}] ${r.title}: ${clip(r.detail, 300)} (${r.item_type ?? ''} ${r.item_id ?? ''}, ×${r.occurrences}, attempts ${r.attempts})`);
	p();
}

async function costRuns(env: EnvName, since: Date): Promise<void> {
	// Both tables or nothing: half a read is not "0 failed runs"
	let failures: number | null = 0;
	p('## Cost collector: failed runs');
	for (const [name, sql] of [['collector_runs', COLLECTOR_RUNS_SQL], ['cost_job_runs', COST_JOB_RUNS_SQL]] as const) {
		const r = await d1(env, sql, [since.toISOString()], COSTS_D1[env]);
		p(`### ${name}`);
		if (!r.ok) {
			p(`- not readable: ${r.error}`);
			failures = null;
			continue;
		}
		p(`${r.rows.length} rows`);
		if (failures !== null) failures += r.rows.length;
		for (const row of r.rows) p(`- ${JSON.stringify(row)}`);
	}
	data.collectorFailures = failures;
	p();
}

/** The sealed part's lines on the automatic check of videos: with the model and how high the scores were. Pure. */
export function reviewLines(checks: any[], findings: any[]): string[] {
	return [
		...checks.map((r) => `- checks: mode ${r.mode}, ${r.video ? 'videos' : 'pictures and audio tracks'}, ${r.route}${r.hold_cause ? ` (${r.hold_cause})` : ''}${r.escalate ? ', escalated' : ''}, version ${r.version ?? '–'} ×${r.n}`),
		...findings.map((r) => `- ${r.decision}: ${r.source} ${r.category} by ${r.model}${r.escalate ? ', escalated' : ''}, version ${r.version ?? '–'}, ${r.n} reviews; best score under 0.2: ${r.low}, 0.2 to 0.5: ${r.mid}, from 0.5: ${r.high}; the only reason in ${r.alone}`),
	];
}

async function videoReviews(env: EnvName, until: Date): Promise<void> {
	p(`## Video review: held by the check, and what people decided (${REVIEW_DAYS} days)`);
	const since = new Date(until.getTime() - REVIEW_DAYS * 86_400_000).toISOString();
	const read = await Promise.all([d1(env, REVIEW_CHECKS_SQL, [since]), d1(env, REVIEW_DECIDED_SQL, [since]), d1(env, REVIEW_WAITING_SQL, []), d1(env, REVIEW_RECORDED_SQL, [since])]);
	const failed = read.find((r) => !r.ok);
	// All or nothing: half a read is not "nothing was approved"
	if (failed) return p(`- not readable: ${failed.error}`), p();
	const [checks, ...found] = read.map((r) => r.rows) as [any[], ...any[][]];
	const findings = found.flat();
	for (const line of reviewLines(checks, findings)) p(line);
	const open = <T extends { escalate: unknown }>(rows: T[]) => rows.filter((r) => !r.escalate);
	data.reviews = { checks: open(checks), findings: open(findings) as ReviewAgreementRow[] };
	p();
}

/** The sealed part's lines on the checks of written text, with the language. Pure. */
export function textLines(rows: any[]): string[] {
	return rows.map((r) => `- ${r.surface} ${r.language ?? '–'}: ${r.outcome}${r.category ? ` ${r.category} (${r.mode}, ${r.answer})` : ''}, version ${r.version ?? '–'} ×${r.n}${r.missed ? `, a person found something in ${r.missed}` : ''}`);
}

async function textChecks(env: EnvName, until: Date): Promise<void> {
	p(`## Titles, comments and posts: flagged, and what people answered (${REVIEW_DAYS} days)`);
	const r = await d1(env, TEXT_CHECKS_SQL, [new Date(until.getTime() - REVIEW_DAYS * 86_400_000).toISOString()]);
	if (!r.ok) return p(`- not readable: ${r.error}`), p();
	for (const line of textLines(r.rows)) p(line);
	data.texts = r.rows as TextCheckRow[];
	p();
}

/** What a failed step of the video review says about why, in words that can be public. */
export function failureKind(error: unknown): ReviewFailureRow['kind'] {
	const text = typeof error === 'string' ? error : JSON.stringify(error ?? '');
	if (/rate.?limit|too many requests|capacity|\b(429|3036|3040)\b/i.test(text)) return 'rate_limit';
	if (/no answer within|time[d ]*out|\b(408|504|524|3046)\b/i.test(text)) return 'timeout';
	if (/unreadable|incomplete|no answers|left pictures out/i.test(text)) return 'unreadable_answer';
	if (/could not be read|chunk missing/i.test(text)) return 'media';
	if (/\b5\d\d\b|internal (server )?error|unavailable|upstream|network/i.test(text)) return 'server_error';
	return 'other';
}

const REVIEW_STOPS: Array<[string, ReviewFailureRow['then']]> = [
	['[Review] Check interrupted, will go on', 'went_on'],
	['[Review] Check failed, will retry', 'retried'],
	['[Review] Check failed for good', 'gave_up'],
];

/** The failures of the video review, by why and what followed. Pure. */
export function reviewFailures(all: any[]): ReviewFailureRow[] {
	const rows = new Map<string, ReviewFailureRow>();
	for (const e of all) {
		const source = typeof e.source === 'object' && e.source ? e.source : {};
		const text = String(source.msg ?? source.message ?? e.$metadata?.message ?? '');
		const then = REVIEW_STOPS.find(([start]) => text.includes(start))?.[1];
		if (!then) continue;
		const kind = failureKind(source.error);
		const row = rows.get(`${then} ${kind}`) ?? { then, kind, n: 0 };
		row.n++;
		rows.set(`${then} ${kind}`, row);
	}
	return [...rows.values()].sort((a, b) => b.n - a.n);
}

/** Its own query, so that a busy day's cap on the log lines never hides them. */
async function reviewStops(scripts: string[], since: Date, until: Date): Promise<void> {
	p('## Video review: steps that failed (from the logs)');
	const read = await Promise.all(
		scripts.map((script) =>
			post(`/accounts/${account}/workers/observability/telemetry/query`, {
				queryId: `prod-errors-review-${script}`,
				timeframe: { from: since.getTime(), to: until.getTime() },
				view: 'events',
				limit: 1000,
				parameters: { datasets: ['cloudflare-workers'], filters: [{ key: '$workers.scriptName', operation: 'eq', type: 'string', value: script }], filterCombination: 'and', needle: { value: '[Review] Check', isRegex: false, matchCase: true } },
			}),
		),
	);
	const failed = read.find((r) => !r.ok);
	if (failed) return p(`- not readable: ${errs(failed)}`), p();
	data.reviewFailures = reviewFailures(read.flatMap((r) => r.body.result?.events?.events ?? []));
	for (const row of data.reviewFailures) p(`- ${row.then}: ${row.kind} ×${row.n}`);
	if (!data.reviewFailures.length) p('- none');
	p();
}

/** Browser and OS family only (never the full User-Agent). */
export function uaFamily(ua: unknown): string {
	const s = typeof ua === 'string' ? ua : '';
	if (!s) return '';
	const os = /iPhone|iPad|iPod/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Windows/.test(s) ? 'Windows' : /Linux|CrOS/.test(s) ? 'Linux' : 'other';
	const br = /Edg\//.test(s) ? 'Edge' : /SamsungBrowser/.test(s) ? 'Samsung' : /Firefox|FxiOS/.test(s) ? 'Firefox' : /CriOS|Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'other';
	return `${br}/${os}`;
}

/** Path of a request URL without host or query. */

async function pathTrace(app: string, script: string, needles: string[], since: Date, until: Date): Promise<void> {
	p(`## Requests: ${app} (${script}) matching ${needles.join(', ')}`);
	// One query per needle, filtered on the request URL by Observability itself, so a
	// busy window's cap never hides the matching requests
	const all: any[] = [];
	for (const needle of needles) {
		const r = await post(`/accounts/${account}/workers/observability/telemetry/query`, {
			queryId: `prod-errors-paths-${script}`,
			timeframe: { from: since.getTime(), to: until.getTime() },
			view: 'events',
			limit: 2000,
			parameters: {
				datasets: ['cloudflare-workers'],
				filters: [
					{ key: '$workers.scriptName', operation: 'eq', type: 'string', value: script },
					...(needle === '/' ? [] : [{ key: '$workers.event.request.url', operation: 'includes', type: 'string', value: needle }]),
				],
				filterCombination: 'and',
			},
		});
		if (!r.ok) return p(`unavailable: ${errs(r)}`), p();
		all.push(...(r.body.result?.events?.events ?? []));
	}
	const r2 = pathLines(all, needles);
	left.lines += r2.leftOut;
	for (const line of r2.lines) p(line);
	p();
}

/** A failure: an error line, or a request that answered 5xx. */
const isFailure = (e: any) => (e.$metadata?.level ?? e.source?.level) === 'error' || Number(e.$workers?.event?.response?.status ?? 0) >= 500;

/**
 * The newest `max` lines, oldest first, but every failure among them first: on a busy path the
 * 5xx of six hours ago is what the trace is for, not the latest 200 successes. Pure.
 */
export function newestKeepingFailures<T extends { e: any }>(kept: T[], max: number): T[] {
	const time = (x: T) => Number(x.e.timestamp ?? x.e.$metadata?.timestamp ?? 0);
	const byTime = [...kept].sort((a, b) => time(a) - time(b));
	if (byTime.length <= max) return byTime;
	const failures = byTime.filter((x) => isFailure(x.e)).slice(-max);
	const room = max - failures.length;
	const rest = room > 0 ? byTime.filter((x) => !isFailure(x.e)).slice(-room) : [];
	return [...failures, ...rest].sort((a, b) => time(a) - time(b));
}

/** The `error` field of a structured log line ("[AdminInternal] Request failed" names no reason). */
function errorDetail(e: any): string {
	const detail = e.source?.error;
	if (detail === undefined || detail === null || detail === '') return '';
	return ` · ${clip(typeof detail === 'string' ? detail : JSON.stringify(detail), 300)}`;
}

/** The --paths listing. Pure. */
export function pathLines(all: any[], needles: string[]): { lines: string[]; leftOut: number } {
	const hit = (e: any) => {
		const path = requestPath(e);
		return !!path && needles.some((n) => path.includes(n));
	};
	const ids = new Set(all.filter(hit).map((e) => e.$workers?.requestId).filter(Boolean));
	const wanted = all.filter((e) => hit(e) || (e.$workers?.requestId && ids.has(e.$workers.requestId)));
	const kept = placed(wanted);
	const lines = [`${kept.filter((x) => hit(x.e)).length} matching events (of ${all.length} read)`];
	for (const { e, template } of newestKeepingFailures(kept, 200)) {
		const t = new Date(e.timestamp ?? e.$metadata?.timestamp ?? 0).toISOString();
		const req = e.$workers?.event?.request;
		const status = e.$workers?.event?.response?.status ?? '';
		const level = e.$metadata?.level ?? e.source?.level ?? '';
		const text = e.$metadata?.message ?? e.source?.message;
		const msg = template ? messageTemplate(text) : `${clip(text, 300)}${errorDetail(e)}`;
		const ua = uaFamily(req?.headers?.['user-agent'] ?? req?.headers?.['User-Agent']);
		lines.push(`- ${t} ${req?.method ?? ''} ${requestPath(e)} ${status ? `→ ${status}` : ''} ${e.$workers?.outcome ?? ''} ${ua} ${level ? `[${level}] ` : ''}${msg}`.replace(/\s+/g, ' ').trim());
	}
	return { lines, leftOut: wanted.length - kept.length };
}

async function logs(app: string, script: string, since: Date, until: Date): Promise<void> {
	p(`## Logs: ${app} (${script})`);
	const r = await post(`/accounts/${account}/workers/observability/telemetry/query`, {
		queryId: `prod-errors-${script}`,
		timeframe: { from: since.getTime(), to: until.getTime() },
		view: 'events',
		limit: 1000,
		parameters: { datasets: ['cloudflare-workers'], filters: [{ key: '$workers.scriptName', operation: 'eq', type: 'string', value: script }], filterCombination: 'and' },
	});
	if (!r.ok) {
		data.logs.push({ app, warn: 0, error: 0, readable: false });
		return p(`unavailable: ${errs(r)}`), p();
	}
	const all = r.body.result?.events?.events ?? [];
	const r2 = logLines(all);
	left.lines += r2.leftOut;
	for (const line of r2.lines) p(line);
	data.logs.push({ app, warn: r2.warn, error: r2.error, dropped: r2.dropped, readable: true });
	p();
}

/**
 * The runtime's own record of a response the client stopped reading: the Worker logged nothing
 * itself, the request was a GET or HEAD, and the only text is "Network connection lost.". The
 * Worker's code never sees it (the invocation ends with the connection), so no error group exists.
 * Production 2026-12-16/17: 154 on media GET /original, the transcoder's FFmpeg seeking (its
 * loopback reader drops the 64 MiB slice it was reading, apps/media/container/original-input.mjs),
 * and 4 on web GET /api/build-version (VersionUpdateBar aborts its check when the page goes).
 * Counted as `dropped`, never as errors.
 */
export function isDroppedConnection(e: any): boolean {
	const text = String(e.$metadata?.message ?? e.$metadata?.error ?? (typeof e.source === 'object' ? e.source?.message : '') ?? '').trim();
	if (text !== 'Network connection lost.') return false;
	const method = String(e.$workers?.event?.request?.method ?? '').toUpperCase();
	if (method !== 'GET' && method !== 'HEAD') return false;
	// A line the Worker wrote itself (logger JSON) carries its app; the runtime's record does not
	return !(typeof e.source === 'object' && e.source && ('app' in e.source || 'msg' in e.source));
}

/** The warn and error lines of one Worker, repeats collapsed. Pure. */
export function logLines(all: any[]): { lines: string[]; leftOut: number; warn: number; error: number; dropped: number } {
	const level = (e: any) => String(e.$metadata?.level ?? e.source?.level ?? '');
	const wanted = all.filter((e) => /warn|error/i.test(level(e)) || e.$workers?.outcome === 'exception');
	const ids = new Set(wanted.map((e) => e.$workers?.requestId).filter(Boolean));
	// Placed with every line of their requests: one of them can name the area the others do not
	const may = new Set(placed(all.filter((e) => wanted.includes(e) || ids.has(e.$workers?.requestId))).map((x) => x.e));
	const events = wanted.filter((e) => may.has(e));
	const warn = events.filter((e) => /warn/i.test(level(e))).length;
	const dropped = events.filter((e) => !/warn/i.test(level(e)) && isDroppedConnection(e)).length;
	const lines = [`${events.length} warn/error events (of ${all.length} read)${dropped ? `, ${dropped} of them connections the client dropped (not errors)` : ''}`];
	// Collapse repeats: same level + message → one line with a count and the latest time
	const seen = new Map<string, { n: number; last: string; sample: string }>();
	for (const e of events) {
		const t = new Date(e.timestamp ?? e.$metadata?.timestamp ?? 0).toISOString();
		const mark = isDroppedConnection(e) ? 'dropped' : e.$metadata?.level ?? e.source?.level ?? e.$workers?.outcome ?? '';
		const text = e.$metadata?.message ?? e.source?.message ?? e.$metadata?.error;
		const template = placeLog(e, requestPath(e)) === 'template';
		const msg = template ? messageTemplate(text) : clip(text, 300);
		const req = e.$workers?.event?.request;
		const where = req ? `${req.method ?? ''} ${requestPath(e)}` : e.$workers?.eventType ?? '';
		const key = `${mark}|${msg.replace(/[0-9a-f]{8,}|\d+/g, '#')}`;
		const sample = template ? '' : clip(typeof e.source === 'object' ? JSON.stringify(e.source) : e.source, 600);
		const cur = seen.get(key);
		if (cur) {
			cur.n++;
			if (t > cur.last) cur.last = t;
		} else seen.set(key, { n: 1, last: `${t}`, sample: `[${mark}] ${where} ${msg} ${sample}` });
	}
	for (const v of [...seen.values()].sort((a, b) => b.n - a.n).slice(0, 60)) lines.push(`- ×${v.n} last ${v.last} ${v.sample}`);
	return { lines, leftOut: wanted.length - events.length, warn, error: events.length - warn - dropped, dropped };
}

/** Runs the runtime ended itself (CPU, memory or time limit, an uncaught exception): most write no log line. Pure. */
export function endedLines(rows: any[]): string[] {
	const normal = new Set(['success', 'clientDisconnected']);
	return rows
		.filter((r) => !normal.has(r.dimensions?.status))
		.sort((x, y) => (x.dimensions.scriptName + x.dimensions.datetimeHour).localeCompare(y.dimensions.scriptName + y.dimensions.datetimeHour))
		.map((r) => {
			const ms = (us: unknown) => Math.round(Number(us ?? 0) / 1000);
			return `- ${r.dimensions.datetimeHour} ${r.dimensions.scriptName} ${r.dimensions.status} ×${r.sum?.requests ?? 0} (cpu p99 ${ms(r.quantiles?.cpuTimeP99)} ms, wall p99 ${ms(r.quantiles?.wallTimeP99)} ms)`;
		});
}

async function endedRuns(scripts: string[], since: Date, until: Date): Promise<void> {
	p('## Runs that did not end normally');
	const r = await post('/graphql', {
		query: 'query($a:String!,$s:Time!,$e:Time!,$w:[String!]){viewer{accounts(filter:{accountTag:$a}){runs:workersInvocationsAdaptive(limit:5000,filter:{datetime_geq:$s,datetime_lt:$e,scriptName_in:$w}){dimensions{scriptName status datetimeHour} sum{requests} quantiles{cpuTimeP99 wallTimeP99}}}}}',
		variables: { a: account, s: since.toISOString(), e: until.toISOString(), w: scripts },
	});
	const rows = r.body?.data?.viewer?.accounts?.[0]?.runs;
	if (!r.ok || !Array.isArray(rows)) p(`unavailable: ${errs(r)}`);
	else for (const line of endedLines(rows)) p(line);
	p();
}

async function main(): Promise<void> {
	if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');
	const env = arg('env', 'production') as EnvName;
	if (!['production', 'stage'].includes(env)) throw new Error('--env must be production or stage');
	const hours = Math.min(168, Math.max(1, Number(arg('hours', '72')) || 72));
	const until = new Date();
	const since = new Date(until.getTime() - hours * 3600_000);
	p(`# Errors: ${env}, ${since.toISOString()} → ${until.toISOString()}`);
	p();
	const ref = arg('ref', '').trim().toUpperCase();
	if (ref) await lookupRef(env, ref);
	await groups(env, since);
	await actions(env, since);
	await costRuns(env, since);
	await videoReviews(env, until);
	await textChecks(env, until);
	// Observability keeps 7 days at most; the query window is capped at 72 h to bound the read
	const logSince = new Date(Math.max(since.getTime(), until.getTime() - 72 * 3600_000));
	for (const [app, scripts] of Object.entries(scriptsFor(env))) for (const s of scripts) await logs(app, s, logSince, until);
	await reviewStops(scriptsFor(env).processor ?? [], logSince, until);
	await endedRuns(Object.values(scriptsFor(env)).flat(), logSince, until);
	const needles = arg('paths', '').split(',').map((n) => n.trim()).filter((n) => n.startsWith('/') && !restrictedPath(n)).slice(0, 10);
	if (needles.length) for (const [app, scripts] of Object.entries(scriptsFor(env))) for (const s of scripts) await pathTrace(app, s, needles, logSince, until);
	p(leftOutLine(left));
	const sealedPath = arg('sealed', '');
	if (sealedPath) writeFileSync(sealedPath, JSON.stringify(seal(out.join('\n') + '\n')));
	const summaryPath = arg('summary', '');
	if (summaryPath) writeFileSync(summaryPath, JSON.stringify(publicSummary(data)));
	process.stdout.write(publicErrors({ env, since, until, ...data }).join('\n') + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((error) => {
		// The log is public: the reason goes into the sealed report only
		const sealedPath = arg('sealed', '');
		if (sealedPath) writeFileSync(sealedPath, JSON.stringify(seal(scrub(`${out.join('\n')}\nfailed: ${error instanceof Error ? error.stack : String(error)}\n`))));
		process.stderr.write('prod-errors failed; the reason is in the sealed report\n');
		process.exit(1);
	});
}
