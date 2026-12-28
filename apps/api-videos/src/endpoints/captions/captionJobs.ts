/**
 * On-demand transcription (AUN-CAPTIONS §5.1): a creator asks for captions of a
 * video in the language spoken in it; the job runs in the background and ends
 * with a new caption version the creator reviews (captionVersions.ts).
 *
 *   POST /api/videos/:videoId/captions/jobs                  { language, requestId? } start; every press is a new version
 *   GET  /api/videos/:videoId/captions/jobs                  recent jobs of the video
 *   POST /api/videos/:videoId/captions/jobs/:jobId/cancel    cancel; the minutes come back
 *   GET  /api/videos/:videoId/captions/minutes               caption minutes left for this video's channel
 *   POST /api/videos/:videoId/captions/translations          { sourceLanguage, languages[], sourceVersionId?, requestId? } translate a version (§5.7):
 *                                                            the one picked, else the published one, else the newest
 *
 * Owner or a channel role with `video.edit`. Minutes come from the channel
 * owner's creator tier and admin grants (lib/captions/minutes.ts); 402
 * `upgrade_required` when they would run out.
 */
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { normalizeSubtitleLanguage, CAPTION_JOB_ERRORS, CAPTION_JOB_KINDS, CAPTION_JOB_STATUSES, CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS, CAPTION_TRANSLATION_SOURCES, CAPTION_MINUTES_ENTITLEMENT, captionMinutesCanStart, captionMinutesFor, isOfferedTargetLanguage } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { SubtitleService } from '../../lib/subtitles';
import { featureOff } from '../../lib/features/off';
import { captionFeatureFor } from '../../lib/features';
import { CaptionJobHttpError, cancelJob, checkLanguageCap, listJobs, minutesForVideo, readCaptionSettings, readJob, requestCaptionJob, requestTranslationJob, translatedLanguages } from '../../lib/captions/jobs';
import { CaptionMinutesError } from '../../lib/captions/minutes';
import { logger } from '../../lib/logger';
import { Replace, RequestId, editableVideo } from './captionDrafts';
import { apiError } from '../../lib/api-error';

const Job = z.object({
	id: z.string(),
	videoId: z.string(),
	kind: z.enum(CAPTION_JOB_KINDS).describe('transcribe: speech to a version; translate: a version into another language'),
	versionId: z.string().optional().describe('The caption version it makes (GET /captions/versions); absent on a run that ended before versions'),
	language: z.string().describe("The version's language (spoken, or the translation's target)"),
	sourceLanguage: z.string().nullable().describe('translate: the source language'),
	sourceVersionId: z.string().optional().describe('translate: the version it is made from'),
	sourceVersion: z.number().nullable().describe('translate: which save of the source was translated'),
	source: z
		.enum(CAPTION_TRANSLATION_SOURCES)
		.nullable()
		.describe('translate: `published` when the source was read as viewers see it or as it was when the run started, `draft` for runs from before versions; null for transcribe'),
	replace: z.boolean().describe('Means nothing any more: a run always makes a new version'),
	status: z.enum(CAPTION_JOB_STATUSES),
	progress: z.object({ done: z.number(), total: z.number() }).nullable().describe('Audio chunks transcribed'),
	minutesReserved: z.number(),
	minutesCharged: z.number().nullable(),
	linesNeedingReview: z.number().int().positive().optional(),
	waived: z.boolean().describe('Run again by an admin free of charge'),
	error: z.enum(CAPTION_JOB_ERRORS).nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
	finishedAt: z.string().nullable(),
});
export const Usage = z.object({
	period: z.string().describe('UTC month, YYYY-MM'),
	resetsAt: z.string().describe("When the month's allowance starts again"),
	unlimited: z.boolean(),
	via: z.enum(['tier', 'super_admin', 'none']),
	tierMinutes: z.number().describe("The creator tier's minutes per month"),
	monthGranted: z.number().describe('Minutes an admin granted for this month'),
	monthLimit: z.number().nullable().describe('tierMinutes + monthGranted; null when unlimited'),
	monthUsed: z.number().describe('Spent or held by running jobs this month'),
	packsRemaining: z.number().describe('Minutes left on "until used" grants'),
	overdraft: z.number().describe('Minutes charged past the allowance and grants; the next month and grants pay it down'),
	held: z.number().describe('Minutes charged to jobs still running (included above)'),
	remaining: z.number().nullable().describe('The balance, below 0 by the overdraft; a job may start while it is above 0; null when unlimited'),
	warning: z.boolean().describe("80% of the month's allowance is spent, or the balance is below 0"),
});
const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const videoParams = z.object({ videoId: Str({ description: 'Video ID' }) });

