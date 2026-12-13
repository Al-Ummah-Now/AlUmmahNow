/**
 * Studio Shorts extraction service (wiki AUN-SHORTS-EXTRACT SE-5).
 *
 * Cuts a 5 s – 3 min range from a creator's ready video using the existing `studio_export`
 * queue + reframing pipeline, tracks jobs in D1 `short_extractions`, enforces per-channel
 * concurrency (max 3 active) and the channel owner's monthly tier allowance, hands off rendered
 * MP4s idempotently via `publishRenderedDraft` (with sliced captions), logs `channel_audit`
 * entries with agent/assistant `via` origin, and resolves public `sourceVideo` attribution.
 */
import {
	DEFAULT_SHORT_FRAMING,
	SHORT_EXTRACT_VISIBILITIES,
	SHORT_FRAME,
	isReviewCleared,
	isVideoOpenToAnyone,
	isVideoRemoved,
	shortFramingSchema,
	shortRangeError,
	shortsMonthKey,
	studioExportFailureKey,
	studioExportHeartbeatKey,
	studioExportSpecKey,
	studioExportSpecSchema,
	studioReframeSchema,
	type ShortExtractRequest,
	type ShortExtractVisibility,
	type ShortExtractionStatus,
	type ShortExtractionView,
	type ShortFraming,
	type StudioExportSpec,
	type StudioRenderJob,
	type VideoExtractedFrom,
	type VideoObject,
	type VideoSourceAttribution,
} from '@al-ummah/shared-types';
import type { AppContext } from '../../base';
import { recordTeamActivity, teamAuditOriginJson } from '../channelTeam';
import { isSuperAdmin, resolveCreator } from '../creatorTiers';
import { logger } from '../logger';
import type { MediaVideo } from '../media/r2-delivery';
import R2Repository from '../r2Repo';
import { StudioProjectError, studioExportStatus } from './projects';
import { publicationStatus, publishRenderedDraft, type DraftPublishSteps } from './publish';
import { logShortsJob } from '../shorts/jobLog';
import { flagShortExtractFailed, resolveShortExtract } from '../shorts/needsAction';

export const MAX_CONCURRENT_SHORT_EXTRACTIONS = 3;
export const SHORTS_EXTRACT_ENTITLEMENT = 'studio.shortsExtract.perMonth';
const LIST_LIMIT = 50;
const PRIVATE_JSON = { httpMetadata: { contentType: 'application/json', cacheControl: 'private, no-store' } };

export class ShortExtractError extends Error {
	constructor(
		readonly status: 400 | 402 | 403 | 404 | 409 | 422 | 429 | 503,
		readonly code: string,
		readonly extra?: Record<string, unknown>,
	) {
		super(code);
	}
}

export interface ShortExtractionRow {
	id: string;
	channel_id: string;
	source_video_id: string;
	target_video_id: string | null;
	created_by: string;
	owner_id: string;
	start_ms: number;
	end_ms: number;
	framing: string;
	output_width: number | null;
	output_height: number | null;
	options: string;
	suggestion_id: string | null;
	status: ShortExtractionStatus;
	progress: number;
	error: string | null;
	run_id: string | null;
	attempts: number;
	counted_month: string | null;
	origin: string | null;
	created_at: string;
	updated_at: string;
	finished_at: string | null;
}

interface StoredShortOptions {
	title: string;
	description?: string;
	visibility: ShortExtractVisibility;
	includeSourceLink: boolean;
	copyCaptions: boolean;
}

type SourceVideoWithMedia = VideoObject & MediaVideo & {
	review?: { status?: string } | null;
	csamTakedown?: unknown;
	suspensionHolds?: unknown;
};

function safeCtx(c: AppContext): { waitUntil(p: Promise<unknown>): void } | undefined {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
}

function rolesOf(c: AppContext): readonly string[] | undefined {
	return (c.get('auth') as { payload?: { roles?: string[] } } | undefined)?.payload?.roles;
}

/** Safely parses stored framing JSON, falling back to the default centred 9:16 crop. */
export function parseStoredFraming(raw: string): ShortFraming {
	try {
		const parsed = shortFramingSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : DEFAULT_SHORT_FRAMING;
	} catch {
		return DEFAULT_SHORT_FRAMING;
	}
}

/** Safely parses stored extraction options JSON. */
export function parseStoredOptions(raw: string): StoredShortOptions {
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null;
		const visibility =
			typeof parsed?.visibility === 'string' && (SHORT_EXTRACT_VISIBILITIES as readonly string[]).includes(parsed.visibility)
				? (parsed.visibility as ShortExtractVisibility)
				: 'draft';
		return {
			title: typeof parsed?.title === 'string' ? parsed.title : '',
			...(typeof parsed?.description === 'string' ? { description: parsed.description } : {}),
			visibility,
			includeSourceLink: typeof parsed?.includeSourceLink === 'boolean' ? parsed.includeSourceLink : true,
			copyCaptions: typeof parsed?.copyCaptions === 'boolean' ? parsed.copyCaptions : true,
		};
	} catch {
		return { title: '', visibility: 'draft', includeSourceLink: true, copyCaptions: true };
	}
}

