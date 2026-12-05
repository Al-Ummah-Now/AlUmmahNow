/**
 * Read-only diagnostics of the R2 transcode pipeline (apps/media) in one environment.
 *
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node --experimental-strip-types scripts/ops/media-diagnostics.ts \
 *     --env production [--hours 6] [--search "Could not start job"] [--sealed report.sealed.json]
 *
 * stdout (the workflow log and summary, which are public) gets the allow list of public-report.ts only. The
 * full report, encrypted to --sealed (seal.ts; open-report.ts opens it; dropped without --sealed), holds:
 *  - the media Worker's recent deployments (a `wrangler deploy` restarts its containers)
 *  - the transcode queue and its DLQ: backlog over the window (GraphQL Analytics)
 *  - the Transcoder container application and its instances (state, as Cloudflare reports it)
 *  - warn/error log lines of the media Worker, api-videos and admin-api over the window (Workers
 *    Observability query; these Workers log warn/error only)
 *  - the Delivery page's cost inputs over 30 days: R2 jobs by status, retries and length, the
 *    collector's daily cost metrics per provider, viewer-hours per provider (read-only aggregates)
 *  - transcode start times over the last 30 days: queued → the container running FFmpeg, p50/p95
 *    (a read-only SELECT of api-videos' own media_jobs timestamps in the search D1), then the three
 *    slowest starts with their video and job ids, times, attempts and error, and the media Worker's
 *    warn/error lines around each (to tell a backlog, a retry, a source wait or an image pull apart).
 *    No titles or user data are printed.
 *
 * Log lines of the restricted areas are left out, sealed or not, and counted (restricted.ts); an api-videos or
 * admin-api line that cannot be placed prints its message's template only.
 *
 * Only al-ummah resources are named and read. Calls are GET lists/reads, the GraphQL Analytics
 * read and the Observability telemetry query (a POST that only reads). The token is never printed;
 * credentials, emails and addresses are scrubbed even from the sealed report. The --search workflow input is public.
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { publicMedia, type MediaData } from './public-report.ts';
import { messageTemplate, placed } from './restricted.ts';
import { clip, scrub } from './scrub.ts';
import { seal } from './seal.ts';

const API = 'https://api.cloudflare.com/client/v4';

type EnvName = 'production' | 'stage' | 'qa';

export interface Names {
	media: string;
	videos: string;
	admin: string;
	queue: string;
	dlq: string;
}

/** api-videos' search D1 (media_jobs) per environment, from apps/api-videos/wrangler*.jsonc. */
export const SEARCH_D1: Record<EnvName, string> = {
	production: '41064871-cf1f-46e9-b102-7b913240ad89',
	stage: '956a3550-bd20-4cfc-9bf2-b1c2265b33dd',
	qa: '0282bac3-5b70-4343-a991-937c732d981a',
};

export function namesFor(env: EnvName): Names {
	if (env === 'production') return { media: 'al-ummah-now-media', videos: 'videos', admin: 'al-ummah-admin-api', queue: 'al-ummah-now-transcode', dlq: 'al-ummah-now-transcode-dlq' };
	if (env === 'stage') return { media: 'al-ummah-now-media-stage', videos: 'videos-stage', admin: 'al-ummah-admin-api-stage', queue: 'al-ummah-now-transcode-stage', dlq: 'al-ummah-now-transcode-dlq-stage' };
	return { media: 'al-ummah-now-media-qa', videos: 'videos-qa', admin: 'al-ummah-admin-api-qa', queue: 'al-ummah-now-transcode-qa', dlq: 'al-ummah-now-transcode-dlq-qa' };
}

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

async function get(path: string): Promise<{ ok: boolean; status: number; body: any }> {
	const res = await fetch(`${API}${path}`, { headers });
	const body = await res.json().catch(() => null);
	return { ok: res.ok && body?.success !== false, status: res.status, body };
}

async function post(path: string, payload: unknown): Promise<{ ok: boolean; status: number; body: any }> {
	const res = await fetch(`${API}${path}`, { method: 'POST', headers, body: JSON.stringify(payload) });
	const body = await res.json().catch(() => null);
	return { ok: res.ok && body?.success !== false, status: res.status, body };
}

