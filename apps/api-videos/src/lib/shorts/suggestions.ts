/**
 * Suggested Shorts (wiki AUN-SHORTS-SUGGEST): runs and suggestions in SEARCH_DB (migration 0153).
 *
 * A request (Studio's "Suggest Shorts"):
 *   eligible video (ready, not live, longer than a Short) → an active run of the video? join it →
 *   a finished run for the same revision and transcript? return it, free (unless `force`) →
 *   the channel owner's monthly hours (402 when used) → a transcript (source draft → published
 *   track → review transcript)? none: wait on a running caption job, else `needs_captions` →
 *   the audio profile of the revision cached in MEDIA_PRIVATE? queue the analysis
 *   (MessageType.ShortsSuggest) : ask the media worker for it (`audio_profile` on TRANSCODE_QUEUE),
 *   whose report (POST /internal/shorts/jobs/:jobId/audio-profile) then queues the analysis.
 *
 * The processor writes the suggestions and finishes the run (processor shorts/suggest.ts).
 * Hours are held from the moment the analysis is queued and given back when it fails.
 */
import {
	MessageType,
	SHORT_MAX_SECONDS,
	SHORT_SUGGEST_PROMPT_VERSION,
	captionDraftKey,
	captionVersionKey,
	publishedSubtitleTracks,
	readCurrentCaptions,
	findSubtitleTrack,
	isMediaRev,
	isShortSuggestionRunActive,
	preferredSubtitleTrack,
	subtitleTrackKey,
	shortSuggestMinutes,
	shortsAudioPrefix,
	shortsAudioProfileKey,
	featureGate,
	shortSuggestSettingsOf,
	shortsMonthKey,
	tierAllowsShortsSuggest,
	tierAllowsShortsSuggestAuto,
	videoVisibility,
	type AudioProfileJobMessage,
	type AudioProfileReport,
	type CaptionDraft,
	type CreatorTier,
	type ShortSuggestionAudioSignal,
	type ShortSuggestionListQuery,
	type ShortSuggestionRunError,
	type ShortSuggestionRunView,
	type ShortSuggestionTranscriptSource,
	type ShortSuggestionView,
	type ShortsSuggestPayload,
	type SubtitleMetadata,
	type SubtitleTrack,
	type SwitchesEnv,
	type VideoObject,
} from '@al-ummah/shared-types';
import { reviewTranscriptKey } from '../captions/claim';
import { channelOwnerTier } from '../creatorTiers';
import { logger } from '../logger';
import { logShortsJob } from './jobLog';
import { flagShortSuggestRunFailed } from './needsAction';

type Bucket = {
	get(key: string): Promise<{ json?(): Promise<unknown>; text(): Promise<string> } | null>;
	head?(key: string): Promise<unknown>;
};
type QueueLike = { send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown> };

export interface ShortSuggestionsEnv {
	SEARCH_DB?: unknown;
	MEDIA_PRIVATE?: unknown;
	subtitles?: unknown;
	/** The videos queue (processor) */
	queue?: unknown;
	/** The media worker's queue (audio_profile) */
	TRANSCODE_QUEUE?: unknown;
}

export class ShortSuggestionHttpError extends Error {
	constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) {
		super(code);
	}
}

const db = (env: ShortSuggestionsEnv): D1Database => {
	if (!env.SEARCH_DB) throw new ShortSuggestionHttpError(503, 'unavailable');
	return env.SEARCH_DB as D1Database;
};

// --- Rows and views ------------------------------------------------------------------------------

export interface RunRow {
	id: string;
	channel_id: string;
	owner_id: string;
	video_id: string;
	requested_by: string;
	source_rev: string | null;
	caption_hash: string | null;
	transcript_source: ShortSuggestionTranscriptSource | null;
	transcript_language: string | null;
	transcript_key: string | null;
	caption_job_id: string | null;
	trigger: 'manual' | 'auto';
	status: ShortSuggestionRunView['status'];
	audio_profile_key: string | null;
	duration_sec: number;
	model: string | null;
	neurons_used: number;
	counted_minutes: number;
	counted_month: string | null;
	error: string | null;
	created_at: string;
	updated_at: string;
	completed_at: string | null;
	/** search migration 0159; absent on an older database */
	round?: number;
	attempt?: number;
	prompt_version?: number | null;
	suggestions_made?: number | null;
	charge?: number;
}

export interface SuggestionRow {
	id: string;
	run_id: string;
	channel_id: string;
	video_id: string;
	start_sec: number;
	end_sec: number;
	duration_sec: number;
	title_en: string;
	title_ar: string;
	hook_quote: string;
	reason: string;
	score: number;
	audio_signals_json: string;
	status: ShortSuggestionView['status'];
	extracted_video_id: string | null;
	created_at: string;
	updated_at: string;
}

export const toRunView = (r: RunRow): ShortSuggestionRunView => ({
	id: r.id,
	videoId: r.video_id,
	channelId: r.channel_id,
	trigger: r.trigger,
	status: r.status,
	error: r.error,
	transcriptSource: r.transcript_source,
	transcriptLanguage: r.transcript_language,
	model: r.model,
	countedMinutes: Number(r.counted_minutes) || 0,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
	completedAt: r.completed_at,
});

function signals(json: string): ShortSuggestionAudioSignal[] {
	try {
		const value = JSON.parse(json);
		return Array.isArray(value) ? value : [];
	} catch {
		return [];
	}
}

