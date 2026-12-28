/**
 * On-demand transcription jobs (AUN-CAPTIONS §5.1; shared-types caption-jobs.ts).
 *
 * api-videos owns the job row (SEARCH_DB `caption_jobs`, migration 0033) and its
 * minutes (minutes.ts, hold id = job id). It sends the work on: the video
 * review's audio chunks when the review media still hold them, otherwise an
 * audio-only extraction by the media transcoder. The processor transcribes and
 * reports progress and the end through the /internal/captions routes, so this
 * module is the only writer of the row and of the minutes.
 */
import {
	CAPTION_JOB_ERRORS,
	CAPTION_JOB_STALLED,
	CAPTION_JOB_STATUSES,
	captionJobErrorOf,
	CAPTION_SETTING_PATHS,
	captionSettingAt,
	captionSettingsPatchPaths,
	checkCaptionSetting,
	dailyAllowanceUsd,
	defaultCaptionSettings as sharedDefaultCaptionSettings,
	readCaptionSettingValue,
	withCaptionSetting,
	isOfferedTargetLanguage,
	CAPTION_LANGUAGE_CODES,
	autoTranslateLanguages,
	AUTO_CAPTIONS_REQUESTER,
	KIDS_CHECK_REQUESTER,
	editedMediaOf,
	kidsTranscriptKey,
	kidsCheckJobModel,
	captionJobModel,
	reopenKidsCheckForTranscript,
	type KidsTranscriptFile,
	captionJobFailedTitle,
	captionJobNeedsActionKey,
	captionJobOriginOf,
	type CaptionJobOrigin,
	type CaptionBudgetResumePayload,
	type CaptionBudgetResumeRun,
	type CaptionBudgetSpec,
	type CaptionSettingPath,
	type CaptionSettingSource,
	type CaptionSettings as SharedCaptionSettings,
	MessageType,
	withStorageRetry,
	type CaptionDraft,
	captionSourceWorkKey,
	captionVersionId,
	captionVersionKey,
	captionVersionVttKey,
	renderCaptionVtt,
	type CaptionTranslatePayload,
	type TranslationProvider,
	captionMinutesFor,
	captionWorkPrefix,
	isCaptionJobActive,
	reportNeedsAction,
	resolveNeedsAction,
	type CaptionAudioJobMessage,
	type CaptionAudioReport,
	type CaptionJob,
	type CaptionJobError,
	type CaptionJobPayload,
	type CaptionJobStatus,
	type CaptionMinutesUsage,
	captionPublishedSourceKey,
	type ErrorReporterEnv,
	type ExecutionContextLike,
	type VideoObject,
	resolveDeeplKey,
	type DeeplKeySource,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { captionSubject, endJobWithMinutes, readUsage, releaseMinutes, reserveMinutes } from './minutes';
import { overlaySwitch } from '../features/switches';
import { attachRun, collectRun, ensureVersions, hasCaptions, versionAuthor, type JobFacts } from './versionAdopt';
import { completeVersion, deleteVersionFiles, dropRunVersion, failVersion, insertVersion, publishedRow, versionRow, type CaptionVersionsEnv, type NewVersion, type VersionRow } from './versions';
import { maybeAutoSuggestShortsById, resumeShortSuggestionRuns } from '../shorts/suggestions';

export const CAPTION_PROVIDER = 'workers-ai';
export const CAPTION_MODEL = '@cf/openai/whisper-large-v3-turbo';
const SETTINGS_KEY = 'captions/settings.json';
/** Past the processor's whole retry window (backoff 1+2+4 min plus four ≤ 15-minute deliveries). */
export const POSTPROCESSING_STALE_MS = 90 * 60_000;

interface Bucket {
	get(key: string): Promise<{ text(): Promise<string> } | null>;
	put?(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
	head?(key: string): Promise<unknown>;
	list?(options: { prefix: string; cursor?: string }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
	delete?(keys: string | string[]): Promise<void>;
}
interface QueueLike {
	send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown>;
}

export interface CaptionJobsEnv {
	SEARCH_DB?: unknown;
	MEDIA_PRIVATE?: Bucket;
	subtitles?: Bucket;
	global_settings?: Bucket;
	queue?: QueueLike;
	TRANSCODE_QUEUE?: QueueLike;
	ENVIRONMENT?: string;
	INTERNAL_API_KEY?: unknown;
	ERRORS_INGEST_URL?: string;
	/**
	 * Fallback DeepL key (Secrets Store `AI_KEY_DEEPL`, O2). The key a super admin sets on Caption
	 * settings (SEARCH_DB service_credentials, sealed) wins; with neither, DeepL is never used.
	 */
	AI_KEY_DEEPL?: unknown;
}

/** Which DeepL key is usable: the admin's sealed key, else the bound secret, else none. Opened in memory, never kept. */
export async function deeplKeySource(env: CaptionJobsEnv): Promise<DeeplKeySource | null> {
	return (await resolveDeeplKey(env as never).catch(() => null))?.source ?? null;
}

/** True when DeepL can serve this settings' jobs: only looks the key up when an admin turned DeepL on. */
export async function deeplUsable(env: CaptionJobsEnv, settings: CaptionSettings): Promise<boolean> {
	return settings.translation.deepl ? (await deeplKeySource(env)) !== null : false;
}

export class CaptionJobHttpError extends Error {
	constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) {
		super(code);
	}
}

const db = (env: CaptionJobsEnv) => {
	if (!env.SEARCH_DB) throw new CaptionJobHttpError(503, 'unavailable');
	return env.SEARCH_DB as D1Database;
};

/** Caption settings (shared-types caption-settings.ts): code defaults, the old settings file, then the admin's rows in SEARCH_DB. */
export type CaptionSettings = SharedCaptionSettings;
export type CaptionSettingSources = Record<CaptionSettingPath, CaptionSettingSource>;

export function defaultCaptionSettings(env: Pick<CaptionJobsEnv, 'ENVIRONMENT'>): CaptionSettings {
	return sharedDefaultCaptionSettings(env);
}

/** Cleans stored or submitted settings over `base`: unknown or invalid values keep `base` (the old settings file's reader). */
export function cleanCaptionSettings(raw: unknown, base: CaptionSettings): CaptionSettings {
	let out = base;
	for (const [path, value] of captionSettingsPatchPaths(raw)) {
		const checked = readCaptionSettingValue(path, value);
		if (checked.ok) out = withCaptionSetting(out, path, checked.value);
	}
	return out;
}

/** The Features page switches that decide an `enabled` field once set (lib/features/switches.ts). */
const FEATURE_FIELDS: ReadonlyArray<{ path: CaptionSettingPath; key: Parameters<typeof overlaySwitch>[1] }> = [
	{ path: 'translation.enabled', key: 'captionsTranslate' },
	{ path: 'inline.enabled', key: 'inlineTranslate' },
	{ path: 'viewerTitles.enabled', key: 'viewerTranslatedTitles' },
	{ path: 'viewerDownload.enabled', key: 'viewerCaptionDownload' },
];

export async function readCaptionSettings(env: CaptionJobsEnv, opts: { raw?: boolean } = {}): Promise<CaptionSettings> {
	return (await readCaptionSettingsWithSources(env, opts)).settings;
}

/** The settings and where each value comes from (the admin page shows it beside every field). */
export async function readCaptionSettingsWithSources(env: CaptionJobsEnv, opts: { raw?: boolean } = {}): Promise<{ settings: CaptionSettings; sources: CaptionSettingSources }> {
	const stored = await readStoredCaptionSettings(env);
	if (opts.raw) return stored;
	let { settings } = stored;
	const sources = { ...stored.sources };
	const switched = await Promise.all(FEATURE_FIELDS.map((f) => overlaySwitch(env, f.key, captionSettingAt(settings, f.path) as boolean)));
	FEATURE_FIELDS.forEach((f, i) => {
		if (switched[i] !== captionSettingAt(settings, f.path)) sources[f.path] = { kind: 'feature', key: f.key };
		settings = withCaptionSetting(settings, f.path, switched[i]);
	});
	return { settings, sources };
}

interface SettingRow {
	path: string;
	value: string;
	updated_by: string | null;
	updated_at: string;
}

async function readStoredCaptionSettings(env: CaptionJobsEnv): Promise<{ settings: CaptionSettings; sources: CaptionSettingSources }> {
	let settings = defaultCaptionSettings(env);
	const sources = Object.fromEntries(CAPTION_SETTING_PATHS.map((p) => [p, { kind: 'default' } as CaptionSettingSource])) as CaptionSettingSources;
	// The old settings file: still read for a setting an admin has not saved since (no row yet)
	try {
		const legacy = (await env.global_settings?.get(SETTINGS_KEY)) as ({ text(): Promise<string>; uploaded?: Date } | null | undefined);
		if (legacy) {
			const at = legacy.uploaded instanceof Date ? legacy.uploaded.toISOString() : null;
			for (const [path, value] of captionSettingsPatchPaths(JSON.parse(await legacy.text()))) {
				const checked = readCaptionSettingValue(path, value);
				if (!checked.ok) continue;
				settings = withCaptionSetting(settings, path, checked.value);
				sources[path] = { kind: 'legacy', at };
			}
		}
	} catch (error) {
		logger.warn('[CaptionJobs] Old settings file unreadable; ignored', { error: error instanceof Error ? error.message : String(error) });
	}
	if (env.SEARCH_DB) {
		try {
			const rows = await (env.SEARCH_DB as D1Database).prepare('SELECT path, value, updated_by, updated_at FROM caption_settings').all<SettingRow>();
			for (const row of rows.results ?? []) {
				if (!(CAPTION_SETTING_PATHS as readonly string[]).includes(row.path)) continue;
				const path = row.path as CaptionSettingPath;
				let raw: unknown;
				try {
					raw = JSON.parse(row.value);
				} catch {
					continue;
				}
				const checked = readCaptionSettingValue(path, raw);
				if (!checked.ok) {
					logger.warn('[CaptionJobs] Stored setting invalid; default used', { path });
					continue;
				}
				settings = withCaptionSetting(settings, path, checked.value);
				sources[path] = { kind: 'admin', by: row.updated_by, at: row.updated_at };
			}
		} catch (error) {
			logger.warn('[CaptionJobs] Settings rows unreadable; defaults used', { error: error instanceof Error ? error.message : String(error) });
		}
	}
	return { settings, sources };
}

/**
 * Saves the admin's settings: every submitted value is checked (400 `invalid_setting` with the
 * field and why, nothing saved), and only values that change are written, one row each with who
 * and when, so an untouched field keeps showing its default. admin-api audits the change.
 */
export async function writeCaptionSettings(env: CaptionJobsEnv, patch: unknown, actorId: string | null, now = new Date()): Promise<CaptionSettings> {
	const entries = captionSettingsPatchPaths(patch);
	const checked: Array<[CaptionSettingPath, unknown]> = [];
	for (const [path, value] of entries) {
		const result = checkCaptionSetting(path, value);
		if (result.ok === false) throw new CaptionJobHttpError(400, 'invalid_setting', { field: path, reason: result.error });
		checked.push([path, result.value]);
	}
	const current = await readStoredCaptionSettings(env);
	const next = checked.reduce((s, [path, value]) => withCaptionSetting(s, path, value), current.settings);
	if (next.translation.fallbackModel === next.translation.model && checked.some(([p]) => p === 'translation.model' || p === 'translation.fallbackModel')) {
		throw new CaptionJobHttpError(400, 'invalid_setting', { field: 'translation.fallbackModel', reason: 'same_as_primary' });
	}
	const changed = checked.filter(([path, value]) => JSON.stringify(value) !== JSON.stringify(captionSettingAt(current.settings, path)) || current.sources[path].kind === 'legacy');
	if (!changed.length) return next;
	if (!env.SEARCH_DB) throw new CaptionJobHttpError(503, 'unavailable');
	const d1 = env.SEARCH_DB as D1Database;
	const at = now.toISOString();
	await d1.batch(
		changed.map(([path, value]) =>
			d1
				.prepare(
					`INSERT INTO caption_settings (path, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
					 ON CONFLICT (path) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
				)
				.bind(path, JSON.stringify(value), actorId, at),
		),
	);
	logger.info('[CaptionJobs] Settings saved', { paths: changed.map(([p]) => p), actorId });
	return next;
}

/**
 * Whether saved caption settings can let waiting jobs run sooner: a larger daily allowance, a larger
 * month with no daily limit, or a change of period (daily ↔ monthly only). Lower or unchanged: no.
 */
export function captionBudgetGrew(before: Pick<CaptionSettings, 'monthlyBudgetUsd' | 'budgetDailyShare'>, after: Pick<CaptionSettings, 'monthlyBudgetUsd' | 'budgetDailyShare'>): boolean {
	if ((before.budgetDailyShare === null) !== (after.budgetDailyShare === null)) return true;
	if (after.budgetDailyShare === null) return after.monthlyBudgetUsd > before.monthlyBudgetUsd;
	return dailyAllowanceUsd(after.monthlyBudgetUsd, after.budgetDailyShare) > dailyAllowanceUsd(before.monthlyBudgetUsd, before.budgetDailyShare);
}

export const CAPTION_RESUME_NEEDS_ACTION_KEY = 'caption-budget-resume';
const CAPTION_BUDGET_RESUME_PATH = '/internal/captions/budget/resume';

/** What a save did about the jobs waiting for the budget: the wake's id (its counts at captionBudgetResumeRun), how many waited */
export interface CaptionResumeStart {
	id: string | null;
	waiting: number;
	queued: boolean;
}

/**
 * Saves the caption settings (writeCaptionSettings); when they add budget and jobs wait for it, queues
 * the processor's wake (MessageType.CaptionBudgetResume, processor captions/budget-resume.ts): a person's
 * jobs first, a page at a time while the budget lasts. The wake is recorded in caption_budget_resumes,
 * where each round writes how many it started and how many still wait: the admin's save notice reads
 * that (captionBudgetResumeRun), never a guess. People are never told. A wake that cannot be queued
 * flags the admin with a Retry; the jobs still run after the reset.
 */
export async function saveCaptionSettingsAndResume(
	env: CaptionJobsEnv,
	patch: unknown,
	actorId: string | null,
	ctx: Ctx,
	now = new Date(),
): Promise<{ settings: CaptionSettings; resume: CaptionResumeStart | null }> {
	const before = await readCaptionSettings(env);
	const settings = await writeCaptionSettings(env, patch, actorId, now);
	if (!captionBudgetGrew(before, settings)) return { settings, resume: null };
	const d1 = db(env);
	const row = await d1.prepare("SELECT COUNT(*) AS n FROM caption_jobs WHERE status = 'waiting_budget'").first<{ n: number }>();
	const waiting = Number(row?.n ?? 0);
	if (!waiting) return { settings, resume: null };
	const id = crypto.randomUUID();
	const at = now.toISOString();
	try {
		if (!env.queue) throw new Error('queue not bound');
		await d1
			.prepare('INSERT INTO caption_budget_resumes (id, requested_by, requested_at, state, waiting, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
			.bind(id, actorId, at, 'queued', waiting, at)
			.run();
		const payload: CaptionBudgetResumePayload = { reason: 'settings', round: 0, requestedAt: at, runId: id };
		await env.queue.send({ id: crypto.randomUUID(), type: MessageType.CaptionBudgetResume, payload, timestamp: now.getTime() });
		logger.info('[CaptionJobs] Caption budget grew; waking the waiting jobs', { waiting, actorId, runId: id });
		return { settings, resume: { id, waiting, queued: true } };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		logger.error('[CaptionJobs] Could not queue the wake of waiting caption jobs', { waiting, error: reason });
		await d1
			.prepare("UPDATE caption_budget_resumes SET state = 'failed', updated_at = ? WHERE id = ?")
			.bind(at, id)
			.run()
			.catch(() => undefined);
		reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
			key: CAPTION_RESUME_NEEDS_ACTION_KEY,
			source: 'queue',
			title: 'Waiting caption jobs could not be woken',
			message: `The caption budget grew, but the ${waiting} jobs waiting for it could not be sent on (${reason.slice(0, 200)}). They still run after the budget's reset; Retry wakes them now.`,
			retry: { kind: 'service', service: 'processor', path: CAPTION_BUDGET_RESUME_PATH, body: {} },
			retryLabel: 'Retry',
		});
		return { settings, resume: { id: null, waiting, queued: false } };
	}
}

interface ResumeRow {
	id: string;
	state: CaptionBudgetResumeRun['state'];
	waiting: number;
	started: number;
	still_waiting: number | null;
	rounds: number;
	requested_at: string;
	updated_at: string;
}

/** One wake's counts so far (the save notice polls it until the first round ran); null when unknown. */
export async function captionBudgetResumeRun(env: CaptionJobsEnv, id: string): Promise<CaptionBudgetResumeRun | null> {
	const row = await db(env)
		.prepare('SELECT id, state, waiting, started, still_waiting, rounds, requested_at, updated_at FROM caption_budget_resumes WHERE id = ?')
		.bind(id)
		.first<ResumeRow>();
	if (!row) return null;
	return {
		id: row.id,
		state: row.state,
		waiting: Number(row.waiting),
		started: Number(row.started),
		stillWaiting: row.still_waiting === null ? null : Number(row.still_waiting),
		rounds: Number(row.rounds),
		requestedAt: row.requested_at,
		updatedAt: row.updated_at,
	};
}

/** The caption budget a job carries: today's allowance and the spec the processor enforces (it prefers the live rows). */
export function captionBudgetOf(settings: CaptionSettings): { dailyBudgetUsd: number; budget: CaptionBudgetSpec } {
	return { dailyBudgetUsd: dailyAllowanceUsd(settings.monthlyBudgetUsd, settings.budgetDailyShare), budget: { monthlyBudgetUsd: settings.monthlyBudgetUsd, dailyShare: settings.budgetDailyShare } };
}

/** The provider of a translate job: DeepL when an admin turned it on for the language and a key is set (admin or bound). */
export function translationProviderFor(settings: CaptionSettings, language: string, deeplKeyBound: boolean): TranslationProvider {
	const t = settings.translation;
	if (!t.deepl || !deeplKeyBound) return 'workers-ai';
	return !t.deeplLanguages.length || t.deeplLanguages.includes(language.split('-')[0]!.toLowerCase()) ? 'deepl' : 'workers-ai';
}

/** SQL: the job is still at work. */
const ACTIVE = "status NOT IN ('ready', 'failed', 'cancelled')";

export interface JobRow {
	id: string;
	idempotency_key: string;
	video_id: string;
	channel_id: string | null;
	subject_id: string;
	requested_by: string;
	kind: 'transcribe' | 'translate';
	language: string;
	source_language: string | null;
	source_version: number | null;
	/** translate: 'published' when the source is the published track (TA-20, search migration 0072); NULL = the draft */
	source_kind?: string | null;
	replace_draft: number;
	/** The language is a first guess: Whisper names it on the first chunk (search migration 0171) */
	detect_language?: number;
	provider: string;
	model: string;
	status: CaptionJobStatus;
	progress_done: number | null;
	progress_total: number | null;
	minutes_reserved: number;
	minutes_charged: number | null;
	lines_needing_review: number;
	waived: number;
	error: string | null;
	audio_manifest_key: string | null;
	attempts: number;
	/** USD the job's model calls cost so far (search migration 0146) */
	cost_usd?: number | null;
	/** Who started it (search migration 0175); NULL on older rows (captionJobOriginOf) */
	origin?: string | null;
	/** One of a person's bulk run (search migration 0177) */
	bulk_run?: number | null;
	/** The kids check's own job, and which of the video's media it listened to (search migration 0182); NULL: any other job */
	kids_media?: string | null;
	/** How often its audio came from other media than kids_media since it was last started */
	kids_wrong_media?: number;
	/** How often it was sent again because it had gone silent (search migration 0183; lost.ts) */
	lost_resends?: number;
	/** The caption version it writes, and the one a translation reads (search migration 0189); NULL on older rows and the kids check's */
	version_id?: string | null;
	source_version_id?: string | null;
	/** The press that started it: the same press again is this job */
	request_key?: string | null;
	created_at: string;
	updated_at: string;
	finished_at: string | null;
}

/** Studio has words for the known errors only. */
const knownError = (error: CaptionJobError | null): CaptionJobError | null => (error && !CAPTION_JOB_ERRORS.includes(error) ? 'failed' : error);

export const toJob = (r: JobRow): CaptionJob => ({
	id: r.id,
	videoId: r.video_id,
	channelId: r.channel_id,
	subjectId: r.subject_id,
	requestedBy: r.requested_by,
	kind: r.kind === 'translate' ? 'translate' : 'transcribe',
	language: r.language,
	sourceLanguage: r.source_language ?? null,
	sourceVersion: r.source_version === null || r.source_version === undefined ? null : Number(r.source_version),
	source: r.kind === 'translate' ? (r.source_kind === 'published' ? 'published' : 'draft') : null,
	replace: Number(r.replace_draft) === 1,
	...(r.version_id ? { versionId: r.version_id } : {}),
	...(r.source_version_id ? { sourceVersionId: r.source_version_id } : {}),
	...(Number(r.detect_language) === 1 ? { detectLanguage: true as const } : {}),
	provider: r.provider,
	model: captionJobModel(r.model),
	status: (CAPTION_JOB_STATUSES as readonly string[]).includes(r.status) ? r.status : 'failed',
	progress: r.progress_total ? { done: Number(r.progress_done ?? 0), total: Number(r.progress_total) } : null,
	minutesReserved: Number(r.minutes_reserved),
	minutesCharged: r.minutes_charged === null ? null : Number(r.minutes_charged),
	...(r.lines_needing_review > 0 ? { linesNeedingReview: Number(r.lines_needing_review) } : {}),
	waived: Number(r.waived) === 1,
	origin: captionJobOriginOf({ origin: r.origin, bulkRun: r.bulk_run, kidsMedia: r.kids_media, requestedBy: r.requested_by, kind: r.kind, waived: r.waived }),
	error: knownError(captionJobErrorOf(r.kind, r.error)),
	createdAt: r.created_at,
	updatedAt: r.updated_at,
	finishedAt: r.finished_at,
});

export async function readRow(env: CaptionJobsEnv, jobId: string): Promise<JobRow | null> {
	return db(env).prepare('SELECT * FROM caption_jobs WHERE id = ?').bind(jobId).first<JobRow>();
}

export async function readJob(env: CaptionJobsEnv, jobId: string): Promise<CaptionJob | null> {
	const row = await readRow(env, jobId);
	return row ? toJob(row) : null;
}

/** The video's jobs as Studio lists them. The kids check's own are not the creator's: they are only in the admin's views. */
export async function listJobs(env: CaptionJobsEnv, videoId: string, limit = 20): Promise<CaptionJob[]> {
	const rows = (await db(env).prepare('SELECT * FROM caption_jobs WHERE video_id = ? AND kids_media IS NULL ORDER BY created_at DESC LIMIT ?').bind(videoId, limit).all<JobRow>()).results ?? [];
	return rows.map(toJob);
}

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The video review's audio manifest, while the review media still hold it. `asPlayed`: of the media that plays now. The
 * review of a video whose media was replaced in Studio is still about the original; the edit's own came with its rendition.
 */
export async function reviewAudioManifest(env: CaptionJobsEnv, video: object, asPlayed = false): Promise<string | null> {
	const v = video as { review?: { manifestKey?: string } | null; r2?: { result?: { review?: { manifestKey?: string } | null } | null } | null };
	const rendition = v.r2?.result?.review?.manifestKey;
	const key = asPlayed && editedMediaOf(video) ? rendition : (v.review?.manifestKey ?? rendition);
	if (!key || !/^review\/.+manifest\.json$/.test(key) || !env.MEDIA_PRIVATE) return null;
	const found = env.MEDIA_PRIVATE.head ? await env.MEDIA_PRIVATE.head(key) : await env.MEDIA_PRIVATE.get(key);
	return found ? key : null;
}

export const videoDurationSeconds = (video: VideoObject): number | null => {
	const d = video.duration ?? (video as { r2?: { result?: { source?: { durationSeconds?: number } } } }).r2?.result?.source?.durationSeconds;
	return typeof d === 'number' && d > 0 ? d : null;
};

export { AUTO_CAPTIONS_REQUESTER };

/** Who started a new job: the automatic requester is `auto`; anyone else is a person unless the caller says (the importer). */
const originFor = (userId: string, origin: CaptionJobOrigin | undefined): CaptionJobOrigin => origin ?? (userId === AUTO_CAPTIONS_REQUESTER ? 'auto' : 'person');

/**
 * Where the processor puts the result: the job's version. A processor of the release before knows only
 * the language's draft; it always writes that one over (`replace`), because what was there is a version
 * by now (ensureVersions), and finishJob makes a version of what it wrote.
 */
const writes = (job: CaptionJob): { replace: boolean; versionId?: string } => (job.versionId ? { replace: true, versionId: job.versionId } : { replace: job.replace });

export function jobMessage(job: CaptionJob, run: number, manifestKey: string, title: string | undefined, settings: CaptionSettings, now: Date, kidsMedia?: string | null): { id: string; type: MessageType; payload: CaptionJobPayload; timestamp: number } {
	// Automatic transcription with "auto-detect": Whisper names the language on the first chunk (processor job.ts)
	// and so does a job started with no language chosen (a bulk run)
	const detectLanguage = job.detectLanguage === true || (job.requestedBy === AUTO_CAPTIONS_REQUESTER && settings.transcription.sourceLanguage === 'auto');
	const forKids = job.origin === 'kids_check';
	return {
		id: crypto.randomUUID(),
		type: MessageType.CaptionJob,
		payload: { jobId: job.id, run, videoId: job.videoId, language: job.language, ...writes(job), requestedBy: job.requestedBy, ...(job.origin ? { origin: job.origin } : {}), audioManifestKey: manifestKey, nextChunk: 0, ...(forKids ? { kidsMedia: kidsMedia ?? '' } : { prompt: title?.slice(0, 200) }), model: forKids ? kidsCheckJobModel(job.model) : job.model, ...captionBudgetOf(settings), ...(detectLanguage ? { detectLanguage: true } : {}), requestedAt: now.toISOString() },
		timestamp: now.getTime(),
	};
}

/** Deletes the job's extracted audio and partial transcript (never the review media). `strict` throws when some is left. */
export async function clearJobWork(env: CaptionJobsEnv, jobId: string, opts: { strict?: boolean } = {}): Promise<void> {
	const bucket = env.MEDIA_PRIVATE;
	if (!bucket?.list || !bucket.delete) return;
	try {
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix: captionWorkPrefix(jobId), ...(cursor ? { cursor } : {}) });
			if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	} catch (error) {
		logger.warn('[CaptionJobs] Could not delete the job work', { jobId, error: error instanceof Error ? error.message : String(error) });
		if (opts.strict) throw error;
	}
}

