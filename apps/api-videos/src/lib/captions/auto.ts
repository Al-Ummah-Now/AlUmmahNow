/**
 * Automatic captions (admin › Captions & translation › Transcription and Translation; shared-types
 * caption-settings.ts). Nobody asks for these and nobody is charged caption minutes: the platform's
 * caption budget pays, and jobs over budget wait like any other.
 *
 * - Auto-transcribe: when a video finishes processing (upload or import), a transcription job, if
 *   the video has no captions or drafts yet and is not longer than the admin's limit. The language
 *   is the admin's fixed language, or "auto-detect": Whisper names it on the first chunk.
 * - Auto-translate: once a machine transcript is ready, a translation into each language the admin
 *   marked automatic, up to the per-video language cap.
 *
 * Each step is a queued caption job with retry; a job that fails flags the admin with a Retry
 * (jobs.ts). A request that cannot even start flags the admin here, with a Retry that runs this
 * again (POST /internal/captions/auto { videoId, step, sourceLanguage? }).
 */
import { autoTranslateLanguages, reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv, type ExecutionContextLike, type VideoObject } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { hasCaptions } from './versionAdopt';
import { AUTO_CAPTIONS_REQUESTER, CaptionJobHttpError, readCaptionSettings, requestCaptionJob, requestTranslationJob, translatedLanguages, type CaptionJobsEnv, type CaptionSettings } from './jobs';

type Ctx = ExecutionContextLike | undefined;

export const autoCaptionsNeedsActionKey = (videoId: string, step: 'transcribe' | 'translate') => `caption-auto:${step}:${videoId}`;

/** Codes that mean "nothing to do", not a failure. */
const QUIET = new Set(['draft_exists', 'video_not_ready', 'language_cap', 'language_not_offered', 'same_language', 'translation_paused', 'source_missing', 'source_is_translation', 'version_not_found']);

function flag(env: CaptionJobsEnv, ctx: Ctx, videoId: string, step: 'transcribe' | 'translate', reason: string, extra: Record<string, string | number | boolean> = {}): void {
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key: autoCaptionsNeedsActionKey(videoId, step),
		source: 'queue',
		title: step === 'transcribe' ? 'Automatic transcription could not start' : 'Automatic translation could not start',
		message: reason.slice(0, 500),
		itemType: 'video',
		itemId: videoId,
		retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/auto', body: { videoId, step, ...(typeof extra.sourceLanguage === 'string' ? { sourceLanguage: extra.sourceLanguage } : {}) } },
		retryLabel: 'Try again',
		extra,
	});
}

/** Auto-detect starts from the creator's language (or Arabic) and Whisper corrects it on the first chunk. */
export const firstGuessLanguage = (video: Pick<VideoObject, 'language'>, settings: CaptionSettings): string =>
	video.language && settings.translation.languages.some((l) => l.code === video.language) ? video.language : 'ar';

const codeOf = (error: unknown) => (error instanceof CaptionJobHttpError ? error.code : error instanceof Error ? error.message : String(error));

/**
 * A video finished processing: start its automatic transcription when the admin turned it on.
 * Never throws (the processing announcement must not retry because of captions); returns what it did.
 */
