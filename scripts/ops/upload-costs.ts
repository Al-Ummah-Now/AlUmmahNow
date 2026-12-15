/**
 * Read-only "Upload costs": what each video that arrived in a window cost to bring in, per video and per
 * channel, and how much of Cloudflare's own media bill that explains.
 *
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node --experimental-strip-types scripts/ops/upload-costs.ts \
 *     --env production [--days 30] [--out <folder>] [--since <ISO time>] [--only today]
 *
 * Today's uploads: every video created (search_videos.created_at), queued or uploaded since --since (default the
 * last 24 h) with its state, path, layout and Class A so far; the report gives the next --since, so a re-run lists
 * only later uploads. --only today reads just that (minutes, not the full window) into today.*.sealed.json.
 *
 * Videos in the window: every media_jobs row queued in it (idx_media_jobs_queued) and every kept original
 * completed in it (idx_media_originals_due), plus the items of Bunny → R2 backfill runs touched in it. Per video:
 *  - upload path: Move from YouTube (yt_import_items), a social import (import_source_items), a link pull
 *    (video_pull_jobs), a Bunny → R2 backfill copy (media_backfill_items), else an upload (web, Studio or app:
 *    the record does not keep which client)
 *  - duration, renditions, objects and bytes written (original parts + manifest, rendition objects incl. segments),
 *    R2 Class B reads of the transcode (source parts, estimated), container seconds (every attempt)
 *  - Workers requests and queue operations (estimated from the parts and attempts; CPU is not attributable)
 *  - Bunny storage when the video also has a Bunny copy (estimated from the source size), Bunny egress of a backfill copy
 *  - AI captions (caption_jobs.cost_usd) and category suggestions (calls; their cost is not recorded)
 *  - storage held in the window, R2 (renditions + original until deleted)
 * priced with the rates of its day (admin Cost rates over the built-in schedule, packages/shared-types cost-rates.ts,
 * the same mediaPricesOn the collector uses). Then the grand total is set against Cloudflare's own figures for the
 * same window and env (usage-report.ts collect: R2 ops and storage of the media buckets and the containers) and the
 * collector's delivery_cost_daily, with the share left unattributed.
 *
 * Outputs: stdout (the workflow log and summary, which are public) gets counts and totals only: no ids, titles or
 * names. --out <folder> gets three sealed files (seal.ts; open each with open-report.ts): report.json.sealed.json,
 * report.html.sealed.json (self-contained table and chart), report.csv.sealed.json. Without --out they are dropped.
 *
 * D1 is read with SELECT-only statements on primary keys or indexes, each bounded by LIMIT; video and channel records
 * and the rates are R2 object GETs. Nothing is written and no app endpoint is called.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { COST_RATES_R2_KEY, mediaPricesFromRates, parseCostRatesSetting, resolveCostRates, type CostRatesSetting } from '../../packages/shared-types/src/cost-rates.ts';
import { seal } from './seal.ts';
import { envOf, isAlUmmah } from './usage-report.ts';
import { scrub } from './scrub.ts';

const API = 'https://api.cloudflare.com/client/v4';
const GB = 1024 ** 3;
const DAY_MS = 86_400_000;

export type EnvName = 'production' | 'stage';

/** api-videos' search D1 (media_jobs, media_originals, imports, caption_jobs), from apps/api-videos/wrangler.jsonc. */
export const SEARCH_D1: Record<EnvName, string> = {
	production: 'f99c7679-5587-4941-adf0-888aaf8af539',
	stage: 'f5640ddc-f35e-4b96-9abd-bfa5c541777b',
};

/** R2 buckets of video and channel records and global settings (cost rates mirror). */
export function bucketsFor(env: EnvName) {
	const s = env === 'stage' ? '-stage' : '';
	return { videos: `videos${s}`, channels: `channels${s}`, settings: `global-settings${s}`, media: [`al-ummah-now-media${s}`, `al-ummah-now-media-private${s}`, `al-ummah-now-media-originals${s}`] };
}

// ---------------------------------------------------------------------------
// SQL: SELECT only, indexed, bounded
// ---------------------------------------------------------------------------

export const JOBS_IN_WINDOW_SQL = `SELECT video_id FROM media_jobs WHERE queued_at >= ?1 ORDER BY queued_at DESC LIMIT 20000`;
export const ORIGINALS_IN_WINDOW_SQL = `SELECT video_id FROM media_originals WHERE deleted_at IS NULL AND completed_at >= ?1 LIMIT 20000`;
export const ORIGINALS_DELETED_IN_WINDOW_SQL = `SELECT video_id FROM media_originals WHERE deleted_at >= ?1 AND completed_at >= ?1 LIMIT 20000`;
export const BACKFILL_RUNS_SQL = `SELECT id, status, created_at FROM media_backfill_runs
 WHERE status IN ('estimating', 'estimated', 'running', 'paused', 'cancelled', 'done', 'stopped_budget', 'failed') LIMIT 500`;
export const BACKFILL_ITEMS_SQL = `SELECT video_id, channel_id, state, duration_seconds, source_bytes, has_original, egress_bytes, copied_bytes, parts, updated_at
 FROM media_backfill_items WHERE run_id = ?1 AND updated_at >= ?2 LIMIT 20000`;
export const DELIVERY_DAILY_SQL = `SELECT day, provider, metric, value FROM delivery_cost_daily WHERE day >= ?1 AND day < ?2 LIMIT 5000`;

/** Per batch of video ids (`?1…?n`): primary keys or indexes only. */
export const BATCH_SQL = {
	jobs: (m: string) => `SELECT video_id, status, attempts, queued_at, ready_at, failed_at, duration_seconds, bytes, objects, rungs, container_seconds, instance_type FROM media_jobs WHERE video_id IN (${m}) LIMIT 200`,
	originals: (m: string) => `SELECT video_id, bytes, parts, completed_at, deleted_at FROM media_originals WHERE video_id IN (${m}) LIMIT 200`,
	refs: (m: string) => `SELECT video_id, provider FROM media_provider_refs WHERE video_id IN (${m}) LIMIT 2000`,
	yt: (m: string) => `SELECT video_id, channel_id, duration_seconds FROM yt_import_items WHERE video_id IN (${m}) LIMIT 2000`,
	social: (m: string) => `SELECT i.video_id, s.network, s.channel_id FROM import_source_items i JOIN import_sources s ON s.id = i.source_id WHERE i.video_id IN (${m}) LIMIT 2000`,
	pulls: (m: string) => `SELECT video_id, channel_id, bytes FROM video_pull_jobs WHERE video_id IN (${m}) LIMIT 200`,
	captions: (m: string) => `SELECT video_id, COUNT(*) AS jobs, COALESCE(SUM(cost_usd), 0) AS usd FROM caption_jobs WHERE video_id IN (${m}) GROUP BY video_id LIMIT 200`,
	categories: (m: string) => `SELECT subject_id AS video_id, attempts FROM category_suggestions WHERE subject_id IN (${m}) LIMIT 200`,
	search: (m: string) => `SELECT id AS video_id, channel_id, json_extract(payload, '$.title') AS title FROM search_videos WHERE id IN (${m}) LIMIT 200`,
};

/** Today's uploads: every video created, queued or uploaded since the cursor (search created_at is ms; indexed columns only). */
export const TODAY_CREATED_SQL = `SELECT id AS video_id, created_at FROM search_videos WHERE created_at >= ?1 ORDER BY created_at DESC LIMIT 5000`;
export const TODAY_JOBS_SQL = `SELECT video_id, queued_at FROM media_jobs WHERE queued_at >= ?1 ORDER BY queued_at DESC LIMIT 5000`;
export const TODAY_ORIGINALS_SQL = `SELECT video_id, completed_at FROM media_originals WHERE completed_at >= ?1 LIMIT 5000`;

export const ALL_SQL = [TODAY_CREATED_SQL, TODAY_JOBS_SQL, TODAY_ORIGINALS_SQL, JOBS_IN_WINDOW_SQL, ORIGINALS_IN_WINDOW_SQL, ORIGINALS_DELETED_IN_WINDOW_SQL, BACKFILL_RUNS_SQL, BACKFILL_ITEMS_SQL, DELIVERY_DAILY_SQL, ...Object.values(BATCH_SQL).map((f) => f('?1'))];

// ---------------------------------------------------------------------------
// The model (pure, tested)
// ---------------------------------------------------------------------------

export type UploadPath = 'youtube-import' | 'social-import' | 'link-pull' | 'backfill' | 'upload';
export const PATH_LABEL: Record<UploadPath, string> = {
	'youtube-import': 'Import: Move from YouTube',
	'social-import': 'Import: social source',
	'link-pull': 'Link pull',
	backfill: 'Backfill copy (Bunny → R2)',
	upload: 'Upload (web, Studio or app)',
};

export const COMPONENTS = ['container', 'r2ClassA', 'r2ClassB', 'r2Storage', 'bunny', 'ai', 'requests'] as const;
export type Component = (typeof COMPONENTS)[number];
export const COMPONENT_LABEL: Record<Component, string> = {
	container: 'Transcode containers',
	r2ClassA: 'R2 writes (Class A)',
	r2ClassB: 'R2 reads (Class B)',
	r2Storage: 'R2 storage in window',
	bunny: 'Bunny (storage, copy egress)',
	ai: 'AI captions',
	requests: 'Workers requests + queues',
};

/** Short names for the table's columns. */
export const PATH_SHORT: Record<UploadPath, string> = { 'youtube-import': 'YouTube import', 'social-import': 'Social import', 'link-pull': 'Link pull', backfill: 'Backfill', upload: 'Upload' };
export const COMPONENT_SHORT: Record<Component, string> = { container: 'Containers', r2ClassA: 'R2 writes', r2ClassB: 'R2 reads', r2Storage: 'R2 storage', bunny: 'Bunny', ai: 'AI', requests: 'Requests' };

export interface VideoInput {
	id: string;
	job?: { status: string; attempts: number; queued_at: string; ready_at?: string | null; duration_seconds?: number | null; bytes?: number | null; objects?: number | null; rungs?: string | null; container_seconds?: number | null; instance_type?: string | null };
	original?: { bytes: number; parts: number; completed_at: string; deleted_at?: string | null };
	bunnyRef?: boolean;
	yt?: { channel_id?: string | null; duration_seconds?: number | null };
	social?: { network: string; channel_id?: string | null };
	pull?: { channel_id?: string | null; bytes?: number | null };
	backfill?: { channel_id?: string | null; duration_seconds?: number | null; source_bytes?: number | null; egress_bytes?: number | null; copied_bytes?: number | null; parts?: string | null; updated_at: string };
	captions?: { jobs: number; usd: number };
	categoryCalls?: number;
	searchChannelId?: string | null;
	searchTitle?: string;
	record?: { title?: string; channelId?: string; duration?: number; fileSize?: number; dateCreated?: string; importedFrom?: { platform?: string } | null; isDeleted?: boolean; r2?: RecordR2 } | null;
}

/** The parts of a video record's `r2` state this report reads (shared-types VideoR2State, TranscodeResult). */
export interface RecordR2 {
	status?: string;
	readyAt?: string;
	queuedAt?: string;
	error?: string;
	/** Rung progress of the running attempt */
	rungs?: { name: string; state?: string }[];
	/** The pre-encoded upload the job carried (D11), while staged */
	prebuilt?: { stagingId?: string; rungs?: string[] };
	result?: {
		objects?: number;
		bytes?: number;
		durationSeconds?: number;
		rungs?: { name: string; maxrate?: number; bytes?: number; segments?: number }[];
		/** at: where an unexpected failure was (a staged file, or a rung and step); detail: its message (#2557) */
		prebuilt?: { used: boolean; reason?: string; rung?: string; at?: string; detail?: string };
		source?: { width?: number; height?: number; durationSeconds?: number };
	};
}

/**
 * ladder.mjs until multipart uploads: one rendition file while the top rung's VBV bound stayed under one
 * R2 PUT. Videos transcoded since then are single-file at any length (container/multipart.mjs), so a
 * segment-layout video the rule does not explain after that is a regression to look at.
 */
