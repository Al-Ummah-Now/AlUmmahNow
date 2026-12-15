/**
 * Read-only "Upload costs": what each video that arrived in a window cost to bring in, per video and per
 * channel, and how much of Cloudflare's own media bill that explains.
 *
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node --experimental-strip-types scripts/ops/upload-costs.ts \
 *     --env production [--days 30] [--out <folder>]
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

export const ALL_SQL = [JOBS_IN_WINDOW_SQL, ORIGINALS_IN_WINDOW_SQL, ORIGINALS_DELETED_IN_WINDOW_SQL, BACKFILL_RUNS_SQL, BACKFILL_ITEMS_SQL, DELIVERY_DAILY_SQL, ...Object.values(BATCH_SQL).map((f) => f('?1'))];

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
	record?: { title?: string; channelId?: string; duration?: number; fileSize?: number; dateCreated?: string; importedFrom?: { platform?: string } | null; isDeleted?: boolean } | null;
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

	const usd: Record<Component, number> = {
		container: containerSeconds * r.containerInstanceSecond,
		r2ClassA: ((originalWrites + renditionObjects) / 1e6) * r.r2ClassAPerMillion,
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
		objectsWritten: originalWrites + renditionObjects,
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

export interface Reconciliation {
	/** Cloudflare's own figures for the media buckets and containers of this env, list prices before allowances */
	cloudflare: { r2Ops: number; r2Storage: number; containers: number; total: number; envTotal: number; lines: { product: string; resource: string; usd: number; usage: string }[]; errors: string[] } | null;
	/** The collector's delivery_cost_daily over the window (USD) */
	collector: { r2: number; bunny: number; days: number } | null;
	/** Our Cloudflare-side parts (containers, R2 ops, R2 storage) */
	attributedCloudflare: number;
	/** Share of Cloudflare's media figure our videos do not explain (0 when they explain all of it) */
	unattributedShare: number | null;
	note: string;
}

export function reconcile(s: Summary, cloudflare: Reconciliation['cloudflare'], collector: Reconciliation['collector']): Reconciliation {
	const attributedCloudflare = s.usd.container + s.usd.r2ClassA + s.usd.r2ClassB + s.usd.r2Storage;
	const unattributedShare = cloudflare && cloudflare.total > 0 ? Math.max(0, cloudflare.total - attributedCloudflare) / cloudflare.total : null;
	const over = cloudflare && cloudflare.total > 0 && attributedCloudflare > cloudflare.total;
	return {
		cloudflare,
		collector,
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
			].map(csvField).join(','));
		}
	}
	return rows.join('\n') + '\n';
}

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Categorical slots 1-7 of the dataviz reference palette, light and dark. */
const SERIES_LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2'];
const SERIES_DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'];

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

export function renderHtml(r: { env: EnvName; days: number; since: string; until: string; generatedAt: string; summary: Summary; channels: ChannelTotal[]; videos: VideoCost[]; reconciliation: Reconciliation; ratesSource: string; errors: string[] }): string {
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
	const css = `:root{color-scheme:light;--bg:#fafafa;--card:#fff;--tx:#191919;--tx2:#666;--ln:#e4e4e4;${SERIES_LIGHT.map((c, i) => `--s${i + 1}:${c}`).join(';')}}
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
<tr><td>Collector (delivery_cost_daily) R2 / Bunny over the window</td><td class="n">${rec.collector ? `${esc(usd(rec.collector.r2))} / ${esc(usd(rec.collector.bunny))} (${rec.collector.days} days)` : '–'}</td></tr>
</tbody></table><p class="sub">${esc(rec.note)}</p>
${cfRows ? `<details><summary>Cloudflare lines</summary><table><thead><tr><th>Product</th><th>Resource</th><th>Usage</th><th class="n">USD</th></tr></thead><tbody>${cfRows}</tbody></table></details>` : ''}
<h2>Per channel, then per video (newest first)</h2>
<div class="wrap"><table><thead><tr><th>Video</th><th>Path</th><th class="n">Length</th><th>Renditions</th><th class="n">Objects written</th><th class="n">Bytes written</th><th class="n">Class B reads</th><th class="n">Container</th>${COMPONENTS.map((c) => `<th class="n" title="${esc(COMPONENT_LABEL[c])}">${esc(COMPONENT_SHORT[c])}</th>`).join('')}<th class="n">Total</th></tr></thead>
${channelRows}
<tfoot><tr class="ch"><th colspan="8">Grand total · ${s.videos} videos</th>${COMPONENTS.map((k) => `<th class="n">${esc(usd(s.usd[k]))}</th>`).join('')}<th class="n b">${esc(usd(s.total))}</th></tr></tfoot></table></div>
<h2>How each figure is made</h2><ul class="notes">
<li>Containers: media_jobs.container_seconds (every attempt) × the standard-4 instance-second rate: an upper bound, Cloudflare bills CPU only as used.</li>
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
export function publicSummary(r: { env: EnvName; days: number; summary: Summary; reconciliation: Reconciliation; errors: number; sealed: boolean }): string {
	const s = r.summary;
	const out = [
		`# Upload costs, ${r.env}, last ${r.days} days`,
		'',
		`- videos: ${s.videos} in ${s.channels} channels`,
		`- total: ${usd(s.total)} (median per video ${usd(s.medianPerVideo)}, max ${usd(s.maxPerVideo)})`,
		`- top component: ${COMPONENT_LABEL[s.topComponent]} ${pct(s.topShare)}`,
		...COMPONENTS.map((c) => `  - ${COMPONENT_LABEL[c]}: ${usd(s.usd[c])}`),
		`- by path: ${Object.entries(s.byPath).map(([p, x]) => `${p} ${x.videos} (${usd(x.total)})`).join(', ') || '–'}`,
		`- Cloudflare media figure: ${r.reconciliation.cloudflare ? usd(r.reconciliation.cloudflare.total) : 'unavailable'}; unattributed ${r.reconciliation.unattributedShare === null ? '–' : pct(r.reconciliation.unattributedShare)}`,
		`- reads that failed: ${r.errors}`,
		`- ${r.sealed ? 'per-video report sealed in the artifact (open with scripts/ops/open-report.ts)' : 'no --out: per-video report dropped'}`,
	];
	return out.join('\n') + '\n';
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
	const rateCache = new Map<string, Rates>();
	const rates = (day: string) => rateCache.get(day) ?? (rateCache.set(day, ratesOn(day, setting)), rateCache.get(day)!);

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
	const pool = async <T>(items: T[], n: number, f: (x: T) => Promise<void>) => {
		let i = 0;
		await Promise.all(Array.from({ length: n }, async () => {
			while (i < items.length) await f(items[i++]!);
		}));
	};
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

	const reconciliation = reconcile(summary, cloudflare, collector);

	const report = { env, days, since: sinceIso, until: until.toISOString(), generatedAt: new Date().toISOString(), ratesSource, summary, reconciliation, channels, videos, errors };
	if (outDir) {
		mkdirSync(outDir, { recursive: true });
		writeFileSync(join(outDir, 'report.json.sealed.json'), JSON.stringify(seal(JSON.stringify(report, null, 1))));
		writeFileSync(join(outDir, 'report.html.sealed.json'), JSON.stringify(seal(renderHtml(report))));
		writeFileSync(join(outDir, 'report.csv.sealed.json'), JSON.stringify(seal(toCsv(videos))));
	}
	process.stdout.write(publicSummary({ env, days, summary, reconciliation, errors: errors.length, sealed: !!outDir }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((e) => {
		console.error(scrub(e instanceof Error ? e.message : String(e)));
		process.exit(1);
	});
}