async function setStatus(env: CaptionJobsEnv, jobId: string, fields: { status: CaptionJobStatus; audio?: string | null; error?: string | null; finished?: boolean }, now: Date): Promise<void> {
	await db(env)
		.prepare(
			`UPDATE caption_jobs SET status = ?, audio_manifest_key = COALESCE(?, audio_manifest_key), error = ?, finished_at = ?, updated_at = ?
			 WHERE id = ?`,
		)
		.bind(fields.status, fields.audio ?? null, fields.error ?? null, fields.finished ? now.toISOString() : null, now.toISOString(), jobId)
		.run();
}

export function translateMessage(job: CaptionJob, run: number, video: VideoObject, settings: CaptionSettings, now: Date): { id: string; type: MessageType; payload: CaptionTranslatePayload; timestamp: number } {
	return {
		id: crypto.randomUUID(),
		type: MessageType.CaptionTranslate,
		payload: {
			jobId: job.id,
			run,
			videoId: job.videoId,
			sourceLanguage: job.sourceLanguage!,
			sourceVersion: job.sourceVersion!,
			// A translation of a version reads the copy of it in the job's work folder
			source: job.source === 'published' || job.sourceVersionId ? 'published' : 'draft',
			...(job.sourceVersionId ? { sourceVersionId: job.sourceVersionId } : {}),
			language: job.language,
			...writes(job),
			requestedBy: job.requestedBy,
			...(job.origin ? { origin: job.origin } : {}),
			nextBatch: 0,
			provider: job.provider === 'deepl' ? 'deepl' : 'workers-ai',
			model: job.model,
			fallbackModel: settings.translation.fallbackModel,
			...captionBudgetOf(settings),
			context: { ...(video.title ? { title: video.title.slice(0, 200) } : {}), ...(video.channelName ? { channel: String(video.channelName).slice(0, 120) } : {}) },
			requestedAt: now.toISOString(),
		},
		timestamp: now.getTime(),
	};
}

