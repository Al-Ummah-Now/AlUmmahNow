/**
 * Playback failures per video, with who saw them (owner 2026-12-20: "we need to know which is which";
 * "always record the request and response").
 *
 *   player ─ GET|POST /api/videos/:id/playback (exclude, reason, status, capture) ─► recordPlaybackFailure
 *     └─ one message (kind "playback-failure") on the processing-check queue (retry ×5, then the DLQ)
 *          └─ handlePlaybackFailureMessage: one row in playback_failures (30 days, ≤ 20 a video),
 *             then the video's split. A real viewer's failure raises (or updates) one needs-action item
 *             per video on the admin Errors page, "Real viewers: N failures (403 ×N) · Bots: M", with the
 *             latest request and response; bot and unknown failures are kept and shown, never raised.
 *
 * Who: playbackClientOf (shared-types): signed in → viewer; Cloudflare verified bot or a crawler /
 * headless / script user agent (the error reporter's classifier) → bot; a browser or our app → viewer.
 * The web reports through a Server Action, so it forwards the browser's user agent in
 * X-AUN-Viewer-UA; the API never sees the viewer's address and stores none.
 */
import {
	playbackClientOf,
	reportNeedsAction,
	scrubPlaybackCapture,
	splitPlaybackFailures,
	type ErrorReporterEnv,
	type ExecutionContextLike,
	type PlaybackClientClass,
	type PlaybackFailureCapture,
	type PlaybackFailureRecord,
	type PlaybackFailureSplit,
} from '@al-ummah/shared-types';
import { z } from 'zod';
import { logger } from '../logger';

export const PLAYBACK_FAILURE_KIND = 'playback-failure';
/** Rows kept per video, and for how long */
export const PLAYBACK_FAILURES_PER_VIDEO = 20;
export const PLAYBACK_FAILURES_RETENTION_MS = 30 * 24 * 3600_000;
/** The web forwards the browser's user agent here (its Server Action is the API's caller) */
/** Cloudflare's verified-bot category of the browser request, forwarded by the web */
export const VIEWER_BOT_HEADER = 'X-AUN-Viewer-Bot';
export const VIEWER_UA_HEADER = 'X-AUN-Viewer-UA';
export const playbackFailureKey = (videoId: string) => `media-playback-failed:${videoId}`;

const MessageBody = z.object({
	kind: z.literal(PLAYBACK_FAILURE_KIND),
	id: z.string().min(8).max(64),
	videoId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
	provider: z.string().regex(/^[a-z0-9]{1,16}$/),
	reason: z.string().regex(/^[a-z0-9_]{1,32}$/),
	status: z.number().int().min(100).max(599).nullable(),
	client: z.enum(['viewer', 'bot', 'unknown']),
	surface: z.string().max(20),
	app: z.string().max(40).optional(),
	appVersion: z.string().max(40).optional(),
	receivedAt: z.number().int(),
	capture: z.unknown().optional(),
});
export type PlaybackFailureMessage = z.infer<typeof MessageBody>;

export function isPlaybackFailureMessage(body: unknown): body is PlaybackFailureMessage {
	return (body as { kind?: unknown } | null)?.kind === PLAYBACK_FAILURE_KIND;
}

export type PlaybackFailureEnv = ErrorReporterEnv & {
	SEARCH_DB?: D1Database;
	PROCESSING_CHECK_QUEUE?: Queue<unknown>;
};

/** Who sent a playback report, from its request (the web's forwarded user agent first). Pure. */
export function playbackReporter(headers: { get(name: string): string | null }, signedIn: boolean, cf?: { botManagement?: { verifiedBot?: boolean }; verifiedBotCategory?: string } | null) {
	const forwarded = headers.get(VIEWER_UA_HEADER);
	return playbackClientOf({
		userAgent: forwarded || headers.get('user-agent'),
		clientHeader: headers.get('X-AUN-Client'),
		signedIn,
		// Cloudflare's own verdict on the caller: the web forwards the browser's (X-AUN-Viewer-Bot);
		// a client that reached us directly has its own
		verifiedBot: forwarded
			? Boolean(headers.get(VIEWER_BOT_HEADER))
			: cf?.botManagement?.verifiedBot === true || (typeof cf?.verifiedBotCategory === 'string' && cf.verifiedBotCategory.length > 0),
	});
}