export const SINGLE_FILE_MAX_BYTES = 4 * 1024 ** 3;
const SHARED_AUDIO_BITRATE = 128_000;
const MUX_OVERHEAD = 1.05;
/** The rule apps/media/container/ladder.mjs singleFileFits applied before multipart uploads. */
export function singleFileFits(durationSeconds: number, maxrates: number[]): boolean {
	if (!(durationSeconds > 0) || !maxrates.length) return false;
	const top = Math.max(...maxrates, SHARED_AUDIO_BITRATE);
	return ((top * durationSeconds + top * 2) / 8) * MUX_OVERHEAD <= SINGLE_FILE_MAX_BYTES;
}
/** Longest video that still gets single files, for a top rung's maxrate. */
export function singleFileLimitSeconds(topMaxrate: number): number {
	return (SINGLE_FILE_MAX_BYTES / MUX_OVERHEAD) * 8 / topMaxrate - 2;
}

export type Layout = 'single-file' | 'segments' | 'unknown';

/**
 * What was published: segment files when the objects written reach the rungs' segment count (one object
 * per segment), single files otherwise; without segment counts, the ladder's rule.
 */
export function layoutOf(r2: RecordR2 | undefined, durationSeconds: number): { layout: Layout; rule: Layout; topMaxrate: number } {
	const rungs = r2?.result?.rungs ?? [];
	const maxrates = rungs.map((x) => num(x.maxrate)).filter((x) => x > 0);
	const topMaxrate = maxrates.length ? Math.max(...maxrates) : 0;
	const d = num(r2?.result?.durationSeconds) || durationSeconds;
	const rule: Layout = maxrates.length && d > 0 ? (singleFileFits(d, maxrates) ? 'single-file' : 'segments') : 'unknown';
	const segments = rungs.reduce((n, x) => n + num(x.segments), 0);
	const objects = num(r2?.result?.objects);
	if (segments > 20 && objects > 0) return { layout: objects >= segments ? 'segments' : 'single-file', rule, topMaxrate };
	return { layout: rule, rule, topMaxrate };
}

/**
 * Class A of a TUS upload to our own R2 target: every PATCH (and HEAD) lists the parts stored so far
 * before it writes (r2UploadOffset: one ListObjects per 1,000 parts), and completeOriginal lists them once.
 */
export function uploadListOps(parts: number): number {
	let n = 0;
	for (let i = 1; i <= parts; i++) n += Math.ceil(i / 1000);
	return n + Math.ceil(parts / 1000);
}

/** Studio's PUTs into the staging prefix: a single file in 32 MiB parts, or one per segment, plus playlists. */
export const PREBUILT_PART_BYTES = 32 * 1024 * 1024;
export function prebuiltStagingPuts(r2: RecordR2 | undefined, layout: Layout): number {
	const rungs = r2?.result?.rungs ?? [];
	if (!rungs.length) return 0;
	const files = rungs.reduce((n, x) => n + (layout === 'segments' ? num(x.segments) + 1 : Math.max(1, Math.ceil(num(x.bytes) / PREBUILT_PART_BYTES))), 0);
	return files + rungs.length + 1;
}

export interface Rates {
	containerInstanceSecond: number;
	r2GbMonth: number;
	r2ClassAPerMillion: number;
	r2ClassBPerMillion: number;
	bunnyStorageGbMonthPerRegion: number;
	bunnyRegions: number;
	bunnyEgressGb: number;
	workersRequestsPerMillion: number;
	queueOpsPerMillion: number;
}

export function ratesOn(day: string, setting: CostRatesSetting | null): Rates {
	const r = resolveCostRates(day, setting);
	const m = mediaPricesFromRates(r);
	return {
		containerInstanceSecond: m.containerInstanceSecond,
		r2GbMonth: m.r2GbMonth,
		r2ClassAPerMillion: m.r2ClassAPerMillion,
		r2ClassBPerMillion: m.r2ClassBPerMillion,
		bunnyStorageGbMonthPerRegion: m.bunnyStorageGbMonthPerRegion,
		bunnyRegions: m.bunnyRegions,
		bunnyEgressGb: m.bunnyEgressGb,
		workersRequestsPerMillion: r.workers_requests,
		queueOpsPerMillion: r.queues_operations,
	};
}

export interface VideoCost {
	id: string;
	channelId: string;
	channelName: string;
	title: string;
	path: UploadPath;
	network: string;
	arrivedAt: string;
	status: string;
	attempts: number;
	durationSeconds: number;
	renditions: string;
	objectsWritten: number;
	originalParts: number;
	renditionObjects: number;
	bytesWritten: number;
	classBReads: number;
	containerSeconds: number;
	workersRequests: number;
	queueOps: number;
	bunnyCopy: boolean;
	bunnyStoredBytes: number;
	bunnyEgressBytes: number;
	captionJobs: number;
	categoryCalls: number;
	storageGbDays: number;
	usd: Record<Component, number>;
	total: number;
	estimated: string[];
	layout: Layout;
	layoutRule: Layout;
	topMaxrate: number;
	largestRenditionBytes: number;
	prebuilt: string;
	/** A pre-encode the server did not use: why, which rendition, where and the message */
	prebuiltRejection?: { reason: string; rung: string; at: string; detail: string };
	classA: { originalPuts: number; uploadLists: number; renditionPuts: number; prebuiltStaging: number };
	readyAt: string;
}

/** Moves out of the path classification: explicit import rows first, the record's own mark next. */
export function classifyPath(v: VideoInput): { path: UploadPath; network: string } {
	if (v.yt) return { path: 'youtube-import', network: 'youtube' };
	if (v.social) return { path: 'social-import', network: v.social.network };
	if (v.pull) return { path: 'link-pull', network: '' };
	const platform = v.record?.importedFrom?.platform;
	if (platform === 'youtube') return { path: 'youtube-import', network: 'youtube' };
	if (platform) return { path: 'social-import', network: String(platform) };
	if (v.backfill) return { path: 'backfill', network: '' };
	return { path: 'upload', network: '' };
}

const num = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const daysBetween = (a: number, b: number) => Math.max(0, (b - a) / DAY_MS);

/** Number of parts in a backfill item's `parts` JSON (an array, or {count}). */
export function partsCount(json: string | null | undefined): number {
	if (!json) return 0;
	try {
		const p = JSON.parse(json);
		return Array.isArray(p) ? p.length : num(p?.count ?? p?.parts);
	} catch {
		return 0;
	}
}

/** Overhead requests of one upload besides its PATCHes (initiate, TUS create/HEAD, complete, status polls). */
export const UPLOAD_OVERHEAD_REQUESTS = 6;
/** Queue operations per transcode attempt (write, read, ack). */
export const QUEUE_OPS_PER_ATTEMPT = 3;

export function videoCost(v: VideoInput, window: { since: number; until: number }, rates: (day: string) => Rates, names: { channel: (id: string) => string }): VideoCost {
	const { path, network } = classifyPath(v);
	const estimated: string[] = [];
	const arrivedAt = v.original?.completed_at ?? v.job?.queued_at ?? v.backfill?.updated_at ?? v.record?.dateCreated ?? new Date(window.since).toISOString();
	const r = rates(arrivedAt.slice(0, 10));
	const channelId = v.record?.channelId || v.yt?.channel_id || v.social?.channel_id || v.pull?.channel_id || v.backfill?.channel_id || v.searchChannelId || '';
	const durationSeconds = num(v.job?.duration_seconds) || num(v.record?.duration) || num(v.yt?.duration_seconds) || num(v.backfill?.duration_seconds);

	// Writes: the original's parts and its manifest, then every rendition object (playlists and segments)
	let originalParts = num(v.original?.parts);
	const originalBytes = num(v.original?.bytes) || num(v.backfill?.copied_bytes);
	if (!v.original && v.backfill) {
		originalParts = partsCount(v.backfill.parts);
		if (originalParts) estimated.push('original parts from the backfill item');
	}
	const originalWrites = originalParts ? originalParts + 1 : 0;
	const renditionObjects = num(v.job?.objects);
	const renditionBytes = num(v.job?.bytes);
	const attempts = Math.max(v.job ? 1 : 0, num(v.job?.attempts));
	// The transcoder reads each source part once per attempt, plus the manifest
	const classBReads = originalParts ? (originalParts + 1) * Math.max(1, attempts) : 0;
	if (classBReads) estimated.push('Class B reads = source parts × attempts');
	const containerSeconds = num(v.job?.container_seconds);
	const workersRequests = originalParts ? originalParts + UPLOAD_OVERHEAD_REQUESTS : v.job ? UPLOAD_OVERHEAD_REQUESTS : 0;
	if (workersRequests) estimated.push('Workers requests = PATCH parts + overhead');
	const queueOps = attempts * QUEUE_OPS_PER_ATTEMPT;

	// Storage held in the window, from arrival to the window's end (the original until it was deleted)
	const from = Math.max(window.since, Date.parse(arrivedAt) || window.since);
	const renditionDays = renditionBytes && v.job?.status === 'ready' ? daysBetween(from, window.until) : 0;
	const originalEnd = v.original?.deleted_at ? Math.min(window.until, Date.parse(v.original.deleted_at) || window.until) : window.until;
	const originalDays = originalBytes && v.original ? daysBetween(from, originalEnd) : 0;
	const storageGbDays = (renditionBytes / GB) * renditionDays + (originalBytes / GB) * originalDays;

	// Bunny: a copy there is stored in every region; its size is the source's (Bunny's own size is not read)
	const bunnyCopy = !!v.bunnyRef;
	const bunnyStoredBytes = bunnyCopy ? num(v.record?.fileSize) || num(v.original?.bytes) || num(v.backfill?.source_bytes) : 0;
	if (bunnyCopy) estimated.push('Bunny storage = source size × regions');
	const bunnyDays = bunnyCopy ? daysBetween(from, window.until) : 0;
	const bunnyEgressBytes = num(v.backfill?.egress_bytes);

	// Class A beyond the objects themselves: the TUS target's listing per PATCH (an upload Bunny took is teed, no
	// listing), and Studio's staging PUTs of pre-encoded renditions (D11), which the container then writes again
	const recR2 = v.record?.r2;
	const { layout, rule: layoutRule, topMaxrate } = layoutOf(recR2, durationSeconds);
	const largestRenditionBytes = (recR2?.result?.rungs ?? []).reduce((m, x) => Math.max(m, num(x.bytes)), 0);
	const pre = recR2?.result?.prebuilt;
	const prebuilt = pre ? (pre.used ? 'used' : `rejected: ${pre.reason ?? 'unknown'}`) : recR2?.prebuilt ? 'staged' : '';
	const prebuiltRejection = pre && !pre.used ? { reason: String(pre.reason ?? 'unknown'), rung: String(pre.rung ?? ''), at: String(pre.at ?? ''), detail: String(pre.detail ?? '') } : undefined;
	const uploadLists = v.original && !v.bunnyRef ? uploadListOps(originalParts) : 0;
	if (uploadLists) estimated.push('upload listing = one ListObjects per PATCH');
	const staging = pre || recR2?.prebuilt ? prebuiltStagingPuts(recR2, layout) : 0;
	if (staging) estimated.push('Studio staging PUTs from the rendition sizes');
	const classA = { originalPuts: originalWrites, uploadLists, renditionPuts: renditionObjects, prebuiltStaging: staging };
	const classATotal = originalWrites + uploadLists + renditionObjects + staging;

	const usd: Record<Component, number> = {
		container: containerSeconds * r.containerInstanceSecond,
		r2ClassA: (classATotal / 1e6) * r.r2ClassAPerMillion,
		r2ClassB: (classBReads / 1e6) * r.r2ClassBPerMillion,
		r2Storage: (storageGbDays * r.r2GbMonth) / 30,
		bunny: ((bunnyStoredBytes / GB) * bunnyDays * r.bunnyStorageGbMonthPerRegion * r.bunnyRegions) / 30 + (bunnyEgressBytes / GB) * r.bunnyEgressGb,
		ai: num(v.captions?.usd),
		requests: (workersRequests / 1e6) * r.workersRequestsPerMillion + (queueOps / 1e6) * r.queueOpsPerMillion,
	};
	const total = COMPONENTS.reduce((s, c) => s + usd[c], 0);
	return {
		id: v.id,
		channelId,
		channelName: channelId ? names.channel(channelId) : '(no channel recorded)',
		title: v.record?.title ?? v.searchTitle ?? '',
		path,
		network,
		arrivedAt,
		status: v.job?.status ?? (v.backfill ? 'backfill' : v.original ? 'uploaded' : 'unknown'),
		attempts,
		durationSeconds,
		renditions: v.job?.rungs ?? '',
		objectsWritten: classATotal,
		originalParts,
		renditionObjects,
		bytesWritten: originalBytes + renditionBytes,
		classBReads,
		containerSeconds,
		workersRequests,
		queueOps,
		bunnyCopy,
		bunnyStoredBytes,
		bunnyEgressBytes,
		captionJobs: num(v.captions?.jobs),
		categoryCalls: num(v.categoryCalls),
		storageGbDays,
		usd,
		total,
		estimated,
		layout,
		layoutRule,
		topMaxrate,
		largestRenditionBytes,
		prebuilt,
		...(prebuiltRejection ? { prebuiltRejection } : {}),
		classA,
		readyAt: v.job?.ready_at ?? recR2?.readyAt ?? '',
	};
}