type RolesAuth = { payload?: { roles?: string[] } } | undefined;
const rolesOf = (c: AppContext) => (c.get('auth' as never) as RolesAuth)?.payload?.roles;

/** Strips the internal fields of a job for the Studio. */
const publicJob = ({ subjectId: _s, requestedBy: _r, channelId: _c, provider: _p, model: _m, detectLanguage: _d, ...job }: Awaited<ReturnType<typeof listJobs>>[number]) => job;

function failure(c: AppContext, error: unknown) {
	// Switched off since the page loaded: hidden, answered quietly
	if (error instanceof CaptionJobHttpError && error.code === 'translation_paused') return featureOff(c);
	if (error instanceof CaptionJobHttpError || error instanceof CaptionMinutesError) {
		return c.json({ success: false, error: error instanceof CaptionJobHttpError ? error.code : error.message }, error.status as 400);
	}
	logger.error('[CaptionJobs] Request failed', { error: error instanceof Error ? error.message : String(error) });
	return c.json({ success: false, error: 'internal_error' }, 500);
}

export class CaptionJobCreate extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Transcribe a video into a new caption version',
			description:
				'Starts a background job that transcribes the language spoken in the video; Quran recitation is written from the official text. ' +
				'Always a new version, which never changes or replaces another; nothing is published. The same `requestId` again returns the same job (200). ' +
				'Without a `requestId` (older clients), asking again while a job of the same language runs returns that job (200). ' +
				'Reserves `ceil(duration in minutes)` caption minutes; a failed or canceled job gives them back. ' +
				'402 `upgrade_required` when the balance is 0 or below. ' +
				'The estimate is charged at the start and may take the balance below 0: a started job always runs to the end.',
			request: {
				params: videoParams,
				body: { content: { 'application/json': { schema: z.object({ language: Str({ description: 'ISO 639-1 code of the speech' }), requestId: RequestId, replace: Replace }) } } },
			},
			responses: {
				'200': { description: 'This press already started a job (or, without `requestId`, one of this language runs)', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ job: Job, existing: z.literal(true) }) }) } } },
				'202': { description: 'Started', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ job: Job, existing: z.literal(false) }) }) } } },
				'400': { description: 'Unsupported language', content: Err },
				'402': {
					description: 'Not enough caption minutes',
					content: {
						'application/json': {
							schema: z.object({ success: z.literal(false), error: z.literal('upgrade_required'), entitlement: z.literal(CAPTION_MINUTES_ENTITLEMENT), minutesNeeded: z.number(), usage: Usage }),
						},
					},
				},
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'Video not found', content: Err },
				'409': { description: '`video_not_ready`', content: Err },
				'503': { description: 'Could not start the job; nothing was charged', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		const language = body.language.toLowerCase();
		if (!new SubtitleService().validateLanguage(language)) return c.json({ success: false, error: 'unsupported_language' }, 400);
		try {
			// Off, unconfigured or no caption minutes in the owner's plan: hidden in Studio (404 feature_off)
			if (!(await captionFeatureFor(c.env as never, 'transcribe', { userId, roles: rolesOf(c), channelOwnerId: access.video.userId }))) return featureOff(c, 'captionsTranscribe');
			const outcome = await requestCaptionJob(c.env as never, { video: access.video, userId, roles: rolesOf(c), language, requestId: body.requestId });
			if ('refused' in outcome) {
				return c.json({ success: false, error: 'upgrade_required', entitlement: CAPTION_MINUTES_ENTITLEMENT, minutesNeeded: outcome.minutes, usage: outcome.usage }, 402);
			}
			return c.json({ success: true, data: { job: publicJob(outcome.job), existing: outcome.existing } }, outcome.existing ? 200 : 202);
		} catch (error) {
			return failure(c, error);
		}
	}
}