export function rowToShortExtractionView(row: ShortExtractionRow): ShortExtractionView {
	const framing = parseStoredFraming(row.framing);
	const options = parseStoredOptions(row.options);
	return {
		id: row.id,
		channelId: row.channel_id,
		sourceVideoId: row.source_video_id,
		targetVideoId: row.target_video_id ?? null,
		startSec: row.start_ms / 1000,
		endSec: row.end_ms / 1000,
		framing,
		title: options.title,
		visibility: options.visibility,
		includeSourceLink: options.includeSourceLink,
		suggestionId: row.suggestion_id ?? null,
		status: row.status,
		progress: Math.max(0, Math.min(100, Math.round(row.progress ?? 0))),
		error: row.error ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function validateSourceAndRange(
	video: SourceVideoWithMedia,
	startSec: number,
	endSec: number,
	framing: ShortFraming,
): { durationSec: number; fps: number; outputWidth: number; outputHeight: number } {
	if (isVideoRemoved(video)) throw new ShortExtractError(404, 'video_not_found');
	if (video.isLive) throw new ShortExtractError(422, 'source_blocked');
	if (video.uploadStatus !== 'ready') throw new ShortExtractError(422, 'source_not_ready');
	if (video.review && !isReviewCleared(video.review as never)) throw new ShortExtractError(422, 'source_blocked');
	if (video.csamTakedown || (Array.isArray(video.suspensionHolds) && video.suspensionHolds.length > 0)) {
		throw new ShortExtractError(422, 'source_blocked');
	}

	const facts = video.r2?.result?.source;
	const durationSec = facts?.durationSeconds || video.duration;
	if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
		throw new ShortExtractError(422, 'source_not_ready');
	}

	const rangeErr = shortRangeError(startSec, endSec, durationSec);
	if (rangeErr) throw new ShortExtractError(422, rangeErr);

	const srcWidth = facts?.width || video.width || 0;
	const srcHeight = facts?.height || video.height || 0;
	if (framing.mode === 'original' && srcWidth > 0 && srcHeight > 0 && srcWidth > srcHeight) {
		throw new ShortExtractError(422, 'framing_not_allowed');
	}

	const fps = 30;
	const outputWidth = SHORT_FRAME.width;
	const outputHeight = framing.mode !== 'original' && framing.aspect === '1:1' ? 1080 : SHORT_FRAME.height;
	return { durationSec, fps, outputWidth, outputHeight };
}

function buildShortExportSpec(
	video: SourceVideoWithMedia,
	params: { startMs: number; endMs: number; fps: number; outputWidth: number; outputHeight: number; framing: ShortFraming; runId: string; supersedes?: Array<string | null> },
): StudioExportSpec {
	const durationMs = params.endMs - params.startMs;
	const activeChoice = video.studioMedia?.active;
	const reframe = studioReframeSchema.parse(params.framing);
	return studioExportSpecSchema.parse({
		width: params.outputWidth,
		height: params.outputHeight,
		fps: params.fps,
		durationMs,
		runId: params.runId,
		...(params.supersedes?.length ? { supersedes: params.supersedes } : {}),
		titles: [],
		sources: [{ videoId: video.id, ...(activeChoice ? { choice: activeChoice } : {}) }],
		clips: [{
			source: 0,
			inMs: params.startMs,
			outMs: params.endMs,
			timelineStartMs: 0,
			durationMs,
			speed: 1,
			volume: 1,
		}],
		decor: { template: 'bar', side: 'start', accent: '#ffffff', logo: false },
		reframe,
	});
}

async function checkConcurrencyAndQuota(
	c: AppContext,
	db: D1Database,
	channelId: string,
	ownerId: string,
	userId: string,
	now: Date,
): Promise<void> {
	return checkConcurrencyAndQuotaFor(db, channelId, ownerId, userId, rolesOf(c), now);
}

/** The channel's 3 running exports and the owner's monthly allowance (an admin's Retry passes the owner and no roles). */
async function checkConcurrencyAndQuotaFor(
	db: D1Database,
	channelId: string,
	ownerId: string,
	userId: string,
	roles: readonly string[] | undefined,
	now: Date,
): Promise<void> {
	const activeRow = await db
		.prepare(`SELECT COUNT(*) AS n FROM short_extractions WHERE channel_id = ? AND status IN ('queued', 'rendering', 'processing', 'publishing')`)
		.bind(channelId)
		.first<{ n: number }>();
	const activeCount = Number(activeRow?.n ?? 0);
	if (activeCount >= MAX_CONCURRENT_SHORT_EXTRACTIONS) {
		throw new ShortExtractError(429, 'too_many_running', { limit: MAX_CONCURRENT_SHORT_EXTRACTIONS, active: activeCount });
	}

	const resolved = await resolveCreator(db, { userId, roles, channelOwnerId: ownerId });
	const unlimited = resolved.via === 'super_admin' || !!resolved.tier?.unlimited || isSuperAdmin(roles);
	if (unlimited) return;

	const limit = resolved.tier?.shortsExtractPerMonth ?? 0;
	const month = shortsMonthKey(now);
	const usedRow = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM short_extractions
			 WHERE owner_id = ? AND (counted_month = ? OR status IN ('queued', 'rendering', 'processing', 'publishing'))`,
		)
		.bind(ownerId, month)
		.first<{ n: number }>();
	const used = Number(usedRow?.n ?? 0);
	if (used >= limit) {
		throw new ShortExtractError(402, 'upgrade_required', { entitlement: SHORTS_EXTRACT_ENTITLEMENT, limit, used });
	}
}

export async function createShortExtraction(
	c: AppContext,
	bucket: R2Bucket,
	video: VideoObject,
	ownerId: string,
	userId: string,
	req: ShortExtractRequest,
	now = new Date(),
): Promise<ShortExtractionView> {
	const db = c.env.SEARCH_DB;
	const queue = c.env.TRANSCODE_QUEUE as Pick<Queue<StudioRenderJob>, 'send'> | undefined;
	if (!db || !c.env.MEDIA_ORIGINALS) throw new ShortExtractError(503, 'storage_unavailable');
	if (!queue) throw new ShortExtractError(503, 'queue_unavailable');
	if (!video.channelId) throw new ShortExtractError(404, 'video_not_found');

	const source = video as SourceVideoWithMedia;
	const { fps, outputWidth, outputHeight } = validateSourceAndRange(source, req.startSec, req.endSec, req.framing);

	await checkConcurrencyAndQuota(c, db, video.channelId, ownerId, userId, now);

	const extractId = crypto.randomUUID();
	const runId = crypto.randomUUID();
	const startMs = Math.round(req.startSec * 1000);
	const endMs = Math.round(req.endSec * 1000);
	const nowIso = now.toISOString();
	const options: StoredShortOptions = {
		title: req.title,
		...(req.description !== undefined ? { description: req.description } : {}),
		visibility: req.visibility,
		includeSourceLink: req.includeSourceLink,
		copyCaptions: req.copyCaptions,
	};
	const origin = teamAuditOriginJson();

	const spec = buildShortExportSpec(source, { startMs, endMs, fps, outputWidth, outputHeight, framing: req.framing, runId });
	const put = await bucket.put(studioExportSpecKey(video.id, extractId), JSON.stringify(spec), {
		...PRIVATE_JSON,
		onlyIf: { etagDoesNotMatch: '*' },
	});
	if (!put) throw new ShortExtractError(503, 'storage_unavailable');

	const row: ShortExtractionRow = {
		id: extractId,
		channel_id: video.channelId,
		source_video_id: video.id,
		target_video_id: null,
		created_by: userId,
		owner_id: ownerId,
		start_ms: startMs,
		end_ms: endMs,
		framing: JSON.stringify(req.framing),
		output_width: outputWidth,
		output_height: outputHeight,
		options: JSON.stringify(options),
		suggestion_id: req.suggestionId ?? null,
		status: 'queued',
		progress: 0,
		error: null,
		run_id: runId,
		attempts: 1,
		counted_month: null,
		origin,
		created_at: nowIso,
		updated_at: nowIso,
		finished_at: null,
	};

	await db
		.prepare(
			`INSERT INTO short_extractions (
				id, channel_id, source_video_id, target_video_id, created_by, owner_id,
				start_ms, end_ms, framing, output_width, output_height, options,
				suggestion_id, status, progress, error, run_id, attempts, counted_month,
				origin, created_at, updated_at, finished_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			row.id, row.channel_id, row.source_video_id, row.target_video_id, row.created_by, row.owner_id,
			row.start_ms, row.end_ms, row.framing, row.output_width, row.output_height, row.options,
			row.suggestion_id, row.status, row.progress, row.error, row.run_id, row.attempts, row.counted_month,
			row.origin, row.created_at, row.updated_at, row.finished_at,
		)
		.run();
	await logShortsJob(db, { kind: 'extract', jobId: extractId, round: 1, event: 'created', detail: req.suggestionId ? 'from_suggestion' : null, at: now });

	try {
		await queue.send({ kind: 'studio_export', videoId: video.id, exportId: extractId, runId });
	} catch (error) {
		await bucket.put(studioExportFailureKey(video.id, extractId, runId), '{}', PRIVATE_JSON).catch(() => undefined);
		await db
			.prepare(`UPDATE short_extractions SET status = 'failed', error = 'queue_unavailable', updated_at = ?, finished_at = ? WHERE id = ?`)
			.bind(nowIso, nowIso, extractId)
			.run()
			.catch(() => undefined);
		await noteExtractTransition(c.env, safeCtx(c), row, { ...row, status: 'failed', error: 'queue_unavailable' }, null, now);
		logger.error('[Studio shorts] Failed to enqueue studio_export job', { videoId: video.id, extractId, error: error instanceof Error ? error.message : String(error) });
		throw new ShortExtractError(503, 'queue_unavailable');
	}
	await logShortsJob(db, { kind: 'extract', jobId: extractId, round: 1, event: 'queued', at: now });

	await recordTeamActivity(c.env, safeCtx(c), [{ channelId: video.channelId, actorId: userId, action: 'short_extracted' }], now);
	return rowToShortExtractionView(row);
}

export async function listShortExtractions(
	db: D1Database | undefined,
	sourceVideoId: string,
	channelId: string,
): Promise<ShortExtractionView[]> {
	if (!db) throw new ShortExtractError(503, 'storage_unavailable');
	const { results } = await db
		.prepare(
			`SELECT * FROM short_extractions
			 WHERE source_video_id = ? AND channel_id = ?
			 ORDER BY created_at DESC, id DESC
			 LIMIT ?`,
		)
		.bind(sourceVideoId, channelId, LIST_LIMIT)
		.all<ShortExtractionRow>();
	return (results ?? []).map(rowToShortExtractionView);
}

async function readExtractionRow(
	db: D1Database,
	extractId: string,
	sourceVideoId: string,
	channelId: string,
): Promise<ShortExtractionRow> {
	const row = await db
		.prepare(`SELECT * FROM short_extractions WHERE id = ? AND source_video_id = ? AND channel_id = ?`)
		.bind(extractId, sourceVideoId, channelId)
		.first<ShortExtractionRow>();
	if (!row) throw new ShortExtractError(404, 'extraction_not_found');
	return row;
}

export async function getShortExtraction(
	c: AppContext,
	bucket: R2Bucket,
	video: VideoObject,
	extractId: string,
	publishSteps?: DraftPublishSteps,
	now = new Date(),
): Promise<ShortExtractionView> {
	const db = c.env.SEARCH_DB;
	if (!db || !video.channelId) throw new ShortExtractError(503, 'storage_unavailable');
	const before = await readExtractionRow(db, extractId, video.id, video.channelId);
	const after = await pollShortExtraction(c, db, bucket, video, before, publishSteps, now);
	await noteExtractTransition(c.env, safeCtx(c), before, after, null, now);
	return rowToShortExtractionView(after);
}

/**
 * A state change of an export, after the fact: a log line for the new state, the Errors page item
 * when it failed for a reason the platform owns, and that item resolved when it is ready. Never throws.
 */
export async function noteExtractTransition(
	env: unknown,
	ctx: { waitUntil(p: Promise<unknown>): void } | undefined,
	before: Pick<ShortExtractionRow, 'status' | 'attempts'>,
	after: ShortExtractionRow,
	actorId: string | null,
	now: Date,
): Promise<void> {
	if (before.status === after.status && before.attempts === after.attempts) return;
	try {
		const db = (env as { SEARCH_DB?: D1Database }).SEARCH_DB;
		const round = Math.max(1, Number(after.attempts) || 1);
		const event = after.status === 'queued' ? 'queued' : after.status;
		await logShortsJob(db, { kind: 'extract', jobId: after.id, round, event, detail: after.status === 'failed' ? after.error : after.status === 'processing' ? 'rendered' : null, actorId, at: now });
		if (after.status === 'failed') {
			flagShortExtractFailed(env, ctx, { id: after.id, sourceVideoId: after.source_video_id, channelId: after.channel_id, error: after.error ?? 'failed', attempts: round });
		} else if (after.status === 'ready') {
			resolveShortExtract(env, ctx, after.id);
		}
	} catch (error) {
		logger.debug('[Studio shorts] Transition not noted', { extractId: after.id, error: error instanceof Error ? error.message : String(error) });
	}
}

async function pollShortExtraction(
	c: AppContext,
	db: D1Database,
	bucket: R2Bucket,
	video: VideoObject & { channelId?: string | null },
	initial: ShortExtractionRow,
	publishSteps: DraftPublishSteps | undefined,
	now: Date,
): Promise<ShortExtractionRow> {
	const extractId = initial.id;
	const channelId = video.channelId!;
	let row = initial;
	const nowIso = now.toISOString();

	if (row.status === 'queued' || row.status === 'rendering') {
		let renderStatus: 'queued' | 'ready' | 'failed';
		try {
			renderStatus = (await studioExportStatus(bucket, video.id, extractId)).status;
		} catch (error) {
			if (error instanceof StudioProjectError && error.status === 404) {
				renderStatus = 'failed';
			} else {
				throw error;
			}
		}

		if (renderStatus === 'failed') {
			await db
				.prepare(`UPDATE short_extractions SET status = 'failed', error = 'render_failed', updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'rendering')`)
				.bind(nowIso, nowIso, extractId)
				.run();
			row = await readExtractionRow(db, extractId, video.id, channelId);
		} else if (renderStatus === 'queued') {
			const heartbeat = await bucket.get(studioExportHeartbeatKey(video.id, extractId, row.run_id ?? undefined));
			if (heartbeat) {
				let progress = row.progress;
				try {
					const data = (await heartbeat.json()) as { progress?: unknown } | null;
					if (typeof data?.progress === 'number' && Number.isFinite(data.progress)) {
						progress = Math.max(0, Math.min(99, Math.round(data.progress)));
					}
				} catch {
					// Heartbeat without JSON progress still proves the render started.
				}
				if (row.status !== 'rendering' || progress !== row.progress) {
					await db
						.prepare(`UPDATE short_extractions SET status = 'rendering', progress = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'rendering')`)
						.bind(progress, nowIso, extractId)
						.run();
					row = await readExtractionRow(db, extractId, video.id, channelId);
				}
			}
		} else if (renderStatus === 'ready' && !row.target_video_id && c.get('channelId') === video.channelId) {
			const options = parseStoredOptions(row.options);
			let publishRes: Response;
			try {
				publishRes = await publishRenderedDraft(
					c,
					bucket,
					video,
					row.owner_id,
					row.created_by,
					extractId,
					{
						format: 'short',
						title: options.title,
						description: options.description,
						visibility: options.visibility,
						extractedFrom: {
							videoId: video.id,
							startSec: row.start_ms / 1000,
							endSec: row.end_ms / 1000,
							includeSourceLink: options.includeSourceLink,
						},
						copyCaptions: options.copyCaptions,
					},
					publishSteps,
				);
			} catch (error) {
				if (error instanceof StudioProjectError && error.status >= 400 && error.status < 500) {
					await db
						.prepare(`UPDATE short_extractions SET status = 'failed', error = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'rendering')`)
						.bind(error.code, nowIso, nowIso, extractId)
						.run();
					row = await readExtractionRow(db, extractId, video.id, channelId);
					return row;
				}
				logger.warn('[Studio shorts] Handoff to publishRenderedDraft failed; will retry on next poll', {
					videoId: video.id, extractId, error: error instanceof Error ? error.message : String(error),
				});
				return row;
			}

			if (publishRes.ok) {
				const body = (await publishRes.json().catch(() => null)) as { data?: { videoId?: string; status?: 'processing' | 'ready' | 'failed' } } | null;
				const targetVideoId = body?.data?.videoId ?? extractId;
				const pubStatus = body?.data?.status ?? 'processing';
				const nextStatus: ShortExtractionStatus = pubStatus === 'ready' ? 'ready' : pubStatus === 'failed' ? 'failed' : 'processing';
				const month = nextStatus === 'failed' ? null : shortsMonthKey(now);
				const errCode = nextStatus === 'failed' ? 'processing_failed' : null;
				const finishedAt = nextStatus === 'ready' || nextStatus === 'failed' ? nowIso : null;
				await db
					.prepare(
						`UPDATE short_extractions
						 SET status = ?, target_video_id = ?, progress = 100, error = ?,
						     counted_month = CASE WHEN ? IS NOT NULL THEN COALESCE(counted_month, ?) ELSE NULL END,
						     updated_at = ?, finished_at = COALESCE(?, finished_at)
						 WHERE id = ? AND status NOT IN ('cancelled')`,
					)
					.bind(nextStatus, targetVideoId, errCode, month, month, nowIso, finishedAt, extractId)
					.run();
				row = await readExtractionRow(db, extractId, video.id, channelId);
				// If a concurrent DELETE cancelled the extraction while handoff ran, soft-delete the orphaned Short draft
				if (row.status === 'cancelled') {
					await new R2Repository<VideoObject>(c.env.videos)
						.updateObject(targetVideoId, (draft) => {
							if (draft.isDeleted) return false;
							draft.isDeleted = true;
							return true;
						})
						.catch((err) => logger.warn('[Studio shorts] Failed to clean up cancelled Short draft', { targetVideoId, extractId, err }));
				}
			} else if (publishRes.status === 402) {
				await db
					.prepare(`UPDATE short_extractions SET status = 'failed', error = 'draft_limit_reached', updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'rendering')`)
					.bind(nowIso, nowIso, extractId)
					.run();
				row = await readExtractionRow(db, extractId, video.id, channelId);
			} else if (publishRes.status >= 400 && publishRes.status < 500 && publishRes.status !== 429) {
				const errBody = (await publishRes.json().catch(() => null)) as { code?: string; error?: string } | null;
				const code = typeof errBody?.code === 'string' && errBody.code ? errBody.code : 'publish_failed';
				await db
					.prepare(`UPDATE short_extractions SET status = 'failed', error = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'rendering')`)
					.bind(code, nowIso, nowIso, extractId)
					.run();
				row = await readExtractionRow(db, extractId, video.id, channelId);
			}
		}
	} else if (row.status === 'processing' && row.target_video_id) {
		const state = await publicationStatus(c, video, row.target_video_id, 'draft');
		if (state?.status === 'ready') {
			const month = shortsMonthKey(now);
			await db
				.prepare(
					`UPDATE short_extractions
					 SET status = 'ready', progress = 100, counted_month = COALESCE(counted_month, ?), updated_at = ?, finished_at = ?
					 WHERE id = ? AND status = 'processing'`,
				)
				.bind(month, nowIso, nowIso, extractId)
				.run();
			row = await readExtractionRow(db, extractId, video.id, channelId);
		} else if (state?.status === 'failed') {
			await db
				.prepare(
					`UPDATE short_extractions
					 SET status = 'failed', error = 'processing_failed', counted_month = NULL, updated_at = ?, finished_at = ?
					 WHERE id = ? AND status = 'processing'`,
				)
				.bind(nowIso, nowIso, extractId)
				.run();
			row = await readExtractionRow(db, extractId, video.id, channelId);
		}
	}

	return row;
}

export async function retryShortExtraction(
	c: AppContext,
	bucket: R2Bucket,
	video: VideoObject,
	ownerId: string,
	userId: string,
	extractId: string,
	now = new Date(),
): Promise<ShortExtractionView> {
	const db = c.env.SEARCH_DB;
	const queue = c.env.TRANSCODE_QUEUE as Pick<Queue<StudioRenderJob>, 'send'> | undefined;
	if (!db || !video.channelId) throw new ShortExtractError(503, 'storage_unavailable');
	if (!queue) throw new ShortExtractError(503, 'queue_unavailable');

	const row = await readExtractionRow(db, extractId, video.id, video.channelId);
	if (row.status !== 'failed') throw new ShortExtractError(409, 'extraction_not_retryable');

	const framing = parseStoredFraming(row.framing);
	validateSourceAndRange(video as SourceVideoWithMedia, row.start_ms / 1000, row.end_ms / 1000, framing);
	await checkConcurrencyAndQuota(c, db, video.channelId, ownerId, userId, now);

	const refreshed = await requeueFailedExtraction({ env: c.env, ctx: safeCtx(c), db, bucket, queue, video, row, actorId: null, now });
	await recordTeamActivity(c.env, safeCtx(c), [{ channelId: video.channelId, actorId: userId, action: 'short_extracted' }], now);
	return rowToShortExtractionView(refreshed);
}

/**
 * Runs a failed export again as its next attempt (a new run id, the spec kept), for the creator's
 * Retry and the admin's. The conditional UPDATE (`status = 'failed'`) makes a second click a 409, so
 * one Retry queues one render. The caller checked the range, the running exports and the allowance.
 */
async function requeueFailedExtraction(deps: {
	env: unknown;
	ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
	db: D1Database;
	bucket: R2Bucket;
	queue: Pick<Queue<StudioRenderJob>, 'send'>;
	video: VideoObject;
	row: ShortExtractionRow;
	actorId: string | null;
	now: Date;
}): Promise<ShortExtractionRow> {
	const { env, ctx, db, bucket, queue, video, row, actorId, now } = deps;
	const extractId = row.id;
	const framing = parseStoredFraming(row.framing);
	const source = video as SourceVideoWithMedia;
	const { fps, outputWidth, outputHeight } = validateSourceAndRange(source, row.start_ms / 1000, row.end_ms / 1000, framing);
	const runId = crypto.randomUUID();
	const nowIso = now.toISOString();
	const specKey = studioExportSpecKey(video.id, extractId);
	const existingSpecObj = await bucket.get(specKey);
	let spec: StudioExportSpec;
	if (existingSpecObj) {
		const prior = studioExportSpecSchema.safeParse(await existingSpecObj.json().catch(() => null));
		spec = prior.success
			? { ...prior.data, runId, supersedes: [...(prior.data.supersedes ?? []), prior.data.runId ?? null] }
			: buildShortExportSpec(source, { startMs: row.start_ms, endMs: row.end_ms, fps, outputWidth, outputHeight, framing, runId, supersedes: row.run_id ? [row.run_id] : undefined });
	} else {
		spec = buildShortExportSpec(source, { startMs: row.start_ms, endMs: row.end_ms, fps, outputWidth, outputHeight, framing, runId, supersedes: row.run_id ? [row.run_id] : undefined });
	}
	await bucket.put(specKey, JSON.stringify(spec), PRIVATE_JSON);

	const origin = teamAuditOriginJson();
	const updated = await db
		.prepare(
			`UPDATE short_extractions
			 SET status = 'queued', progress = 0, error = NULL, run_id = ?, attempts = attempts + 1,
			     origin = ?, updated_at = ?, finished_at = NULL
			 WHERE id = ? AND status = 'failed'`,
		)
		.bind(runId, origin, nowIso, extractId)
		.run();
	if ((updated.meta?.changes ?? 0) === 0) throw new ShortExtractError(409, 'extraction_not_retryable');
	const queued = await db.prepare('SELECT * FROM short_extractions WHERE id = ?').bind(extractId).first<ShortExtractionRow>();
	const round = Math.max(1, Number(queued?.attempts ?? row.attempts + 1));
	await logShortsJob(db, { kind: 'extract', jobId: extractId, round, event: 'retried', detail: actorId ? 'admin' : 'creator', actorId, at: now });

	try {
		await queue.send({ kind: 'studio_export', videoId: video.id, exportId: extractId, runId });
	} catch (error) {
		await bucket.put(studioExportFailureKey(video.id, extractId, runId), '{}', PRIVATE_JSON).catch(() => undefined);
		await db
			.prepare(`UPDATE short_extractions SET status = 'failed', error = 'queue_unavailable', updated_at = ?, finished_at = ? WHERE id = ?`)
			.bind(nowIso, nowIso, extractId)
			.run()
			.catch(() => undefined);
		if (queued) await noteExtractTransition(env, ctx, queued, { ...queued, status: 'failed', error: 'queue_unavailable' }, actorId, now);
		logger.error('[Studio shorts] Failed to enqueue retry studio_export job', { videoId: video.id, extractId, error: error instanceof Error ? error.message : String(error) });
		throw new ShortExtractError(503, 'queue_unavailable');
	}
	await logShortsJob(db, { kind: 'extract', jobId: extractId, round, event: 'queued', at: now });
	return (await db.prepare('SELECT * FROM short_extractions WHERE id = ?').bind(extractId).first<ShortExtractionRow>())!;
}

export async function cancelShortExtraction(
	c: AppContext,
	bucket: R2Bucket | undefined,
	video: VideoObject,
	userId: string,
	extractId: string,
	now = new Date(),
): Promise<ShortExtractionView> {
	const db = c.env.SEARCH_DB;
	if (!db || !video.channelId) throw new ShortExtractError(503, 'storage_unavailable');

	const row = await readExtractionRow(db, extractId, video.id, video.channelId);
	const nowIso = now.toISOString();

	if (row.status === 'queued' || row.status === 'rendering' || row.status === 'processing') {
		const res = await db
			.prepare(
				`UPDATE short_extractions
				 SET status = 'cancelled', counted_month = NULL, updated_at = ?, finished_at = ?
				 WHERE id = ? AND status IN ('queued', 'rendering', 'processing')`,
			)
			.bind(nowIso, nowIso, extractId)
			.run();
		if ((res.meta?.changes ?? 0) === 0) throw new ShortExtractError(409, 'extraction_not_cancellable');
		if (bucket && row.run_id) {
			await bucket.put(studioExportFailureKey(video.id, extractId, row.run_id), JSON.stringify({ cancelled: true }), PRIVATE_JSON).catch(() => undefined);
		}
		await recordTeamActivity(c.env, safeCtx(c), [{ channelId: video.channelId, actorId: userId, action: 'short_extract_cancelled' }], now);
		const cancelled = await readExtractionRow(db, extractId, video.id, video.channelId);
		await noteExtractTransition(c.env, safeCtx(c), row, cancelled, null, now);
		const orphanId = cancelled.target_video_id ?? extractId;
		if (c.env.videos) {
			await new R2Repository<VideoObject>(c.env.videos)
				.updateObject(orphanId, (draft) => {
					const copiedFrom = (draft as VideoObject & { studioCopiedFrom?: string }).studioCopiedFrom;
					if (draft.isDeleted || draft.channelId !== video.channelId || copiedFrom !== video.id) return false;
					draft.isDeleted = true;
					return true;
				})
				.catch((err) => logger.warn('[Studio shorts] Failed to clean up cancelled Short draft', { orphanId, extractId, err }));
		}
		return rowToShortExtractionView(cancelled);
	}

	if (row.status === 'failed') {
		const res = await db
			.prepare(`DELETE FROM short_extractions WHERE id = ? AND status = 'failed'`)
			.bind(extractId)
			.run();
		if ((res.meta?.changes ?? 0) === 0) throw new ShortExtractError(409, 'extraction_not_cancellable');
		await recordTeamActivity(c.env, safeCtx(c), [{ channelId: video.channelId, actorId: userId, action: 'short_extract_cancelled' }], now);
		return { ...rowToShortExtractionView(row), status: 'cancelled', updatedAt: nowIso };
	}

	throw new ShortExtractError(409, 'extraction_not_cancellable');
}

/**
 * Resolves public "From: full video" viewer attribution for a Short (SE10).
 * Exposed ONLY when `includeSourceLink !== false` and the source video still exists, is not
 * deleted/hidden/draft/private/held, and is public or unlisted (`isVideoOpenToAnyone`).
 */
export async function resolveSourceVideoAttribution(
	videos: R2Bucket | undefined,
	extractedFrom: VideoExtractedFrom | null | undefined,
): Promise<VideoSourceAttribution | undefined> {
	if (!videos || !extractedFrom || extractedFrom.includeSourceLink === false || !extractedFrom.videoId) {
		return undefined;
	}
	try {
		const source = await new R2Repository<VideoObject>(videos).getObject(extractedFrom.videoId);
		if (!source || !isVideoOpenToAnyone(source)) return undefined;
		return {
			id: source.id,
			title: source.title,
			startSec: extractedFrom.startSec,
			endSec: extractedFrom.endSec,
		};
	} catch (error) {
		logger.warn('[VideoFetch] Could not resolve sourceVideo attribution', {
			sourceVideoId: extractedFrom.videoId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

// --- Admin actions (videos admin › Shorts jobs, the Errors page's Retry) ------------------------

export interface ShortExtractAdminEnv {
	SEARCH_DB?: D1Database;
	MEDIA_PRIVATE?: R2Bucket;
	TRANSCODE_QUEUE?: unknown;
	videos?: R2Bucket;
}

const ACTIVE_EXTRACT = ['queued', 'rendering', 'processing'] as const;
const isActiveExtract = (status: string) => (ACTIVE_EXTRACT as readonly string[]).includes(status);

async function readAdminExtractionRow(db: D1Database, extractId: string): Promise<ShortExtractionRow> {
	const row = await db.prepare('SELECT * FROM short_extractions WHERE id = ?').bind(extractId).first<ShortExtractionRow>();
	if (!row) throw new ShortExtractError(404, 'extraction_not_found');
	return row;
}

/**
 * Where the render of a queued or rendering export stands, from the media worker's markers (read only):
 * ready (the file is there: Studio hands it off on its next look), failed, rendering (a heartbeat),
 * queued, or missing (no spec). null for an export past the render.
 */
export async function extractionRenderState(bucket: R2Bucket | undefined, row: ShortExtractionRow): Promise<'queued' | 'rendering' | 'ready' | 'failed' | 'missing' | null> {
	if (!bucket || (row.status !== 'queued' && row.status !== 'rendering')) return null;
	try {
		const { status } = await studioExportStatus(bucket, row.source_video_id, row.id);
		if (status !== 'queued') return status;
		return (await bucket.head(studioExportHeartbeatKey(row.source_video_id, row.id, row.run_id ?? undefined))) ? 'rendering' : 'queued';
	} catch (error) {
		if (error instanceof StudioProjectError && error.status === 404) return 'missing';
		throw error;
	}
}

/**
 * The admin's look at one export: a render the media worker gave up on (or whose spec is gone) is
 * marked failed now, as Studio would on its next look, so the page and the Errors page tell the truth
 * even when nobody has Studio open. Returns the row and its render state.
 */
export async function reconcileShortExtraction(env: ShortExtractAdminEnv, extractId: string, now = new Date()): Promise<{ row: ShortExtractionRow; render: Awaited<ReturnType<typeof extractionRenderState>> }> {
	const db = env.SEARCH_DB;
	if (!db) throw new ShortExtractError(503, 'storage_unavailable');
	let row = await readAdminExtractionRow(db, extractId);
	const render = await extractionRenderState(env.MEDIA_PRIVATE, row);
	if (render === 'failed' || render === 'missing') {
		const nowIso = now.toISOString();
		const result = await db
			.prepare(`UPDATE short_extractions SET status = 'failed', error = 'render_failed', updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'rendering')`)
			.bind(nowIso, nowIso, extractId)
			.run();
		if (Number(result.meta?.changes ?? 0)) {
			const after = await readAdminExtractionRow(db, extractId);
			await noteExtractTransition(env, undefined, row, after, null, now);
			row = after;
		}
	}
	return { row, render };
}

/**
 * An admin's Retry of a failed export (Shorts jobs page and the Errors page): what the creator's
 * Retry does, for the channel owner (their 3 running exports and monthly allowance apply; failed
 * exports never counted). Idempotent: an export that is working again is returned as it is.
 *   404 extraction_not_found | video_gone; 409 extraction_not_retryable (ready or cancelled);
 *   429 too_many_running; 402 upgrade_required; 422 the range no longer fits the source.
 */
export async function adminRetryShortExtraction(env: ShortExtractAdminEnv, extractId: string, actorId: string | null, now = new Date()): Promise<{ state: 'retried' | 'already_running'; row: ShortExtractionRow }> {
	const db = env.SEARCH_DB;
	const bucket = env.MEDIA_PRIVATE;
	const queue = env.TRANSCODE_QUEUE as Pick<Queue<StudioRenderJob>, 'send'> | undefined;
	if (!db || !bucket || !env.videos) throw new ShortExtractError(503, 'storage_unavailable');
	if (!queue) throw new ShortExtractError(503, 'queue_unavailable');
	const row = await readAdminExtractionRow(db, extractId);
	if (isActiveExtract(row.status)) return { state: 'already_running', row };
	if (row.status !== 'failed') throw new ShortExtractError(409, 'extraction_not_retryable');
	const video = await new R2Repository<VideoObject>(env.videos).getObject(row.source_video_id);
	if (!video || video.isDeleted || video.channelId !== row.channel_id) throw new ShortExtractError(404, 'video_gone');
	validateSourceAndRange(video as SourceVideoWithMedia, row.start_ms / 1000, row.end_ms / 1000, parseStoredFraming(row.framing));
	await checkConcurrencyAndQuotaFor(db, row.channel_id, row.owner_id, row.owner_id, undefined, now);
	try {
		const refreshed = await requeueFailedExtraction({ env, ctx: undefined, db, bucket, queue, video, row, actorId, now });
		logger.info('[Studio shorts] Admin retry queued', { extractId, attempts: refreshed.attempts });
		return { state: 'retried', row: refreshed };
	} catch (error) {
		// A second click raced the first: the export is queued again already
		if (error instanceof ShortExtractError && error.code === 'extraction_not_retryable') return { state: 'already_running', row: await readAdminExtractionRow(db, extractId) };
		throw error;
	}
}

/**
 * An admin's Cancel of a working export: cancelled, its render told to stop, a draft Short it made
 * removed (the creator's Cancel does the same). The row stays as the record. 409 when it is not working.
 */
export async function adminCancelShortExtraction(env: ShortExtractAdminEnv, extractId: string, actorId: string | null, now = new Date()): Promise<ShortExtractionRow> {
	const db = env.SEARCH_DB;
	if (!db) throw new ShortExtractError(503, 'storage_unavailable');
	const row = await readAdminExtractionRow(db, extractId);
	if (!isActiveExtract(row.status)) throw new ShortExtractError(409, 'extraction_not_cancellable');
	const nowIso = now.toISOString();
	const res = await db
		.prepare(`UPDATE short_extractions SET status = 'cancelled', counted_month = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'rendering', 'processing')`)
		.bind(nowIso, nowIso, extractId)
		.run();
	if ((res.meta?.changes ?? 0) === 0) throw new ShortExtractError(409, 'extraction_not_cancellable');
	if (env.MEDIA_PRIVATE && row.run_id) {
		await env.MEDIA_PRIVATE.put(studioExportFailureKey(row.source_video_id, extractId, row.run_id), JSON.stringify({ cancelled: true }), PRIVATE_JSON).catch(() => undefined);
	}
	const cancelled = await readAdminExtractionRow(db, extractId);
	await noteExtractTransition(env, undefined, row, cancelled, actorId, now);
	const orphanId = cancelled.target_video_id ?? extractId;
	if (env.videos) {
		await new R2Repository<VideoObject>(env.videos)
			.updateObject(orphanId, (draft) => {
				const copiedFrom = (draft as VideoObject & { studioCopiedFrom?: string }).studioCopiedFrom;
				if (draft.isDeleted || draft.channelId !== row.channel_id || copiedFrom !== row.source_video_id) return false;
				draft.isDeleted = true;
				return true;
			})
			.catch((err) => logger.warn('[Studio shorts] Failed to clean up cancelled Short draft', { orphanId, extractId, err }));
	}
	logger.info('[Studio shorts] Admin cancelled an export', { extractId });
	return cancelled;
}