export interface ChannelTotal {
	channelId: string;
	channelName: string;
	videos: number;
	usd: Record<Component, number>;
	total: number;
	videoIds: string[];
}

const zero = (): Record<Component, number> => Object.fromEntries(COMPONENTS.map((c) => [c, 0])) as Record<Component, number>;

/** Channels by total, each with its videos newest first. */
export function byChannel(videos: VideoCost[]): ChannelTotal[] {
	const map = new Map<string, ChannelTotal>();
	for (const v of [...videos].sort((a, b) => b.arrivedAt.localeCompare(a.arrivedAt))) {
		const key = v.channelId || '';
		let c = map.get(key);
		if (!c) map.set(key, (c = { channelId: key, channelName: v.channelName, videos: 0, usd: zero(), total: 0, videoIds: [] }));
		c.videos++;
		c.videoIds.push(v.id);
		for (const k of COMPONENTS) c.usd[k] += v.usd[k];
		c.total += v.total;
	}
	return [...map.values()].sort((a, b) => b.total - a.total);
}

export function median(xs: number[]): number {
	if (!xs.length) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export interface Summary {
	videos: number;
	channels: number;
	total: number;
	usd: Record<Component, number>;
	medianPerVideo: number;
	maxPerVideo: number;
	topComponent: Component;
	topShare: number;
	byPath: Record<string, { videos: number; total: number }>;
	containerSeconds: number;
	objectsWritten: number;
	bytesWritten: number;
	videoHours: number;
}

export function summarize(videos: VideoCost[]): Summary {
	const usd = zero();
	const byPath: Summary['byPath'] = {};
	for (const v of videos) {
		for (const k of COMPONENTS) usd[k] += v.usd[k];
		const p = (byPath[v.path] ??= { videos: 0, total: 0 });
		p.videos++;
		p.total += v.total;
	}
	const total = COMPONENTS.reduce((s, c) => s + usd[c], 0);
	const topComponent = COMPONENTS.reduce((a, b) => (usd[b] > usd[a] ? b : a), COMPONENTS[0]);
	return {
		videos: videos.length,
		channels: new Set(videos.map((v) => v.channelId)).size,
		total,
		usd,
		medianPerVideo: median(videos.map((v) => v.total)),
		maxPerVideo: videos.reduce((m, v) => Math.max(m, v.total), 0),
		topComponent,
		topShare: total ? usd[topComponent] / total : 0,
		byPath,
		containerSeconds: videos.reduce((s, v) => s + v.containerSeconds, 0),
		objectsWritten: videos.reduce((s, v) => s + v.objectsWritten, 0),
		bytesWritten: videos.reduce((s, v) => s + v.bytesWritten, 0),
		videoHours: videos.reduce((s, v) => s + v.durationSeconds, 0) / 3600,
	};
}

/** Single files shipped on 2026-12-07; layouts are counted from then. */
export const SINGLE_FILE_SINCE = '2026-12-07';

export interface LayoutStats {
	since: string;
	videos: number;
	singleFile: number;
	segments: number;
	unknown: number;
	/** Rendition objects (container PUTs) of the videos counted, and of those in segment files */
	renditionPuts: number;
	segmentPuts: number;
	/** Segment-layout videos that only the rule's worst case sent there (their top rung stayed far below 4 GiB) */
	segmentsByTopRung: Record<string, number>;
	largestSingleFile: { bytes: number; durationSeconds: number; rung: number } | null;
	prebuilt: Record<string, number>;
	classA: { originalPuts: number; uploadLists: number; renditionPuts: number; prebuiltStaging: number };
}

/** Videos whose rendition was published since `since` (ready time, else arrival). */
export function layoutStats(videos: VideoCost[], since = SINGLE_FILE_SINCE): LayoutStats {
	const out: LayoutStats = { since, videos: 0, singleFile: 0, segments: 0, unknown: 0, renditionPuts: 0, segmentPuts: 0, segmentsByTopRung: {}, largestSingleFile: null, prebuilt: {}, classA: { originalPuts: 0, uploadLists: 0, renditionPuts: 0, prebuiltStaging: 0 } };
	for (const v of videos) {
		for (const k of Object.keys(out.classA) as (keyof LayoutStats['classA'])[]) out.classA[k] += v.classA[k];
		if ((v.readyAt || v.arrivedAt) < since || !v.renditionObjects) continue;
		out.videos++;
		out.renditionPuts += v.renditionObjects;
		if (v.prebuilt) out.prebuilt[v.prebuilt.split(':')[0]!] = (out.prebuilt[v.prebuilt.split(':')[0]!] ?? 0) + 1;
		if (v.layout === 'segments') {
			out.segments++;
			out.segmentPuts += v.renditionObjects;
			const top = v.topMaxrate >= 5_000_000 ? '1080p' : v.topMaxrate >= 2_800_000 ? '720p' : v.topMaxrate > 0 ? '360p' : 'unknown';
			out.segmentsByTopRung[top] = (out.segmentsByTopRung[top] ?? 0) + 1;
		} else if (v.layout === 'single-file') {
			out.singleFile++;
			if (v.largestRenditionBytes > (out.largestSingleFile?.bytes ?? 0)) out.largestSingleFile = { bytes: v.largestRenditionBytes, durationSeconds: v.durationSeconds, rung: v.topMaxrate };
		} else out.unknown++;
	}
	return out;
}

/** Cloudflare's R2 operations of one bucket and action over the window, with the days. */
export interface R2OpsRow {
	bucket: string;
	env: string;
	action: string;
	classA: boolean;
	requests: number;
	daily: Record<string, number>;
}

/** Class A actions (usage-report.ts R2_CLASS_A, Cloudflare's R2 pricing). */
export const R2_CLASS_A_ACTIONS = new Set([
	'ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload',
	'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption',
	'PutBucketCors', 'PutBucketLifecycleConfiguration',
]);
const R2_FREE_ACTIONS = new Set(['DeleteObject', 'DeleteObjects', 'DeleteBucket', 'AbortMultipartUpload']);

export function r2OpsRows(groups: { sum?: { requests?: number }; dimensions?: { bucketName?: string; actionType?: string; date?: string } }[], envOf: (bucket: string) => string): R2OpsRow[] {
	const map = new Map<string, R2OpsRow>();
	for (const g of groups) {
		const bucket = g.dimensions?.bucketName ?? '';
		const action = g.dimensions?.actionType ?? '';
		if (!bucket || !action || R2_FREE_ACTIONS.has(action)) continue;
		const key = `${bucket}|${action}`;
		let row = map.get(key);
		if (!row) map.set(key, (row = { bucket, env: envOf(bucket), action, classA: R2_CLASS_A_ACTIONS.has(action), requests: 0, daily: {} }));
		const n = num(g.sum?.requests);
		row.requests += n;
		const d = g.dimensions?.date ?? '';
		if (d) row.daily[d] = (row.daily[d] ?? 0) + n;
	}
	return [...map.values()].sort((a, b) => b.requests - a.requests);
}

/** What writes or lists each bucket (by its base name), from the code. */
export const BUCKET_WRITERS: { match: RegExp; what: string }[] = [
	{ match: /^al-ummah-now-media(-qa|-stage)?$/, what: 'Public renditions: one PutObject per object the transcoder container sends (apps/media/src/uploads.ts storeUpload; no HEAD first, no multipart), per attempt. Segment layout = one object per 6 s segment per rung. The account move copied the old account\'s objects in (scripts/cf-move side job `copy`, Super Slurper): one PutObject per copied object.' },
	{ match: /^al-ummah-now-media-private/, what: 'Private renditions, review frames and audio chunks (container review.internal), Studio pre-encode staging (D11), audio tracks; one PutObject each.' },
	{ match: /^al-ummah-now-media-originals/, what: 'Upload originals: one PutObject per 5 MB TUS PATCH, plus one ListObjects per PATCH/HEAD on our own TUS target (r2UploadOffset) and one at completion (completeOriginal); the account move copied existing parts.' },
	{ match: /^al-ummah-now-messages/, what: 'Processor archives each queue message as its own object (apps/processor/src/messageProcessor.ts saveMessageToR2; MESSAGE_ARCHIVE all on production, client-analytics on QA and stage): one PutObject per message, so test traffic on QA writes one per event.' },
	{ match: /^reports(-qa|-stage)?$/, what: 'Moderation reports. ListObjects: the privacy export and erasure (apps/api-videos/src/lib/privacy/user-data.ts) page through the whole reports bucket for each user; E2E teardown erases every run account, so each erased account lists the bucket again.' },
	{ match: /sourcemaps/, what: 'Release source maps: scripts/release/upload-sourcemaps.ts PUTs every .map file of web and admin-web on each deploy (deploy.yml on every push to main for QA, release.yml for stage and production); admin-api prunes with ListObjects (errors-retention.ts).' },
	{ match: /analytics-lake/, what: 'Analytics lake: the processor writes one gzip NDJSON object per queue batch (apps/processor/src/lake/writer.ts), plus the hourly compaction; QA and stage follow test traffic.' },
];
export function bucketWriter(bucket: string): string {
	return BUCKET_WRITERS.find((w) => w.match.test(bucket))?.what ?? '';
}

/** Cloudflare's own container usage of this env over the window (containersUsageAdaptiveGroups). */
export interface ContainerUsage {
	apps: string[];
	vcpuSeconds: number;
	gibSeconds: number;
	gbDiskSeconds: number;
	txBytes: number;
	/** Instance-seconds awake: memory GiB-s over the standard-4 12 GiB */
	awakeSeconds: number;
	usd: number;
	/** USD per awake instance-second, what each video's container seconds are priced at */
	ratePerSecond: number;
}

export const TRANSCODER_MEMORY_GIB = 12;

export function containerUsage(rows: { sum?: { cpuTimeSec?: number; allocatedMemory?: number; allocatedDisk?: number; txBytes?: number } }[], apps: string[], rates: { vcpuS: number; gibS: number; gbDiskS: number; egressGb: number }): ContainerUsage | null {
	const t = rows.reduce((a, r) => ({ cpu: a.cpu + num(r.sum?.cpuTimeSec), mem: a.mem + num(r.sum?.allocatedMemory), disk: a.disk + num(r.sum?.allocatedDisk), tx: a.tx + num(r.sum?.txBytes) }), { cpu: 0, mem: 0, disk: 0, tx: 0 });
	if (!t.mem) return null;
	const gibSeconds = t.mem / GB;
	const gbDiskSeconds = t.disk / 1e9;
	const awakeSeconds = gibSeconds / TRANSCODER_MEMORY_GIB;
	const usd = t.cpu * rates.vcpuS + gibSeconds * rates.gibS + gbDiskSeconds * rates.gbDiskS + (t.tx / 1e9) * rates.egressGb;
	return { apps, vcpuSeconds: t.cpu, gibSeconds, gbDiskSeconds, txBytes: t.tx, awakeSeconds, usd, ratePerSecond: awakeSeconds ? usd / awakeSeconds : 0 };
}

export interface Reconciliation {
	/** Cloudflare's own figures for the media buckets and containers of this env, list prices before allowances */
	cloudflare: { r2Ops: number; r2Storage: number; containers: number; total: number; envTotal: number; lines: { product: string; resource: string; usd: number; usage: string }[]; errors: string[] } | null;
	/** The collector's delivery_cost_daily over the window (USD) */
	collector: { r2: number; bunny: number; days: number } | null;
	/** Our Cloudflare-side parts (containers, R2 ops, R2 storage) */
	attributedCloudflare: number;
	/** Container time Cloudflare billed that no video's job explains (idle-awake after jobs, other attempts) */
	containers?: { usage: ContainerUsage; jobSeconds: number; idleSeconds: number; idleUsd: number; renditionBytes: number } | null;
	/** Share of Cloudflare's media figure our videos do not explain (0 when they explain all of it) */
	unattributedShare: number | null;
	note: string;
}

export function reconcile(s: Summary, cloudflare: Reconciliation['cloudflare'], collector: Reconciliation['collector'], containers?: Reconciliation['containers']): Reconciliation {
	const attributedCloudflare = s.usd.container + s.usd.r2ClassA + s.usd.r2ClassB + s.usd.r2Storage;
	const unattributedShare = cloudflare && cloudflare.total > 0 ? Math.max(0, cloudflare.total - attributedCloudflare) / cloudflare.total : null;
	const over = cloudflare && cloudflare.total > 0 && attributedCloudflare > cloudflare.total;
	return {
		cloudflare,
		collector,
		containers: containers ?? null,
		attributedCloudflare,
		unattributedShare,
		note: unattributedShare === null
			? "Cloudflare's own figures were not available for this run: no share is computed."
			: over
			? 'Attributed exceeds Cloudflare: container seconds are priced per instance-second at full vCPU (an upper bound); Cloudflare bills CPU only as used.'
			: 'Unattributed = Cloudflare media figure − what these videos explain: playback reads, storage of older videos, retries not on a current job row, backfill verification, free-allowance effects.',
	};
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : n > 0 ? `$${n.toFixed(5)}` : '$0');
const fmt = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n)}`);
const gb = (b: number) => `${(b / GB).toFixed(2)} GB`;
const hms = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/** CSV field: quoted, quotes doubled; a leading = + - @ is neutralised (spreadsheet formulas). */
export function csvField(v: unknown): string {
	let s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(6)) : String(v ?? '');
	if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
	return `"${s.replace(/"/g, '""')}"`;
}