/**
 * A translate job of a version works on a copy of it in its work prefix, so what is edited, published or
 * deleted while the job runs changes nothing. An uploaded file nobody edited is copied as WebVTT: the
 * processor finds the Quran in it first. `keep`: a copy that is there stays (a job sent again goes on
 * from it). A Retry reads the version again, because the work was cleared when the job failed.
 */
export async function snapshotSource(env: CaptionJobsEnv, job: CaptionJob, opts: { keep?: boolean } = {}): Promise<void> {
	if (!job.sourceVersionId) return snapshotLegacyTrack(env, job, opts);
	const media = env.MEDIA_PRIVATE;
	if (opts.keep && ((await media?.get(captionSourceWorkKey(job.id))) || (await media?.get(captionPublishedSourceKey(job.id))))) return;
	if (!media?.put) throw new CaptionJobHttpError(503, 'queue_unavailable');
	const source = await readSourceVersion(env, job.videoId, job.sourceVersionId);
	if (source.vtt !== undefined) await media.put(captionPublishedSourceKey(job.id), source.vtt, { httpMetadata: { contentType: 'text/vtt' } });
	else await media.put(captionSourceWorkKey(job.id), JSON.stringify(source.file), { httpMetadata: { contentType: 'application/json' } });
}

/** A job from before versions that reads the published track (TA-20): the same, with the track of its language. */
async function snapshotLegacyTrack(env: CaptionJobsEnv, job: CaptionJob, opts: { keep?: boolean }): Promise<void> {
	if (opts.keep && (await env.MEDIA_PRIVATE?.get(captionPublishedSourceKey(job.id)))) return;
	if (!env.MEDIA_PRIVATE?.put) throw new CaptionJobHttpError(503, 'queue_unavailable');
	const row = await publishedRow(env, job.videoId, job.sourceLanguage!);
	const source = row && (await readSourceVersion(env, job.videoId, row.id));
	if (!source) throw new CaptionJobHttpError(404, 'source_missing');
	await env.MEDIA_PRIVATE.put(captionPublishedSourceKey(job.id), source.vtt ?? renderCaptionVtt(source.file), { httpMetadata: { contentType: 'text/vtt' } });
}