function errs(r: { status: number; body: any }): string {
	const b = r.body ?? {};
	const detail = b.errors?.length ? b.errors : b.messages?.length ? b.messages : b.error ?? b.message ?? b;
	const text = scrub(JSON.stringify(detail));
	return `HTTP ${r.status} ${text.length > 900 ? text.slice(-900) : text}`;
}

const out: string[] = [];
/** What the public part is made of */
const data: Omit<MediaData, 'env' | 'since' | 'until'> = { deployments: null, backlog: { queue: null, dlq: null }, containers: null, starts: null, logs: [] };
const p = (s = '') => out.push(scrub(s));
let leftOut = 0;

async function deployments(names: Names): Promise<void> {
	p(`## ${names.media}: deployments`);
	const r = await get(`/accounts/${account}/workers/scripts/${names.media}/deployments`);
	if (!r.ok) return p(`unavailable: ${errs(r)}`), p();
	data.deployments = (r.body.result?.deployments ?? []).length;
	for (const d of (r.body.result?.deployments ?? []).slice(0, 8)) {
		p(`- ${d.created_on} ${d.source ?? ''} ${d.annotations?.['workers/message'] ?? ''} ${(d.versions ?? []).map((v: any) => `${v.version_id}@${v.percentage}%`).join(' ')}`);
	}
	p();
}

async function queues(names: Names, since: Date, until: Date): Promise<void> {
	p(`## Queues`);
	const r = await get(`/accounts/${account}/queues?per_page=100`);
	if (!r.ok) return p(`unavailable: ${errs(r)}`), p();
	const mine = (r.body.result ?? []).filter((q: any) => q.queue_name === names.queue || q.queue_name === names.dlq);
	for (const q of mine) {
		p(`### ${q.queue_name} (${q.queue_id})`);
		p(`- consumers: ${JSON.stringify((q.consumers ?? []).map((c: any) => ({ script: c.script ?? c.service, settings: c.settings, dlq: c.dead_letter_queue })))}`);
		const gql = await post('/graphql', {
			query: `query($a: String!, $q: String!, $s: Time!, $u: Time!) { viewer { accounts(filter: {accountTag: $a}) {
				queueBacklogAdaptiveGroups(limit: 500, filter: {queueId: $q, datetime_geq: $s, datetime_leq: $u}, orderBy: [datetimeMinute_ASC]) {
					dimensions { datetimeMinute } avg { messages bytes } }
				queueMessageOperationsAdaptiveGroups(limit: 500, filter: {queueId: $q, datetime_geq: $s, datetime_leq: $u}, orderBy: [datetimeMinute_ASC]) {
					dimensions { datetimeMinute actionType outcome consumerType } count sum { billableOperations } }
			} } }`,
			variables: { a: account, q: q.queue_id, s: since.toISOString(), u: until.toISOString() },
		});
		const acc = gql.body?.data?.viewer?.accounts?.[0];
		if (!acc) {
			p(`- analytics unavailable: ${clip(JSON.stringify(gql.body?.errors ?? null), 300)}`);
			continue;
		}
		const backlog = acc.queueBacklogAdaptiveGroups ?? [];
		// Every change of the backlog (not every minute)
		data.backlog[q.queue_name === names.dlq ? 'dlq' : 'queue'] = Math.round(backlog.at(-1)?.avg?.messages ?? 0);
		let last = -1;
		p(`- backlog changes (minute: messages):`);
		for (const b of backlog) {
			const m = Math.round(b.avg?.messages ?? 0);
			if (m !== last) p(`  - ${b.dimensions.datetimeMinute}: ${m}`);
			last = m;
		}
		p(`- operations:`);
		for (const o of acc.queueMessageOperationsAdaptiveGroups ?? []) {
			p(`  - ${o.dimensions.datetimeMinute} ${o.dimensions.actionType} ${o.dimensions.outcome ?? ''} ${o.dimensions.consumerType ?? ''} ×${o.count}`);
		}
	}
	p();
}