export const CSV_COLUMNS = [
	'channel_id', 'channel', 'video_id', 'title', 'path', 'network', 'arrived_at', 'status', 'attempts', 'duration_s', 'renditions',
	'objects_written', 'original_parts', 'rendition_objects', 'bytes_written', 'class_b_reads', 'container_s', 'workers_requests', 'queue_ops',
	'bunny_copy', 'bunny_stored_bytes', 'bunny_egress_bytes', 'caption_jobs', 'category_calls', 'storage_gb_days',
	...COMPONENTS.map((c) => `usd_${c}`), 'usd_total', 'estimated',
	'layout', 'layout_rule', 'top_maxrate', 'largest_rendition_bytes', 'prebuilt', 'prebuilt_rung', 'prebuilt_at', 'prebuilt_detail', 'ready_at',
	'class_a_original_puts', 'class_a_upload_lists', 'class_a_rendition_puts', 'class_a_prebuilt_staging',
] as const;

export function toCsv(videos: VideoCost[]): string {
	const rows = [CSV_COLUMNS.join(',')];
	for (const c of byChannel(videos)) {
		for (const id of c.videoIds) {
			const v = videos.find((x) => x.id === id)!;
			rows.push([
				v.channelId, v.channelName, v.id, v.title, v.path, v.network, v.arrivedAt, v.status, v.attempts, v.durationSeconds, v.renditions,
				v.objectsWritten, v.originalParts, v.renditionObjects, v.bytesWritten, v.classBReads, v.containerSeconds, v.workersRequests, v.queueOps,
				v.bunnyCopy ? 1 : 0, v.bunnyStoredBytes, v.bunnyEgressBytes, v.captionJobs, v.categoryCalls, v.storageGbDays,
				...COMPONENTS.map((k) => v.usd[k]), v.total, v.estimated.join('; '),
				v.layout, v.layoutRule, v.topMaxrate, v.largestRenditionBytes, v.prebuilt, v.prebuiltRejection?.rung ?? '', v.prebuiltRejection?.at ?? '', v.prebuiltRejection?.detail ?? '', v.readyAt,
				v.classA.originalPuts, v.classA.uploadLists, v.classA.renditionPuts, v.classA.prebuiltStaging,
			].map(csvField).join(','));
		}
	}
	return rows.join('\n') + '\n';
}

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Categorical slots 1-7 of the dataviz reference palette, light and dark. */
const SERIES_LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2'];
const SERIES_DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'];

/** The report pages' styles (light and dark). */
const PAGE_CSS = `:root{color-scheme:light;--bg:#fafafa;--card:#fff;--tx:#191919;--tx2:#666;--ln:#e4e4e4;${SERIES_LIGHT.map((c, i) => `--s${i + 1}:${c}`).join(';')}}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#111;--card:#191919;--tx:#efefef;--tx2:#9c9c9c;--ln:#2c2c2c;${SERIES_DARK.map((c, i) => `--s${i + 1}:${c}`).join(';')}}}
body{margin:0;background:var(--bg);color:var(--tx);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1500px;margin:0 auto;padding:24px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
.sub{color:var(--tx2);margin:0 0 18px}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
.tile{background:var(--card);border:1px solid var(--ln);border-radius:10px;padding:12px 14px}.tile .l{color:var(--tx2);font-size:12px}.tile .v{font-size:24px;font-weight:600}.tile .d{color:var(--tx2);font-size:12px}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin:10px 0}.key{display:inline-flex;align-items:center;gap:6px}.key i{width:12px;height:12px;border-radius:3px;display:inline-block}.key small{color:var(--tx2)}
table{border-collapse:collapse;width:100%;background:var(--card);border:1px solid var(--ln);border-radius:10px;font-size:12.5px}
th,td{padding:5px 8px;border-bottom:1px solid var(--ln);text-align:left;vertical-align:top}.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}.b{font-weight:600}
thead th{position:sticky;top:0;background:var(--card);z-index:1;font-size:11.5px;color:var(--tx2)}tr.ch th{background:color-mix(in srgb,var(--card) 90%,var(--tx) 10%);font-size:13px}
tr.ch th span{font-weight:700}tr.ch small,.id{color:var(--tx2);font-size:11px}.t{max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
svg.bar{vertical-align:middle;margin-left:10px}.nw{white-space:nowrap}.wrap{overflow-x:auto}ul.notes{color:var(--tx2)}`;

/** One stacked horizontal bar (components of `parts`), widths against `max`. */
function stackedBar(parts: Record<Component, number>, max: number, width = 420): string {
	let x = 0;
	const rects: string[] = [];
	const total = COMPONENTS.reduce((s, c) => s + parts[c], 0);
	for (const [i, c] of COMPONENTS.entries()) {
		const w = max > 0 ? (parts[c] / max) * width : 0;
		if (w < 0.5) continue;
		const seg = Math.max(0.5, w - 2);
		rects.push(`<rect x="${x.toFixed(1)}" y="2" width="${seg.toFixed(1)}" height="14" rx="3" fill="var(--s${i + 1})"><title>${esc(COMPONENT_LABEL[c])}: ${esc(usd(parts[c]))} (${esc(pct(total ? parts[c] / total : 0))})</title></rect>`);
		x += w;
	}
	return `<svg class="bar" width="${width}" height="18" role="img" aria-label="${esc(usd(total))}">${rects.join('')}</svg>`;
}

/** Per day: Cloudflare's Class A on this env's media buckets next to what the window's videos explain. */
export function classADays(videos: VideoCost[], ops: R2OpsRow[] | null, mediaBuckets: string[]): { day: string; cf: Record<string, number>; renditionPuts: number; uploadOps: number; unexplained: number }[] {
	const [media, priv, originals] = mediaBuckets;
	const days = new Map<string, { cf: Record<string, number>; renditionPuts: number; uploadOps: number }>();
	const at = (d: string) => days.get(d) ?? (days.set(d, { cf: {}, renditionPuts: 0, uploadOps: 0 }), days.get(d)!);
	for (const row of ops ?? []) {
		if (!row.classA || !mediaBuckets.includes(row.bucket)) continue;
		const col = `${row.bucket === media ? 'media' : row.bucket === priv ? 'private' : row.bucket === originals ? 'originals' : row.bucket} ${row.action}`;
		for (const [d, n] of Object.entries(row.daily)) at(d).cf[col] = (at(d).cf[col] ?? 0) + n;
	}
	for (const v of videos) {
		if (v.classA.renditionPuts) at((v.readyAt || v.arrivedAt).slice(0, 10)).renditionPuts += v.classA.renditionPuts + v.classA.prebuiltStaging;
		if (v.classA.originalPuts || v.classA.uploadLists) at(v.arrivedAt.slice(0, 10)).uploadOps += v.classA.originalPuts + v.classA.uploadLists;
	}
	return [...days.entries()]
		.sort((a, b) => b[0].localeCompare(a[0]))
		.map(([day, x]) => {
			const cfTotal = Object.values(x.cf).reduce((a, b) => a + b, 0);
			return { day, ...x, unexplained: Math.max(0, cfTotal - x.renditionPuts - x.uploadOps) };
		});
}