export const audioMessage = (jobId: string, run: number, videoId: string, studioSource: string | null, now: Date): CaptionAudioJobMessage => ({ kind: 'caption_audio', jobId, run, videoId, out: captionWorkPrefix(jobId), queuedAt: now.toISOString(), ...(studioSource ? { studioSource } : {}) });

/**
 * Sends the job's first work: the translation, the transcription when its audio exists, else the extraction. `run`: the
 * row's `attempts`. The state is written before the message is sent, so no report can come before it.
 */
async function dispatch(env: CaptionJobsEnv, job: CaptionJob, run: number, video: VideoObject, now: Date): Promise<CaptionJobStatus> {
	// The kids check judges what plays: a Studio edit is listened to instead of the original upload
	const forKids = job.origin === 'kids_check';
	const kidsMedia = forKids ? editedMediaOf(video as object) : null;
	if (forKids) await db(env).prepare('UPDATE caption_jobs SET kids_media = ?, kids_wrong_media = 0 WHERE id = ?').bind(kidsMedia, job.id).run();
	if (job.kind === 'translate') {
		if (!env.queue) throw new CaptionJobHttpError(503, 'queue_unavailable');
		if (job.source === 'published' || job.sourceVersionId) await snapshotSource(env, job);
		const message = translateMessage(job, run, video, await readCaptionSettings(env), now);
		await setStatus(env, job.id, { status: 'queued' }, now);
		await env.queue.send(message);
		return 'queued';
	}
	const manifest = await reviewAudioManifest(env, video, forKids);
	if (manifest) {
		if (!env.queue) throw new CaptionJobHttpError(503, 'queue_unavailable');
		const message = jobMessage(job, run, manifest, video.title, await readCaptionSettings(env), now, kidsMedia);
		await setStatus(env, job.id, { status: 'queued', audio: manifest }, now);
		await env.queue.send(message);
		return 'queued';
	}
	if (!env.TRANSCODE_QUEUE) throw new CaptionJobHttpError(503, 'queue_unavailable');
	await setStatus(env, job.id, { status: 'extracting' }, now);
	await env.TRANSCODE_QUEUE.send(audioMessage(job.id, run, job.videoId, kidsMedia, now));
	return 'extracting';
}

export type RequestOutcome = { job: CaptionJob; existing: boolean } | { refused: 'upgrade_required'; usage: CaptionMinutesUsage; minutes: number };

/** A run that never started leaves nothing: the person is told now, and the same press may try again. */
async function notStarted(env: CaptionJobsEnv, jobId: string): Promise<void> {
	const d1 = db(env);
	await d1.batch([d1.prepare("DELETE FROM caption_versions WHERE job_id = ? AND state = 'in_progress'").bind(jobId), d1.prepare('DELETE FROM caption_jobs WHERE id = ?').bind(jobId)]);
}

/** One press of a button, or one call of a client that sends no `requestId`: what makes it the same request again. */
async function sameRequest(env: CaptionJobsEnv, p: { videoId: string; kind: 'transcribe' | 'translate'; language: string; sourceLanguage?: string; provider: string; requestId?: string }): Promise<{ key: string; requestKey: string | null; job: JobRow | null }> {
	const d1 = db(env);
	if (p.requestId) {
		const requestKey = await sha256(`${p.videoId}|request|${p.kind}|${p.language}|${p.requestId}`);
		return { key: requestKey, requestKey, job: await d1.prepare('SELECT * FROM caption_jobs WHERE request_key = ?').bind(requestKey).first<JobRow>() };
	}
	const key = await sha256(p.kind === 'transcribe' ? `${p.videoId}|transcribe|${p.language}|${p.provider}` : `${p.videoId}|translate|${p.language}|${p.provider}|${p.sourceLanguage}`);
	const job = await d1
		.prepare(`SELECT * FROM caption_jobs WHERE video_id = ? AND kind = ? AND language = ? AND COALESCE(source_language, '') = ? AND kids_media IS NULL AND ${ACTIVE} ORDER BY created_at DESC LIMIT 1`)
		.bind(p.videoId, p.kind, p.language, p.sourceLanguage ?? '')
		.first<JobRow>();
	return { key, requestKey: null, job };
}

/** A creator's request makes sure of the older captions first; without the video's own bucket there are none to look at. */
const versionsOf = (env: CaptionJobsEnv) => env as unknown as CaptionVersionsEnv;

/** Adds the job's version in the step that adds the job: neither is ever there without the other. */
const versionOf = (d1: D1Database, jobId: string, v: Omit<NewVersion, 'state' | 'job_id'>) =>
	insertVersion(d1, { ...v, state: 'in_progress', job_id: jobId }, { sql: 'EXISTS (SELECT 1 FROM caption_jobs j WHERE j.id = ?)', values: [jobId] });

/**
 * A creator asks for captions in the language spoken in `video` (access already checked): always a
 * new version. The same press again (`requestId`) returns its job; without one, a call while the
 * language is being transcribed returns that job.
 */