async function containers(names: Names): Promise<void> {
	p(`## Containers`);
	const r = await get(`/accounts/${account}/containers/applications`);
	if (!r.ok) return p(`unavailable: ${errs(r)}`), p();
	const apps = (r.body.result ?? []).filter((a: any) => typeof a.name === 'string' && a.name.startsWith(names.media) && (names.media !== 'al-ummah-now-media' || !/-(stage|qa)/.test(a.name)));
	data.containers = apps.length;
	for (const a of apps) {
		p(`### ${a.name} (${a.id})`);
		p(`- version ${a.version}, instances ${a.instances}, max ${a.max_instances}, image ${a.configuration?.image ?? ''}, updated ${a.updated_at ?? ''}`);
		p(`- health: ${JSON.stringify(a.health ?? null)}`);
		p(`- rollout: ${JSON.stringify(a.active_rollout_id ?? a.rollout ?? null)}`);
		for (const path of [`/accounts/${account}/containers/applications/${a.id}/instances`, `/accounts/${account}/containers/applications/${a.id}/rollouts`]) {
			const x = await get(path);
			p(`- GET …${path.split(a.id)[1]}: ${x.ok ? clip(JSON.stringify(x.body.result ?? null), 4000) : errs(x)}`);
		}
	}
	if (!apps.length) p(`(no application named ${names.media}*)`);
	p();
	await containerQuota(r.body.result ?? []);
}

/**
 * The account's container quota, as Cloudflare reports it (read-only): the account limits endpoints and
 * every container application's reserved vCPU (max_instances x the instance type's vCPU). A deploy is
 * refused when the account's applications together would reserve more vCPU than the quota.
 */
async function containerQuota(all: any[]): Promise<void> {
	p('## Container quota (account)');
	for (const path of [`/accounts/${account}/cloudchamber/me`, `/accounts/${account}/containers/me`]) {
		const x = await get(path);
		p(`- GET ${path.replace(account, '…')}: ${x.ok ? clip(JSON.stringify(x.body.result ?? null), 3000) : errs(x)}`);
	}
	let reserved = 0;
	for (const a of all) {
		const vcpu = Number(a.configuration?.vcpu ?? a.configuration?.instance_type?.vcpu ?? NaN);
		const type = a.instance_type ?? a.configuration?.instance_type ?? '';
		const v = Number.isFinite(vcpu) ? vcpu : null;
		if (v !== null) reserved += v * Number(a.max_instances ?? 0);
		p(`- app ${a.name}: max_instances ${a.max_instances}, instance_type ${JSON.stringify(type)}, vcpu ${v ?? '?'}, memory ${a.configuration?.memory ?? a.configuration?.memory_mib ?? '?'}, disk ${JSON.stringify(a.configuration?.disk ?? null)}`);
	}
	p(`- reserved vCPU across the ${all.length} applications (where the vcpu is reported): ${reserved}`);
	p();
}

async function logs(script: string, since: Date, until: Date, search: string, key = '$workers.scriptName', allLevels = false, media = false): Promise<{ warn: number; error: number; readable: boolean }> {
	p(`## Logs: ${script}${key === '$workers.scriptName' ? '' : ` (${key})`}`);
	const filters: unknown[] = [{ key, operation: 'eq', type: 'string', value: script }];
	if (search) filters.push({ key: '$metadata.message', operation: 'includes', type: 'string', value: search });
	const r = await post(`/accounts/${account}/workers/observability/telemetry/query`, {
		queryId: `media-diagnostics-${script}`,
		timeframe: { from: since.getTime(), to: until.getTime() },
		view: 'events',
		limit: 1000,
		parameters: { datasets: key === '$workers.scriptName' ? ['cloudflare-workers'] : [], filters, filterCombination: 'and' },
	});
	if (!r.ok) {
		p(`unavailable: ${errs(r)}`), p();
		return { warn: 0, error: 0, readable: false };
	}
	const x = mediaLogLines(r.body.result?.events?.events ?? [], { allLevels, media });
	leftOut += x.leftOut;
	for (const line of x.lines) p(line);
	p();
	return { warn: x.warn, error: x.error, readable: true };
}

/**
 * Warn/error lines (these Workers log nothing else; invocation events and console.log are left out), without the
 * restricted areas. `media`: the media Worker and its container, whose lines have no tag and no such areas: in
 * full unless one names them. Pure.
 */