export class CaptionJobsList extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'List transcription jobs of a video',
			request: { params: videoParams },
			responses: {
				'200': { description: 'Newest first (20)', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ jobs: z.array(Job) }) }) } } },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'Video not found', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		try {
			return c.json({ success: true, data: { jobs: (await listJobs(c.env as never, params.videoId)).map(publicJob) } });
		} catch (error) {
			return failure(c, error);
		}
	}
}

export class CaptionJobCancel extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Cancel a transcription job',
			description: 'Gives back its reserved minutes. A job that already ended is returned unchanged; one writing its draft is 409 `job_finishing` (cancellable after 90 minutes without progress).',
			request: { params: videoParams.extend({ jobId: Str({ description: 'Job ID' }) }) },
			responses: {
				'200': { description: 'The job', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ job: Job }) }) } } },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or job', content: Err },
				'409': { description: '`job_finishing`: the draft is being written', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		try {
			// The kids check's own job is not the creator's to see or stop
			if ((await readJob(c.env as never, params.jobId))?.origin === 'kids_check') throw new CaptionJobHttpError(404, 'job_not_found');
			return c.json({ success: true, data: { job: publicJob(await cancelJob(c.env as never, params.videoId, params.jobId)) } });
		} catch (error) {
			return failure(c, error);
		}
	}
}

export class CaptionMinutesGet extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Caption minutes for transcribing this video',
			description: "The usage of the channel owner's minutes this month, and what transcribing this video would take.",
			request: { params: videoParams },
			responses: {
				'200': {
					description: 'Usage',
					content: {
						'application/json': {
							schema: z.object({
								success: z.literal(true),
								data: z.object({
									usage: Usage,
									minutesNeeded: z.number().nullable(),
									translation: z.object({
										languages: z.array(z.string()).describe("The languages captions may be translated into, in the admin's order"),
										maxLanguages: z.number().int().describe('Most translation languages one video may have'),
										existing: z.array(z.string()).describe('The languages this video is already (being) translated into'),
									}),
								}),
							}),
						},
					},
				},
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'Video not found', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		try {
			if (!(await captionFeatureFor(c.env as never, 'translate', { userId, roles: rolesOf(c), channelOwnerId: access.video.userId }))) return featureOff(c, 'captionsTranslate');
			const usage = await minutesForVideo(c.env as never, access.video, userId, rolesOf(c));
			const duration = access.video.duration;
			const [settings, existing] = await Promise.all([readCaptionSettings(c.env as never), translatedLanguages(c.env as never, access.video.id)]);
			const translation = { languages: settings.translation.languages.map((l) => l.code), maxLanguages: settings.translation.maxLanguagesPerVideo, existing };
			return c.json({ success: true, data: { usage, minutesNeeded: typeof duration === 'number' && duration > 0 ? captionMinutesFor(duration, 1) : null, translation } });
		} catch (error) {
			return failure(c, error);
		}
	}
}

/** Upper bound of one request's target languages; the admin's per-video cap (caption settings) is the real limit. */
export const MAX_TRANSLATION_TARGETS = CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS.max;