/**
 * Queue one failure report (never throws; the player's answer never waits on it). The capture is
 * scrubbed here, so nothing unsafe reaches the queue either.
 */
export async function recordPlaybackFailure(
	env: PlaybackFailureEnv,
	input: { videoId: string; provider: string; reason: string; status?: number | null; capture?: unknown; reporter: ReturnType<typeof playbackClientOf>; now?: number },
): Promise<boolean> {
	if (!env.PROCESSING_CHECK_QUEUE) return false;
	const now = input.now ?? Date.now();
	const capture = input.capture ? scrubPlaybackCapture({ ...(input.capture as object), provider: input.provider, reason: input.reason }, now) : null;
	const status = capture?.response.status ?? (Number.isInteger(input.status) && input.status! >= 100 && input.status! <= 599 ? input.status! : null);
	const body: PlaybackFailureMessage = {
		kind: PLAYBACK_FAILURE_KIND,
		id: crypto.randomUUID(),
		videoId: input.videoId,
		provider: input.provider,
		reason: input.reason,
		status,
		client: input.reporter.client,
		surface: input.reporter.surface,
		...(input.reporter.app ? { app: input.reporter.app } : {}),
		...(input.reporter.appVersion ? { appVersion: input.reporter.appVersion } : {}),
		receivedAt: now,
		...(capture ? { capture } : {}),
	};
	try {
		await env.PROCESSING_CHECK_QUEUE.send(body);
		return true;
	} catch (error) {
		logger.warn('[Media] Could not queue a playback failure', { videoId: input.videoId, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

interface QueueMessageLike {
	body: unknown;
	attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

function statusText(byStatus: Record<string, number>): string {
	const parts = Object.entries(byStatus)
		.sort((a, b) => b[1] - a[1])
		.map(([status, n]) => `${status === 'none' ? 'no status' : status} ×${n}`);
	return parts.length ? ` (${parts.join(', ')})` : '';
}

/** "Real viewers: 2 failures (403 ×2) · Bots: 14" — the item's message. Pure. */
export function splitMessage(split: PlaybackFailureSplit): string {
	const v = split.viewer.total;
	return `Real viewers: ${v} ${v === 1 ? 'failure' : 'failures'}${statusText(split.viewer.byStatus)} · Bots: ${split.bot.total}${split.unknown.total ? ` · Unknown: ${split.unknown.total}` : ''} (last 30 days)`;
}

/** What the CDN answered, in words for the item: "Bunny answered 403 Forbidden". Pure. */
export function answerText(provider: string, status: number | null, statusTextValue?: string): string {
	const name = provider === 'bunny' ? 'Bunny' : provider === 'r2' ? 'R2' : provider;
	if (status === null) return `${name} gave no status the player could read (blocked by CORS, offline or aborted)`;
	return `${name} answered ${status}${statusTextValue ? ` ${statusTextValue}` : ''}`;
}

/** The queue consumer: store the row, prune, and flag the admin only for real viewers. */
export async function handlePlaybackFailureMessage(env: PlaybackFailureEnv, ctx: ExecutionContextLike | undefined, msg: QueueMessageLike, now = Date.now(), fetchImpl: typeof fetch = fetch): Promise<void> {
	const parsed = MessageBody.safeParse(msg.body);
	if (!parsed.success) {
		msg.ack();
		return;
	}
	const m = parsed.data;
	if (!env.SEARCH_DB) {
		msg.ack();
		return;
	}
	try {
		const capture = m.capture ? scrubPlaybackCapture(m.capture, m.receivedAt) : null;
		await env.SEARCH_DB.batch([
			// The 30-day counts, once per report: a redelivered message finds its row and adds nothing
			env.SEARCH_DB.prepare(
				`INSERT INTO playback_failure_daily (video_id, day, client, status, n, last_at) SELECT ?2, ?3, ?4, ?5, 1, ?6 WHERE NOT EXISTS (SELECT 1 FROM playback_failures WHERE id = ?1) ON CONFLICT (video_id, day, client, status) DO UPDATE SET n = n + 1, last_at = max(last_at, excluded.last_at)`,
			).bind(m.id, m.videoId, dayOf(m.receivedAt), m.client, m.status ?? 0, m.receivedAt),
			env.SEARCH_DB.prepare(
				`INSERT OR IGNORE INTO playback_failures (id, video_id, received_at, provider, reason, status, client, surface, app, app_version, capture) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
			).bind(m.id, m.videoId, m.receivedAt, m.provider, m.reason, m.status, m.client, m.surface, m.app ?? null, m.appVersion ?? null, capture ? JSON.stringify(capture) : null),
			// 20 a video: the oldest go first
			env.SEARCH_DB.prepare(
				`DELETE FROM playback_failures WHERE video_id = ?1 AND id NOT IN (SELECT id FROM playback_failures WHERE video_id = ?1 ORDER BY received_at DESC, id DESC LIMIT ?2)`,
			).bind(m.videoId, PLAYBACK_FAILURES_PER_VIDEO),
			// 30 days, every video
			env.SEARCH_DB.prepare(`DELETE FROM playback_failures WHERE received_at < ?1`).bind(now - PLAYBACK_FAILURES_RETENTION_MS),
			env.SEARCH_DB.prepare(`DELETE FROM playback_failure_daily WHERE day < ?1`).bind(firstDay(now)),
		]);
		if (m.client === 'viewer') {
			const split = await playbackFailureSplit(env, m.videoId, now);
			reportNeedsAction('api-videos', env, ctx, {
				key: playbackFailureKey(m.videoId),
				source: 'other',
				title: 'Viewers could not play this video',
				message: `${answerText(m.provider, m.status, capture?.response.statusText)} for its playlist. ${splitMessage(split)}`,
				itemType: 'video',
				itemId: m.videoId,
				itemUrl: `/media/playback-failures/${encodeURIComponent(m.videoId)}`,
				// ISO time: the ingest queue may deliver two updates out of order
				version: new Date(m.receivedAt).toISOString(),
				extra: {
					provider: m.provider,
					reason: m.reason,
					status: m.status,
					client: m.client,
					surface: m.surface,
					...(m.app ? { app: `${m.app}${m.appVersion ? `/${m.appVersion}` : ''}` } : {}),
					viewerFailures: split.viewer.total,
					botFailures: split.bot.total,
					...(capture ? { request: `${capture.request.method} ${capture.request.url}`, response: `${capture.response.status ?? 'no status'} ${capture.response.statusText ?? ''}`.trim() } : {}),
				},
			}, fetchImpl);
		}
		msg.ack();
	} catch (error) {
		logger.warn('[Media] Could not store a playback failure', { videoId: m.videoId, attempt: msg.attempts, error: error instanceof Error ? error.message : String(error) });
		// The queue retries (5 times), then the dead letter queue flags the admin Errors page
		msg.retry({ delaySeconds: Math.min(300, 10 * 2 ** Math.min(msg.attempts, 5)) });
	}
}

/** The UTC day of a time, "2026-12-20" */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The first day still counted: 30 days back, today included */
const firstDay = (now: number) => dayOf(now - PLAYBACK_FAILURES_RETENTION_MS + 24 * 3600_000);
const countRow = (r: { client: string; status: number; n: number }) => ({ client: r.client, status: r.status === 0 ? null : r.status, n: r.n });

/** A video's failures in the last 30 days by who saw them and by status (exact: the daily counts). */
export async function playbackFailureSplit(env: Pick<PlaybackFailureEnv, 'SEARCH_DB'>, videoId: string, now = Date.now()): Promise<PlaybackFailureSplit> {
	if (!env.SEARCH_DB) return splitPlaybackFailures([]);
	const rows = await env.SEARCH_DB.prepare(
		`SELECT client, status, SUM(n) AS n FROM playback_failure_daily WHERE video_id = ?1 AND day >= ?2 GROUP BY client, status`,
	)
		.bind(videoId, firstDay(now))
		.all<{ client: string; status: number; n: number }>();
	return splitPlaybackFailures((rows.results ?? []).map(countRow));
}

/** Which videos the admin list shows: any, those real viewers hit, or those only bots and unknown clients hit */
export const PLAYBACK_FAILURE_WHO = ['all', 'viewer', 'bot-only'] as const;
export type PlaybackFailureWho = (typeof PLAYBACK_FAILURE_WHO)[number];
export const PLAYBACK_FAILURE_VIDEOS_MAX = 100;

export interface PlaybackFailureVideo {
	videoId: string;
	title: string | null;
	split: PlaybackFailureSplit;
	lastAt: string;
}

/**
 * Videos with playback failures in the last 30 days (Media › Playback failures): real-viewer videos
 * first, then by the latest failure. Bot-only videos are listed here and nowhere else (they raise no
 * item). A page at a time (`limit`, `offset`); counts are { viewer-any, bot-only } over every video,
 * not just the page. `hide`: videos the reader may not see, left out of the page and the counts.
 */
export async function listPlaybackFailureVideos(
	env: Pick<PlaybackFailureEnv, 'SEARCH_DB'>,
	who: PlaybackFailureWho = 'all',
	now = Date.now(),
	limit = PLAYBACK_FAILURE_VIDEOS_MAX,
	offset = 0,
	hide: readonly string[] = [],
): Promise<{ items: PlaybackFailureVideo[]; counts: { videos: number; viewerAny: number; botOnly: number }; at: string }> {
	const at = new Date(now).toISOString();
	if (!env.SEARCH_DB) return { items: [], counts: { videos: 0, viewerAny: 0, botOnly: 0 }, at };
	const since = firstDay(now);
	// Videos the reader may not see (under a takedown) are left out before the page is cut and from the counts
	const hidden = JSON.stringify(hide);
	const having = who === 'viewer' ? 'HAVING viewer > 0' : who === 'bot-only' ? 'HAVING viewer = 0' : '';
	const [videos, counts] = await env.SEARCH_DB.batch([
		env.SEARCH_DB.prepare(
			`SELECT d.video_id AS video_id, SUM(CASE WHEN d.client = 'viewer' THEN d.n ELSE 0 END) AS viewer, MAX(d.last_at) AS last_at, (SELECT o.title FROM content_ownership o WHERE o.kind = 'video' AND o.id = d.video_id) AS title FROM playback_failure_daily d WHERE d.day >= ?1 AND d.video_id NOT IN (SELECT value FROM json_each(?4)) GROUP BY d.video_id ${having} ORDER BY (viewer > 0) DESC, last_at DESC, d.video_id LIMIT ?2 OFFSET ?3`,
		).bind(since, Math.max(1, Math.min(limit, PLAYBACK_FAILURE_VIDEOS_MAX)), Math.max(0, offset), hidden),
		env.SEARCH_DB.prepare(
			`SELECT COUNT(*) AS videos, COALESCE(SUM(viewer > 0), 0) AS viewer_any, COALESCE(SUM(viewer = 0), 0) AS bot_only FROM (SELECT video_id, SUM(CASE WHEN client = 'viewer' THEN n ELSE 0 END) AS viewer FROM playback_failure_daily WHERE day >= ?1 AND video_id NOT IN (SELECT value FROM json_each(?2)) GROUP BY video_id)`,
		).bind(since, hidden),
	]);
	const rows = (videos.results ?? []) as { video_id: string; viewer: number; last_at: number; title: string | null }[];
	const total = ((counts.results ?? [])[0] ?? {}) as { videos?: number; viewer_any?: number; bot_only?: number };
	const splits = new Map<string, { client: string; status: number; n: number }[]>();
	if (rows.length) {
		const ids = rows.map((r) => r.video_id);
		const detail = await env.SEARCH_DB.prepare(
			`SELECT video_id, client, status, SUM(n) AS n FROM playback_failure_daily WHERE day >= ?1 AND video_id IN (SELECT value FROM json_each(?2)) GROUP BY video_id, client, status`,
		)
			.bind(since, JSON.stringify(ids))
			.all<{ video_id: string; client: string; status: number; n: number }>();
		for (const r of detail.results ?? []) splits.set(r.video_id, [...(splits.get(r.video_id) ?? []), r]);
	}
	return {
		items: rows.map((r) => ({
			videoId: r.video_id,
			title: r.title ?? null,
			split: splitPlaybackFailures((splits.get(r.video_id) ?? []).map(countRow)),
			lastAt: new Date(r.last_at).toISOString(),
		})),
		counts: { videos: total.videos ?? 0, viewerAny: total.viewer_any ?? 0, botOnly: total.bot_only ?? 0 },
		at,
	};
}

/** A video's title, for the history page (null when the index has none) */
export async function playbackFailureTitle(env: Pick<PlaybackFailureEnv, 'SEARCH_DB'>, videoId: string): Promise<string | null> {
	if (!env.SEARCH_DB) return null;
	const row = await env.SEARCH_DB.prepare(`SELECT title FROM content_ownership WHERE kind = 'video' AND id = ?1`).bind(videoId).first<{ title: string | null }>();
	return row?.title ?? null;
}

/** The stored failures of a video, newest first (admin: the current attempt and its history). */
export async function listPlaybackFailures(env: Pick<PlaybackFailureEnv, 'SEARCH_DB'>, videoId: string, limit = PLAYBACK_FAILURES_PER_VIDEO, now = Date.now()): Promise<{ split: PlaybackFailureSplit; items: PlaybackFailureRecord[]; title: string | null }> {
	if (!env.SEARCH_DB) return { split: splitPlaybackFailures([]), items: [], title: null };
	const rows = await env.SEARCH_DB.prepare(
		`SELECT id, video_id, received_at, provider, reason, status, client, surface, app, app_version, capture FROM playback_failures WHERE video_id = ?1 ORDER BY received_at DESC, id DESC LIMIT ?2`,
	)
		.bind(videoId, Math.max(1, Math.min(limit, PLAYBACK_FAILURES_PER_VIDEO)))
		.all<{ id: string; video_id: string; received_at: number; provider: string; reason: string; status: number | null; client: string; surface: string; app: string | null; app_version: string | null; capture: string | null }>();
	const items = (rows.results ?? []).map((r): PlaybackFailureRecord => {
		let capture: PlaybackFailureCapture | null = null;
		try {
			capture = r.capture ? (JSON.parse(r.capture) as PlaybackFailureCapture) : null;
		} catch {
			capture = null;
		}
		const at = new Date(r.received_at).toISOString();
		return {
			id: r.id,
			videoId: r.video_id,
			client: (['viewer', 'bot'].includes(r.client) ? r.client : 'unknown') as PlaybackClientClass,
			surface: r.surface,
			...(r.app ? { app: r.app } : {}),
			...(r.app_version ? { appVersion: r.app_version } : {}),
			receivedAt: at,
			at: capture?.at ?? at,
			provider: r.provider,
			reason: r.reason,
			request: capture?.request ?? { method: 'GET', url: '[not captured: the player sent the status only]' },
			response: capture?.response ?? { status: r.status, headers: {}, ...(r.status === null ? { opaque: true } : {}) },
		};
	});
	return { split: await playbackFailureSplit(env, videoId, now), items, title: await playbackFailureTitle(env, videoId) };
}