export function mediaLogLines(all: any[], { allLevels = false, media = false } = {}): { lines: string[]; leftOut: number; warn: number; error: number } {
	const level = (e: any) => String(e.$metadata?.level ?? e.source?.level ?? '');
	const wanted = all.filter((e) => allLevels || /warn|error/i.test(level(e)));
	const ids = new Set(wanted.map((e) => e.$workers?.requestId).filter(Boolean));
	// Placed with every line of their requests: one of them can name the area the others do not
	const of = placed(all.filter((e) => wanted.includes(e) || ids.has(e.$workers?.requestId))).filter((x) => wanted.includes(x.e));
	const rows = of
		.map(({ e, template }) => {
			const t = new Date(e.timestamp ?? e.$metadata?.timestamp ?? 0).toISOString();
			const text = e.$metadata?.message ?? e.source?.message ?? '';
			const trigger = e.$workers?.event?.queue ? 'queue' : e.$workers?.eventType ?? '';
			if (template && !media) return `- ${t} [${level(e)}] ${trigger} ${messageTemplate(text)}`;
			const c = e.$container ? ` {placement:${e.$container.placementId ?? ''},host:${e.$container.hostname ?? ''},v:${e.$container.version ?? ''}}` : '';
			return `- ${t} [${level(e)}] ${trigger} ${text} ${clip(typeof e.source === 'object' ? JSON.stringify(e.source) : e.source, 700)}${c}`;
		})
		.sort();
	const warn = of.filter((x) => /warn/i.test(level(x.e))).length;
	return { lines: [`${rows.length} events`, ...rows], leftOut: wanted.length - of.length, warn, error: of.length - warn };
}

async function discover(names: Names, since: Date, until: Date): Promise<void> {
	p(`## Observability: where the container logs are`);
	const timeframe = { from: since.getTime(), to: until.getTime() };
	for (const key of ['$metadata.service', '$workers.scriptName', '$metadata.type', 'dataset']) {
		const r = await post(`/accounts/${account}/workers/observability/telemetry/values`, { key, type: 'string', timeframe, limit: 200, datasets: [] });
		const vals = (r.body?.result ?? []).map((v: any) => String(v.value)).filter((v: string) => key !== '$metadata.service' && key !== '$workers.scriptName' ? true : v.includes(names.media.replace(/-(stage|qa)$/, '')));
		p(`- ${key}: ${r.ok ? clip(JSON.stringify(vals), 1500) : errs(r)}`);
	}
	const k = await post(`/accounts/${account}/workers/observability/telemetry/keys`, { timeframe, limit: 1000, datasets: [] });
	const keys = (k.body?.result ?? []).map((x: any) => String(x.key)).filter((x: string) => /contain|instance|exit|stream|service|dataset|app/i.test(x));
	p(`- keys: ${k.ok ? clip(JSON.stringify(keys), 2000) : errs(k)}`);
	// Container output, wherever it is: every event whose service names the transcoder application
	// By application id (from the Containers API), so only our own application is read
	const apps = await get(`/accounts/${account}/containers/applications`);
	const mine = (apps.body?.result ?? []).filter((a: any) => typeof a.name === 'string' && a.name.startsWith(names.media) && (names.media !== 'al-ummah-now-media' || !/-(stage|qa)/.test(a.name)));
	for (const a of mine) await logs(a.id, since, until, '', '$container.applicationId', true, true);
	p();
}