export const toSuggestionView = (r: SuggestionRow): ShortSuggestionView => ({
	id: r.id,
	runId: r.run_id,
	videoId: r.video_id,
	channelId: r.channel_id,
	startSec: Number(r.start_sec),
	endSec: Number(r.end_sec),
	durationSec: Number(r.duration_sec),
	titleEn: r.title_en,
	titleAr: r.title_ar,
	hookQuote: r.hook_quote,
	reason: r.reason,
	score: Number(r.score),
	audioSignals: signals(r.audio_signals_json),
	status: r.status,
	extractedVideoId: r.extracted_video_id,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

export async function readRun(env: ShortSuggestionsEnv, runId: string): Promise<RunRow | null> {
	return db(env).prepare('SELECT * FROM short_suggestion_runs WHERE id = ?').bind(runId).first<RunRow>();
}

async function latestRun(env: ShortSuggestionsEnv, videoId: string): Promise<RunRow | null> {
	return db(env).prepare('SELECT * FROM short_suggestion_runs WHERE video_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').bind(videoId).first<RunRow>();
}

async function activeRun(env: ShortSuggestionsEnv, videoId: string): Promise<RunRow | null> {
	return db(env)
		.prepare("SELECT * FROM short_suggestion_runs WHERE video_id = ? AND status IN ('waiting_captions', 'waiting_audio', 'analyzing') LIMIT 1")
		.bind(videoId)
		.first<RunRow>();
}

async function runSuggestions(env: ShortSuggestionsEnv, runId: string, includeDismissed: boolean): Promise<ShortSuggestionView[]> {
	const rows = await db(env)
		.prepare(`SELECT * FROM short_suggestions WHERE run_id = ? ${includeDismissed ? '' : "AND status <> 'dismissed'"} ORDER BY score DESC, id LIMIT 50`)
		.bind(runId)
		.all<SuggestionRow>();
	return (rows.results ?? []).map(toSuggestionView);
}

// --- Inputs --------------------------------------------------------------------------------------

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface SuggestTranscript {
	source: ShortSuggestionTranscriptSource;
	language: string;
	key: string;
	/** Identity of the transcript's content (source, language, version): same hash, same answer */
	hash: string;
}

const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

async function readJson<T>(bucket: Bucket | undefined, key: string): Promise<T | null> {
	if (!bucket) return null;
	const object = await bucket.get(key);
	if (!object) return null;
	return (object.json ? await object.json() : JSON.parse(await object.text())) as T;
}

/**
 * The transcript a run reads (§5.1), all free: the current captions of the source language (what
 * viewers see with the creator's corrections since, else the newest version), unless what viewers see
 * is a file of the creator's own; else a published track that is not a machine
 * translation, else the review transcript while the review media still hold it. The video's
 * language first, then Arabic, then English, then any other.
 */
export async function resolveSuggestTranscript(env: ShortSuggestionsEnv, video: VideoObject): Promise<SuggestTranscript | null> {
	const subtitles = env.subtitles as Bucket | undefined;
	const tracks = (await readJson<SubtitleMetadata>(subtitles, `${video.id}/metadata.json`).catch(() => null))?.tracks ?? [];
	const preferred = [video.language, 'ar', 'en'].filter((l): l is string => typeof l === 'string' && LANGUAGE.test(l));
	const sourceTracks = publishedSubtitleTracks(tracks).filter((t) => t.status === 'ready' && !t.machineTranslation && LANGUAGE.test(t.language));
	const languages = [...new Set([...preferred, ...sourceTracks.map((t) => t.language)])];
	const published = async (track: SubtitleTrack | undefined): Promise<SuggestTranscript | null> => {
		if (!track) return null;
		const key = subtitleTrackKey(video.id, track);
		const exists = subtitles?.head ? await subtitles.head(key) : await subtitles?.get(key);
		return exists ? { source: 'published', language: track.language, key, hash: await sha256(`published|${track.language}|${track.versionId ? `${track.versionId}.${track.versionEdit}` : (track.version ?? '')}|${track.uploadedAt}|${track.fileSize}|v${SHORT_SUGGEST_PROMPT_VERSION}`) } : null;
	};
	for (const language of languages) {
		const current = subtitles ? await readCurrentCaptions(subtitles as never, video.id, language).catch(() => null) : null;
		const draft = current?.draft;
		if (draft && draft.kind === 'source' && draft.cues?.length) {
			const own = await published(findSubtitleTrack(sourceTracks, language, 'creator'));
			if (own) return own;
			return { source: 'draft', language, key: current!.key, hash: await sha256(`draft|${language}|${draft.version}|${draft.updatedAt}|v${SHORT_SUGGEST_PROMPT_VERSION}`) };
		}
	}
	for (const language of languages) {
		const found = await published(preferredSubtitleTrack(sourceTracks, language));
		if (found) return found;
	}
	const review = reviewTranscriptKey(video as never);
	const media = env.MEDIA_PRIVATE as Bucket | undefined;
	if (review && media && (media.head ? await media.head(review) : await media.get(review))) {
		return { source: 'review', language: preferred[0] ?? 'ar', key: review, hash: await sha256(`review|${review}|v${SHORT_SUGGEST_PROMPT_VERSION}`) };
	}
	return null;
}

const videoDurationSeconds = (video: VideoObject): number | null => {
	const d = video.duration ?? (video as { r2?: { result?: { source?: { durationSeconds?: number } } } }).r2?.result?.source?.durationSeconds;
	return typeof d === 'number' && d > 0 ? d : null;
};

/** The revision the audio profile is keyed on: the ready R2 rendition's, else none (subtitles only). */
const mediaRevOf = (video: VideoObject): string | null => {
	const r2 = (video as { r2?: { status?: string; rev?: string } }).r2;
	return r2?.status === 'ready' && typeof r2.rev === 'string' && isMediaRev(r2.rev) ? r2.rev : null;
};

// --- Allowance -----------------------------------------------------------------------------------

/**
 * Minutes of the owner's runs this month (held by active runs and charged by finished ones), per
 * allowance: presses count against `shortsSuggestHoursPerMonth`, automatic runs against
 * `shortsSuggestAutoHoursPerMonth` (§10), so one never eats the other.
 */
export async function usedMinutes(env: ShortSuggestionsEnv, ownerId: string, month: string, trigger: ShortSuggestionRunView['trigger'] = 'manual'): Promise<number> {
	const row = await db(env)
		.prepare('SELECT COALESCE(SUM(counted_minutes), 0) AS used FROM short_suggestion_runs WHERE owner_id = ? AND counted_month = ? AND trigger = ?')
		.bind(ownerId, month, trigger)
		.first<{ used: number }>();
	return Number(row?.used ?? 0);
}

/** The monthly minutes a tier allows for presses or automatic runs (null: unlimited). */
export function allowanceMinutes(tier: CreatorTier | null, trigger: ShortSuggestionRunView['trigger']): number | null {
	if (tier?.unlimited) return null;
	if (trigger === 'auto') return tierAllowsShortsSuggestAuto(tier) ? (tier?.shortsSuggestAutoHoursPerMonth ?? 0) * 60 : 0;
	return tierAllowsShortsSuggest(tier) ? (tier?.shortsSuggestHoursPerMonth ?? 0) * 60 : 0;
}

/** 402 when the analysis would pass the owner's monthly hours (a plain fact with the reset date, no upsell). */
export async function checkAllowance(env: ShortSuggestionsEnv, ownerId: string, tier: CreatorTier | null, minutes: number, now: Date, trigger: ShortSuggestionRunView['trigger'] = 'manual'): Promise<void> {
	const limitMinutes = allowanceMinutes(tier, trigger);
	if (limitMinutes === null) return;
	const used = await usedMinutes(env, ownerId, shortsMonthKey(now), trigger);
	if (used + minutes > limitMinutes) {
		const resetsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
		throw new ShortSuggestionHttpError(402, 'shorts_suggest_quota', { limitMinutes, usedMinutes: used, neededMinutes: minutes, resetsAt });
	}
}

// --- Queueing ------------------------------------------------------------------------------------

function payloadOf(run: RunRow, requestedAt: Date): ShortsSuggestPayload {
	return {
		runId: run.id,
		videoId: run.video_id,
		channelId: run.channel_id,
		trigger: run.trigger,
		transcript: { source: run.transcript_source!, language: run.transcript_language!, key: run.transcript_key! },
		profileKey: run.audio_profile_key,
		durationSec: Number(run.duration_sec),
		requestedAt: requestedAt.toISOString(),
	};
}

async function failRun(env: ShortSuggestionsEnv, runId: string, error: ShortSuggestionRunError, now: Date, actorId: string | null = null): Promise<boolean> {
	const at = now.toISOString();
	const result = await db(env)
		.prepare("UPDATE short_suggestion_runs SET status = 'failed', error = ?, counted_minutes = 0, completed_at = ?, updated_at = ? WHERE id = ? AND status IN ('waiting_captions', 'waiting_audio', 'analyzing')")
		.bind(error, at, at, runId)
		.run();
	if (!Number(result.meta?.changes ?? 0)) return false;
	const run = await readRun(env, runId);
	if (run) {
		await logShortsJob(env.SEARCH_DB as D1Database, { kind: 'suggest', jobId: runId, round: run.round, attempt: run.attempt || null, event: error === 'cancelled' ? 'cancelled' : 'failed', detail: error, actorId, at: now });
		// The Errors page gets the runs that gave up (an admin's Cancel and the creator's own causes stay off it)
		flagShortSuggestRunFailed(env, undefined, { id: run.id, videoId: run.video_id, channelId: run.channel_id, error, round: run.round, attempt: run.attempt });
	}
	return true;
}

const logRun = (env: ShortSuggestionsEnv, run: Pick<RunRow, 'id' | 'round'>, event: Parameters<typeof logShortsJob>[1]['event'], now: Date, detail: string | null = null, actorId: string | null = null) =>
	logShortsJob(env.SEARCH_DB as D1Database, { kind: 'suggest', jobId: run.id, round: run.round ?? 1, event, detail, actorId, at: now });

async function queueAnalysis(env: ShortSuggestionsEnv, run: RunRow, now: Date): Promise<void> {
	try {
		await (env.queue as QueueLike).send({ id: crypto.randomUUID(), type: MessageType.ShortsSuggest, payload: payloadOf(run, now), timestamp: now.getTime() });
	} catch (error) {
		await failRun(env, run.id, 'failed', now);
		logger.error('[ShortSuggestions] Could not queue the analysis', { runId: run.id, error: error instanceof Error ? error.message : String(error) });
		throw new ShortSuggestionHttpError(503, 'queue_unavailable');
	}
}

/**
 * A run with its transcript: analyse now when the revision's audio profile is cached (or there is no
 * R2 revision to profile), else ask the media worker for it first.
 */
async function startAnalysis(env: ShortSuggestionsEnv, runId: string, now: Date): Promise<RunRow> {
	const run = (await readRun(env, runId))!;
	const at = now.toISOString();
	const rev = run.source_rev;
	const media = env.MEDIA_PRIVATE as Bucket | undefined;
	if (rev && media && env.TRANSCODE_QUEUE) {
		const key = shortsAudioProfileKey(run.video_id, rev);
		const cached = media.head ? await media.head(key) : await media.get(key);
		if (!cached) {
			await db(env).prepare("UPDATE short_suggestion_runs SET status = 'waiting_audio', updated_at = ? WHERE id = ?").bind(at, runId).run();
			await logRun(env, run, 'waiting_audio', now);
			const job: AudioProfileJobMessage = { kind: 'audio_profile', jobId: runId, videoId: run.video_id, rev, out: shortsAudioPrefix(run.video_id, rev), queuedAt: at };
			try {
				await (env.TRANSCODE_QUEUE as QueueLike).send(job);
			} catch (error) {
				// The profile only sharpens boundaries: analyse on subtitles alone rather than fail
				logger.warn('[ShortSuggestions] Could not queue the audio profile; analysing on subtitles only', { runId, error: error instanceof Error ? error.message : String(error) });
				return analyseNow(env, runId, null, now);
			}
			return (await readRun(env, runId))!;
		}
		return analyseNow(env, runId, key, now);
	}
	return analyseNow(env, runId, null, now);
}

async function analyseNow(env: ShortSuggestionsEnv, runId: string, profileKey: string | null, now: Date): Promise<RunRow> {
	const at = now.toISOString();
	await db(env)
		.prepare("UPDATE short_suggestion_runs SET status = 'analyzing', audio_profile_key = ?, updated_at = ? WHERE id = ? AND status IN ('waiting_captions', 'waiting_audio')")
		.bind(profileKey, at, runId)
		.run();
	const run = (await readRun(env, runId))!;
	if (run.status === 'analyzing') {
		await queueAnalysis(env, run, now);
		await logRun(env, run, 'queued', now, profileKey ? 'audio_profile' : 'subtitles_only');
	}
	return (await readRun(env, runId))!;
}

// --- Requests ------------------------------------------------------------------------------------

export type SuggestOutcome =
	| { state: 'cached' | 'existing' | 'started'; run: ShortSuggestionRunView; suggestions: ShortSuggestionView[] }
	| { state: 'needs_captions'; run: null; suggestions: [] };

/** A running transcription of the video (any requester, never the kids check: it leaves no captions), which a run can wait on. */
async function activeCaptionJob(env: ShortSuggestionsEnv, videoId: string): Promise<string | null> {
	const row = await db(env)
		.prepare("SELECT id FROM caption_jobs WHERE video_id = ? AND kind = 'transcribe' AND kids_media IS NULL AND status NOT IN ('ready', 'failed', 'cancelled') ORDER BY created_at DESC LIMIT 1")
		.bind(videoId)
		.first<{ id: string }>();
	return row?.id ?? null;
}

const STUCK_RUN_MS = 2 * 60 * 60 * 1000;
const isUniqueViolation = (error: unknown) => /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(error instanceof Error ? error.message : String(error));

/** The "Suggest Shorts" press (see the file comment). The caller checked the switch and `video.edit`. */
export async function requestShortSuggestions(
	env: ShortSuggestionsEnv,
	input: { video: VideoObject; userId: string; ownerId: string; tier: CreatorTier | null; force: boolean; trigger?: 'manual' | 'auto' },
	now = new Date(),
): Promise<SuggestOutcome> {
	const { video } = input;
	if (!env.queue) throw new ShortSuggestionHttpError(503, 'queue_unavailable');
	const duration = videoDurationSeconds(video);
	if (video.uploadStatus !== 'ready' || video.isLive || !video.channelId || duration === null || duration <= SHORT_MAX_SECONDS) {
		throw new ShortSuggestionHttpError(422, 'not_eligible');
	}
	const active = await activeRun(env, video.id);
	if (active) {
		const updatedMs = Date.parse(active.updated_at);
		if (Number.isFinite(updatedMs) && now.getTime() - updatedMs > STUCK_RUN_MS) {
			// Recover a stranded run (lost media report or dead-lettered queue message) and refund its held minutes
			await failRun(env, active.id, 'failed', now);
		} else {
			return { state: 'existing', run: toRunView(active), suggestions: [] };
		}
	}

	const transcript = await resolveSuggestTranscript(env, video);
	const rev = mediaRevOf(video);
	if (transcript && !input.force) {
		// Same revision and same transcript: the stored answer, at no cost
		const cached = await db(env)
			.prepare("SELECT * FROM short_suggestion_runs WHERE video_id = ? AND source_rev IS ? AND caption_hash = ? AND status = 'ready' ORDER BY created_at DESC, rowid DESC LIMIT 1")
			.bind(video.id, rev, transcript.hash)
			.first<RunRow>();
		if (cached) return { state: 'cached', run: toRunView(cached), suggestions: await runSuggestions(env, cached.id, false) };
	}

	const minutes = shortSuggestMinutes(duration);
	await checkAllowance(env, input.ownerId, input.tier, minutes, now, input.trigger ?? 'manual');

	let captionJobId: string | null = null;
	if (!transcript) {
		captionJobId = await activeCaptionJob(env, video.id);
		if (!captionJobId) return { state: 'needs_captions', run: null, suggestions: [] };
	}

	const id = crypto.randomUUID();
	const at = now.toISOString();
	try {
		await db(env)
			.prepare(
				`INSERT INTO short_suggestion_runs (id, channel_id, owner_id, video_id, requested_by, source_rev, caption_hash, transcript_source, transcript_language, transcript_key, caption_job_id,
				   trigger, status, duration_sec, counted_minutes, counted_month, created_at, updated_at, prompt_version)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				id, video.channelId, input.ownerId, video.id, input.userId, rev, transcript?.hash ?? null, transcript?.source ?? null, transcript?.language ?? null, transcript?.key ?? null, captionJobId,
				input.trigger ?? 'manual', transcript ? 'waiting_audio' : 'waiting_captions', duration,
				// Hours are held once the analysis can start; a run waiting for subtitles holds none yet
				transcript ? minutes : 0, shortsMonthKey(now), at, at, SHORT_SUGGEST_PROMPT_VERSION,
			)
			.run();
	} catch (error) {
		// Another press won the race: join its run
		if (!isUniqueViolation(error)) throw error;
		const winner = await activeRun(env, video.id);
		if (winner) return { state: 'existing', run: toRunView(winner), suggestions: [] };
		throw error;
	}
	await logRun(env, { id, round: 1 }, 'created', now, input.trigger ?? 'manual');
	if (!transcript) await logRun(env, { id, round: 1 }, 'waiting_captions', now, captionJobId);
	const run = transcript ? await startAnalysis(env, id, now) : (await readRun(env, id))!;
	logger.info('[ShortSuggestions] Run started', { runId: id, videoId: video.id, status: run.status, transcript: transcript?.source ?? null, rev, minutes, force: input.force });
	return { state: 'started', run: toRunView(run), suggestions: [] };
}

// --- Phase 2: automatic suggestions --------------------------------------------------------------

/** Who requested an automatic run (`requested_by`). */
export const AUTO_SUGGEST_REQUESTER = 'system:shorts-suggest-auto';

export interface AutoSuggestEnv extends ShortSuggestionsEnv, SwitchesEnv {
	SEARCH_DB?: unknown;
	/** Channel records (R2) */
	channels?: unknown;
}

export type AutoSuggestOutcome =
	| { started: true; state: 'cached' | 'existing' | 'started' }
	| {
			started: false;
			reason: 'switch_off' | 'not_eligible' | 'not_public' | 'channel_unavailable' | 'auto_off' | 'tier' | 'allowance' | 'no_transcript' | 'needs_captions' | 'error';
	  };

/**
 * A video finished processing or got its subtitles (Phase 2, §3.2): suggest Shorts from it without
 * a press when the switch, the channel's setting and the owner's tier allow, within the automatic
 * monthly hours. Never starts a transcription (§5.2) and never throws: callers run it best-effort.
 * A video already analysed for the same revision and transcript costs nothing (the stored answer).
 */
export async function maybeAutoSuggestShorts(env: AutoSuggestEnv, video: VideoObject | null | undefined, now = new Date()): Promise<AutoSuggestOutcome> {
	try {
		if (!video || !env.SEARCH_DB || !env.queue) return { started: false, reason: 'not_eligible' };
		const duration = videoDurationSeconds(video);
		if (video.uploadStatus !== 'ready' || video.isLive || video.isDeleted || !video.channelId || duration === null || duration <= SHORT_MAX_SECONDS) {
			return { started: false, reason: 'not_eligible' };
		}
		if (!(await featureGate(env, 'shortsSuggestAuto')).on) return { started: false, reason: 'switch_off' };

		const object = env.channels ? await (env.channels as Bucket).get(video.channelId) : null;
		const channel = object ? ((object.json ? await object.json() : JSON.parse(await object.text())) as { userId?: string; isDeleted?: boolean; isSuspended?: boolean; shortSuggestSettings?: unknown }) : null;
		if (!channel?.userId || channel.isDeleted || channel.isSuspended) return { started: false, reason: 'channel_unavailable' };
		const settings = shortSuggestSettingsOf(channel);
		if (!settings.auto) return { started: false, reason: 'auto_off' };
		// Drafts never; unlisted and private only when the channel includes them
		if (video.isDraft || (videoVisibility(video) !== 'public' && !settings.includePrivate)) return { started: false, reason: 'not_public' };

		const tier = await channelOwnerTier(env.SEARCH_DB as D1Database, channel.userId);
		if (!tierAllowsShortsSuggestAuto(tier)) return { started: false, reason: 'tier' };
		const limit = allowanceMinutes(tier, 'auto');
		if (limit !== null && (await usedMinutes(env, channel.userId, shortsMonthKey(now), 'auto')) + shortSuggestMinutes(duration) > limit) {
			return { started: false, reason: 'allowance' };
		}
		// Only videos that already have subtitles: Phase 2 never transcribes
		if (!(await resolveSuggestTranscript(env, video))) return { started: false, reason: 'no_transcript' };

		const out = await requestShortSuggestions(env, { video, userId: AUTO_SUGGEST_REQUESTER, ownerId: channel.userId, tier, force: false, trigger: 'auto' }, now);
		if (out.state === 'needs_captions') return { started: false, reason: 'needs_captions' };
		if (out.state === 'started') logger.info('[ShortSuggestions] Automatic run started', { videoId: video.id, channelId: video.channelId });
		return { started: true, state: out.state };
	} catch (error) {
		if (error instanceof ShortSuggestionHttpError && error.code === 'shorts_suggest_quota') return { started: false, reason: 'allowance' };
		logger.warn('[ShortSuggestions] Automatic suggestions skipped', { videoId: video?.id, error: error instanceof Error ? error.message : String(error) });
		return { started: false, reason: 'error' };
	}
}

/** Load the video and run `maybeAutoSuggestShorts` (for callers holding only its id). Never throws. */
export async function maybeAutoSuggestShortsById(env: AutoSuggestEnv & { videos?: unknown }, videoId: string, now = new Date()): Promise<AutoSuggestOutcome> {
	try {
		const video = await readJson<VideoObject>(env.videos as Bucket | undefined, videoId);
		return await maybeAutoSuggestShorts(env, video ? { ...video, id: video.id ?? videoId } : null, now);
	} catch (error) {
		logger.warn('[ShortSuggestions] Automatic suggestions skipped', { videoId, error: error instanceof Error ? error.message : String(error) });
		return { started: false, reason: 'error' };
	}
}

/** The media worker's audio-profile report: the analysis goes ahead (on subtitles alone when the profile failed). */
export async function onAudioProfileReport(env: ShortSuggestionsEnv, runId: string, report: AudioProfileReport, now = new Date()): Promise<RunRow | null> {
	const run = await readRun(env, runId);
	if (!run) return null; // stale/unknown run: ack 200 so the media worker does not retry
	if (run.status !== 'waiting_audio') return run; // a repeated or stale report
	let profileKey: string | null = null;
	if (report.ok) {
		const okReport = report as Extract<AudioProfileReport, { ok: true }>;
		if (!run.source_rev || okReport.profileKey !== shortsAudioProfileKey(run.video_id, run.source_rev)) {
			throw new ShortSuggestionHttpError(409, 'profile_mismatch');
		}
		profileKey = okReport.profileKey;
		await logRun(env, run, 'audio_ready', now);
	} else {
		const failure = report as Extract<AudioProfileReport, { ok: false }>;
		logger.warn('[ShortSuggestions] Audio profile failed; analysing on subtitles only', { runId, error: failure.error, retryable: failure.retryable });
		await logRun(env, run, 'audio_failed', now, 'subtitles_only');
	}
	try {
		return await analyseNow(env, runId, profileKey, now);
	} catch (error) {
		// queueAnalysis already marked the run failed; return it with 200 so the media worker does not retry a dead run
		if (error instanceof ShortSuggestionHttpError && error.status === 503) {
			return (await readRun(env, runId)) ?? run;
		}
		throw error;
	}
}

/**
 * A caption job ended (captions/jobs.ts finishJob): the runs waiting on it go ahead with the new
 * draft, or fail with `captions_failed` (they held no hours).
 */
export async function resumeShortSuggestionRuns(env: ShortSuggestionsEnv, job: { id: string; videoId: string; language: string; versionId?: string; ok: boolean }, now = new Date()): Promise<number> {
	if (!env.SEARCH_DB) return 0;
	const rows = (await db(env).prepare("SELECT * FROM short_suggestion_runs WHERE caption_job_id = ? AND status = 'waiting_captions'").bind(job.id).all<RunRow>()).results ?? [];
	for (const run of rows) {
		if (!job.ok) {
			await failRun(env, run.id, 'captions_failed', now);
			continue;
		}
		const key = job.versionId ? captionVersionKey(job.videoId, job.language, job.versionId) : captionDraftKey(job.videoId, job.language);
		const draft = await readJson<CaptionDraft>(env.subtitles as Bucket | undefined, key).catch(() => null);
		if (!draft?.cues?.length) {
			await failRun(env, run.id, 'no_transcript', now);
			continue;
		}
		const at = now.toISOString();
		await db(env)
			// An admin's free Retry (charge 0) holds no hours
			.prepare("UPDATE short_suggestion_runs SET transcript_source = 'draft', transcript_language = ?, transcript_key = ?, caption_hash = ?, counted_minutes = ? * charge, counted_month = ?, updated_at = ? WHERE id = ? AND status = 'waiting_captions'")
			.bind(job.language, key, await sha256(`draft|${job.language}|${draft.version}|${draft.updatedAt}|v${SHORT_SUGGEST_PROMPT_VERSION}`), shortSuggestMinutes(Number(run.duration_sec)), shortsMonthKey(now), at, run.id)
			.run();
		try {
			await startAnalysis(env, run.id, now);
		} catch (error) {
			logger.error('[ShortSuggestions] Could not resume a run after its captions', { runId: run.id, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return rows.length;
}

// --- Admin actions (videos admin › Shorts jobs, the Errors page's Retry) ------------------------

export type AdminRunRetryOutcome = { state: 'retried' | 'already_running'; run: RunRow };

/**
 * An admin's Retry of a failed run: the same run id runs again as its next round, free of charge
 * (the owner's hours are not held or charged; `charge` 0), with the video's current transcript and
 * revision. Idempotent: a run that is already working again is returned as it is; the conditional
 * UPDATE and the one-active-run-per-video index keep two clicks from starting two analyses.
 *   404 run_not_found | video_gone (deleted, or now on another channel) | newer_run (a later run of the video replaced it);
 *   409 run_not_failed (ready) | run_active (another run of the video works) | needs_captions.
 */
export async function adminRetryShortSuggestionRun(
	env: ShortSuggestionsEnv,
	runId: string,
	loadVideo: (videoId: string) => Promise<VideoObject | null>,
	actorId: string | null,
	now = new Date(),
): Promise<AdminRunRetryOutcome> {
	if (!env.queue) throw new ShortSuggestionHttpError(503, 'queue_unavailable');
	const run = await readRun(env, runId);
	if (!run) throw new ShortSuggestionHttpError(404, 'run_not_found');
	if (isShortSuggestionRunActive(run.status)) return { state: 'already_running', run };
	if (run.status !== 'failed') throw new ShortSuggestionHttpError(409, 'run_not_failed');
	const video = await loadVideo(run.video_id);
	// A video now on another channel is not this run's any more: its suggestions would land on the old channel
	if (!video || video.isDeleted || video.channelId !== run.channel_id) throw new ShortSuggestionHttpError(404, 'video_gone');
	const newer = await db(env)
		.prepare('SELECT id FROM short_suggestion_runs WHERE video_id = ? AND id <> ? AND (created_at > ? OR (created_at = ? AND rowid > (SELECT rowid FROM short_suggestion_runs WHERE id = ?))) LIMIT 1')
		.bind(run.video_id, run.id, run.created_at, run.created_at, run.id)
		.first<{ id: string }>();
	if (newer) throw new ShortSuggestionHttpError(404, 'newer_run', { runId: newer.id });

	const transcript = await resolveSuggestTranscript(env, { ...video, id: video.id ?? run.video_id });
	const captionJobId = transcript ? null : await activeCaptionJob(env, run.video_id);
	if (!transcript && !captionJobId) throw new ShortSuggestionHttpError(409, 'needs_captions');
	const at = now.toISOString();
	let changed = 0;
	try {
		const result = await db(env)
			.prepare(
				`UPDATE short_suggestion_runs SET status = ?, error = NULL, round = round + 1, attempt = 0, charge = 0, counted_minutes = 0,
				   source_rev = ?, caption_hash = ?, transcript_source = ?, transcript_language = ?, transcript_key = ?, caption_job_id = ?,
				   audio_profile_key = NULL, prompt_version = ?, suggestions_made = NULL, completed_at = NULL, updated_at = ?
				 WHERE id = ? AND status = 'failed'`,
			)
			.bind(
				transcript ? 'waiting_audio' : 'waiting_captions', mediaRevOf(video), transcript?.hash ?? null, transcript?.source ?? null, transcript?.language ?? null,
				transcript?.key ?? null, captionJobId, SHORT_SUGGEST_PROMPT_VERSION, at, runId,
			)
			.run();
		changed = Number(result.meta?.changes ?? 0);
	} catch (error) {
		if (isUniqueViolation(error)) throw new ShortSuggestionHttpError(409, 'run_active');
		throw error;
	}
	const fresh = (await readRun(env, runId))!;
	if (!changed) return { state: isShortSuggestionRunActive(fresh.status) ? 'already_running' : 'retried', run: fresh };
	await logRun(env, fresh, 'retried', now, 'admin', actorId);
	if (!transcript) {
		await logRun(env, fresh, 'waiting_captions', now, captionJobId);
		logger.info('[ShortSuggestions] Admin retry waits for captions', { runId, captionJobId });
		return { state: 'retried', run: fresh };
	}
	const started = await startAnalysis(env, runId, now);
	logger.info('[ShortSuggestions] Admin retry started', { runId, round: fresh.round, status: started.status });
	return { state: 'retried', run: started };
}

/** An admin's Cancel of a working run: failed with `cancelled`, its held hours given back. 409 when it is not working. */
export async function adminCancelShortSuggestionRun(env: ShortSuggestionsEnv, runId: string, actorId: string | null, now = new Date()): Promise<RunRow> {
	const run = await readRun(env, runId);
	if (!run) throw new ShortSuggestionHttpError(404, 'run_not_found');
	if (!isShortSuggestionRunActive(run.status)) throw new ShortSuggestionHttpError(409, 'run_not_active');
	// The media worker's late audio report and the processor's queued message see a run that is no longer theirs and stop
	await failRun(env, runId, 'cancelled', now, actorId);
	return (await readRun(env, runId))!;
}

/** The video's latest run and its suggestions (dismissed ones only when asked). */
export async function getVideoSuggestions(env: ShortSuggestionsEnv, videoId: string, includeDismissed = false): Promise<{ run: ShortSuggestionRunView | null; suggestions: ShortSuggestionView[] }> {
	const run = await latestRun(env, videoId);
	if (!run) return { run: null, suggestions: [] };
	// While a new run works, the last finished one's suggestions stay visible
	const shown = isShortSuggestionRunActive(run.status) || run.status === 'failed'
		? await db(env).prepare("SELECT * FROM short_suggestion_runs WHERE video_id = ? AND status = 'ready' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(videoId).first<RunRow>()
		: run;
	return { run: toRunView(run), suggestions: shown ? await runSuggestions(env, shown.id, includeDismissed) : [] };
}

// --- The channel's list --------------------------------------------------------------------------

type Cursor = { k: number | string; id: string };
const encodeCursor = (c: Cursor) => btoa(JSON.stringify(c)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function decodeCursor(value: string | undefined): Cursor | null {
	if (!value) return null;
	try {
		const c = JSON.parse(atob(value.replace(/-/g, '+').replace(/_/g, '/'))) as Cursor;
		return (typeof c.k === 'number' || typeof c.k === 'string') && typeof c.id === 'string' ? c : null;
	} catch {
		return null;
	}
}

/**
 * Suggestions across all the channel's analysed videos (Phase 2 reads it). Always by channel and
 * status first (the index), then video and length filters; keyset pagination on (score, id) or
 * (created_at, id).
 */
export async function listChannelSuggestions(env: ShortSuggestionsEnv, channelId: string, q: ShortSuggestionListQuery): Promise<{ items: ShortSuggestionView[]; nextCursor: string | null }> {
	const where = ['channel_id = ?', 'status = ?'];
	const params: unknown[] = [channelId, q.status];
	if (q.videoId) {
		where.push('video_id = ?');
		params.push(q.videoId);
	}
	if (q.minSec !== undefined) {
		where.push('duration_sec >= ?');
		params.push(q.minSec);
	}
	if (q.maxSec !== undefined) {
		where.push('duration_sec <= ?');
		params.push(q.maxSec);
	}
	const byScore = q.sort === 'score';
	const cursor = decodeCursor(q.cursor);
	if (q.cursor && !cursor) throw new ShortSuggestionHttpError(400, 'invalid_cursor');
	if (cursor) {
		where.push(byScore ? '(score < ? OR (score = ? AND id > ?))' : '(created_at < ? OR (created_at = ? AND id > ?))');
		params.push(cursor.k, cursor.k, cursor.id);
	}
	const order = byScore ? 'score DESC, id ASC' : 'created_at DESC, id ASC';
	const rows = (await db(env).prepare(`SELECT * FROM short_suggestions WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`).bind(...params, q.limit + 1).all<SuggestionRow>()).results ?? [];
	const page = rows.slice(0, q.limit);
	const last = page[page.length - 1];
	return {
		items: page.map(toSuggestionView),
		nextCursor: rows.length > q.limit && last ? encodeCursor({ k: byScore ? Number(last.score) : last.created_at, id: last.id }) : null,
	};
}

// --- Actions -------------------------------------------------------------------------------------

export async function readSuggestion(env: ShortSuggestionsEnv, id: string): Promise<SuggestionRow | null> {
	return db(env).prepare('SELECT * FROM short_suggestions WHERE id = ?').bind(id).first<SuggestionRow>();
}

export async function readSuggestions(env: ShortSuggestionsEnv, ids: string[]): Promise<SuggestionRow[]> {
	if (!ids.length) return [];
	const rows = await db(env).prepare(`SELECT * FROM short_suggestions WHERE id IN (${ids.map(() => '?').join(', ')})`).bind(...ids).all<SuggestionRow>();
	return rows.results ?? [];
}

/** Dismiss suggestions that are still new (dismissed ones stay; extracted ones are kept as made). Returns how many changed. */
export async function dismissSuggestions(env: ShortSuggestionsEnv, ids: string[], channelId?: string, now = new Date()): Promise<number> {
	if (!ids.length) return 0;
	const at = now.toISOString();
	const channelClause = channelId ? ' AND channel_id = ?' : '';
	const params = channelId ? [at, ...ids, channelId] : [at, ...ids];
	const result = await db(env)
		.prepare(`UPDATE short_suggestions SET status = 'dismissed', updated_at = ? WHERE id IN (${ids.map(() => '?').join(', ')}) AND status = 'new'${channelClause}`)
		.bind(...params)
		.run();
	return Number(result.meta?.changes ?? 0);
}

/** A Short was made from the suggestion (AUN-SHORTS-EXTRACT). The caller checked the Short is the channel's. */
export async function markSuggestionExtracted(env: ShortSuggestionsEnv, id: string, shortVideoId: string, channelId?: string, now = new Date()): Promise<SuggestionRow> {
	const at = now.toISOString();
	const channelClause = channelId ? ' AND channel_id = ?' : '';
	const params = channelId ? [shortVideoId, at, id, shortVideoId, channelId] : [shortVideoId, at, id, shortVideoId];
	await db(env)
		.prepare(`UPDATE short_suggestions SET status = 'extracted', extracted_video_id = ?, updated_at = ? WHERE id = ? AND (status <> 'extracted' OR extracted_video_id = ?)${channelClause}`)
		.bind(...params)
		.run();
	const row = await readSuggestion(env, id);
	if (!row) throw new ShortSuggestionHttpError(404, 'suggestion_not_found');
	if (row.extracted_video_id !== shortVideoId) throw new ShortSuggestionHttpError(409, 'already_extracted');
	return row;
}
