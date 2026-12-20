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
	production: 'f99c7679-5587-4941-adf0-888aaf8af539',
	stage: 'f5640ddc-f35e-4b96-9abd-bfa5c541777b',
	qa: '170ebcdf-7304-4495-be30-4900b66d2892',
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

/** Processor's REPORTS D1 (ai_budget_daily, ai_usage_daily) per environment, from apps/processor/wrangler*.jsonc. */
export const REPORTS_D1: Record<EnvName, string> = {
	production: '2fe2689c-3728-4838-955c-1cbea4656514',
	stage: '22941095-7728-4d99-9612-a353007584f4',
	qa: 'b00c1a91-4351-48ff-b9f0-2dc75a7928bc',
};
/** api-videos' global settings bucket (captions/settings.json), read by key only. */
export const SETTINGS_BUCKET: Record<EnvName, string> = { production: 'global-settings', stage: 'global-settings-stage', qa: 'global-settings-qa' };
const CAPTION_STATUSES = "('queued', 'extracting', 'transcribing', 'translating', 'postprocessing', 'waiting_budget', 'ready', 'failed', 'cancelled')";

/**
 * --mode captions: why caption jobs wait for the caption budget (read-only SELECTs; every caption_jobs query
 * goes through idx_caption_jobs_status, every budget/usage query through its (day, …) primary key).
 * Who created the jobs (kind, waived = an Admin Tools import), duplicates per video and language, attempts,
 * and the budget: what was reserved and what was really charged per UTC day, next to the configured cap.
 */
export const CAPTIONS_SQL = {
	jobs: `SELECT kind, status, provider, model, waived, source_kind, COUNT(*) AS n, COUNT(DISTINCT video_id) AS videos, COUNT(DISTINCT language) AS languages,
		COUNT(DISTINCT requested_by) AS requesters, MIN(created_at) AS first_created, MAX(created_at) AS last_created, MAX(attempts) AS max_attempts
		FROM caption_jobs WHERE status IN ${CAPTION_STATUSES} GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY n DESC`,
	createdPerDay: `SELECT substr(created_at, 1, 10) AS day, kind, waived, status, COUNT(*) AS n FROM caption_jobs WHERE status IN ${CAPTION_STATUSES}
		AND created_at >= datetime('now', '-21 days') GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
	finishedPerDay: `SELECT substr(finished_at, 1, 10) AS day, kind, status, COUNT(*) AS n FROM caption_jobs WHERE status IN ('ready', 'failed', 'cancelled')
		AND finished_at >= datetime('now', '-21 days') GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
	activeDuplicates: `SELECT video_id, language, kind, COUNT(*) AS n FROM caption_jobs WHERE status NOT IN ('ready', 'failed', 'cancelled')
		GROUP BY 1, 2, 3 HAVING COUNT(*) > 1 ORDER BY n DESC LIMIT 50`,
	allDuplicates: `SELECT kind, n AS jobs_per_video_language, COUNT(*) AS pairs FROM (SELECT video_id, language, kind, COUNT(*) AS n FROM caption_jobs
		WHERE status IN ${CAPTION_STATUSES} GROUP BY 1, 2, 3) GROUP BY 1, 2 ORDER BY 1, 2`,
	waitingPerVideo: `SELECT n AS languages_waiting, COUNT(*) AS videos FROM (SELECT video_id, COUNT(*) AS n FROM caption_jobs WHERE status = 'waiting_budget'
		GROUP BY 1) GROUP BY 1 ORDER BY 1`,
	waitingProgress: `SELECT kind, progress_done, progress_total, attempts, COUNT(*) AS n FROM caption_jobs WHERE status = 'waiting_budget'
		GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT 60`,
	waitingErrors: `SELECT kind, substr(COALESCE(error, ''), 1, 60) AS error, COUNT(*) AS n FROM caption_jobs WHERE status IN ('failed', 'waiting_budget')
		GROUP BY 1, 2 ORDER BY n DESC LIMIT 30`,
} as const;
export const BUDGET_SQL = {
	budget: `SELECT day, feature, reserved, reserved * 0.011 / 1000 AS reserved_usd FROM ai_budget_daily
		WHERE day >= date('now', '-21 days') AND feature IN ('captions', 'inline_translate') ORDER BY day, feature`,
	usage: `SELECT day, feature, model, calls, input_tokens, output_tokens, neurons, usd FROM ai_usage_daily
		WHERE day >= date('now', '-21 days') AND feature IN ('captions', 'inline_translate') ORDER BY day, feature, model`,
	features: `SELECT feature, COUNT(*) AS days, SUM(reserved) AS reserved FROM ai_budget_daily WHERE day >= date('now', '-21 days') GROUP BY 1 ORDER BY 1`,
} as const;