/** The p-th percentile (0..100) of sorted numbers, nearest rank; null when empty. */
export function percentile(sorted: number[], p: number): number | null {
	if (!sorted.length) return null;
	const rank = Math.ceil((p / 100) * sorted.length);
	return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

/**
 * Start time of a transcode: media_jobs.queued_at (api-videos queued it) → started_at (the container
 * accepted the job and FFmpeg started: the Transcoder's 'started' event). Includes the queue's
 * delivery, any wait for a free slot and the container's cold start. First attempts only (a retry
 * waits on purpose). Read-only aggregate; prints no ids.
 */
export const START_TIMES_SQL = `SELECT CAST((julianday(started_at) - julianday(queued_at)) * 86400000 AS INTEGER) AS ms
 FROM media_jobs WHERE started_at IS NOT NULL AND queued_at >= datetime('now', '-30 days') AND attempts <= 1 ORDER BY ms LIMIT 5000`;

/** The slowest first-attempt starts (read-only): what each waited on. */
export const SLOWEST_STARTS_SQL = `SELECT video_id, job_id, status, reason, attempts, queued_at, started_at, ready_at, failed_at, error, container_seconds, instance_type,
 CAST((julianday(started_at) - julianday(queued_at)) * 86400000 AS INTEGER) AS ms
 FROM media_jobs WHERE started_at IS NOT NULL AND queued_at >= datetime('now', '-30 days') AND attempts <= 1 ORDER BY ms DESC LIMIT 3`;

export function startTimeSummary(values: number[]): string {
	const ms = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
	if (!ms.length) return 'no transcodes started in the last 30 days';
	const s = (v: number | null) => (v === null ? '–' : `${(v / 1000).toFixed(1)} s`);
	return `${ms.length} transcodes: p50 ${s(percentile(ms, 50))}, p95 ${s(percentile(ms, 95))}, fastest ${s(ms[0]!)}, slowest ${s(ms[ms.length - 1]!)}`;
}

async function startTimes(env: EnvName): Promise<void> {
	p('## Transcode start times (30 days: queued → FFmpeg running, first attempts)');
	const r = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql: START_TIMES_SQL });
	if (!r.ok) {
		p(`- not readable: ${errs(r)}`);
		p();
		return;
	}
	const rows: { ms: number }[] = r.body?.result?.[0]?.results ?? [];
	const ms = rows.map((x) => Number(x.ms)).filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
	data.starts = { n: ms.length, p50: percentile(ms, 50) ?? 0, p95: percentile(ms, 95) ?? 0 };
	p(`- ${startTimeSummary(ms)}`);
	p();
	const slow = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql: SLOWEST_STARTS_SQL });
	const worst: Record<string, unknown>[] = slow.ok ? (slow.body?.result?.[0]?.results ?? []) : [];
	p('### Slowest starts');
	if (!slow.ok) p(`- not readable: ${errs(slow)}`);
	for (const w of worst) p(`- ${JSON.stringify(w)}`);
	p();
	// The media Worker's own lines around each slow start: why it waited
	for (const w of worst) {
		const queued = Date.parse(String(w.queued_at));
		const started = Date.parse(String(w.started_at));
		if (!Number.isFinite(queued) || !Number.isFinite(started)) continue;
		await logs(namesFor(env).media, new Date(queued - 120_000), new Date(started + 120_000), '', undefined, false, true);
	}
}

/**
 * The Delivery page's cost inputs over 30 days (read-only aggregates, the same tables its /summary
 * reads): R2 jobs (seconds of video, container seconds, bytes) split by status, attempts and length,
 * the collector's daily cost metrics per provider, and viewer-hours per provider from the players.
 */
export const COST_INPUT_SQL = {
	jobs: `SELECT status, attempts > 1 AS retried, duration_seconds < 60 AS short, COUNT(*) AS n, SUM(duration_seconds) AS video_s,
 SUM(container_seconds) AS container_s, SUM(bytes) AS bytes FROM media_jobs WHERE queued_at >= datetime('now', '-30 days')
 GROUP BY status, retried, short ORDER BY status, retried, short`,
	costs: `SELECT provider, metric, COUNT(*) AS days, SUM(value) AS total FROM delivery_cost_daily
 WHERE day >= date('now', '-30 days') GROUP BY provider, metric ORDER BY provider, metric`,
	viewers: `SELECT provider, SUM(sessions) AS sessions, SUM(watch_ms) / 3600000.0 AS viewer_hours, SUM(kbps_watch_s) AS kbps_watch_s,
 SUM(watch_ms) AS watch_ms FROM playback_qoe_daily WHERE day >= date('now', '-30 days') GROUP BY provider`,
} as const;

async function costInputs(env: EnvName): Promise<void> {
	p('## Delivery cost inputs (30 days)');
	for (const [name, sql] of Object.entries(COST_INPUT_SQL)) {
		const r = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql });
		p(`### ${name}`);
		if (!r.ok) {
			p(`- not readable: ${errs(r)}`);
			continue;
		}
		for (const row of r.body?.result?.[0]?.results ?? []) p(`- ${JSON.stringify(row)}`);
	}
	p();
}

/**
 * --mode status: every video's stored status next to its R2 job (read-only SELECTs of api-videos' search D1,
 * content_ownership and media_jobs). Finds the videos whose failure the lists hide: a failed or dead job
 * under a row that says ready or processing, a job stuck queued or transcoding, an upload with no job.
 * Ids, statuses and times only (no titles, owners or channels); the sealed report holds the lists.
 */
const VIDEO_JOB_COLS = `v.id, v.upload_status, v.studio_status, j.status AS job, j.attempts, j.queued_at, j.started_at, j.updated_at AS job_updated,
 j.failed_at, substr(j.error, 1, 160) AS error, datetime(v.created_at / 1000, 'unixepoch') AS created, datetime(v.updated_at / 1000, 'unixepoch') AS updated`;