export class CaptionTranslateCreate extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Translate a caption version into other languages',
			description:
				'Starts one background job per target language over `sourceVersionId` as it is now (the creator\'s corrected text), copied when the job starts. ' +
				'Without `sourceVersionId` the source is the published version of `sourceLanguage`, else its newest. ' +
				'Each is a new machine-translated version the creator reviews and publishes; the same `requestId` again returns the same jobs. ' +
				'Quran is never machine-translated: Quran spans stay references and the player shows the official translation of the channel\'s edition. ' +
				'Each language reserves `ceil(duration in minutes)` caption minutes; 402 `upgrade_required` refuses the whole request (nothing starts). ' +
				'400 `language_not_offered` when the admin does not offer that language; 409 `language_cap` (with `max`) when the video would have more translation languages than the admin allows. ' +
				'404 `source_missing` when the source language has no captions, `version_not_found` when the video has no version `sourceVersionId`; 400 `source_language_mismatch` when that version is in another language; 503 `translation_paused` while an admin has it switched off.',
			request: {
				params: videoParams,
				body: {
					content: {
						'application/json': {
							schema: z.object({
								sourceLanguage: Str({ description: 'The source language' }),
								sourceVersionId: z.string().optional().describe('The version to translate; default: the published one, else the newest'),
								languages: z.array(z.string()).min(1).max(MAX_TRANSLATION_TARGETS),
								requestId: RequestId,
								replace: Replace,
							}),
						},
					},
				},
			},
			responses: {
				'202': { description: 'Started (or already running)', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ jobs: z.array(Job) }) }) } } },
				'400': { description: 'Unsupported or same language', content: Err },
				'402': { description: 'Not enough caption minutes', content: Err },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'Video not found; `source_missing`: no captions in the source language; `version_not_found`', content: Err },
				'409': { description: '`source_is_translation` (the source is itself a machine translation), `version_not_ready` or `language_cap`', content: Err },
				'503': { description: 'Translation is paused or could not start; nothing was charged', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		const service = new SubtitleService();
		const sourceLanguage = normalizeSubtitleLanguage(body.sourceLanguage);
		const languages: string[] = [...new Set((body.languages as string[]).map((l) => l.toLowerCase()))];
		if (!sourceLanguage || !languages.every((l) => service.validateLanguage(l))) return c.json({ success: false, error: 'unsupported_language' }, 400);
		if (languages.includes(sourceLanguage.split('-')[0])) return c.json({ success: false, error: 'same_language' }, 400);
		try {
			if (!(await captionFeatureFor(c.env as never, 'translate', { userId, roles: rolesOf(c), channelOwnerId: access.video.userId }))) return featureOff(c, 'captionsTranslate');
			const usage = await minutesForVideo(c.env as never, access.video, userId, rolesOf(c));
			const duration = access.video.duration;
			const each = typeof duration === 'number' && duration > 0 ? captionMinutesFor(duration, 1) : 1;
			if (!captionMinutesCanStart(usage)) {
				return c.json({ success: false, error: 'upgrade_required', entitlement: CAPTION_MINUTES_ENTITLEMENT, minutesNeeded: each * languages.length, usage }, 402);
			}
			// The admin's language list and per-video cap, checked for the whole request before anything starts
			const settings = await readCaptionSettings(c.env as never);
			const unoffered = languages.find((l) => !isOfferedTargetLanguage(settings, l));
			if (unoffered) return apiError(c, 400, 'language_not_offered', { language: unoffered });
			try {
				await checkLanguageCap(c.env as never, params.videoId, languages, settings.translation.maxLanguagesPerVideo);
			} catch (error) {
				if (error instanceof CaptionJobHttpError && error.code === 'language_cap') return apiError(c, 409, 'language_cap', error.extra);
				throw error;
			}
			const started: Awaited<ReturnType<typeof requestTranslationJob>>[] = [];
			for (const language of languages) {
				let outcome: Awaited<ReturnType<typeof requestTranslationJob>>;
				try {
					outcome = await requestTranslationJob(c.env as never, { video: access.video, userId, roles: rolesOf(c), sourceLanguage, language, sourceVersionId: body.sourceVersionId, requestId: body.requestId });
				} catch (error) {
					// No partial surprises: the jobs this request started are cancelled and refunded
					await this.undo(c, params.videoId, started);
					throw error;
				}
				if ('refused' in outcome) {
					await this.undo(c, params.videoId, started);
					return c.json({ success: false, error: 'upgrade_required', entitlement: CAPTION_MINUTES_ENTITLEMENT, minutesNeeded: each * languages.length, usage: outcome.usage }, 402);
				}
				started.push(outcome);
			}
			return c.json({ success: true, data: { jobs: started.map((o) => publicJob((o as { job: Parameters<typeof publicJob>[0] }).job)) } }, 202);
		} catch (error) {
			return failure(c, error);
		}
	}

	private async undo(c: AppContext, videoId: string, started: Awaited<ReturnType<typeof requestTranslationJob>>[]) {
		for (const o of started) {
			if ('job' in o && !o.existing) await cancelJob(c.env as never, videoId, o.job.id).catch((e) => logger.warn('[CaptionJobs] Could not undo a translate job', { jobId: o.job.id, error: e instanceof Error ? e.message : String(e) }));
		}
	}
}