export async function requestCaptionJob(
	env: CaptionJobsEnv,
	input: {
		video: VideoObject;
		userId: string;
		roles?: readonly string[] | null;
		language: string;
		/** One per press */
		requestId?: string;
		/** Nobody picked this video: not when it has captions in the language (409 `draft_exists`) */
		onlyIfNone?: boolean;
		/** Automatic transcription (AUTO_CAPTIONS_REQUESTER): no caption minutes; the platform's caption budget pays */
		waive?: boolean;
		/** `language` is only a first guess; Whisper names the language spoken on the first chunk */
		detect?: boolean;
		/** Whose tier and grants pay, when it is not `userId`'s own standing on the channel (an admin's bulk run: the channel owner's) */
		payer?: Parameters<typeof captionSubject>[1];
		/** One of a run over several videos: it goes after jobs started one at a time (processor budget-order.ts) */
		bulkRun?: boolean;
		/** Who started it; default: `auto` for AUTO_CAPTIONS_REQUESTER, else `person`. `kids_check`: KidsTranscriptFile is all it writes */
		origin?: CaptionJobOrigin;
		/** `kids_check`: with this many of its jobs at work already, none is started (409 `in_line`) */
		atMost?: number;
	},
	now = new Date(),
): Promise<RequestOutcome> {
	const { video } = input;
	const forKids = input.origin === 'kids_check';
	const settings = await readCaptionSettings(env);
	// One of the kids check's own per video, whatever the language; it neither blocks a creator's job nor waits for one
	const same = forKids
		? { key: await sha256(`${video.id}|kids_check|${CAPTION_PROVIDER}`), requestKey: null, job: null as JobRow | null }
		: await sameRequest(env, { videoId: video.id, kind: 'transcribe', language: input.language, provider: CAPTION_PROVIDER, requestId: input.requestId });
	const { key, requestKey } = same;
	const running = () => db(env).prepare(`SELECT * FROM caption_jobs WHERE ${requestKey ? 'request_key = ?' : `idempotency_key = ? AND ${ACTIVE}`}`).bind(key).first<JobRow>();
	const active = same.job ?? (await running());
	if (active) return { job: toJob(active), existing: true };

	if (video.uploadStatus && video.uploadStatus !== 'ready') throw new CaptionJobHttpError(409, 'video_not_ready');
	const duration = videoDurationSeconds(video);
	if (!duration) throw new CaptionJobHttpError(409, 'video_not_ready');
	if (!forKids) {
		await ensureVersions(versionsOf(env), video.id);
		if (input.onlyIfNone && (await hasCaptions(versionsOf(env), video.id, input.language))) throw new CaptionJobHttpError(409, 'draft_exists');
	}

	const subject = input.waive ? null : await captionSubject(db(env), input.payer ?? { userId: input.userId, roles: input.roles, channelOwnerId: video.userId });
	const minutes = captionMinutesFor(duration, 1);
	const jobId = crypto.randomUUID();
	if (subject) {
		const reserved = await reserveMinutes(db(env), subject, jobId, minutes, now);
		if ('usage' in reserved) return { refused: 'upgrade_required', usage: reserved.usage, minutes };
	}

	const at = now.toISOString();
	const atMost = forKids ? input.atMost : undefined;
	const versionId = forKids ? null : captionVersionId(now.getTime());
	const model = forKids ? kidsCheckJobModel(settings.model) : settings.model;
	const d1 = db(env);
	const [inserted] = await d1.batch([
		d1
			.prepare(
				// Counted in the statement that writes the row: requests at the same moment never start more than `atMost`
				`INSERT OR IGNORE INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, replace_draft, detect_language, provider, model, status, minutes_reserved, waived, origin, bulk_run, kids_media, version_id, request_key, attempts, created_at, updated_at)
			 SELECT ?, ?, ?, ?, ?, ?, 'transcribe', ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?
			 ${atMost === undefined ? '' : "WHERE (SELECT COUNT(*) FROM caption_jobs WHERE kids_media IS NOT NULL AND status NOT IN ('ready', 'failed', 'cancelled')) < ?"}`,
			)
			.bind(jobId, key, video.id, video.channelId ?? null, subject?.subjectId ?? video.userId ?? input.userId, input.userId, input.language, input.onlyIfNone ? 0 : 1, input.detect ? 1 : 0, CAPTION_PROVIDER, model, minutes, input.waive ? 1 : 0, forKids ? 'auto' : originFor(input.userId, input.origin), input.bulkRun ? 1 : 0, forKids ? editedMediaOf(video as object) : null, versionId, requestKey, at, at, ...(atMost === undefined ? [] : [atMost])),
		...(versionId ? versionOf(d1, jobId, { id: versionId, video_id: video.id, language: input.language, kind: 'transcribe', provider: CAPTION_PROVIDER, model, created_by: versionAuthor(input.userId), created_at: at }) : []),
	]);
	if ((inserted!.meta?.changes ?? 0) === 0) {
		// A double click won the race: give these minutes back and answer with that job
		await releaseMinutes(db(env), jobId, now);
		const winner = await running();
		if (winner) return { job: toJob(winner), existing: true };
		if (atMost !== undefined) throw new CaptionJobHttpError(409, 'in_line');
		throw new CaptionJobHttpError(409, 'try_again');
	}
	const job = (await readJob(env, jobId))!;
	try {
		const status = await dispatch(env, job, 1, video, now);
		return { job: { ...job, status }, existing: false };
	} catch (error) {
		await releaseMinutes(db(env), jobId, now);
		// Nothing ran: the kids check asks again with its own retries, and a failed job here would read as "tried"
		if (forKids) await db(env).prepare('DELETE FROM caption_jobs WHERE id = ?').bind(jobId).run();
		else await notStarted(env, jobId);
		logger.error('[CaptionJobs] Could not send the job', { jobId, videoId: video.id, error: error instanceof Error ? error.message : String(error) });
		throw error instanceof CaptionJobHttpError ? error : new CaptionJobHttpError(503, 'queue_unavailable');
	}
}

/**
 * A creator asks for a translation of a caption version (§5.7; access already checked), as it is now:
 * the one they picked, else the default of the language (resolveTranslationSource). Always a new
 * version of the target language. One caption minute per video-minute per target language. The same
 * press again (`requestId`) returns its job; without one, a call while the same source and target
 * languages run returns that job.
 */