const VIDEOS = `content_ownership v LEFT JOIN media_jobs j ON j.video_id = v.id WHERE v.kind = 'video' AND v.is_deleted = 0`;
export const STATUS_SQL = {
	counts: `SELECT v.upload_status, v.studio_status, j.status AS job, COUNT(*) AS n FROM ${VIDEOS} GROUP BY 1, 2, 3 ORDER BY n DESC`,
	errors: `SELECT substr(error, 1, 60) AS error, COUNT(*) AS n FROM media_jobs WHERE status = 'failed' GROUP BY 1 ORDER BY n DESC LIMIT 40`,
	/** The R2 job failed; the row says otherwise (Bunny's copy may play) */
	r2FailedShownOtherwise: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND j.status = 'failed' AND COALESCE(v.studio_status, '') <> 'failed' ORDER BY j.updated_at DESC LIMIT 300`,
	/** Queued or transcoding with no word for 2 hours */
	jobsStuck: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND j.status IN ('queued', 'transcoding') AND j.updated_at < datetime('now', '-2 hours') ORDER BY j.updated_at LIMIT 300`,
	/** Not ready, no R2 job ever recorded, older than 6 hours */
	noJob: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND v.upload_status IN ('initiated', 'uploading', 'processing') AND j.video_id IS NULL AND v.created_at < (strftime('%s', 'now') - 21600) * 1000 ORDER BY v.created_at DESC LIMIT 300`,
	/** The upload failed; Studio's tab says otherwise */
	uploadFailedShownOtherwise: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND v.upload_status = 'failed' AND COALESCE(v.studio_status, '') <> 'failed' ORDER BY v.updated_at DESC LIMIT 300`,
	/** Every job still going, and every video that failed: their records are read too (recordFacts) */
	active: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND (j.status IN ('queued', 'transcoding') OR v.upload_status IN ('initiated', 'uploading', 'processing')) ORDER BY v.updated_at LIMIT 100`,
	failed: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND (j.status = 'failed' OR v.upload_status = 'failed' OR v.studio_status = 'failed') ORDER BY v.updated_at DESC LIMIT 100`,
	/** Studio says processing for more than a day */
	processingDayOld: `SELECT ${VIDEO_JOB_COLS} FROM ${VIDEOS} AND v.studio_status = 'processing' AND v.updated_at < (strftime('%s', 'now') - 86400) * 1000 ORDER BY v.updated_at LIMIT 300`,
} as const;

/** Videos' R2 bucket per environment (apps/api-videos/wrangler*.jsonc), read by key only. */
export const VIDEOS_BUCKET: Record<EnvName, string> = { production: 'videos', stage: 'videos-stage', qa: 'videos-qa' };

/** Records read at most */
const RECORDS_MAX = 60;

/**
 * The processing state of one video record: statuses, issue, R2 job, providers and the Bunny check. No title,
 * description, owner, channel or file name. Pure.
 */
export function recordFacts(v: any): Record<string, unknown> {
	if (!v || typeof v !== 'object') return { record: v === null ? 'missing' : 'unreadable' };
	const pick = (o: any, keys: string[]) => (o && typeof o === 'object' ? Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, typeof o[k] === 'string' ? clip(o[k], 160) : o[k]])) : o);
	const providers = v.media?.providers && typeof v.media.providers === 'object'
		? Object.fromEntries(Object.entries(v.media.providers).map(([k, x]) => [k, pick(x, ['status', 'error', 'readyAt'])]))
		: undefined;
	return {
		uploadStatus: v.uploadStatus, processingStatus: v.processingStatus, scheduledPublishStatus: v.scheduledPublishStatus,
		isDeleted: v.isDeleted, abandoned: v.abandoned ? true : undefined, dateCreated: v.dateCreated, dateModified: v.dateModified, playableAt: v.playableAt,
		processingIssue: pick(v.processingIssue, ['kind', 'code', 'reason', 'at']),
		r2: pick(v.r2, ['status', 'jobId', 'attempts', 'queuedAt', 'startedAt', 'readyAt', 'failedAt', 'error', 'sweeps']),
		providers,
		processingCheck: pick(v.processingCheck, ['attempt', 'startedAt', 'lastCheckedAt', 'nextCheckAt', 'finishedAt', 'outcome', 'bunnyStatus', 'bunnyProgress', 'bunnyMissing', 'restarts']),
		processingAnnounced: v.processingAnnounced,
		hasBunnyGuid: typeof v.bunnyGuid === 'string' || typeof v.bunnyVideoId === 'string' ? true : undefined,
	};
}