function layoutSection(l: LayoutStats, classAUsd: (n: number) => number): string {
	const share = (a: number, b: number) => (b ? pct(a / b) : '–');
	const lim = (m: number) => { const s = singleFileLimitSeconds(m); return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`; };
	const big = l.largestSingleFile;
	const byTop = Object.entries(l.segmentsByTopRung).map(([k, n]) => `${esc(k)} top rung: ${n}`).join(', ') || '–';
	const pre = Object.entries(l.prebuilt).map(([k, n]) => `${esc(k)} ${n}`).join(', ') || 'none';
	return `<h2>Single files or segments (renditions published since ${esc(l.since)})</h2>
<table style="max-width:900px"><tbody>
<tr><td>Videos published since ${esc(l.since)}</td><td class="n b">${l.videos}</td></tr>
<tr><td>Single file per rendition</td><td class="n">${l.singleFile} (${share(l.singleFile, l.videos)})</td></tr>
<tr><td>Segment files (one object per 6 s segment per rung)</td><td class="n">${l.segments} (${share(l.segments, l.videos)})</td></tr>
<tr><td>Layout unknown (no record)</td><td class="n">${l.unknown}</td></tr>
<tr><td>Rendition PUTs of these videos / from segment-layout videos</td><td class="n">${esc(fmt(l.renditionPuts))} / ${esc(fmt(l.segmentPuts))} (${share(l.segmentPuts, l.renditionPuts)}, ${esc(usd(classAUsd(l.segmentPuts)))})</td></tr>
<tr><td>Segment-layout videos by top rung</td><td class="n">${byTop}</td></tr>
<tr><td>Rule (ladder.mjs singleFileFits: top maxrate × length + 2 × maxrate, +5%, ≤ 4 GiB): longest single-file video</td><td class="n">1080p ${lim(5_000_000)} · 720p ${lim(2_800_000)} · 360p ${lim(800_000)}</td></tr>
<tr><td>Largest single rendition actually stored</td><td class="n b">${big ? `${esc(gb(big.bytes))} (${esc(hms(big.durationSeconds))} video; ${esc(pct(big.bytes / SINGLE_FILE_MAX_BYTES))} of the 4 GiB bound)` : '–'}</td></tr>
<tr><td>Pre-encoded (Studio) renditions</td><td class="n">${pre}</td></tr>
</tbody></table>`;
}

/** One line for a pre-encode the server did not use: reason (rendition) at where: message. */
export function prebuiltWhy(p: { reason?: string; rung?: string; at?: string; detail?: string }): string {
	const head = `${p.reason ?? 'unknown'}${p.rung ? ` (${p.rung})` : ''}`;
	const at = p.at && p.at !== p.rung ? ` at ${p.at}` : '';
	return `${head}${at}${p.detail ? `: ${p.detail}` : ''}`;
}

/** Pre-encodes the server did not use, with why, where and the message (#2557). Labels in English and Arabic. */
export function prebuiltSection(videos: VideoCost[]): string {
	const rejected = videos.filter((v) => v.prebuiltRejection).sort((a, b) => (b.readyAt || b.arrivedAt).localeCompare(a.readyAt || a.arrivedAt));
	if (!rejected.length) return '';
	const rows = rejected
		.map((v) => {
			const r = v.prebuiltRejection!;
			return `<tr><td><div class="t">${esc(v.title || '(untitled)')}</div><div class="id">${esc(v.id)} · ${esc(v.channelName)} · ${esc((v.readyAt || v.arrivedAt).slice(0, 16).replace('T', ' '))}Z</div></td>
<td class="nw">${esc(r.reason)}</td><td class="nw">${esc(r.rung || '–')}</td><td class="nw" dir="ltr">${esc(r.at || '–')}</td><td dir="ltr">${esc(r.detail || '–')}</td></tr>`;
		})
		.join('\n');
	return `<h2>Pre-encodes not used · <span lang="ar" dir="rtl">ترميزات مسبقة لم تُستخدم</span> (${rejected.length})</h2>
<div class="wrap"><table><thead><tr><th>Video · <span lang="ar">المرئي</span></th><th>Reason · <span lang="ar">السبب</span></th><th>Rendition · <span lang="ar">الدقة</span></th><th>Where · <span lang="ar">الموضع</span></th><th>Message · <span lang="ar">الرسالة</span></th></tr></thead>
<tbody>${rows}</tbody></table></div>`;
}

function classASection(r: { videos: VideoCost[]; layout: LayoutStats; r2Ops: R2OpsRow[] | null; env: EnvName; mediaBuckets: string[]; classAPerMillion: number }): string {
	const a = r.layout.classA;
	const price = (n: number) => usd((n / 1e6) * r.classAPerMillion);
	const ours = a.originalPuts + a.uploadLists + a.renditionPuts + a.prebuiltStaging;
	const mediaRows = (r.r2Ops ?? []).filter((x) => x.classA && r.mediaBuckets.includes(x.bucket));
	const cfMedia = mediaRows.reduce((n, x) => n + x.requests, 0);
	const days = classADays(r.videos, r.r2Ops, r.mediaBuckets);
	const cols = [...new Set(days.flatMap((d) => Object.keys(d.cf)))].sort();
	return `<h2>R2 Class A writes</h2>
<table style="max-width:900px"><tbody>
<tr><td>These videos: original parts + manifests (PutObject)</td><td class="n">${esc(fmt(a.originalPuts))}</td><td class="n">${esc(price(a.originalPuts))}</td></tr>
<tr><td>These videos: TUS listing before each PATCH (ListObjects, estimate)</td><td class="n">${esc(fmt(a.uploadLists))}</td><td class="n">${esc(price(a.uploadLists))}</td></tr>
<tr><td>These videos: rendition objects the container wrote (last attempt)</td><td class="n">${esc(fmt(a.renditionPuts))}</td><td class="n">${esc(price(a.renditionPuts))}</td></tr>
<tr><td>These videos: Studio pre-encode staging PUTs (estimate)</td><td class="n">${esc(fmt(a.prebuiltStaging))}</td><td class="n">${esc(price(a.prebuiltStaging))}</td></tr>
<tr><td class="b">These videos, all Class A</td><td class="n b">${esc(fmt(ours))}</td><td class="n b">${esc(price(ours))}</td></tr>
<tr><td class="b">Cloudflare: Class A on ${esc(r.env)}'s media buckets</td><td class="n b">${r.r2Ops ? esc(fmt(cfMedia)) : '–'}</td><td class="n b">${r.r2Ops ? esc(price(cfMedia)) : '–'}</td></tr>
<tr><td>Not explained by these videos (copies of the account move, failed attempts' uploads, re-transcodes of older videos)</td><td class="n">${r.r2Ops ? esc(fmt(Math.max(0, cfMedia - ours))) : '–'}</td><td class="n">${r.r2Ops ? esc(price(Math.max(0, cfMedia - ours))) : '–'}</td></tr>
</tbody></table>
${mediaRows.length ? `<details open><summary>By bucket and action (Cloudflare)</summary><table style="max-width:900px"><thead><tr><th>Bucket</th><th>Action</th><th class="n">Requests</th><th class="n">USD</th></tr></thead><tbody>${mediaRows.map((x) => `<tr><td>${esc(x.bucket)}</td><td>${esc(x.action)}</td><td class="n">${esc(fmt(x.requests))}</td><td class="n">${esc(price(x.requests))}</td></tr>`).join('')}</tbody></table></details>` : ''}
${days.length ? `<details><summary>Per day: Cloudflare's Class A next to what the videos explain</summary><div class="wrap"><table><thead><tr><th>Day</th>${cols.map((c) => `<th class="n">${esc(c)}</th>`).join('')}<th class="n">Rendition + staging PUTs (videos ready that day)</th><th class="n">Upload PUTs + lists (arrived that day)</th><th class="n">Not explained</th></tr></thead><tbody>${days.map((d) => `<tr><td>${esc(d.day)}</td>${cols.map((c) => `<td class="n">${esc(fmt(d.cf[c] ?? 0))}</td>`).join('')}<td class="n">${esc(fmt(d.renditionPuts))}</td><td class="n">${esc(fmt(d.uploadOps))}</td><td class="n b">${esc(fmt(d.unexplained))}</td></tr>`).join('')}</tbody></table></div></details>` : ''}`;
}

function notUploadsSection(r2Ops: R2OpsRow[] | null, mediaBuckets: string[], classAPerMillion: number): string {
	if (!r2Ops) return '';
	const rows = r2Ops.filter((x) => x.classA && !mediaBuckets.includes(x.bucket) && x.requests >= 1000).slice(0, 20);
	if (!rows.length) return '';
	return `<h2>Class A that is not uploads</h2><p class="sub">Every al-ummah bucket of every environment on this account, Class A over the window, list price before the account's free allowance.</p>
<div class="wrap"><table><thead><tr><th>Bucket</th><th>Env</th><th>Action</th><th class="n">Requests</th><th class="n">USD</th><th>What does it (from the code)</th></tr></thead><tbody>
${rows.map((x) => `<tr><td class="nw">${esc(x.bucket)}</td><td>${esc(x.env)}</td><td>${esc(x.action)}</td><td class="n">${esc(fmt(x.requests))}</td><td class="n">${esc(usd((x.requests / 1e6) * classAPerMillion))}</td><td>${esc(bucketWriter(x.bucket))}</td></tr>`).join('')}
</tbody></table></div>`;
}

export function renderHtml(r: { env: EnvName; days: number; since: string; until: string; generatedAt: string; summary: Summary; channels: ChannelTotal[]; videos: VideoCost[]; reconciliation: Reconciliation; ratesSource: string; errors: string[]; layout?: LayoutStats; r2Ops?: R2OpsRow[] | null; mediaBuckets?: string[]; classAPerMillion?: number; today?: TodayReport | null }): string {
	const s = r.summary;
	const maxChannel = r.channels.reduce((m, c) => Math.max(m, c.total), 0);
	const byId = new Map(r.videos.map((v) => [v.id, v]));
	const legend = COMPONENTS.map((c, i) => `<span class="key"><i style="background:var(--s${i + 1})"></i>${esc(COMPONENT_LABEL[c])} <b>${esc(usd(s.usd[c]))}</b> <small>${esc(pct(s.total ? s.usd[c] / s.total : 0))}</small></span>`).join('');
	const rec = r.reconciliation;
	const cf = rec.cloudflare;
	const tiles = [
		['Videos', String(s.videos), `${s.channels} channels · ${s.videoHours.toFixed(1)} h of video`],
		['Total', usd(s.total), `${r.days} days, ${r.env}`],
		['Median per video', usd(s.medianPerVideo), `max ${usd(s.maxPerVideo)}`],
		['Top component', COMPONENT_LABEL[s.topComponent], `${pct(s.topShare)} of the total`],
		['Unattributed', rec.unattributedShare === null ? '–' : pct(rec.unattributedShare), cf ? `of Cloudflare's ${usd(cf.total)} media figure` : 'Cloudflare figures unavailable'],
	];
	const channelRows = r.channels
		.map((c) => {
			const vids = c.videoIds
				.map((id) => byId.get(id)!)
				.map(
					(v) => `<tr class="v"><td><div class="t">${esc(v.title || '(untitled)')}</div><div class="id">${esc(v.id)} · ${esc(v.arrivedAt.slice(0, 16).replace('T', ' '))}Z</div></td>
<td class="nw">${esc(PATH_SHORT[v.path])}${v.network && v.path === 'social-import' ? ` (${esc(v.network)})` : ''}</td><td class="n">${esc(hms(v.durationSeconds))}</td><td>${esc(v.renditions || '–')}</td>
<td class="n">${esc(fmt(v.objectsWritten))}</td><td class="n">${esc(gb(v.bytesWritten))}</td><td class="n">${esc(fmt(v.classBReads))}</td><td class="n">${esc(hms(v.containerSeconds))}${v.attempts > 1 ? ` <small>×${v.attempts}</small>` : ''}</td>
${COMPONENTS.map((k) => `<td class="n">${esc(usd(v.usd[k]))}</td>`).join('')}<td class="n b">${esc(usd(v.total))}</td></tr>`,
				)
				.join('\n');
			return `<tbody><tr class="ch"><th colspan="8"><span>${esc(c.channelName)}</span> <small>${c.videos} videos</small> ${stackedBar(c.usd, maxChannel, 260)}</th>${COMPONENTS.map((k) => `<th class="n">${esc(usd(c.usd[k]))}</th>`).join('')}<th class="n b">${esc(usd(c.total))}</th></tr>
${vids}</tbody>`;
		})
		.join('\n');
	const pathRows = Object.entries(s.byPath)
		.sort((a, b) => b[1].total - a[1].total)
		.map(([p, x]) => `<tr><td>${esc(PATH_LABEL[p as UploadPath] ?? p)}</td><td class="n">${x.videos}</td><td class="n">${esc(usd(x.total))}</td><td class="n">${esc(usd(x.videos ? x.total / x.videos : 0))}</td></tr>`)
		.join('');
	const cfRows = cf
		? cf.lines.map((l) => `<tr><td>${esc(l.product)}</td><td>${esc(l.resource)}</td><td>${esc(l.usage)}</td><td class="n">${esc(usd(l.usd))}</td></tr>`).join('')
		: '';
	const css = PAGE_CSS;
	const chart = `<svg width="100%" viewBox="0 0 900 28" role="img" aria-label="Share by component">${(() => {
		let x = 0;
		return COMPONENTS.map((c, i) => {
			const w = s.total ? (s.usd[c] / s.total) * 900 : 0;
			const out = w >= 0.5 ? `<rect x="${x.toFixed(1)}" y="2" width="${Math.max(0.5, w - 2).toFixed(1)}" height="24" rx="4" fill="var(--s${i + 1})"><title>${esc(COMPONENT_LABEL[c])}: ${esc(usd(s.usd[c]))} (${esc(pct(s.total ? s.usd[c] / s.total : 0))})</title></rect>` : '';
			x += w;
			return out;
		}).join('');
	})()}</svg>`;
	return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Upload costs · ${esc(r.env)} · ${r.days} days</title><style>${css}</style></head><body><main>
<h1>What each video cost us to bring in</h1>
<p class="sub">${esc(r.env)} · videos that arrived ${esc(r.since.slice(0, 10))} → ${esc(r.until.slice(0, 10))} (${r.days} days) · rates: ${esc(r.ratesSource)} · generated ${esc(r.generatedAt.slice(0, 16).replace('T', ' '))}Z</p>
<div class="tiles">${tiles.map(([l, v, d]) => `<div class="tile"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div><div class="d">${esc(d)}</div></div>`).join('')}</div>
<h2>Where the money goes</h2>${chart}<div class="legend">${legend}</div>
<h2>By upload path</h2><table style="max-width:640px"><thead><tr><th>Path</th><th class="n">Videos</th><th class="n">Total</th><th class="n">Per video</th></tr></thead><tbody>${pathRows}</tbody></table>
<h2>Against Cloudflare's own figures</h2>
<table style="max-width:900px"><tbody>
<tr><td>These videos, Cloudflare side (containers, R2 writes, reads, storage)</td><td class="n b">${esc(usd(rec.attributedCloudflare))}</td></tr>
<tr><td>Cloudflare, media buckets + containers, ${esc(r.env)} (list prices, before free allowances)</td><td class="n b">${cf ? esc(usd(cf.total)) : '–'}</td></tr>
<tr><td>Share Cloudflare bills that these videos do not explain</td><td class="n b">${rec.unattributedShare === null ? '–' : esc(pct(rec.unattributedShare))}</td></tr>
<tr><td>Cloudflare, every al-ummah resource of ${esc(r.env)} (Workers, D1, KV, …)</td><td class="n">${cf ? esc(usd(cf.envTotal)) : '–'}</td></tr>
${rec.containers ? `<tr><td>Containers, Cloudflare (${esc(rec.containers.usage.apps.join(', '))}): awake ${esc(hms(rec.containers.usage.awakeSeconds))}, ${esc(fmt(rec.containers.usage.vcpuSeconds))} vCPU-s active, ${esc(fmt(rec.containers.usage.gibSeconds))} GiB-s, egress ${esc(gb(rec.containers.usage.txBytes))}</td><td class="n">${esc(usd(rec.containers.usage.usd))}</td></tr>
<tr><td>Container seconds of these videos' jobs (priced at ${esc(rec.containers.usage.ratePerSecond.toFixed(7))} USD per awake second)</td><td class="n">${esc(hms(rec.containers.jobSeconds))}</td></tr>
<tr><td class="b">Container time awake but on no job of these videos (5 min sleepAfter after each job, failed starts, earlier attempts)</td><td class="n b">${esc(hms(rec.containers.idleSeconds))} · ${esc(usd(rec.containers.idleUsd))}</td></tr>
<tr><td>Container egress vs bytes these videos wrote to R2 (the container has no internet: its egress is its PUTs through the Worker)</td><td class="n">${esc(gb(rec.containers.usage.txBytes))} / ${esc(gb(rec.containers.renditionBytes))}</td></tr>` : ''}
<tr><td>Collector (delivery_cost_daily) R2 / Bunny over the window</td><td class="n">${rec.collector ? `${esc(usd(rec.collector.r2))} / ${esc(usd(rec.collector.bunny))} (${rec.collector.days} days)` : '–'}</td></tr>
</tbody></table><p class="sub">${esc(rec.note)}</p>
${cfRows ? `<details><summary>Cloudflare lines</summary><table><thead><tr><th>Product</th><th>Resource</th><th>Usage</th><th class="n">USD</th></tr></thead><tbody>${cfRows}</tbody></table></details>` : ''}
${r.layout ? classASection({ videos: r.videos, layout: r.layout, r2Ops: r.r2Ops ?? null, env: r.env, mediaBuckets: r.mediaBuckets ?? bucketsFor(r.env).media, classAPerMillion: r.classAPerMillion ?? 4.5 }) : ''}
${r.today ? todaySection(r.today) : ''}
${r.layout ? layoutSection(r.layout, (n) => (n / 1e6) * (r.classAPerMillion ?? 4.5)) : ''}
${prebuiltSection(r.videos)}
${notUploadsSection(r.r2Ops ?? null, r.mediaBuckets ?? bucketsFor(r.env).media, r.classAPerMillion ?? 4.5)}
<h2>Per channel, then per video (newest first)</h2>
<div class="wrap"><table><thead><tr><th>Video</th><th>Path</th><th class="n">Length</th><th>Renditions</th><th class="n">Objects written</th><th class="n">Bytes written</th><th class="n">Class B reads</th><th class="n">Container</th>${COMPONENTS.map((c) => `<th class="n" title="${esc(COMPONENT_LABEL[c])}">${esc(COMPONENT_SHORT[c])}</th>`).join('')}<th class="n">Total</th></tr></thead>
${channelRows}
<tfoot><tr class="ch"><th colspan="8">Grand total · ${s.videos} videos</th>${COMPONENTS.map((k) => `<th class="n">${esc(usd(s.usd[k]))}</th>`).join('')}<th class="n b">${esc(usd(s.total))}</th></tr></tfoot></table></div>
<h2>How each figure is made</h2><ul class="notes">
<li>Containers: media_jobs.container_seconds (every attempt) × Cloudflare's own cost per awake second of this env's container apps over the window (CPU when active, memory and disk while awake: containersUsageAdaptiveGroups); without it, the full standard-4 instance-second (an upper bound).</li>
<li>R2 writes: the original's TUS parts + its manifest (media_originals) + every rendition object incl. HLS segments (media_jobs.objects).</li>
<li>R2 reads: estimated as the source parts + manifest, read once per transcode attempt.</li>
<li>Storage: renditions and the kept original, from arrival to the window's end (the original until deleted), prorated per month.</li>
<li>Bunny: a video with a Bunny copy is stored in every replication region at the source's size (estimate; Bunny encodes for free); a backfill copy's Bunny egress.</li>
<li>Workers requests: one per 5 MB PATCH part + ${UPLOAD_OVERHEAD_REQUESTS} for the rest of the upload; queues: ${QUEUE_OPS_PER_ATTEMPT} operations per attempt. Workers CPU is not attributable per video.</li>
<li>AI: caption_jobs.cost_usd of the video. Category suggestions are counted (CSV) but their cost is not recorded per call.</li>
<li>Web, Studio and app uploads are one path: the video record does not keep which client uploaded it.</li>
</ul>
${r.errors.length ? `<h2>Reads that failed</h2><ul class="notes">${r.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
</main></body></html>
`;
}

/** The public part (workflow log and summary): counts and totals only. */
export function publicSummary(r: { env: EnvName; days: number; summary: Summary; reconciliation: Reconciliation; errors: number; sealed: boolean; layout?: LayoutStats }): string {
	const s = r.summary;
	const l = r.layout;
	const out = [
		`# Upload costs, ${r.env}, last ${r.days} days`,
		'',
		`- videos: ${s.videos} in ${s.channels} channels`,
		`- total: ${usd(s.total)} (median per video ${usd(s.medianPerVideo)}, max ${usd(s.maxPerVideo)})`,
		`- top component: ${COMPONENT_LABEL[s.topComponent]} ${pct(s.topShare)}`,
		...COMPONENTS.map((c) => `  - ${COMPONENT_LABEL[c]}: ${usd(s.usd[c])}`),
		`- by path: ${Object.entries(s.byPath).map(([p, x]) => `${p} ${x.videos} (${usd(x.total)})`).join(', ') || '–'}`,
		`- Cloudflare media figure: ${r.reconciliation.cloudflare ? usd(r.reconciliation.cloudflare.total) : 'unavailable'}; unattributed ${r.reconciliation.unattributedShare === null ? '–' : pct(r.reconciliation.unattributedShare)}`,
		...(l ? [
			`- since ${l.since}: ${l.videos} videos published, ${l.singleFile} single-file, ${l.segments} segments, ${l.unknown} unknown; segment-layout share of rendition PUTs ${l.renditionPuts ? pct(l.segmentPuts / l.renditionPuts) : '–'}`,
			`- Class A of these videos: original ${l.classA.originalPuts}, upload lists ${l.classA.uploadLists}, renditions ${l.classA.renditionPuts}, staging ${l.classA.prebuiltStaging}`,
		] : []),
		`- reads that failed: ${r.errors}`,
		`- ${r.sealed ? 'per-video report sealed in the artifact (open with scripts/ops/open-report.ts)' : 'no --out: per-video report dropped'}`,
	];
	return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Today's uploads (videos created since a cursor, default the last 24 h)
// ---------------------------------------------------------------------------

/** ladder.mjs RUNGS (name, short side, maxrate). */
export const LADDER = [
	{ name: '360p', short: 360, maxrate: 800_000 },
	{ name: '720p', short: 720, maxrate: 2_800_000 },
	{ name: '1080p', short: 1080, maxrate: 5_000_000 },
];
/** Maxrates of the ladder a source of this size gets (by its short side). */
export function ladderMaxrates(width: number, height: number): number[] {
	if (!(width > 0 && height > 0)) return [];
	// ladder.mjs ladderFor: rungs up to the short side, a few pixels tolerated; 360p at least
	const fit = LADDER.filter((r) => r.short <= Math.min(width, height) + 8);
	return (fit.length ? fit : [LADDER[0]!]).map((r) => r.maxrate);
}
const maxrateOfRung = (name: string) => LADDER.find((r) => r.name === name)?.maxrate ?? 0;

export type TodayState = 'uploading' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type TodayPath = 'transcode' | 'pre-encoded' | 'pre-encoded, verifying' | 'transcode (pre-encode rejected)' | 'not started';

export interface TodayRow {
	id: string;
	title: string;
	channelName: string;
	createdAt: string;
	durationSeconds: number;
	sourceHeight: number;
	sourceWidth: number;
	path: TodayPath;
	prebuiltReason: string;
	state: TodayState;
	/** Published layout once done; while processing the layout the ladder's rule will pick (when the size is known) */
	layout: Layout;
	layoutFinal: boolean;
	topRung: string;
	objects: number;
	classAPuts: number;
	attempts: number;
	error: string;
}

export function todayState(v: VideoInput): TodayState {
	const st = v.job?.status ?? v.record?.r2?.status ?? '';
	if (st === 'ready') return 'done';
	if (st === 'failed') return 'failed';
	if (st === 'cancelled') return 'cancelled';
	if (st === 'transcoding' || st === 'running') return 'running';
	if (st === 'queued') return 'queued';
	return 'uploading';
}

export function todayRow(v: VideoInput, cost: VideoCost, createdAt: string): TodayRow {
	const r2 = v.record?.r2;
	const src = r2?.result?.source;
	const state = todayState(v);
	const pre = r2?.result?.prebuilt;
	const path: TodayPath = pre ? (pre.used ? 'pre-encoded' : 'transcode (pre-encode rejected)') : r2?.prebuilt ? (state === 'done' ? 'pre-encoded' : 'pre-encoded, verifying') : state === 'uploading' ? 'not started' : 'transcode';
	const width = num(src?.width);
	const height = num(src?.height);
	let layout: Layout = cost.layout;
	let topRung = (r2?.result?.rungs ?? []).map((x) => x.name).sort((a, b) => maxrateOfRung(b) - maxrateOfRung(a))[0] ?? '';
	const layoutFinal = state === 'done' && layout !== 'unknown';
	if (!layoutFinal) {
		// Not published yet: the ladder's rule for the staged rungs (pre-encoded) or the source size, else unknown
		const staged = (r2?.prebuilt?.rungs ?? []).map(maxrateOfRung).filter((x) => x > 0);
		const maxrates = staged.length ? staged : ladderMaxrates(width, height);
		const d = cost.durationSeconds || num(src?.durationSeconds);
		layout = maxrates.length && d > 0 ? (singleFileFits(d, maxrates) ? 'single-file' : 'segments') : 'unknown';
		if (maxrates.length) topRung = LADDER.find((x) => x.maxrate === Math.max(...maxrates))?.name ?? topRung;
	}
	const failure = r2?.error ?? '';
	return {
		id: v.id,
		title: cost.title,
		channelName: cost.channelName,
		createdAt,
		durationSeconds: cost.durationSeconds || num(src?.durationSeconds),
		sourceHeight: height,
		sourceWidth: width,
		path,
		prebuiltReason: pre && !pre.used ? prebuiltWhy(pre) : '',
		state,
		layout,
		layoutFinal,
		topRung,
		objects: num(v.job?.objects) || num(r2?.result?.objects),
		classAPuts: cost.objectsWritten,
		attempts: cost.attempts,
		error: state === 'failed' ? String(failure).slice(0, 200) : '',
	};
}

export interface TodayCounts {
	videos: number;
	singleFile: number;
	segments: number;
	processing: number;
	failed: number;
	/** Of the processing ones, what the ladder's rule will pick */
	expectedSingleFile: number;
	expectedSegments: number;
	expectedUnknown: number;
	preEncoded: number;
	classAPuts: number;
}

export function todayCounts(rows: TodayRow[]): TodayCounts {
	const done = rows.filter((r) => r.state === 'done');
	const processing = rows.filter((r) => r.state === 'uploading' || r.state === 'queued' || r.state === 'running');
	return {
		videos: rows.length,
		singleFile: done.filter((r) => r.layout === 'single-file').length,
		segments: done.filter((r) => r.layout === 'segments').length,
		processing: processing.length,
		failed: rows.filter((r) => r.state === 'failed' || r.state === 'cancelled').length,
		expectedSingleFile: processing.filter((r) => r.layout === 'single-file').length,
		expectedSegments: processing.filter((r) => r.layout === 'segments').length,
		expectedUnknown: processing.filter((r) => r.layout === 'unknown').length,
		preEncoded: rows.filter((r) => r.path.startsWith('pre-encoded')).length,
		classAPuts: rows.reduce((n, r) => n + r.classAPuts, 0),
	};
}

export interface TodayReport {
	since: string;
	until: string;
	/** Pass as --since on the next run to list only later uploads */
	nextSince: string;
	counts: TodayCounts;
	rows: TodayRow[];
}

/** The public lines (counts only, no ids or titles). */
export function todayPublic(t: TodayReport): string {
	const c = t.counts;
	return [
		`# Today's uploads since ${t.since}`,
		'',
		`- videos: ${c.videos}`,
		`- single-file: ${c.singleFile}`,
		`- segments: ${c.segments}`,
		`- still processing: ${c.processing} (expected: ${c.expectedSingleFile} single-file, ${c.expectedSegments} segments, ${c.expectedUnknown} not known yet)`,
		`- failed or cancelled: ${c.failed}`,
		`- pre-encoded (Studio): ${c.preEncoded}`,
		`- Class A PUTs so far: ${c.classAPuts}`,
		`- next cursor (--since): ${t.nextSince}`,
	].join('\n') + '\n';
}

export function todaySection(t: TodayReport): string {
	const c = t.counts;
	const order: Record<TodayState, number> = { running: 0, queued: 1, uploading: 2, failed: 3, cancelled: 4, done: 5 };
	const rows = [...t.rows].sort((a, b) => order[a.state] - order[b.state] || b.createdAt.localeCompare(a.createdAt));
	const tiles = [
		['Single file', String(c.singleFile), 'done, one stream.mp4 per rendition'],
		['Segments', String(c.segments), 'done, init_* + seg_* per rendition'],
		['Still processing', String(c.processing), `expected ${c.expectedSingleFile} single-file · ${c.expectedSegments} segments · ${c.expectedUnknown} not known yet`],
		['Failed', String(c.failed), `${c.videos} videos in all · ${fmt(c.classAPuts)} Class A PUTs so far`],
	];
	const body = rows
		.map((r) => `<tr><td><div class="t">${esc(r.title || '(untitled)')}</div><div class="id">${esc(r.id)} · ${esc(r.channelName)} · ${esc(r.createdAt.slice(0, 16).replace('T', ' '))}Z</div></td>
<td class="n">${r.durationSeconds ? esc(hms(r.durationSeconds)) : '–'}</td><td class="n">${r.sourceHeight ? `${r.sourceWidth}×${r.sourceHeight}` : '–'}</td>
<td>${esc(r.path)}${r.prebuiltReason ? `<div class="id" dir="ltr">${esc(r.prebuiltReason)}</div>` : ''}</td>
<td class="nw">${r.layout === 'unknown' ? '–' : esc(r.layout === 'single-file' ? 'single file (stream.mp4)' : 'segments (init_*/seg_*)')}${r.layoutFinal || r.layout === 'unknown' ? '' : ' <small>(expected)</small>'}${r.topRung ? `<div class="id">top ${esc(r.topRung)}</div>` : ''}</td>
<td class="n">${esc(fmt(r.objects))}</td><td class="n">${esc(fmt(r.classAPuts))}</td>
<td class="nw b">${esc(r.state)}${r.attempts > 1 ? ` <small>×${r.attempts}</small>` : ''}${r.error ? `<div class="id">${esc(r.error)}</div>` : ''}</td></tr>`)
		.join('\n');
	return `<h2>Today's uploads (created since ${esc(t.since.slice(0, 16).replace('T', ' '))}Z)</h2>
<section class="tiles">${tiles.map(([l, v, d]) => `<div class="tile"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div><div class="d">${esc(d)}</div></div>`).join('')}</section>
<p class="sub" style="margin-top:8px">Next run: pass <code>--since ${esc(t.nextSince)}</code> (workflow input <code>since</code>) to list only later uploads. "Expected" is the ladder's rule (ladder.mjs singleFileFits) for the source size or the staged pre-encoded rungs; the layout is final once done.</p>
<div class="wrap"><table><thead><tr><th>Video</th><th class="n">Length</th><th class="n">Source</th><th>Path</th><th>Layout</th><th class="n">Objects</th><th class="n">Class A PUTs so far</th><th>State</th></tr></thead>
<tbody>${body || '<tr><td colspan="8">No uploads in this window.</td></tr>'}</tbody></table></div>`;
}

export function renderTodayHtml(env: EnvName, t: TodayReport, errors: string[]): string {
	return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Today's uploads, ${esc(env)}</title><style>${PAGE_CSS}</style></head><body><main>
<h1>Today's uploads, ${esc(env)}</h1><p class="sub">Generated ${esc(t.until)} · read only, sealed</p>
${todaySection(t)}
${errors.length ? `<h2>Reads that failed</h2><ul class="notes">${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
</main></body></html>
`;
}

// ---------------------------------------------------------------------------
// I/O (read only)
// ---------------------------------------------------------------------------

function arg(name: string, fallback: string): string {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

/** Between two Cloudflare API calls: 4 a second, under the 1,200 per 5 minutes limit with room for collect(). */
export const PACE_MS = 260;
const MAX_RETRIES = 6;
/** After collect(): its burst ages out of the 5-minute window before the per-video reads start. */
const COOLDOWN_MS = 60_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Retry-After (seconds or a date), else 30 s, 60 s, … capped at 5 min. */
export function retryDelayMs(retryAfter: string | null, attempt: number): number {
	if (retryAfter) {
		const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
		if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 300_000);
	}
	return Math.min(30_000 * (attempt + 1), 300_000);
}

export function chunk<T>(xs: T[], n: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
	return out;
}

export const marks = (n: number) => Array.from({ length: n }, (_, i) => `?${i + 1}`).join(', ');

async function main() {
	const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
	const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
	if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');
	const env = arg('env', 'production') as EnvName;
	if (env !== 'production' && env !== 'stage') throw new Error('--env production|stage');
	const days = Math.max(1, Math.min(31, Number(arg('days', '30')) || 30));
	const outDir = arg('out', '');
	const until = new Date();
	const since = new Date(until.getTime() - days * DAY_MS);
	const db = SEARCH_D1[env];
	const buckets = bucketsFor(env);
	const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
	const errors: string[] = [];
	const sinceIso = since.toISOString();

	// The Cloudflare API allows 1,200 requests per 5 minutes per user: every call here is paced under that and a
	// 429 waits for the window (Retry-After) before it is tried again
	let nextAt = 0;
	const paced = async (url: string, init: RequestInit): Promise<Response> => {
		for (let attempt = 0; ; attempt++) {
			const wait = nextAt - Date.now();
			nextAt = Math.max(Date.now(), nextAt) + PACE_MS;
			if (wait > 0) await sleep(wait);
			const res = await fetch(url, init);
			if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
				await res.body?.cancel().catch(() => undefined);
				await sleep(retryDelayMs(res.headers.get('retry-after'), attempt));
				continue;
			}
			return res;
		}
	};
	const d1 = async (sql: string, params: unknown[]): Promise<any[]> => {
		if (!/^\s*SELECT\b/i.test(sql)) throw new Error('SELECT only');
		const res = await paced(`${API}/accounts/${account}/d1/database/${db}/query`, { method: 'POST', headers, body: JSON.stringify({ sql, params }) });
		const body: any = await res.json().catch(() => null);
		if (res.ok && body?.success !== false) return body?.result?.[0]?.results ?? [];
		throw new Error(`D1 HTTP ${res.status} ${scrub(JSON.stringify(body?.errors ?? body)).slice(0, 300)}`);
	};
	const safe = async <T>(label: string, f: () => Promise<T>, fallback: T): Promise<T> => {
		try {
			return await f();
		} catch (e) {
			errors.push(`${label}: ${scrub(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
			return fallback;
		}
	};
	/** An R2 object as JSON (GET only); null when absent. */
	const r2Json = async (bucket: string, key: string): Promise<any | null> => {
		const res = await paced(`${API}/accounts/${account}/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`, { headers: { authorization: `Bearer ${token}` } });
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`R2 ${bucket} HTTP ${res.status}`);
		const text = await res.text();
		try {
			return JSON.parse(text);
		} catch {
			return null;
		}
	};

	// Today's uploads: every video created, queued or uploaded since the cursor (default the last 24 h)
	const pool = async <T>(items: T[], n: number, f: (x: T) => Promise<void>) => {
		let i = 0;
		await Promise.all(Array.from({ length: n }, async () => {
			while (i < items.length) await f(items[i++]!);
		}));
	};
	const sinceArg = arg('since', '');
	if (sinceArg && !Number.isFinite(Date.parse(sinceArg))) throw new Error('--since must be an ISO time');
	const todaySince = sinceArg ? new Date(Date.parse(sinceArg)) : new Date(until.getTime() - DAY_MS);
	const collectToday = async (): Promise<TodayReport> => {
		const created = new Map<string, string>();
		const iso = todaySince.toISOString();
		const note = (id: string, raw: unknown) => {
			const ms = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
			const at = Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : iso;
			const prev = created.get(id);
			if (!prev || at < prev) created.set(id, at);
		};
		for (const r of await safe('today: created', () => d1(TODAY_CREATED_SQL, [todaySince.getTime()]), [])) note(String(r.video_id), num(r.created_at));
		for (const r of await safe('today: queued', () => d1(TODAY_JOBS_SQL, [iso]), [])) note(String(r.video_id), r.queued_at);
		for (const r of await safe('today: uploaded', () => d1(TODAY_ORIGINALS_SQL, [iso]), [])) note(String(r.video_id), r.completed_at);
		const vs = [...created.keys()].map((id) => ({ id }) as VideoInput);
		const byId = new Map(vs.map((v) => [v.id, v]));
		for (const batch of chunk([...created.keys()], 90)) {
			const m = marks(batch.length);
			const q = (label: string, sql: string) => safe(`today: ${label}`, () => d1(sql, batch), [] as any[]);
			for (const r of await q('media_jobs', BATCH_SQL.jobs(m))) byId.get(r.video_id)!.job = r;
			for (const r of await q('media_originals', BATCH_SQL.originals(m))) byId.get(r.video_id)!.original = r;
			for (const r of await q('provider refs', BATCH_SQL.refs(m))) if (r.provider === 'bunny') byId.get(r.video_id)!.bunnyRef = true;
			for (const r of await q('search', BATCH_SQL.search(m))) {
				byId.get(r.video_id)!.searchChannelId = r.channel_id;
				if (typeof r.title === 'string') byId.get(r.video_id)!.searchTitle = r.title;
			}
		}
		let failures = 0;
		await pool(vs, 8, async (v) => {
			try {
				v.record = await r2Json(buckets.videos, v.id);
			} catch {
				failures++;
			}
		});
		if (failures) errors.push(`today: ${failures} video records could not be read`);
		const names = new Map<string, string>();
		const chIds = new Set(vs.map((v) => v.record?.channelId || v.searchChannelId || '').filter(Boolean));
		await pool([...chIds], 8, async (id) => {
			const c = await r2Json(buckets.channels, id).catch(() => null);
			if (c) names.set(id, String(c.name ?? c.title ?? c.handle ?? id));
		});
		const win = { since: todaySince.getTime(), until: until.getTime() };
		const rows = vs.map((v) => todayRow(v, videoCost(v, win, (day) => ratesOn(day, null), { channel: (id) => names.get(id) ?? `channel ${id}` }), created.get(v.id)!));
		const latest = rows.reduce((m, r) => (r.createdAt > m ? r.createdAt : m), '');
		// The next run starts at the latest upload seen, so nothing created after this one is missed
		return { since: iso, until: until.toISOString(), nextSince: latest || iso, counts: todayCounts(rows), rows };
	};
	if (arg('only', '') === 'today') {
		const t = await collectToday();
		if (outDir) {
			mkdirSync(outDir, { recursive: true });
			writeFileSync(join(outDir, 'today.json.sealed.json'), JSON.stringify(seal(JSON.stringify({ env, ...t, errors }, null, 1))));
			writeFileSync(join(outDir, 'today.html.sealed.json'), JSON.stringify(seal(renderTodayHtml(env, t, errors))));
		}
		process.stdout.write(todayPublic(t) + `- reads that failed: ${errors.length}\n`);
		return;
	}

	// First, while the API budget is fresh: Cloudflare's own figures for the same window (usage-report.ts), and the collector's
	const cloudflare = await safe('cloudflare usage', async () => {
		const { collect } = await import('./usage-report.ts');
		const rep = await collect(token, account, since, until);
		// Every list refused (a rate limit) is no figure, not a zero one
		if (!rep.lines.length) throw new Error(`no Cloudflare lines: ${scrub(rep.errors.slice(0, 3).join('; ')).slice(0, 300)}`);
		const envLines = rep.lines.filter((l) => l.env === env);
		const media = envLines.filter((l) => (l.product.startsWith('R2') && buckets.media.includes(l.resource)) || l.product === 'Containers');
		const sum = (f: (l: (typeof media)[number]) => boolean) => media.filter(f).reduce((s, l) => s + l.usd, 0);
		return {
			r2Ops: sum((l) => l.product === 'R2 ops'),
			r2Storage: sum((l) => l.product === 'R2 storage'),
			containers: sum((l) => l.product === 'Containers'),
			total: media.reduce((s, l) => s + l.usd, 0),
			envTotal: envLines.reduce((s, l) => s + l.usd, 0),
			lines: media.map((l) => ({ product: l.product, resource: l.resource, usd: l.usd, usage: l.usage })),
			errors: rep.errors.slice(0, 20).map((e) => scrub(e).slice(0, 200)),
		};
	}, null);
	const collector = await safe('delivery_cost_daily', async () => {
		const rows = await d1(DELIVERY_DAILY_SQL, [sinceIso.slice(0, 10), until.toISOString().slice(0, 10)]);
		const cost = rows.filter((r) => r.metric === 'cost_usd');
		return { r2: cost.filter((r) => r.provider === 'r2').reduce((s, r) => s + num(r.value), 0), bunny: cost.filter((r) => r.provider === 'bunny').reduce((s, r) => s + num(r.value), 0), days: new Set(cost.map((r) => r.day)).size };
	}, null);
	// Let the 5-minute API window that collect used pass its peak before the per-video reads
	nextAt = Date.now() + COOLDOWN_MS;

	// Rates: the admin Cost rates mirror, else the built-in schedule
	let setting: CostRatesSetting | null = null;
	let ratesSource = 'built-in schedule';
	const raw = await safe('cost rates', () => r2Json(buckets.settings, COST_RATES_R2_KEY), null);
	if (raw) {
		setting = parseCostRatesSetting(raw);
		ratesSource = 'admin Cost rates over the built-in schedule';
	}
	// Containers as Cloudflare bills them (CPU when active, memory and disk while awake): this env's container
	// apps over the window; each video's container seconds are then priced at Cloudflare's own cost per awake second
	const cr = resolveCostRates(until.toISOString().slice(0, 10), setting);
	const containers = await safe('container usage', async () => {
		const listed = await paced(`${API}/accounts/${account}/containers/applications`, { headers: { authorization: `Bearer ${token}` } });
		const body: any = await listed.json().catch(() => null);
		if (!listed.ok) throw new Error(`containers list HTTP ${listed.status}`);
		const apps = ((body?.result ?? []) as { id: string; name: string }[]).filter((a) => isAlUmmah(a.name ?? '') && envOf(a.name) === env);
		if (!apps.length) throw new Error('no container application of this env');
		const res = await paced(`${API}/graphql`, {
			method: 'POST',
			headers,
			body: JSON.stringify({
				query: `query($a:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){
					c: containersUsageAdaptiveGroups(limit:10000, filter:{datetime_geq:$s, datetime_lt:$e}){ dimensions{applicationId} sum{cpuTimeSec allocatedMemory allocatedDisk txBytes} } }}}`,
				variables: { a: account, s: sinceIso, e: until.toISOString() },
			}),
		});
		const json: any = await res.json().catch(() => null);
		if (json?.errors?.length) throw new Error(scrub(json.errors.map((e: any) => e.message).join('; ')).slice(0, 300));
		const ids = new Set(apps.map((a) => String(a.id)));
		const rows = (json?.data?.viewer?.accounts?.[0]?.c ?? []).filter((r: any) => ids.has(String(r.dimensions?.applicationId)));
		return containerUsage(rows, apps.map((a) => a.name), { vcpuS: cr.containers_vcpu_s, gibS: cr.containers_memory_gib_s, gbDiskS: cr.containers_disk_gb_s, egressGb: cr.containers_egress_na_eu_gb });
	}, null);
	if (containers) ratesSource += `; containers at Cloudflare's measured ${containers.ratePerSecond.toFixed(7)} USD per awake second`;
	else ratesSource += '; containers at the full standard-4 instance-second (Cloudflare usage unavailable)';
	const rateCache = new Map<string, Rates>();
	const rates = (day: string) =>
		rateCache.get(day) ?? (rateCache.set(day, { ...ratesOn(day, setting), ...(containers ? { containerInstanceSecond: containers.ratePerSecond } : {}) }), rateCache.get(day)!);

	// The videos of the window
	const ids = new Set<string>();
	for (const sql of [JOBS_IN_WINDOW_SQL, ORIGINALS_IN_WINDOW_SQL, ORIGINALS_DELETED_IN_WINDOW_SQL]) {
		for (const row of await safe('window', () => d1(sql, [sinceIso]), [])) ids.add(String(row.video_id));
	}
	const inputs = new Map<string, VideoInput>();
	const get = (id: string) => inputs.get(id) ?? (inputs.set(id, { id }), inputs.get(id)!);
	const runs = await safe('backfill runs', () => d1(BACKFILL_RUNS_SQL, []), []);
	for (const run of runs) {
		for (const item of await safe('backfill items', () => d1(BACKFILL_ITEMS_SQL, [run.id, sinceIso]), [])) {
			if (item.state === 'skipped' || (!num(item.egress_bytes) && !num(item.copied_bytes))) continue;
			ids.add(String(item.video_id));
			get(String(item.video_id)).backfill = item;
		}
	}
	for (const id of ids) get(id);

	for (const batch of chunk([...ids], 90)) {
		const m = marks(batch.length);
		const q = (label: string, sql: string) => safe(label, () => d1(sql, batch), [] as any[]);
		for (const r of await q('media_jobs', BATCH_SQL.jobs(m))) get(r.video_id).job = r;
		for (const r of await q('media_originals', BATCH_SQL.originals(m))) get(r.video_id).original = r;
		for (const r of await q('provider refs', BATCH_SQL.refs(m))) if (r.provider === 'bunny') get(r.video_id).bunnyRef = true;
		for (const r of await q('yt imports', BATCH_SQL.yt(m))) get(r.video_id).yt = r;
		for (const r of await q('social imports', BATCH_SQL.social(m))) get(r.video_id).social = r;
		for (const r of await q('link pulls', BATCH_SQL.pulls(m))) get(r.video_id).pull = r;
		for (const r of await q('captions', BATCH_SQL.captions(m))) get(r.video_id).captions = { jobs: num(r.jobs), usd: num(r.usd) };
		for (const r of await q('categories', BATCH_SQL.categories(m))) get(r.video_id).categoryCalls = Math.max(1, num(r.attempts));
		for (const r of await q('search', BATCH_SQL.search(m))) {
			get(r.video_id).searchChannelId = r.channel_id;
			if (typeof r.title === 'string') get(r.video_id).searchTitle = r.title;
		}
	}

	// Records (title, channel, size, length) and channel names: R2 GETs, a few at a time
	let recordFailures = 0;
	await pool([...inputs.values()], 8, async (v) => {
		try {
			v.record = await r2Json(buckets.videos, v.id);
		} catch {
			recordFailures++;
		}
	});
	if (recordFailures) errors.push(`video records: ${recordFailures} could not be read`);
	const channelIds = new Set<string>();
	for (const v of inputs.values()) {
		const c = v.record?.channelId || v.yt?.channel_id || v.social?.channel_id || v.pull?.channel_id || v.backfill?.channel_id || v.searchChannelId;
		if (c) channelIds.add(c);
	}
	const channelNames = new Map<string, string>();
	let channelFailures = 0;
	await pool([...channelIds], 8, async (id) => {
		try {
			const c = await r2Json(buckets.channels, id);
			if (c) channelNames.set(id, String(c.name ?? c.title ?? c.handle ?? id));
		} catch {
			channelFailures++;
		}
	});
	if (channelFailures) errors.push(`channel records: ${channelFailures} could not be read`);

	const window = { since: since.getTime(), until: until.getTime() };
	const videos = [...inputs.values()].map((v) => videoCost(v, window, rates, { channel: (id) => channelNames.get(id) ?? `channel ${id}` }));
	const summary = summarize(videos);
	const channels = byChannel(videos);

	const jobSeconds = videos.reduce((n, v) => n + v.containerSeconds, 0);
	const containerRec = containers
		? { usage: containers, jobSeconds, idleSeconds: Math.max(0, containers.awakeSeconds - jobSeconds), idleUsd: Math.max(0, containers.awakeSeconds - jobSeconds) * containers.ratePerSecond, renditionBytes: videos.reduce((n, v) => n + v.bytesWritten, 0) }
		: null;
	const reconciliation = reconcile(summary, cloudflare, collector, containerRec);

	// Cloudflare's R2 operations per bucket, action and day, every al-ummah bucket of this account (GraphQL read)
	const r2Ops = await safe('r2 operations', async () => {
		const listed = await paced(`${API}/accounts/${account}/r2/buckets?per_page=1000`, { headers: { authorization: `Bearer ${token}` } });
		const body: any = await listed.json().catch(() => null);
		if (!listed.ok) throw new Error(`r2 buckets HTTP ${listed.status}`);
		const names = ((body?.result?.buckets ?? []) as { name: string }[]).map((b) => b.name).filter(isAlUmmah);
		if (!names.length) throw new Error('no al-ummah buckets listed');
		const groups: any[] = [];
		for (let s0 = since.getTime(); s0 < until.getTime(); s0 += 7 * DAY_MS) {
			const s1 = Math.min(until.getTime(), s0 + 7 * DAY_MS);
			const res = await paced(`${API}/graphql`, {
				method: 'POST',
				headers,
				body: JSON.stringify({
					query: `query($a:String!,$s:Time!,$e:Time!,$b:[String!]){viewer{accounts(filter:{accountTag:$a}){
						o: r2OperationsAdaptiveGroups(limit:10000, filter:{datetime_geq:$s, datetime_lt:$e, bucketName_in:$b}){ dimensions{bucketName actionType date} sum{requests} } }}}`,
					variables: { a: account, s: new Date(s0).toISOString(), e: new Date(s1).toISOString(), b: names },
				}),
			});
			const json: any = await res.json().catch(() => null);
			if (json?.errors?.length) throw new Error(scrub(json.errors.map((e: any) => e.message).join('; ')).slice(0, 300));
			groups.push(...(json?.data?.viewer?.accounts?.[0]?.o ?? []).filter((g: any) => names.includes(g.dimensions?.bucketName)));
		}
		return r2OpsRows(groups, envOf);
	}, null);
	const layout = layoutStats(videos);
	const classAPerMillion = rates(until.toISOString().slice(0, 10)).r2ClassAPerMillion;

	const today = await safe('today', collectToday, null);
	const report = { env, days, since: sinceIso, until: until.toISOString(), generatedAt: new Date().toISOString(), ratesSource, summary, reconciliation, layout, r2Ops, mediaBuckets: buckets.media, classAPerMillion, today, channels, videos, errors };
	if (outDir) {
		mkdirSync(outDir, { recursive: true });
		writeFileSync(join(outDir, 'report.json.sealed.json'), JSON.stringify(seal(JSON.stringify(report, null, 1))));
		writeFileSync(join(outDir, 'report.html.sealed.json'), JSON.stringify(seal(renderHtml(report))));
		writeFileSync(join(outDir, 'report.csv.sealed.json'), JSON.stringify(seal(toCsv(videos))));
	}
	process.stdout.write(publicSummary({ env, days, summary, reconciliation, errors: errors.length, sealed: !!outDir, layout }) + (today ? '\n' + todayPublic(today) : ''));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((e) => {
		console.error(scrub(e instanceof Error ? e.message : String(e)));
		process.exit(1);
	});
}