export async function requestTranslationJob(
	env: CaptionJobsEnv,
	input: {
		video: VideoObject;
		userId: string;
		roles?: readonly string[] | null;
		sourceLanguage: string;
		language: string;
		/** The version to translate */
		sourceVersionId?: string;
		/** One per press */
		requestId?: string;
		/** Nobody picked this video: not when it has captions in the language (409 `draft_exists`) */
		onlyIfNone?: boolean;
		/** The admin importer (wiki TOOLS-ADMIN TA-7): no caption minutes, like an admin's Retry; the platform budget still applies */
		waive?: boolean;
		/** Who started it: the importer passes `import`; default `auto` for AUTO_CAPTIONS_REQUESTER, else `person` */
		origin?: CaptionJobOrigin;
	},
	now = new Date(),
): Promise<RequestOutcome> {
	const { video } = input;
	if (input.sourceLanguage.split('-')[0] === input.language) throw new CaptionJobHttpError(400, 'same_language');
	const settings = await readCaptionSettings(env);
	if (!settings.translation.enabled) throw new CaptionJobHttpError(503, 'translation_paused');
	if (!isOfferedTargetLanguage(settings, input.language)) throw new CaptionJobHttpError(400, 'language_not_offered', { language: input.language });
	await checkLanguageCap(env, video.id, [input.language], settings.translation.maxLanguagesPerVideo);
	const provider = translationProviderFor(settings, input.language, await deeplUsable(env, settings));
	const { key, requestKey, job: active } = await sameRequest(env, { videoId: video.id, kind: 'translate', language: input.language, sourceLanguage: input.sourceLanguage, provider, requestId: input.requestId });
	if (active) return { job: toJob(active), existing: true };
	const rows = await ensureVersions(versionsOf(env), video.id);
	const source = await resolveTranslationSource(env, rows, input.sourceLanguage, input.sourceVersionId);
	if (input.onlyIfNone && rows.some((r) => r.state === 'ready' && r.language.toLowerCase() === input.language.toLowerCase())) throw new CaptionJobHttpError(409, 'draft_exists');

	// Charged on the video's own duration, like transcription (never on draft timestamps a creator can edit)
	if (video.uploadStatus && video.uploadStatus !== 'ready') throw new CaptionJobHttpError(409, 'video_not_ready');
	const duration = videoDurationSeconds(video);
	if (!duration) throw new CaptionJobHttpError(409, 'video_not_ready');

	// A waived job charges nobody, so it never resolves a tier: the requester (an admin) has no known roles
	// here, and the job is recorded against the channel owner
	const subject = input.waive ? null : await captionSubject(db(env), { userId: input.userId, roles: input.roles, channelOwnerId: video.userId });
	const subjectId = subject?.subjectId ?? video.userId ?? input.userId;
	const minutes = captionMinutesFor(duration, 1);
	const jobId = crypto.randomUUID();
	if (subject) {
		const reserved = await reserveMinutes(db(env), subject, jobId, minutes, now);
		if ('usage' in reserved) return { refused: 'upgrade_required', usage: reserved.usage, minutes };
	}

	const at = now.toISOString();
	const model = provider === 'deepl' ? 'deepl-pro' : settings.translation.model;
	const versionId = captionVersionId(now.getTime());
	const d1 = db(env);
	const [inserted] = await d1.batch([
		d1
			.prepare(
				`INSERT OR IGNORE INTO caption_jobs (id, idempotency_key, video_id, channel_id, subject_id, requested_by, kind, language, source_language, source_version, source_kind, replace_draft, provider, model, status, minutes_reserved, waived, origin, version_id, source_version_id, request_key, attempts, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'translate', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
			)
			.bind(
				jobId,
				key,
				video.id,
				video.channelId ?? null,
				subjectId,
				input.userId,
				input.language,
				input.sourceLanguage,
				source.edit_version,
				Number(source.published) === 1 ? 'published' : null,
				input.onlyIfNone ? 0 : 1,
				provider,
				model,
				minutes,
				input.waive ? 1 : 0,
				originFor(input.userId, input.origin),
				versionId,
				source.id,
				requestKey,
				at,
				at,
			),
		...versionOf(d1, jobId, {
			id: versionId,
			video_id: video.id,
			language: input.language,
			kind: 'translate',
			source_version_id: source.id,
			source_language: source.language,
			source_number: source.number,
			provider,
			model,
			created_by: versionAuthor(input.userId),
			created_at: at,
		}),
	]);
	if ((inserted!.meta?.changes ?? 0) === 0) {
		await releaseMinutes(db(env), jobId, now);
		const winner = await d1.prepare(`SELECT * FROM caption_jobs WHERE ${requestKey ? 'request_key = ?' : `idempotency_key = ? AND ${ACTIVE}`}`).bind(key).first<JobRow>();
		if (winner) return { job: toJob(winner), existing: true };
		throw new CaptionJobHttpError(409, 'try_again');
	}
	const job = (await readJob(env, jobId))!;
	logger.debug('[CaptionJobs] Translate job created', { jobId, videoId: video.id, from: input.sourceLanguage, to: input.language, source: source.id });
	try {
		const status = await dispatch(env, job, 1, video, now);
		return { job: { ...job, status }, existing: false };
	} catch (error) {
		await releaseMinutes(db(env), jobId, now);
		await notStarted(env, jobId);
		logger.error('[CaptionJobs] Could not send the translate job', { jobId, videoId: video.id, error: error instanceof Error ? error.message : String(error) });
		throw error instanceof CaptionJobHttpError ? error : new CaptionJobHttpError(503, 'queue_unavailable');
	}
}

/** The languages a video is (being) machine-translated into: its translate jobs that did not fail or get cancelled. */
export async function translatedLanguages(env: CaptionJobsEnv, videoId: string): Promise<string[]> {
	const rows = await db(env)
		.prepare("SELECT DISTINCT language FROM caption_jobs WHERE video_id = ? AND kind = 'translate' AND status NOT IN ('failed', 'cancelled')")
		.bind(videoId)
		.all<{ language: string }>();
	return (rows.results ?? []).map((r) => r.language);
}

/**
 * The per-video language cap (admin setting `translation.maxLanguagesPerVideo`), the same on every
 * path: Studio, the importer and automatic translation. 409 `language_cap` with the cap and the
 * languages the video already has when `languages` would take it over.
 */
export async function checkLanguageCap(env: CaptionJobsEnv, videoId: string, languages: string[], max: number): Promise<void> {
	const existing = await translatedLanguages(env, videoId);
	const total = new Set([...existing, ...languages]).size;
	if (total > max) throw new CaptionJobHttpError(409, 'language_cap', { max, existing });
}

/**
 * The version a translation of `language` reads: the one asked for (404 `version_not_found` when it is
 * not this video's), else the published one, else the newest with text. A translation is never
 * translated again (409 `source_is_translation`): meaning is lost twice, and the original is there.
 */
export async function resolveTranslationSource(env: CaptionJobsEnv, rows: readonly VersionRow[], language: string, versionId?: string): Promise<VersionRow> {
	if (versionId) {
		const asked = rows.find((r) => r.id === versionId);
		if (!asked || asked.state !== 'ready') throw new CaptionJobHttpError(404, 'version_not_found');
		if (asked.kind === 'translate') throw new CaptionJobHttpError(409, 'source_is_translation');
		if (asked.language.toLowerCase() !== language.toLowerCase()) throw new CaptionJobHttpError(400, 'source_language_mismatch');
		if (!Number(asked.cues)) throw new CaptionJobHttpError(404, 'source_missing');
		return asked;
	}
	const own = rows.filter((r) => r.state === 'ready' && r.language.toLowerCase() === language.toLowerCase() && Number(r.cues) > 0).sort((a, b) => b.number - a.number);
	const sources = own.filter((r) => r.kind !== 'translate');
	const source = sources.find((r) => Number(r.published) === 1) ?? sources[0];
	if (!source) throw new CaptionJobHttpError(own.length ? 409 : 404, own.length ? 'source_is_translation' : 'source_missing');
	return source;
}

/** A source version's text as it is now; as WebVTT when it is an uploaded file nobody edited. 404 `source_missing` when it was deleted. */
async function readSourceVersion(env: CaptionJobsEnv, videoId: string, versionId: string): Promise<{ file: CaptionDraft; vtt?: string }> {
	const row = await versionRow(env, videoId, versionId);
	const object = row && (await subtitleObject(env, captionVersionKey(videoId, row.language, row.id)));
	if (!row || !object) throw new CaptionJobHttpError(404, 'source_missing');
	const file = JSON.parse(await object.text()) as CaptionDraft;
	if (!file.cues?.length) throw new CaptionJobHttpError(404, 'source_missing');
	const raw = row.raw_version !== null && Number(row.raw_version) === file.version ? await subtitleObject(env, captionVersionVttKey(videoId, row.language, row.id)) : null;
	return { file, ...(raw ? { vtt: await raw.text() } : {}) };
}

/**
 * A caption object, a transient R2 failure ("get: We encountered an internal error. Please try
 * again. (10001)") tried again twice: one turned an Admin Tools translation request into a 500
 * (prod 2026-11-30 21:24Z). Still failing, it is thrown as TransientStorageError (a 503).
 */
function subtitleObject(env: CaptionJobsEnv, key: string) {
	const bucket = env.subtitles;
	return bucket ? withStorageRetry('get', () => bucket.get(key)) : Promise.resolve(null);
}

export async function cancelJob(env: CaptionJobsEnv, videoId: string, jobId: string, now = new Date()): Promise<CaptionJob> {
	const row = await readRow(env, jobId);
	if (!row || row.video_id !== videoId) throw new CaptionJobHttpError(404, 'job_not_found');
	if (!isCaptionJobActive(row.status)) return toJob(row);
	// Writing the draft: too late to cancel (the draft would be free). The processor's
	// `postprocessing` report and this update are both conditional, so exactly one wins. A job
	// stuck there (its processor gave up and could not report) may be cancelled once stale:
	// every processor retry reports `postprocessing` again before it writes, which keeps a live
	// job fresh and makes a retry after this cancel stop (409) before any draft is written.
	const staleBefore = new Date(now.getTime() - POSTPROCESSING_STALE_MS).toISOString();
	// It costs what it had transcribed (chunks done of the total) and the rest comes back; one
	// stuck writing its draft is our failure and comes back in full
	const refund = Number(row.waived) === 1 || row.status === 'postprocessing';
	const cancelled = await endJobWithMinutes(
		db(env),
		jobId,
		refund ? 0 : minutesTranscribed(row),
		refund ? 'refund' : 'cancel',
		{
			set: "status = 'cancelled', finished_at = ?, updated_at = ?",
			setValues: [now.toISOString(), now.toISOString()],
			where: `${ACTIVE} AND (status != 'postprocessing' OR updated_at < ?)`,
			whereValues: [staleBefore],
		},
		now,
	);
	if (!cancelled) {
		const fresh = (await readRow(env, jobId))!;
		if (fresh.status === 'postprocessing') throw new CaptionJobHttpError(409, 'job_finishing');
		return toJob(fresh);
	}
	await clearJobWork(env, jobId);
	const version = row.version_id ? await versionRow(env, videoId, row.version_id) : null;
	if (version) await dropRunVersion(versionsOf(env), version);
	return (await readJob(env, jobId))!;
}

/** The part of the estimate a job had transcribed when it stopped. */
export function minutesTranscribed(row: Pick<JobRow, 'minutes_reserved' | 'progress_done' | 'progress_total'>): number {
	const total = Number(row.progress_total ?? 0);
	if (!total) return 0;
	const done = Math.min(total, Math.max(0, Number(row.progress_done ?? 0)));
	return Math.ceil((Number(row.minutes_reserved) * done) / total);
}

export async function minutesForVideo(env: CaptionJobsEnv, video: VideoObject, userId: string, roles?: readonly string[] | null, now = new Date()): Promise<CaptionMinutesUsage> {
	return readUsage(db(env), await captionSubject(db(env), { userId, roles, channelOwnerId: video.userId }), now);
}

// --- Internal: the media worker and the processor -------------------------------

type Ctx = ExecutionContextLike | undefined;

export const jobNeedsActionKey = captionJobNeedsActionKey;

export function flagAdmin(env: CaptionJobsEnv, ctx: Ctx, job: CaptionJob, reason: string): void {
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: jobNeedsActionKey(job.id),
		source: 'queue',
		title: captionJobFailedTitle(job.origin),
		message: reason.slice(0, 500),
		itemType: 'video',
		itemId: job.videoId,
		retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: job.id } },
		retryLabel: 'Try again',
		extra: { language: job.language, jobId: job.id },
	});
}

async function writeSilentKidsTranscript(env: CaptionJobsEnv, row: JobRow, now: Date): Promise<void> {
	if (!env.subtitles?.put) throw new CaptionJobHttpError(503, 'unavailable');
	const file: KidsTranscriptFile = { v: 1, videoId: row.video_id, jobId: row.id, media: row.kids_media ?? '', language: row.language, cues: [], createdAt: now.toISOString() };
	await env.subtitles.put(kidsTranscriptKey(row.video_id, file.media), JSON.stringify(file), { httpMetadata: { contentType: 'application/json' } });
}

/**
 * When to ask again for audio that came from the wrong media. A release deploys the media worker last, some minutes
 * after this one; if that deploy fails it can be hours. After the last one the job fails, with Retry.
 */
export const KIDS_WRONG_MEDIA_RETRY_MINUTES: readonly number[] = [5, 15, 45, 90, 180];

/**
 * The kids check's audio came from other media than the video plays: what was heard there must never decide about it.
 * A media worker from before the kids check reads the original whatever it is asked, and does not say so.
 */
async function askForAudioAgain(env: CaptionJobsEnv, row: JobRow, ctx: Ctx, now: Date): Promise<CaptionJob> {
	const times = Number(row.kids_wrong_media ?? 0);
	const minutes = KIDS_WRONG_MEDIA_RETRY_MINUTES[times];
	if (minutes === undefined) {
		const done = await finishJob(env, row.id, { outcome: 'failed', error: 'audio_unavailable' }, ctx, now);
		flagAdmin(env, ctx, toJob(row), 'Audio extraction failed: the audio is not of the edit that plays');
		return done;
	}
	if (!env.TRANSCODE_QUEUE) throw new CaptionJobHttpError(503, 'queue_unavailable');
	// A repeated report asks once
	const counted = await db(env)
		.prepare("UPDATE caption_jobs SET kids_wrong_media = ?, updated_at = ? WHERE id = ? AND status = 'extracting' AND kids_wrong_media = ?")
		.bind(times + 1, now.toISOString(), row.id, times)
		.run();
	if ((counted.meta?.changes ?? 0) > 0) {
		await clearJobWork(env, row.id);
		await env.TRANSCODE_QUEUE.send(audioMessage(row.id, Number(row.attempts), row.video_id, row.kids_media ?? null, now), { delaySeconds: minutes * 60 });
		logger.info('[CaptionJobs] The kids check’s audio was of other media; asked for again', { jobId: row.id, videoId: row.video_id, times: times + 1, minutes });
	}
	return (await readJob(env, row.id))!;
}

/** The job with its version. One from before versions gets one, after what its older processor would write over became versions too. */
export async function withVersion(env: CaptionJobsEnv, row: JobRow): Promise<JobRow> {
	if (row.version_id || typeof row.kids_media === 'string') return row;
	await ensureVersions(versionsOf(env), row.video_id);
	return (await readRow(env, row.id)) ?? row;
}

/** The media worker extracted the job's audio (or gave up). */
export async function onAudioReport(env: CaptionJobsEnv, jobId: string, report: CaptionAudioReport, videoTitle: string | undefined, ctx: Ctx, now = new Date()): Promise<CaptionJob> {
	const row = await readRow(env, jobId);
	if (!row) throw new CaptionJobHttpError(404, 'job_not_found');
	if (row.status !== 'extracting') {
		// Cancelled (or retried) meanwhile: what the extraction wrote is not needed
		if (!isCaptionJobActive(row.status)) await clearJobWork(env, jobId);
		throw new CaptionJobHttpError(409, 'job_not_extracting');
	}
	// An extraction from before the job was sent again or retried: that one's audio is on its way
	refuseOlderRun(row, report.run);
	const job = toJob(await withVersion(env, row));
	// Also a failure: an original without sound says nothing about the edit
	if (typeof row.kids_media === 'string' && (report.source ?? '') !== row.kids_media) return askForAudioAgain(env, row, ctx, now);
	const failure = 'error' in report ? report.error : null;
	if ('manifestKey' in report && report.manifestKey === `${captionWorkPrefix(jobId)}manifest.json`) {
		if (!env.queue) throw new CaptionJobHttpError(503, 'queue_unavailable');
		const message = jobMessage(job, Number(row.attempts), report.manifestKey, videoTitle, await readCaptionSettings(env), now, row.kids_media);
		// Only the job as it was read: one that ended meanwhile stays ended, and a repeated report sends it on once
		const claimed = await db(env)
			.prepare("UPDATE caption_jobs SET status = 'queued', audio_manifest_key = ?, updated_at = ? WHERE id = ? AND status = 'extracting' AND attempts = ?")
			.bind(report.manifestKey, now.toISOString(), jobId, row.attempts)
			.run();
		if ((claimed.meta?.changes ?? 0) === 0) throw new CaptionJobHttpError(409, 'job_not_extracting');
		try {
			await env.queue.send(message);
		} catch (error) {
			// The media worker reports again
			await db(env)
				.prepare("UPDATE caption_jobs SET status = 'extracting' WHERE id = ? AND status = 'queued' AND attempts = ? AND updated_at = ?")
				.bind(jobId, row.attempts, now.toISOString())
				.run();
			throw error;
		}
		return (await readJob(env, jobId))!;
	}
	const noAudio = !!failure && /no_audio/.test(failure);
	if (noAudio && job.origin === 'kids_check') {
		// Nothing to listen to is an answer for the kids check, the same as a silent video
		await writeSilentKidsTranscript(env, row, now);
		return finishJob(env, jobId, { outcome: 'ready', minutesUsed: 0 }, ctx, now);
	}
	const reason = failure ?? 'unexpected manifest key';
	const done = await finishJob(env, jobId, { outcome: 'failed', error: 'audio_unavailable' }, ctx, now);
	// No audio track is the video's own state, not a fault
	if (!noAudio) flagAdmin(env, ctx, job, `Audio extraction failed: ${reason}`);
	return done;
}

/**
 * A job's detected language (the processor reports it with the first chunk's progress): an automatic
 * transcription, or one started with no language chosen. The job takes it when captions are offered
 * in it and the video has no draft or other job in it; otherwise it stops (false: the processor stops
 * too) and what it reserved comes back. In a language captions are not offered in, a person's job fails
 * with the reason; an automatic one is only cancelled.
 */
export async function adoptDetectedLanguage(env: CaptionJobsEnv, jobId: string, language: string, now = new Date()): Promise<boolean> {
	const row = await readRow(env, jobId);
	if (!row || !isCaptionJobActive(row.status) || row.kind !== 'transcribe') return false;
	if (row.language === language) return true;
	if (typeof row.kids_media === 'string') {
		// The kids check reads every language, and has no draft or other job to run into
		const changed = await db(env)
			.prepare("UPDATE caption_jobs SET language = ?, updated_at = ? WHERE id = ? AND status NOT IN ('ready', 'failed', 'cancelled')")
			.bind(language, now.toISOString(), jobId)
			.run();
		return (changed.meta?.changes ?? 0) > 0;
	}
	const stop = async (why: string) => {
		logger.info('[CaptionJobs] Transcription stopped after language detection', { jobId, videoId: row.video_id, detected: language, why });
		await cancelJob(env, row.video_id, jobId, now).catch(() => undefined);
		return false;
	};
	const automatic = row.requested_by === AUTO_CAPTIONS_REQUESTER;
	if (!automatic && Number(row.detect_language) !== 1) return stop('not_automatic');
	if (!CAPTION_LANGUAGE_CODES.includes(language)) {
		if (automatic) return stop('unsupported_language');
		logger.info('[CaptionJobs] The language spoken is not offered', { jobId, videoId: row.video_id, detected: language });
		// The video's own state, not a fault: nothing to flag (as for a video with no speech)
		await finishJob(env, jobId, { outcome: 'failed', error: 'language_unsupported' }, undefined, now);
		return false;
	}
	// Nobody picked this video, and it has captions in that language
	if (!Number(row.replace_draft) && (await hasCaptions(versionsOf(env), row.video_id, language))) return stop('draft_exists');
	// A press keeps its key (a second press may run beside it); a run without one is the only one of its language
	const key = row.request_key ? row.idempotency_key : await sha256(`${row.video_id}|transcribe|${language}|${row.provider}`);
	const d1 = db(env);
	const stillRuns = 'EXISTS (SELECT 1 FROM caption_jobs j WHERE j.id = ? AND j.language = ?)';
	try {
		const [changed] = await d1.batch([
			d1
				.prepare("UPDATE caption_jobs SET language = ?, idempotency_key = ?, updated_at = ? WHERE id = ? AND status NOT IN ('ready', 'failed', 'cancelled')")
				.bind(language, key, now.toISOString(), jobId),
			// Its version is the next one of the language that was spoken; the guess gives its number back
			d1
				.prepare(`UPDATE caption_version_counters SET last_number = last_number - 1 WHERE video_id = ?1 AND language = ?2 AND EXISTS (SELECT 1 FROM caption_jobs j WHERE j.id = ?3 AND j.language = ?4) AND last_number = (SELECT number FROM caption_versions WHERE job_id = ?3 AND language = ?2)`)
				.bind(row.video_id, row.language, jobId, language),
			d1
				.prepare(`INSERT INTO caption_version_counters (video_id, language, last_number, publish_seq) SELECT ?, ?, 1, 0 WHERE ${stillRuns} ON CONFLICT (video_id, language) DO UPDATE SET last_number = last_number + 1`)
				.bind(row.video_id, language, jobId, language),
			d1
				.prepare(`UPDATE caption_versions SET language = ?1, number = (SELECT last_number FROM caption_version_counters WHERE video_id = ?2 AND language = ?1) WHERE job_id = ?3 AND EXISTS (SELECT 1 FROM caption_jobs j WHERE j.id = ?3 AND j.language = ?1)`)
				.bind(language, row.video_id, jobId),
		]);
		if ((changed!.meta?.changes ?? 0) === 0) return false;
	} catch (error) {
		// Another job already transcribes that language (the active-key unique index); anything else is tried again
		if (!/UNIQUE/i.test(error instanceof Error ? error.message : String(error))) throw error;
		return stop('duplicate');
	}
	logger.info('[CaptionJobs] Detected language adopted', { jobId, videoId: row.video_id, from: row.language, to: language });
	return true;
}

/** 409 `job_superseded` for a message of an older run of a job at work: the running one goes on, with its files. */
export function refuseOlderRun(row: Pick<JobRow, 'status' | 'attempts'> | null, run: number | undefined): void {
	if (row && run !== undefined && isCaptionJobActive(row.status) && Number(row.attempts) !== run) throw new CaptionJobHttpError(409, 'job_superseded');
}

/**
 * The processor's progress, or the media worker's word that it has the job's audio in hand (`extracting`); false once
 * the job is no longer active (cancelled: the worker stops). `run`: which run of the job says it.
 */
export async function onProgress(env: CaptionJobsEnv, jobId: string, p: { status: CaptionJobStatus; done?: number; total?: number; language?: string; run?: number }, now = new Date()): Promise<boolean> {
	const run = p.run ?? null;
	if (p.status === 'extracting') {
		const alive = await db(env)
			.prepare("UPDATE caption_jobs SET updated_at = ? WHERE id = ? AND status = 'extracting' AND attempts = COALESCE(?, attempts)")
			.bind(now.toISOString(), jobId, run)
			.run();
		return (alive.meta?.changes ?? 0) > 0;
	}
	if (!['waiting_budget', 'transcribing', 'translating', 'postprocessing'].includes(p.status)) throw new CaptionJobHttpError(400, 'invalid_status');
	const changed = await db(env)
		.prepare(
			`UPDATE caption_jobs SET status = ?, progress_done = COALESCE(?, progress_done), progress_total = COALESCE(?, progress_total), updated_at = ?
			 WHERE id = ? AND status NOT IN ('ready', 'failed', 'cancelled')
			   AND (status != 'postprocessing' OR ? = 'postprocessing') AND attempts = COALESCE(?, attempts)`,
		)
		.bind(p.status, p.done ?? null, p.total ?? null, now.toISOString(), jobId, p.status, run)
		.run();
	return (changed.meta?.changes ?? 0) > 0;
}

/** Today's allowance in cents for the admin Captions jobs view: the daily share, or the whole month with no daily limit. */
export const dailyCaptionBudgetUsd = (settings: Pick<CaptionSettings, 'monthlyBudgetUsd' | 'budgetDailyShare'>): number =>
	Math.round(dailyAllowanceUsd(settings.monthlyBudgetUsd, settings.budgetDailyShare) * 100) / 100;

/**
 * The processor's spend of one step (admin Captions jobs view). Added whatever the job's state:
 * the money was spent even when the job was cancelled meanwhile. False when there is no such job.
 */
export async function onCost(env: CaptionJobsEnv, jobId: string, costUsd: number): Promise<boolean> {
	if (!(costUsd >= 0) || !Number.isFinite(costUsd)) throw new CaptionJobHttpError(400, 'invalid_cost');
	const changed = await db(env).prepare('UPDATE caption_jobs SET cost_usd = cost_usd + ? WHERE id = ?').bind(costUsd, jobId).run();
	return (changed.meta?.changes ?? 0) > 0;
}

type JobOutcome = { outcome: 'ready'; minutesUsed: number; linesNeedingReview?: number } | { outcome: 'failed'; error: CaptionJobError | typeof CAPTION_JOB_STALLED };

/**
 * The end of a job: ready commits the minutes used, failed refunds them all. A job that already ended stays as it
 * ended; `run`: which run of the job reports it (absent: an older sender).
 */
export async function finishJob(env: CaptionJobsEnv, jobId: string, end: JobOutcome, ctx: Ctx, now = new Date(), run?: number): Promise<CaptionJob> {
	const row = await readRow(env, jobId);
	if (!row) throw new CaptionJobHttpError(404, 'job_not_found');
	refuseOlderRun(row, run);
	if (isCaptionJobActive(row.status)) {
		if (end.outcome === 'ready' && typeof row.kids_media !== 'string') await collectVersion(env, row);
		await endJob(env, row, end, ctx, now);
	}
	const ended = (await readRow(env, jobId))!;
	if (ended.status === 'cancelled') {
		// Canceled while its text was being written: there is no such version, so its text goes too
		if (row.version_id && !(await versionRow(env, row.video_id, row.version_id))) await deleteVersionFiles(versionsOf(env).subtitles, { id: row.version_id, video_id: row.video_id, language: row.language });
		throw new CaptionJobHttpError(409, 'job_cancelled');
	}
	// Given up on and flagged: whoever still worked on it stops, and says nothing more about it
	if (ended.status === 'failed' && ended.error === CAPTION_JOB_STALLED) throw new CaptionJobHttpError(409, 'job_not_active');
	return toJob(ended);
}

/** The run says it wrote its text: it is looked at before the job ends. 503 when it is not there: the processor writes it and reports again. */
async function collectVersion(env: CaptionJobsEnv, job: JobRow): Promise<void> {
	// A run from before versions, or one whose draft the release before wrote: what is there becomes its version
	if (!job.version_id) {
		await ensureVersions(versionsOf(env), job.video_id);
		return;
	}
	const row = await versionRow(env, job.video_id, job.version_id);
	if (row && !(await collectRun(versionsOf(env), row))) throw new CaptionJobHttpError(503, 'version_missing');
}

/** The version of a job that ended says how. */
async function endVersion(env: CaptionJobsEnv, jobId: string): Promise<void> {
	const job = await readRow(env, jobId);
	const row = job?.version_id ? await versionRow(env, job.video_id, job.version_id) : null;
	if (!job || !row) return;
	if (job.status === 'ready') await completeVersion(versionsOf(env), row);
	else if (job.status === 'failed') await failVersion(env, row.id, job.error ?? 'failed');
}

/**
 * Ends the job of `row` with its minutes in one step, and does what follows from it. False, with nothing done, when it
 * ended or was started again meanwhile; with `ifSilent`, also when it said anything since it was read.
 */
export async function endJob(env: CaptionJobsEnv, row: JobRow, end: JobOutcome, ctx: Ctx, now = new Date(), opts: { ifSilent?: boolean } = {}): Promise<boolean> {
	const jobId = row.id;
	const where = `${ACTIVE} AND attempts = ?${opts.ifSilent ? ' AND status = ? AND updated_at = ?' : ''}`;
	const whereValues = [row.attempts, ...(opts.ifSilent ? [row.status, row.updated_at] : [])];
	const free = Number(row.waived) === 1;
	const at = now.toISOString();
	const forKids = typeof row.kids_media === 'string';
	if (end.outcome === 'ready') {
		// A translation costs the video's minutes per language produced (the estimate it reserved)
		const used = row.kind === 'translate' ? Number(row.minutes_reserved) : end.minutesUsed;
		const set = "status = 'ready', lines_needing_review = ?, error = NULL, finished_at = ?, updated_at = ?";
		const setValues = [row.kind === 'translate' ? (end.linesNeedingReview ?? 0) : 0, at, at];
		if (!(await endJobWithMinutes(db(env), jobId, free ? 0 : used, free ? 'refund' : 'settle', { set, setValues, where, whereValues }, now))) return false;
		// Its own item, and those of older failed jobs for the same video and language: this one supersedes them (#2198).
		// The kids check's jobs are about the video whatever the language, and supersede only each other
		const older = await db(env)
			.prepare("SELECT id FROM caption_jobs WHERE video_id = ?1 AND (kids_media IS NOT NULL) = ?5 AND (?5 = 1 OR language = ?2) AND status = 'failed' AND created_at <= ?3 AND id <> ?4 ORDER BY created_at DESC LIMIT 49")
			.bind(row.video_id, row.language, row.created_at, jobId, forKids ? 1 : 0)
			.all<{ id: string }>();
		resolveNeedsAction(env as ErrorReporterEnv, ctx, [jobNeedsActionKey(jobId), ...(older.results ?? []).map((r) => jobNeedsActionKey(r.id))]);
	} else {
		const set = "status = 'failed', error = ?, finished_at = ?, updated_at = ?";
		if (!(await endJobWithMinutes(db(env), jobId, 0, 'refund', { set, setValues: [end.error, at, at], where, whereValues }, now))) return false;
	}
	await clearJobWork(env, jobId);
	if (!forKids) await endVersion(env, jobId);
	if (forKids) {
		// Nothing else follows from it: no translation, no Short suggestions, no message. The check that waits for it goes on
		// with the next minute's cron (kidsChecks.ts); one that had given up on it (Retry, Errors page) runs again
		if (end.outcome === 'ready') await reopenKidsCheckForTranscript(db(env) as never, row.video_id, jobId, now.getTime());
	} else if (row.kind === 'transcribe') {
		// Suggested Shorts waiting for these subtitles go ahead, or fail (AUN-SHORTS-SUGGEST §5.2)
		await resumeShortSuggestionRuns(env, { id: jobId, videoId: row.video_id, language: row.language, ...(row.version_id ? { versionId: row.version_id } : {}), ok: end.outcome === 'ready' }, now).catch((error) =>
			logger.error('[CaptionJobs] Could not resume the Short suggestions waiting on this job', { jobId, error: error instanceof Error ? error.message : String(error) }),
		);
		// Phase 2: a video that now has subtitles may be suggested from automatically (best-effort, never fails the job)
		if (end.outcome === 'ready') {
			await maybeAutoSuggestShortsById(env as never, row.video_id, now).catch(() => undefined);
		}
	}
	return true;
}

/** A failed run goes on as the same version; one that was deleted meanwhile, or that never had one, gets a new one. */
async function restartVersion(env: CaptionJobsEnv, job: JobRow): Promise<void> {
	await ensureVersions(versionsOf(env), job.video_id);
	const d1 = db(env);
	await d1.batch([
		d1.prepare("UPDATE caption_versions SET state = 'in_progress', error = NULL WHERE job_id = ? AND state = 'failed'").bind(job.id),
		d1.prepare('UPDATE caption_jobs SET version_id = NULL WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM caption_versions WHERE job_id = ?1)').bind(job.id),
		...attachRun(d1, job as JobFacts, captionVersionId(Date.now())),
	]);
}

/**
 * The admin's Retry of a failed job (Errors page): runs it again free of
 * charge (a platform failure, AUN-CAPTIONS §6.2), unless a newer job of the
 * same video and language is already active.
 */
export async function retryJob(env: CaptionJobsEnv, jobId: string, video: VideoObject | null, now = new Date()): Promise<CaptionJob> {
	const row = await readRow(env, jobId);
	if (!row) throw new CaptionJobHttpError(404, 'job_not_found');
	if (row.status !== 'failed') return toJob(row);
	if (!video) throw new CaptionJobHttpError(409, 'video_gone');
	const at = now.toISOString();
	const changed = await db(env)
		.prepare(
			`UPDATE caption_jobs SET status = 'queued', waived = 1, error = NULL, finished_at = NULL, progress_done = NULL, progress_total = NULL, audio_manifest_key = NULL, attempts = attempts + 1, lost_resends = 0, updated_at = ?
			 WHERE id = ? AND status = 'failed'
			   AND NOT EXISTS (SELECT 1 FROM caption_jobs o WHERE o.idempotency_key = caption_jobs.idempotency_key AND o.id != caption_jobs.id AND o.status NOT IN ('ready', 'failed', 'cancelled'))`,
		)
		.bind(at, jobId)
		.run();
	if ((changed.meta?.changes ?? 0) === 0) throw new CaptionJobHttpError(409, 'newer_job_active');
	let queued = (await readRow(env, jobId))!;
	if (typeof queued.kids_media !== 'string') {
		await restartVersion(env, queued);
		queued = (await readRow(env, jobId))!;
	}
	try {
		await dispatch(env, toJob(queued), Number(queued.attempts), video, now);
	} catch (error) {
		// A published source gone meanwhile fails the retry as source_missing (the creator's to fix)
		const missing = error instanceof CaptionJobHttpError && error.code === 'source_missing';
		await setStatus(env, jobId, { status: 'failed', error: missing ? 'source_missing' : 'failed', finished: true }, now);
		await endVersion(env, jobId);
		throw error;
	}
	return (await readJob(env, jobId))!;
}