async function readRecord(env: EnvName, id: string): Promise<Record<string, unknown>> {
	const res = await fetch(`${API}/accounts/${account}/r2/buckets/${VIDEOS_BUCKET[env]}/objects/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } });
	if (res.status === 404) return recordFacts(null);
	if (!res.ok) return { record: `HTTP ${res.status}` };
	return recordFacts(await res.json().catch(() => undefined));
}

/** The public part of the status mode: how many rows each list has. */
const statusCounts: Partial<Record<keyof typeof STATUS_SQL, number | null>> = {};

async function statusReport(env: EnvName): Promise<void> {
	p('# Video status next to the R2 job (read-only)');
	for (const [name, sql] of Object.entries(STATUS_SQL)) {
		const key = name as keyof typeof STATUS_SQL;
		const r = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql });
		p(`## ${name}`);
		if (!r.ok) {
			statusCounts[key] = null;
			p(`- not readable: ${errs(r)}`);
			continue;
		}
		const rows: Record<string, unknown>[] = r.body?.result?.[0]?.results ?? [];
		statusCounts[key] = rows.length;
		p(`- ${rows.length} rows`);
		for (const row of rows) {
			const read = key !== 'counts' && key !== 'errors' && typeof row.id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(row.id) && recordsRead < RECORDS_MAX;
			if (read) recordsRead++;
			p(`- ${JSON.stringify(row)}${read ? `\n  record: ${JSON.stringify(await readRecord(env, row.id as string))}` : ''}`);
		}
		p();
	}
}
let recordsRead = 0;

async function costInvestigation(env: EnvName): Promise<void> {
	if (env !== 'production') throw new Error('This report requires production');
	const queries = {
  "jobs": "WITH jobs AS (SELECT j.*, EXISTS(SELECT 1 FROM media_backfill_items b WHERE b.job_id=j.job_id) AS backfill FROM media_jobs j WHERE date(queued_at) BETWEEN '2026-11-30' AND '2026-12-05' OR date(COALESCE(ready_at,failed_at,updated_at)) BETWEEN '2026-11-30' AND '2026-12-05') SELECT date(queued_at) AS day, COALESCE(reason,'none') AS reason, backfill, status, attempts>1 AS retried, count(*) AS jobs, sum(container_seconds) AS seconds, count(container_seconds) AS timed, avg(duration_seconds) AS avg_video_s, sum(bytes) AS bytes, sum(objects) AS objects, sum(CASE WHEN json_valid(rungs) THEN json_array_length(rungs) END) AS rungs, avg(CASE WHEN started_at IS NOT NULL AND COALESCE(ready_at,failed_at) IS NOT NULL THEN (julianday(COALESCE(ready_at,failed_at))-julianday(started_at))*86400 END) AS avg_wall_s FROM jobs GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5",
  "backfill": "SELECT substr(r.id,1,8) AS run, r.status, r.created_at, r.started_at, r.finished_at, r.stop_reason, json_extract(r.settings,'$.concurrency') AS concurrency, json_extract(r.settings,'$.spacingSeconds') AS spacing_s, json_extract(r.settings,'$.budgetUsd') AS budget, b.state, count(b.video_id) AS items, sum(b.est_usd) AS est, sum(b.spent_usd) AS spent, sum(b.container_seconds) AS seconds, sum(b.egress_bytes) AS bunny_read_bytes, sum(b.stored_bytes) AS stored_bytes, sum(b.class_a_ops) AS class_a, sum(b.attempts) AS attempts FROM media_backfill_runs r LEFT JOIN media_backfill_items b ON r.id=b.run_id WHERE date(r.updated_at)>='2026-11-30' GROUP BY r.id,b.state ORDER BY r.started_at,r.id,b.state",
  "backfill_daily": "SELECT date(started_at) AS day, substr(run_id,1,8) AS run, state, count(*) AS items, count(job_id) AS transcodes, sum(container_seconds) AS seconds, sum(egress_bytes) AS bunny_read_bytes, sum(stored_bytes) AS stored_bytes, sum(class_a_ops) AS class_a, sum(spent_usd) AS spent, sum(attempts>1) AS retried FROM media_backfill_items WHERE date(started_at) BETWEEN '2026-11-30' AND '2026-12-05' GROUP BY 1,2,3 ORDER BY 1,2,3",
  "outliers": "SELECT video_id, job_id, date(queued_at) AS day, reason, status, attempts, duration_seconds AS video_s, container_seconds AS container_s, objects, CASE WHEN json_valid(rungs) THEN json_array_length(rungs) END AS rungs, CASE WHEN json_valid(rungs) THEN (SELECT group_concat(json_extract(value,'$.state')) FROM json_each(rungs)) END AS rung_states, round(container_seconds/max(1,duration_seconds),2) AS ratio FROM media_jobs WHERE date(queued_at) BETWEEN '2026-11-30' AND '2026-12-05' AND (attempts>=3 OR status IN ('queued','transcoding','failed') OR (container_seconds>=600 AND container_seconds>duration_seconds*3)) ORDER BY attempts DESC, container_seconds DESC LIMIT 25",
  "captions": "SELECT date(created_at) AS day, kind, status, count(*) AS jobs, sum(attempts>1) AS retried, sum(audio_manifest_key IS NOT NULL) AS with_audio FROM caption_jobs WHERE date(created_at) BETWEEN '2026-11-30' AND '2026-12-05' GROUP BY 1,2,3 ORDER BY 1,2,3",
  "originals": "SELECT date(completed_at) AS day, COALESCE(keep,'standard') AS kind, count(*) AS originals, sum(bytes) AS bytes, sum(parts) AS parts FROM media_originals WHERE date(completed_at) BETWEEN '2026-11-30' AND '2026-12-05' GROUP BY 1,2 ORDER BY 1,2"
};
	for (const [name, sql] of Object.entries(queries)) {
		const r = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql });
		p(JSON.stringify({ name, rows: r.ok ? r.body?.result?.[0]?.results : null, error: r.ok ? undefined : errs(r) }));
	}
}