/** The caption settings that decide the cap (monthlyBudgetUsd / 30 a day) and the provider: numbers and switches only. */
export function captionSettingFacts(v: any): Record<string, unknown> {
	if (!v || typeof v !== 'object') return { settings: v === null ? 'missing (defaults: production 100 USD a month)' : 'unreadable' };
	const t = v.translation && typeof v.translation === 'object' ? v.translation : {};
	return {
		monthlyBudgetUsd: v.monthlyBudgetUsd,
		dailyBudgetUsd: typeof v.monthlyBudgetUsd === 'number' ? Math.round((v.monthlyBudgetUsd / 30) * 100) / 100 : undefined,
		translation: { enabled: t.enabled, provider: t.provider, model: t.model, deeplLanguages: Array.isArray(t.deeplLanguages) ? t.deeplLanguages.length : undefined },
		inlineMonthlyBudgetUsd: v.inline?.monthlyBudgetUsd,
	};
}

const captionCounts: Partial<Record<string, number | null>> = {};

async function captionsReport(env: EnvName): Promise<void> {
	p('# Caption jobs and the caption budget (read-only)');
	const lists: [string, string, string][] = [
		...Object.entries(CAPTIONS_SQL).map(([n, sql]) => [n, SEARCH_D1[env], sql] as [string, string, string]),
		...Object.entries(BUDGET_SQL).map(([n, sql]) => [n, REPORTS_D1[env], sql] as [string, string, string]),
	];
	for (const [name, db, sql] of lists) {
		const r = await post(`/accounts/${account}/d1/database/${db}/query`, { sql });
		p(`## ${name}`);
		if (!r.ok) {
			captionCounts[name] = null;
			p(`- not readable: ${errs(r)}`);
			continue;
		}
		const rows: Record<string, unknown>[] = r.body?.result?.[0]?.results ?? [];
		captionCounts[name] = rows.length;
		for (const row of rows) p(`- ${JSON.stringify(row)}`);
		p();
	}
	p('## settings');
	const res = await fetch(`${API}/accounts/${account}/r2/buckets/${SETTINGS_BUCKET[env]}/objects/${encodeURIComponent('captions/settings.json')}`, { headers: { authorization: `Bearer ${token}` } });
	if (res.status === 404) p(`- ${JSON.stringify(captionSettingFacts(null))}`);
	else if (!res.ok) p(`- not readable: HTTP ${res.status}`);
	else p(`- ${JSON.stringify(captionSettingFacts(await res.json().catch(() => undefined)))}`);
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

/** A client family from a User-Agent: a fixed word, never the raw string. Pure. */
export function uaFamily(ua: unknown): string {
	if (typeof ua !== 'string' || !ua.trim()) return 'none';
	const s = ua;
	for (const [re, name] of [
		[/Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google|AdsBot-Google|Mediapartners-Google|Google-Extended|APIs-Google/i, 'googlebot'],
		[/bingbot|BingPreview|msnbot|adidxbot/i, 'bingbot'],
		[/YandexBot|YandexRenderResources|Yandex/i, 'yandex'],
		[/Baiduspider/i, 'baidu'], [/DuckDuckBot|DuckAssistBot/i, 'duckduckgo'], [/Applebot/i, 'applebot'], [/PetalBot/i, 'petalbot'],
		[/AhrefsBot|SemrushBot|MJ12bot|DotBot|DataForSeoBot|BLEXBot|serpstat/i, 'seo-bot'],
		[/GPTBot|ChatGPT-User|OAI-SearchBot|ClaudeBot|Claude-User|PerplexityBot|Bytespider|CCBot|Amazonbot|meta-externalagent|cohere-ai|Diffbot/i, 'ai-bot'],
		[/facebookexternalhit|Facebot|Twitterbot|LinkedInBot|Slackbot|Discordbot|TelegramBot|WhatsApp|Pinterest/i, 'social-bot'],
		[/HeadlessChrome|PhantomJS|Puppeteer|Playwright|Lighthouse|Chrome-Lighthouse|PTST|GTmetrix|Pingdom|UptimeRobot/i, 'headless'],
		[/curl|wget|python|aiohttp|httpx|Go-http-client|okhttp|axios|node-fetch|undici|Java\/|libwww|Scrapy/i, 'script'],
		[/bot|crawl|spider|slurp|fetcher|preview/i, 'other-bot'],
		[/AlUmmahNow|Al ?Ummah/i, 'our-app'],
		[/Edg\//, 'edge'], [/OPR\/|Opera/, 'opera'], [/Firefox\//, 'firefox'], [/Chrome\//, 'chrome'], [/Safari\//, 'safari'],
	] as [RegExp, string][]) if (re.test(s)) return name;
	return 'other';
}

/** Bot or viewer from the family, Cloudflare's verified-bot flag and a signed-in call. Pure. */
export function clientClass(f: { family: string; verifiedBot?: boolean; signedIn?: boolean }): 'viewer' | 'bot' | 'unknown' {
	if (f.signedIn) return 'viewer';
	if (f.verifiedBot) return 'bot';
	if (['googlebot', 'bingbot', 'yandex', 'baidu', 'duckduckgo', 'applebot', 'petalbot', 'seo-bot', 'ai-bot', 'social-bot', 'headless', 'script', 'other-bot'].includes(f.family)) return 'bot';
	if (['chrome', 'firefox', 'safari', 'edge', 'opera', 'our-app'].includes(f.family)) return 'viewer';
	return 'unknown';
}

/** A header of an invocation event, whatever shape Workers Logs gives it (object or [name, value] pairs) */
function headerOf(h: unknown, name: string): string | undefined {
	if (!h) return undefined;
	if (Array.isArray(h)) {
		const hit = h.find((x) => Array.isArray(x) && String(x[0]).toLowerCase() === name);
		return hit ? String(hit[1]) : undefined;
	}
	if (typeof h === 'object') for (const [k, v] of Object.entries(h as Record<string, unknown>)) if (k.toLowerCase() === name) return String(v);
	return undefined;
}

/** Key paths of an object (names only, never values), for finding where Workers Logs keeps a field */
function keyPaths(o: unknown, prefix = '', out: string[] = [], depth = 0): string[] {
	if (!o || typeof o !== 'object' || Array.isArray(o) || depth > 5) return out;
	for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
		const path = prefix ? `${prefix}.${k}` : k;
		if (/headers$/i.test(k)) out.push(`${path}{${Array.isArray(v) ? v.map((x) => (Array.isArray(x) ? x[0] : '?')).join(',') : v && typeof v === 'object' ? Object.keys(v).join(',') : typeof v}}`);
		else if (v && typeof v === 'object' && !Array.isArray(v)) keyPaths(v, path, out, depth + 1);
		else out.push(path);
	}
	return out;
}

export interface FallbackFacts { family: string; client: 'viewer' | 'bot' | 'unknown'; verifiedBot?: boolean; botCategory?: string; botScore?: number; signedIn: boolean; country?: string; asOrg?: string; refererHost?: string; app?: string }

/** The facts of one /playback request's invocation event: no IP, no raw User-Agent, no query string. Pure. */
export function fallbackFacts(e: any): FallbackFacts {
	const req = e?.$workers?.event?.request ?? e?.event?.request ?? {};
	const h = req.headers;
	const cf = req.cf ?? e?.$workers?.event?.cf ?? {};
	const family = uaFamily(headerOf(h, 'user-agent'));
	const auth = headerOf(h, 'authorization');
	// Present at all (Workers Logs may redact the value): a signed-in call
	const signedIn = typeof auth === 'string' && auth.trim().length > 0;
	const bm = cf.botManagement ?? {};
	const verifiedBot = bm.verifiedBot === true || typeof cf.verifiedBotCategory === 'string' && cf.verifiedBotCategory.length > 0 ? true : undefined;
	let refererHost: string | undefined;
	try {
		const r = headerOf(h, 'referer');
		refererHost = r ? new URL(r).host : undefined;
	} catch {
		refererHost = 'unparsable';
	}
	const client = headerOf(h, 'x-aun-client');
	return {
		family,
		client: clientClass({ family: client ? 'our-app' : family, verifiedBot, signedIn }),
		...(verifiedBot ? { verifiedBot } : {}),
		...(typeof cf.verifiedBotCategory === 'string' && cf.verifiedBotCategory ? { botCategory: cf.verifiedBotCategory } : {}),
		...(typeof bm.score === 'number' ? { botScore: bm.score } : {}),
		signedIn,
		...(typeof cf.country === 'string' ? { country: cf.country } : {}),
		...(typeof cf.asOrganization === 'string' ? { asOrg: clip(cf.asOrganization, 60) } : {}),
		...(refererHost ? { refererHost } : {}),
		...(client ? { app: clip(client.split(' ')[0] ?? '', 40) } : {}),
	};
}

/** Bunny-only published videos (no R2 job): the set the fallbacks are checked against */
export const BUNNY_ONLY_SQL = `SELECT v.id, v.upload_status FROM ${VIDEOS} AND j.video_id IS NULL AND v.studio_status = 'published' ORDER BY v.id LIMIT 1000`;

/** Kind of a stored URL, by host and scheme only (never the path). Pure. */
export function urlKind(url: unknown, hosts: { primary: string; legacy: string }): string {
	if (typeof url !== 'string' || !url.trim()) return 'none';
	const u = url.trim();
	const m = /^(https?:)?(\/\/)?([^/?#]+)/i.exec(u);
	const scheme = m?.[1] ? m[1].toLowerCase().replace(':', '') : m?.[2] ? 'proto-relative' : 'schemeless';
	const host = (m?.[3] ?? '').toLowerCase();
	const where = host === hosts.primary ? 'bunny-primary' : host === hosts.legacy ? 'bunny-legacy' : /\.b-cdn\.net$/.test(host) ? 'bunny-other' : /(^|\.)alummahnow\.net$/.test(host) ? 'ours' : /mediadelivery\.net$|bunnycdn\.com$/.test(host) ? 'bunny-api' : 'other';
	return `${scheme}:${where}`;
}

/** Which Bunny library a record points at, as lib/bunny/libraries.ts pickLibrary reads it: shape only. Pure. */
export function libraryHintFacts(v: any, hosts: { primary: string; legacy: string }): Record<string, unknown> {
	if (!v || typeof v !== 'object') return { record: v === null ? 'missing' : 'unreadable' };
	const bunny = v.media?.providers?.bunny;
	return {
		uploadStatus: v.uploadStatus ?? null,
		bunnyLibraryId: v.bunnyLibraryId ?? null,
		providerLibraryId: bunny?.libraryId ?? null,
		providerRefIsId: bunny?.ref ? bunny.ref === v.id : null,
		bunnyRemoved: v.bunnyRemoved ? true : undefined,
		hasMedia: v.media ? true : false,
		playUrl: urlKind(v.playUrl, hosts),
		thumbnailUrl: urlKind(v.thumbnailUrl, hosts),
		imported: v.importedFrom ? true : undefined,
	};
}

/** Fallback and QoE history (daily aggregates, no ids): when the Bunny 4xx started, and whether any Bunny session played */
export const FALLBACK_HISTORY_SQL = {
	fallbacksDaily: `SELECT day, requested, actual, reason, server_fallbacks, qoe_sessions FROM playback_fallback_daily WHERE day >= date('now', '-60 days') ORDER BY day, requested, reason`,
	bunnyQoeDaily: `SELECT day, device, country, sessions, started, errors, fallbacks, watch_ms FROM playback_qoe_daily WHERE provider = 'bunny' AND day >= date('now', '-60 days') ORDER BY day`,
} as const;

const BUNNY_HOSTS = { primary: 'vz-25839d05-80d.b-cdn.net', legacy: 'vz-215a1ffd-a5a.b-cdn.net' };

async function bunnyOnlyHints(env: EnvName, failedIds: Set<string>): Promise<void> {
	p('## Bunny-only videos: library hints, failed vs not');
	const r = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql: BUNNY_ONLY_SQL });
	if (!r.ok) return void p(`- not readable: ${errs(r)}`);
	const rows: { id: string }[] = r.body?.result?.[0]?.results ?? [];
	const tally = new Map<string, { failed: number; not: number }>();
	let read = 0;
	for (const row of rows) {
		if (typeof row.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(row.id)) continue;
		const res = await fetch(`${API}/accounts/${account}/r2/buckets/${VIDEOS_BUCKET[env]}/objects/${encodeURIComponent(row.id)}`, { headers: { authorization: `Bearer ${token}` } });
		const facts = res.status === 404 ? libraryHintFacts(null, BUNNY_HOSTS) : res.ok ? libraryHintFacts(await res.json().catch(() => undefined), BUNNY_HOSTS) : { record: `HTTP ${res.status}` };
		read++;
		const key = JSON.stringify(facts);
		const t = tally.get(key) ?? { failed: 0, not: 0 };
		if (failedIds.has(row.id)) t.failed++;
		else t.not++;
		tally.set(key, t);
	}
	const failedRead = rows.filter((x) => failedIds.has(x.id)).length;
	fallbackCounts['bunny-only:read'] = read;
	fallbackCounts['bunny-only:failed'] = failedRead;
	p(`- ${rows.length} Bunny-only published videos, ${read} records read, ${failedRead} of them in the fallback lines`);
	for (const [k, t] of [...tally].sort((a, b) => b[1].failed + b[1].not - (a[1].failed + a[1].not))) p(`- failed ${t.failed} · not seen failing ${t.not} · ${k}`);
}

/** The zone the videos API is served on (alummahnow.net; scripts/media-cdn/apply.ts ZONE_ID) */
const API_ZONE_ID = 'c4bb47f0b975e752345d0f3700998e09';

/** /playback requests per client from the zone's HTTP analytics: the raw user agent becomes a family word here and is never printed */
async function fallbackRequestsByClient(since: Date, until: Date): Promise<void> {
	await zoneByClient(since, until, '/playback requests', 'clientRequestPath_like: "/api/videos/%/playback"', 'zone');
	// The web's watch pages call api-videos from a Server Action (a POST to the page): who sends those POSTs is who plays
	await zoneByClient(since, until, 'watch page Server Action POSTs', 'clientRequestHTTPHost: "videos.alummahnow.net", clientRequestHTTPMethodName: "POST", clientRequestPath_like: "/%/video/%"', 'watch');
}

async function zoneByClient(since: Date, until: Date, title: string, filter: string, prefix: string): Promise<void> {
	p(`## ${title} by client (zone HTTP analytics)`);
	const fieldSets = [
		'userAgent clientCountryName edgeResponseStatus verifiedBotCategory clientRequestHTTPHost',
		'userAgent clientCountryName edgeResponseStatus clientRequestHTTPHost',
	];
	for (const fields of fieldSets) {
		const r = await post('/graphql', {
			query: `query($z: String!, $s: Time!, $u: Time!) { viewer { zones(filter: {zoneTag: $z}) {
				httpRequestsAdaptiveGroups(limit: 5000, filter: {datetime_geq: $s, datetime_leq: $u, ${filter}}) {
					count dimensions { ${fields} } } } } }`,
			variables: { z: API_ZONE_ID, s: since.toISOString(), u: until.toISOString() },
		});
		const groups: any[] | undefined = r.body?.data?.viewer?.zones?.[0]?.httpRequestsAdaptiveGroups;
		if (!groups) {
			p(`- fields "${fields}" unavailable: ${clip(JSON.stringify(r.body?.errors ?? r.status), 400)}`);
			continue;
		}
		const tally = new Map<string, number>();
		for (const g of groups) {
			const d = g.dimensions ?? {};
			const family = uaFamily(d.userAgent);
			const client = clientClass({ family, verifiedBot: typeof d.verifiedBotCategory === 'string' && d.verifiedBotCategory.length > 0 });
			const key = JSON.stringify({ client, family, botCategory: d.verifiedBotCategory || undefined, country: d.clientCountryName, as: d.clientASNDescription ? clip(d.clientASNDescription, 50) : undefined, status: d.edgeResponseStatus, host: d.clientRequestHTTPHost });
			tally.set(key, (tally.get(key) ?? 0) + (g.count ?? 0));
			fallbackCounts[`${prefix}:client:${client}`] = (fallbackCounts[`${prefix}:client:${client}`] ?? 0) + (g.count ?? 0);
			fallbackCounts[`${prefix}:family:${family}`] = (fallbackCounts[`${prefix}:family:${family}`] ?? 0) + (g.count ?? 0);
		}
		for (const [k, n] of [...tally].sort((a, b) => b[1] - a[1])) p(`- ${n} ${k}`);
		return;
	}
}

/** --mode fallbacks: who sent each "[Media] Playback fell back" (bot or viewer), from the request's invocation event. */
export const fallbackCounts: Record<string, number> = {};
async function fallbacksReport(env: EnvName, names: Names, since: Date, until: Date): Promise<void> {
	p(`# Playback fallbacks by client: ${since.toISOString()} → ${until.toISOString()}`);
	const timeframe = { from: since.getTime(), to: until.getTime() };
	const query = (id: string, filters: unknown[]) => post(`/accounts/${account}/workers/observability/telemetry/query`, { queryId: id, timeframe, view: 'events', limit: 2000, parameters: { datasets: ['cloudflare-workers'], filters, filterCombination: 'and' } });
	const script = { key: '$workers.scriptName', operation: 'eq', type: 'string', value: names.videos };
	const lines = await query('media-diagnostics-fallback-lines', [script, { key: '$metadata.message', operation: 'includes', type: 'string', value: 'Playback fell back' }]);
	if (!lines.ok) return void p(`- lines unavailable: ${errs(lines)}`);
	const events: any[] = lines.body?.result?.events?.events ?? [];
	const byRequest = new Map<string, any>();
	const rid = (e: any): string | undefined => e?.$metadata?.requestId ?? e?.$workers?.requestId;
	for (const e of events) if (rid(e)) byRequest.set(rid(e)!, e);
	p(`- ${events.length} lines, ${byRequest.size} requests`);
	// The invocation events of /playback requests (request headers and cf live there, if anywhere)
	const inv: any[] = [];
	for (const key of ['$workers.event.request.url', '$workers.event.request.path']) {
		const r = await query(`media-diagnostics-fallback-inv-${key}`, [script, { key: '$metadata.type', operation: 'eq', type: 'string', value: 'cf-worker-event' }, { key, operation: 'includes', type: 'string', value: '/playback' }]);
		p(`- invocation query on ${key}: ${r.ok ? `${(r.body?.result?.events?.events ?? []).length} events` : errs(r)}`);
		if (r.ok) inv.push(...(r.body?.result?.events?.events ?? []));
		if (inv.length) break;
	}
	const invByRequest = new Map<string, any>();
	for (const e of inv) if (rid(e)) invByRequest.set(rid(e)!, e);
	// Where the fields are (names only), from one line and one invocation event
	if (events[0]) p(`- line keys: ${keyPaths(events[0]).join(' ')}`);
	const anyInv = invByRequest.values().next().value;
	if (anyInv) p(`- invocation keys: ${keyPaths(anyInv).join(' ')}`);
	const perVideo = new Map<string, { viewer: number; bot: number; unknown: number; families: Set<string> }>();
	const count = (k: string) => (fallbackCounts[k] = (fallbackCounts[k] ?? 0) + 1);
	p('## per request');
	for (const [id, line] of byRequest) {
		const src = typeof line.source === 'object' && line.source ? line.source : {};
		// The line itself may carry the request (log events of a fetch handler do)
		const facts = fallbackFacts(invByRequest.get(id) ?? line);
		const videoId = typeof src.videoId === 'string' ? src.videoId : '?';
		count(`client:${facts.client}`), count(`family:${facts.family}`), count(`reason:${String(src.reason ?? '?')}`), count(`joined:${invByRequest.has(id) ? 'yes' : 'no'}`);
		const v = perVideo.get(videoId) ?? { viewer: 0, bot: 0, unknown: 0, families: new Set<string>() };
		v[facts.client]++, v.families.add(facts.family), perVideo.set(videoId, v);
		p(`- ${new Date(line.timestamp ?? 0).toISOString()} ${videoId} ${String(src.reason ?? '')} ready=${JSON.stringify(src.ready ?? [])} ${JSON.stringify(facts)}`);
	}
	await bunnyOnlyHints(env, new Set([...perVideo.keys()]));
	for (const [name, sql] of Object.entries(FALLBACK_HISTORY_SQL)) {
		const r = await post(`/accounts/${account}/d1/database/${SEARCH_D1[env]}/query`, { sql });
		p(`## ${name}`);
		if (!r.ok) {
			p(`- not readable: ${errs(r)}`);
			continue;
		}
		for (const row of r.body?.result?.[0]?.results ?? []) p(`- ${JSON.stringify(row)}`);
	}
	// The zone's HTTP analytics of the same requests: user agent (as a family word), country, AS, bot category
	await fallbackRequestsByClient(since, until);
	const videos = [...perVideo.values()];
	fallbackCounts['videos'] = videos.length;
	fallbackCounts['videos:viewer-any'] = videos.filter((v) => v.viewer > 0).length;
	fallbackCounts['videos:bot-only'] = videos.filter((v) => v.viewer === 0 && v.unknown === 0).length;
	fallbackCounts['videos:unknown-any'] = videos.filter((v) => v.viewer === 0 && v.unknown > 0).length;
	p('## counts');
	for (const [k, n] of Object.entries(fallbackCounts).sort()) p(`- ${k} ${n}`);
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
	const mode = arg('mode', 'full');
	const statusMode = mode === 'status';
	const captionsMode = mode === 'captions';
	const fallbacksMode = mode === 'fallbacks';
	if (statusMode) await statusReport(env);
	else if (fallbacksMode) await fallbacksReport(env, names, since, until);
	else if (captionsMode) await captionsReport(env);
	else await fullReport(env, names, since, until, search);
	const sealedPath = arg('sealed', '');
	if (sealedPath) writeFileSync(sealedPath, JSON.stringify(seal(out.join('\n') + '\n')));
	process.stdout.write(publicMedia({ env, since, until, ...data, ...(statusMode ? { status: statusCounts } : {}), ...(captionsMode ? { captions: captionCounts } : {}), ...(fallbacksMode ? { fallbacks: fallbackCounts } : {}) }).join('\n') + '\n');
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