export async function autoTranscribe(env: CaptionJobsEnv & { subtitles?: unknown }, video: VideoObject, ctx: Ctx, opts: { throwOnFailure?: boolean } = {}): Promise<'off' | 'skipped' | 'started' | 'failed'> {
	try {
		const settings = await readCaptionSettings(env);
		const t = settings.transcription;
		if (!t.autoTranscribe) return 'off';
		const seconds = Number(video.duration) || 0;
		// No known length yet: wait for one. Longer than the admin's own limit, when they set one (none by default)
		if (!seconds || (t.maxVideoMinutes !== null && seconds > t.maxVideoMinutes * 60)) {
			logger.info('[AutoCaptions] Not transcribed automatically: length', { videoId: video.id, seconds, maxMinutes: t.maxVideoMinutes });
			return 'skipped';
		}
		if (video.hasSubtitles || video.subtitles?.length) return 'skipped';
		if (await hasCaptions(env as never, video.id)) return 'skipped';
		const language = t.sourceLanguage !== 'auto' ? t.sourceLanguage : firstGuessLanguage(video, settings);
		const out = await requestCaptionJob(env, { video, userId: AUTO_CAPTIONS_REQUESTER, roles: null, language, onlyIfNone: true, waive: true });
		if ('job' in out) {
			logger.info('[AutoCaptions] Transcription started', { videoId: video.id, jobId: out.job.id, language, detect: t.sourceLanguage === 'auto' });
			resolveNeedsAction(env as ErrorReporterEnv, ctx, autoCaptionsNeedsActionKey(video.id, 'transcribe'));
			return 'started';
		}
		return 'skipped';
	} catch (error) {
		const code = codeOf(error);
		if (QUIET.has(code)) return 'skipped';
		logger.error('[AutoCaptions] Transcription could not start', { videoId: video.id, error: code });
		if (opts.throwOnFailure) throw error;
		flag(env, ctx, video.id, 'transcribe', `The automatic transcription of this video could not start (${code}).`, { error: code });
		return 'failed';
	}
}

/**
 * A machine transcript in `sourceLanguage` is ready (or an import brought one): translate it into
 * the admin's automatic languages, within the per-video cap. `sourceVersionId`: the version the run
 * made, whatever viewers see. A language that has captions is left alone. Returns the languages started.
 */
export async function autoTranslate(env: CaptionJobsEnv, video: VideoObject, sourceLanguage: string, ctx: Ctx, opts: { throwOnFailure?: boolean; sourceVersionId?: string } = {}): Promise<string[]> {
	const started: string[] = [];
	let settings;
	try {
		settings = await readCaptionSettings(env);
	} catch (error) {
		logger.error('[AutoCaptions] Settings unreadable; no automatic translation', { videoId: video.id, error: codeOf(error) });
		if (opts.throwOnFailure) throw error;
		return started;
	}
	if (!settings.translation.enabled) return started;
	const wanted = autoTranslateLanguages(settings).filter((l) => l !== sourceLanguage);
	if (!wanted.length) return started;
	const have = new Set(await translatedLanguages(env, video.id));
	const room = Math.max(0, settings.translation.maxLanguagesPerVideo - have.size);
	const todo = wanted.filter((l) => !have.has(l)).slice(0, room);
	if (todo.length < wanted.filter((l) => !have.has(l)).length) logger.info('[AutoCaptions] Language cap reached', { videoId: video.id, max: settings.translation.maxLanguagesPerVideo });
	const failures: string[] = [];
	for (const language of todo) {
		try {
			const out = await requestTranslationJob(env, { video, userId: AUTO_CAPTIONS_REQUESTER, roles: null, sourceLanguage, sourceVersionId: opts.sourceVersionId, language, onlyIfNone: true, waive: true });
			if ('job' in out) started.push(language);
		} catch (error) {
			const code = codeOf(error);
			if (!QUIET.has(code)) failures.push(`${language}: ${code}`);
		}
	}
	if (failures.length) {
		logger.error('[AutoCaptions] Translations could not start', { videoId: video.id, failures });
		if (opts.throwOnFailure) throw new Error(failures.join(', '));
		flag(env, ctx, video.id, 'translate', `Automatic translation from ${sourceLanguage} could not start for: ${failures.join(', ')}.`, { sourceLanguage, failures: failures.join(', ') });
	} else {
		resolveNeedsAction(env as ErrorReporterEnv, ctx, autoCaptionsNeedsActionKey(video.id, 'translate'));
	}
	if (started.length) logger.info('[AutoCaptions] Translations started', { videoId: video.id, from: sourceLanguage, languages: started });
	return started;
}