async function main(): Promise<void> {
	if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');
	const env = arg('env', 'production') as EnvName;
	if (!['production', 'stage', 'qa'].includes(env)) throw new Error('--env must be production, stage or qa');
	const hours = Math.min(72, Math.max(1, Number(arg('hours', '6')) || 6));
	const search = arg('search', '');
	const until = new Date();
	const since = new Date(until.getTime() - hours * 3600_000);
	const names = namesFor(env);
	const statusMode = arg('mode', 'full') === 'status';
	if (statusMode && search === 'transcoder-cost-investigation') await costInvestigation(env);
	else if (statusMode) await statusReport(env);
	else await fullReport(env, names, since, until, search);
	const sealedPath = arg('sealed', '');
	if (sealedPath) writeFileSync(sealedPath, JSON.stringify(seal(out.join('\n') + '\n')));
	process.stdout.write(publicMedia({ env, since, until, ...data, ...(statusMode ? { status: statusCounts } : {}) }).join('\n') + '\n');
}

async function fullReport(env: EnvName, names: Names, since: Date, until: Date, search: string): Promise<void> {
	p(`# Media diagnostics: ${env}, ${since.toISOString()} → ${until.toISOString()}`);
	p();
	await deployments(names);
	await queues(names, since, until);
	await containers(names);
	await startTimes(env);
	await costInputs(env);
	for (const [app, s] of [['media', names.media], ['api-videos', names.videos], ['admin-api', names.admin]] as const) data.logs.push({ app, ...(await logs(s, since, until, search, undefined, false, app === 'media')) });
	// Where the transcoder container's own output (stdout/stderr, exits) is: services and keys that mention it
	await discover(names, since, until);
	p(`${leftOut} restricted lines left out`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((error) => {
		// The log is public: the reason goes into the sealed report only
		const sealedPath = arg('sealed', '');
		if (sealedPath) writeFileSync(sealedPath, JSON.stringify(seal(scrub(`${out.join('\n')}\nfailed: ${error instanceof Error ? error.stack : String(error)}\n`))));
		process.stderr.write('media-diagnostics failed; the reason is in the sealed report\n');
		process.exit(1);
	});
}
