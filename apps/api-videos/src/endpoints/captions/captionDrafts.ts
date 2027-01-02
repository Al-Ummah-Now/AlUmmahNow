/**
 * Caption drafts (AUN-CAPTIONS §3.1, §3.3): a video's captions by language, for clients from before
 * caption versions (captionVersions.ts has the versions by id). Each works on the newest version
 * viewers do not see, else the newest.
 *
 *   GET    /api/videos/:videoId/captions/drafts                      one per language (summary)
 *   GET    /api/videos/:videoId/captions/drafts/:language            with its cues
 *   PUT    /api/videos/:videoId/captions/drafts/:language            save edited cues over baseVersion
 *   DELETE /api/videos/:videoId/captions/drafts/:language            delete it; 409 when it is the published one
 *   POST   /api/videos/:videoId/captions/drafts/:language/publish    publish baseVersion as the track
 *   GET    /api/videos/:videoId/captions/drafts/:language/download   as a file (WebVTT or SubRip), Quran filled
 *   POST   /api/videos/:videoId/review/transcript/claim               the review transcript → a new version (queued)
 *   POST   /api/videos/:videoId/captions/drafts/:language/transcript  an on-device transcript (desktop Studio, D10) → a new version (queued)
 *
 * Owner or a channel role with `video.edit`. Drafts are never shown to viewers.
 */
import { subtitleTrackFields } from '../../lib/answerFields';
import { Enumeration, Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { CAPTION_REQUEST_ID, featureGate, captionMarkerRanges, hasCaptionQuranMarkers, validateCaptionCues, validateOnDeviceTranscript, type CaptionCue, type CaptionDraft, type SubtitleTrack, type VideoObject } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { apiError } from '../../lib/api-error';
import { canOnVideo } from '../../lib/channelAccess';
import R2Repository from '../../lib/r2Repo';
import { clearStudioCaptionTimingReview } from '../../lib/videoWrites';
import { SubtitleService } from '../../lib/subtitles';
import Queue, { MessageType } from '../../lib/queue';
import { logger } from '../../lib/logger';
import { fillServedTrack, summariseVersion } from '../../lib/captions/drafts';
import { ensureVersions } from '../../lib/captions/versionAdopt';
import { CaptionVersionError, currentVersion, deleteVersion, publishVersion, readVersion, saveVersion, versionVtt, type CaptionVersionsEnv, type VersionRow } from '../../lib/captions/versions';
import { readTracks } from '../../lib/subtitles/tracks';
import { subtitleDownload, type SubtitleDownloadFormat } from '../../lib/captions/download';
import { editionFor } from '../../lib/quran/translations';
import { listClaims, reviewTranscriptKey, startClaim, transcriptAvailable } from '../../lib/captions/claim';

const Segment = z.union([
	z.object({ type: z.literal('speech'), text: z.string() }),
	z.object({
		type: z.literal('quran'),
		range: z.string().describe('surah:ayah:word-surah:ayah:word'),
		status: z.enum(['confirmed', 'context', 'basmala', 'review', 'accepted']),
		alternatives: z.array(z.string()).optional(),
		heard: z.string().optional().describe('What speech-to-text heard; never shown, kept for "Not Quran"'),
	}),
]);
export const Cue = z.object({ id: z.string(), startMs: z.number().int(), endMs: z.number().int(), segments: z.array(Segment), translationNeedsReview: z.literal(true).optional() });
const Summary = z.object({
	language: z.string(),
	version: z.number(),
	kind: z.enum(['source', 'translation']),
	origin: z.enum(['review_transcript', 'transcription', 'translation', 'on_device']),
	edited: z.boolean(),
	cues: z.number(),
	pendingQuran: z.number().describe('Quran suggestions not yet accepted'),
	linesNeedingReview: z.number().int().nonnegative(),
	updatedAt: z.string(),
	sourceLanguage: z.string().optional().describe('A machine translation: the language it was translated from'),
	publishedVersion: z.number().optional(),
	publishedAt: z.string().optional(),
	track: z.enum(['none', 'machine']).describe('Whether viewers see machine captions in this language'),
	creatorTrack: z.boolean().describe('Whether viewers see a file the creator uploaded in this language'),
});
const Draft = Summary.extend({
	cues: z.array(Cue),
	cueCount: z.number(),
	/** A translated draft with Quran spans: the Quran Foundation translation its viewers see there (the channel's, else the site's) */
	quranEdition: z.object({ name: z.string() }).nullable().optional(),
});
const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const params = z.object({ videoId: Str({ description: 'Video ID' }), language: Str({ description: 'ISO 639-1 code' }) });

type Access = { video: VideoObject } | { response: Response };

export async function editableVideo(c: AppContext, videoId: string, userId: string): Promise<Access> {
	const video = await new R2Repository<VideoObject>(c.env.videos).getObject(videoId);
	if (!video) return { response: c.json({ success: false, error: 'video_not_found' }, 404) };
	if (!(await canOnVideo(c.env as never, video, userId, 'video.edit'))) return { response: c.json({ success: false, error: 'forbidden' }, 403) };
	return { video };
}

export const captionsEnv = (c: AppContext) => c.env as unknown as CaptionVersionsEnv & { queue: { send(m: unknown): Promise<unknown> } };

/** What a version cannot do, as the caller hears it. Anything else is thrown on. */
export function versionFailure(c: AppContext, error: unknown, missing = 'version_not_found'): Response {
	if (!(error instanceof CaptionVersionError)) throw error;
	return apiError(c, error.status, error.code === 'version_not_found' ? missing : error.code, error.extra as never);
}

/** The cues of a request, or the 400 that says what is wrong with them. */
export function checkedCues(c: AppContext, input: unknown): CaptionCue[] | Response {
	const checked = validateCaptionCues(input);
	if (checked.ok) return (checked as Extract<typeof checked, { ok: true }>).cues;
	const failed = checked as Extract<typeof checked, { ok: false }>;
	return apiError(c, 400, failed.error, failed.cue !== undefined ? { cue: failed.cue } : undefined);
}

/** What viewers see in a language changed: the video's search text and pages follow (processor, VideoEdit). */
export async function announceCaptions(c: AppContext, video: VideoObject, userId: string, action: string, language: string): Promise<void> {
	await new Queue(c.env.queue).send(MessageType.VideoEdit, { videoId: video.id, userId, channelId: video.channelId, timestamp: new Date().toISOString(), action, language });
}

/** The edition a translation's Quran is shown in; null when it has none or is not a translation. */
export async function quranEditionOf(c: AppContext, video: VideoObject, file: CaptionDraft): Promise<{ name: string } | null> {
	const hasQuran = file.cues.some((cue) => cue.segments.some((s) => s.type === 'quran'));
	const edition = file.kind === 'translation' && hasQuran ? await editionFor(c.env as never, video.channelId, file.language) : null;
	return edition ? { name: edition.name } : null;
}

const validLanguage = (language: string) => new SubtitleService().validateLanguage(language);

export class CaptionDraftsList extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'List caption drafts of a video',
			request: { params: z.object({ videoId: Str({ description: 'Video ID' }) }) },
			responses: {
				'200': {
					description: 'Drafts, claims of the review transcript in progress or failed, and whether a review transcript can be claimed',
					content: {
						'application/json': {
							schema: z.object({
								success: z.literal(true),
								data: z.object({
									drafts: z.array(Summary),
									claims: z.array(z.object({ language: z.string(), status: z.enum(['queued', 'failed']), requestedAt: z.string(), error: z.string().optional() })),
									transcriptAvailable: z.boolean(),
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
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		const rows = await ensureVersions(captionsEnv(c), params.videoId);
		const [tracks, claims, transcript] = await Promise.all([
			readTracks(c.env.subtitles, params.videoId),
			listClaims(c.env.subtitles, params.videoId, rows),
			transcriptAvailable(c.env.MEDIA_PRIVATE, reviewTranscriptKey(access.video as never)),
		]);
		const languages = [...new Set(rows.map((r) => r.language.toLowerCase()))].sort();
		return c.json({
			success: true,
			data: {
				drafts: languages.flatMap((language) => currentVersion(rows, language) ?? []).map((row) => summariseVersion(row, tracks)),
				claims: claims.map(({ language, status, requestedAt, error }) => ({ language, status, requestedAt, ...(error ? { error } : {}) })),
				transcriptAvailable: transcript,
			},
		});
	}
}

/** The version a by-language request is about; null when the language has none. */
async function draftOf(c: AppContext, videoId: string, language: string): Promise<VersionRow | null> {
	return validLanguage(language) ? (currentVersion(await ensureVersions(captionsEnv(c), videoId), language) ?? null) : null;
}

export class CaptionDraftGet extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Get a caption draft with its cues',
			request: { params },
			responses: {
				'200': { description: 'The draft', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: Draft }) } } },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or draft', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		const row = await draftOf(c, params.videoId, params.language);
		if (!row) return apiError(c, 404, 'draft_not_found');
		try {
			const { file } = await readVersion(captionsEnv(c), params.videoId, row.id);
			const summary = summariseVersion(row, await readTracks(c.env.subtitles, params.videoId));
			return c.json({ success: true, data: { ...summary, version: file.version, cueCount: file.cues.length, cues: file.cues, quranEdition: await quranEditionOf(c, access.video, file) } });
		} catch (error) {
			return versionFailure(c, error, 'draft_not_found');
		}
	}
}

export class CaptionDraftSave extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Save edited cues of a caption draft',
			description: 'Saves over `baseVersion`, the version the editor loaded. 409 `draft_conflict` with the current version when it changed meanwhile.',
			request: {
				params,
				body: { content: { 'application/json': { schema: z.object({ baseVersion: z.number().int().min(1), cues: z.array(z.any()) }) } } },
			},
			responses: {
				'200': { description: 'Saved', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: Summary }) } } },
				'400': { description: 'Invalid cues', content: Err },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or draft', content: Err },
				'409': { description: 'The draft changed since it was loaded', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		const cues = checkedCues(c, body.cues);
		if (cues instanceof Response) return cues;
		const row = await draftOf(c, params.videoId, params.language);
		if (!row) return apiError(c, 404, 'draft_not_found');
		try {
			const saved = await saveVersion(captionsEnv(c), params.videoId, row.id, body.baseVersion, cues, userId);
			await clearStudioCaptionTimingReview(c.env.videos, params.videoId, access.video.userId);
			return c.json({ success: true, data: summariseVersion(saved, await readTracks(c.env.subtitles, params.videoId)) });
		} catch (error) {
			return versionFailure(c, error, 'draft_not_found');
		}
	}
}

export class CaptionDraftDelete extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Delete a caption draft',
			description: 'Deletes the newest version of the language viewers do not see. 409 `version_published` when the only one left is the published one (take it down with DELETE /subtitles/:language first).',
			request: { params },
			responses: {
				'200': { description: 'Deleted', content: { 'application/json': { schema: z.object({ success: z.literal(true) }) } } },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or draft', content: Err },
				'409': { description: '`version_published`: viewers see it', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		const row = await draftOf(c, params.videoId, params.language);
		if (!row) return apiError(c, 404, 'draft_not_found');
		try {
			await deleteVersion(captionsEnv(c), params.videoId, row.id);
		} catch (error) {
			return versionFailure(c, error, 'draft_not_found');
		}
		return c.json({ success: true });
	}
}

export class CaptionDraftPublish extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Publish a caption draft as the video\'s track',
			description:
				'Publishes `baseVersion` (409 `draft_conflict` if the draft changed). Quran the creator accepted shows the official text from Quran Foundation when served; unconfirmed suggestions show a reference with a quran.com link. It becomes the one track of the language; the one before, an uploaded file too, stays as a version of its own.',
			request: {
				params,
				body: { content: { 'application/json': { schema: z.object({ baseVersion: z.number().int().min(1), replaceUpload: z.boolean().optional().describe('Ignored: nothing is lost, the uploaded track stays as a version. Older clients send it.') }) } } },
			},
			responses: {
				'200': { description: 'Published', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ draft: Summary, track: z.any() }) }) } } },
				'400': { description: 'Nothing to publish', content: Err },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or draft', content: Err },
				'409': { description: 'The draft changed since it was loaded', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		const row = await draftOf(c, params.videoId, params.language);
		if (!row) return apiError(c, 404, 'draft_not_found');
		try {
			const { row: live, tracks } = await publishVersion(captionsEnv(c), { videoId: params.videoId, id: row.id, baseVersion: body.baseVersion, userId });
			await announceCaptions(c, access.video, userId, 'caption_publish', row.language);
			return c.json({ success: true, data: { draft: summariseVersion(live, tracks), track: publishedTrackOf(tracks, row.language) } });
		} catch (error) {
			return versionFailure(c, error, 'draft_not_found');
		}
	}
}

const publishedTrackOf = (tracks: readonly SubtitleTrack[], language: string) => {
	const track = tracks.find((t) => t.language.toLowerCase() === language.toLowerCase());
	return track && subtitleTrackFields(track);
};

/**
 * A version as a file for its editors (owner or `video.edit`), published or not: as publishing would
 * render it (Quran as markers), then filled exactly as a served track is — accepted spans with the
 * official text from our Quran Foundation copy (a translation with the channel's edition), unconfirmed
 * suggestions as references — unaltered, the attribution and edition inside the file. One video, one
 * version; built per request and never stored (QF 2026-11-22).
 */
export async function versionDownload(c: AppContext, video: VideoObject, id: string, format: SubtitleDownloadFormat, name: (file: CaptionDraft, row: VersionRow) => string): Promise<Response> {
	const { row, file } = await readVersion(captionsEnv(c), video.id, id);
	const vtt = await versionVtt(c.env.subtitles, row, file);
	if (!vtt.includes(' --> ')) return apiError(c, 400, 'draft_empty');

	const quran = hasCaptionQuranMarkers(vtt);
	const quranOn = quran && (await featureGate(c.env, 'quranText')).on;
	const translated = quranOn && file.kind === 'translation';
	const edition = translated ? await editionFor(c.env as never, video.channelId, file.language) : null;
	const filled = quran
		? await fillServedTrack(vtt, file.language, c.env.MEDIA_PRIVATE, translated && captionMarkerRanges(vtt).translation.length ? { env: c.env as never, edition } : undefined, quranOn)
		: vtt;
	const body = subtitleDownload(filled, format, quranOn ? { edition: translated ? edition : null } : null);
	return new Response(body, {
		status: 200,
		headers: {
			'Content-Type': format === 'srt' ? 'application/x-subrip; charset=utf-8' : 'text/vtt; charset=utf-8',
			'Content-Disposition': `attachment; filename="${name(file, row).replace(/[^\w.-]/g, '_')}.${format}"`,
			// Filled per request from a copy that must stay within 7 days of QF: never kept anywhere
			'Cache-Control': 'no-store',
		},
	});
}

export class CaptionDraftDownload extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Download a caption draft as a file',
			description:
				'The draft as it would be published, as an attachment (WebVTT or SubRip). Quran verse text the creator accepted is filled at download time from the Quran Foundation copy, unaltered, with the attribution and edition inside the file; unconfirmed suggestions are references. Owner or a channel role with `video.edit`. Never cached or stored. 400 `draft_empty` when no cue has text.',
			request: {
				params,
				query: z.object({ format: Enumeration({ description: 'File format', values: ['vtt', 'srt'], default: 'vtt' }) }),
			},
			responses: {
				'200': { description: 'The draft file (attachment)', content: { 'text/vtt': { schema: z.string() }, 'application/x-subrip': { schema: z.string() } } },
				'400': { description: 'Nothing in the draft yet', content: Err },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or draft', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		const row = await draftOf(c, params.videoId, params.language);
		if (!row) return apiError(c, 404, 'draft_not_found');
		try {
			return await versionDownload(c, access.video, row.id, ((query.format as string) || 'vtt') as SubtitleDownloadFormat, (file) => `${params.videoId}-${file.language}-draft-v${file.version}`);
		} catch (error) {
			return versionFailure(c, error, 'draft_not_found');
		}
	}
}

/** One per press of a button: the same one again is the same version (a double press, a request sent again). */
export const RequestId = z.string().regex(CAPTION_REQUEST_ID).optional().describe('One per press (a UUID): the same one again answers with the same run');
export const Replace = z.boolean().optional().describe('Ignored: a run always makes a new version. Older clients send it.');
const Queued = z.object({ status: z.literal('queued'), versionId: z.string().describe('The new version'), number: z.number().int().describe('Its number in the language') });

export class ReviewTranscriptClaim extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Use the automatic review transcript as a caption version',
			description:
				'Opt-in (VR11). Queues a job that turns the video review\'s transcript into a new caption version of `language`, with Quran shown only as references to the official text. 202 when queued; 404 `transcript_not_found` when the review media no longer hold one.',
			request: {
				params: z.object({ videoId: Str({ description: 'Video ID' }) }),
				body: { content: { 'application/json': { schema: z.object({ language: z.string().describe('The language spoken in the video'), requestId: RequestId, replace: Replace }) } } },
			},
			responses: {
				'202': { description: 'Queued', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: Queued }) } } },
				'400': { description: 'Unsupported language', content: Err },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video or no transcript', content: Err },
				'503': { description: 'Could not queue the job', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		if (!validLanguage(body.language)) return c.json({ success: false, error: 'unsupported_language' }, 400);
		const transcriptKey = reviewTranscriptKey(access.video as never);
		if (!(await transcriptAvailable(c.env.MEDIA_PRIVATE, transcriptKey))) return c.json({ success: false, error: 'transcript_not_found' }, 404);
		try {
			const row = await startClaim(captionsEnv(c), { videoId: params.videoId, language: body.language, requestedBy: userId, requestId: body.requestId, from: { source: 'review', transcriptKey: transcriptKey! } });
			return c.json({ success: true, data: { status: 'queued' as const, versionId: row.id, number: Number(row.number) } }, 202);
		} catch (error) {
			logger.error('[Captions] Claim could not be queued', { videoId: params.videoId, error: error instanceof Error ? error.message : String(error) });
			return apiError(c, 503, 'queue_unavailable');
		}
	}
}

const ENGINE_PROVIDER = /^[a-z0-9][a-z0-9.+-]{0,39}$/;
const ENGINE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/;

/** A timed piece of speech, or a Quran span the device matched: its reference only, never its words */
export const OnDeviceSegmentSchema = z.object({
	startMs: z.number(),
	endMs: z.number(),
	text: z.string().optional(),
	quran: z
		.object({
			range: z.string().describe('surah:ayah:word-surah:ayah:word'),
			status: z.enum(['confirmed', 'context', 'basmala', 'review']).optional(),
			alternatives: z.array(z.string()).optional(),
		})
		.optional()
		.describe('A Quran span matched on the device (no text with it)'),
});

export type OnDeviceSubmitOutcome =
	| { ok: true; segments: number; versionId: string; number: number }
	| { ok: false; status: 400 | 503; error: 'invalid_transcript' | 'queue_unavailable'; reason?: string; segment?: number };

/**
 * Checks an on-device transcript, stores it and queues the job that makes its version. Shared by
 * desktop Studio (the creator) and the admin importer (wiki TOOLS-ADMIN TA-7, `requestedBy` the admin).
 */
export async function submitOnDeviceTranscript(
	env: CaptionVersionsEnv & { queue: { send(m: unknown): Promise<unknown> } },
	d: { videoId: string; language: string; segments: unknown; engine: { provider: string; model?: string }; requestId?: string; requestedBy: string },
): Promise<OnDeviceSubmitOutcome> {
	if (!ENGINE_PROVIDER.test(d.engine.provider) || (d.engine.model !== undefined && !ENGINE_MODEL.test(d.engine.model))) {
		return { ok: false, status: 400, error: 'invalid_transcript', reason: 'engine' };
	}
	const checked = validateOnDeviceTranscript(d.segments);
	if (!checked.ok) {
		const failed = checked as Extract<typeof checked, { ok: false }>;
		return { ok: false, status: 400, error: 'invalid_transcript', reason: failed.error, ...(failed.segment !== undefined ? { segment: failed.segment } : {}) };
	}
	const segments = (checked as Extract<typeof checked, { ok: true }>).segments;
	const engine = { provider: d.engine.provider, ...(d.engine.model ? { model: d.engine.model } : {}) };
	try {
		const row = await startClaim(env, {
			videoId: d.videoId,
			language: d.language,
			requestedBy: d.requestedBy,
			requestId: d.requestId,
			from: { source: 'on_device', transcript: JSON.stringify({ videoId: d.videoId, segments }), engine },
		});
		logger.info('[Captions] On-device transcript queued', { videoId: d.videoId, language: d.language, versionId: row.id, segments: segments.length, engine: engine.provider });
		return { ok: true, segments: segments.length, versionId: row.id, number: Number(row.number) };
	} catch (error) {
		logger.error('[Captions] On-device transcript could not be queued', { videoId: d.videoId, error: error instanceof Error ? error.message : String(error) });
		return { ok: false, status: 503, error: 'queue_unavailable' };
	}
}

export class OnDeviceTranscriptSubmit extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Turn a transcript made on the creator\'s computer into a caption version',
			description:
				'D10: desktop Studio can transcribe on the creator\'s computer (free, Core\'s whisper.cpp). It sends the timed segments here; a queued job runs the same Quran matcher as server transcription and makes a new version of `language` (origin `on_device`), with Quran shown only as references to the official text. Uses no caption minutes. 202 when queued; 400 `invalid_transcript` (with `reason` and `segment`).',
			request: {
				params,
				body: {
					content: {
						'application/json': {
							schema: z.object({
								segments: z.array(OnDeviceSegmentSchema).describe('Timed speech, in order'),
								engine: z.object({ provider: z.string().describe('e.g. whisper.cpp'), model: z.string().optional().describe('e.g. large-v3-turbo-q5_0') }),
								requestId: RequestId,
								replace: Replace,
							}),
						},
					},
				},
			},
			responses: {
				'202': { description: 'Queued', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: Queued.extend({ segments: z.number() }) }) } } },
				'400': { description: 'Unsupported language or invalid transcript', content: Err },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'No such video', content: Err },
				'503': { description: 'Could not queue the job', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const access = await editableVideo(c, params.videoId, userId);
		if ('response' in access) return access.response;
		if (!validLanguage(params.language)) return c.json({ success: false, error: 'unsupported_language' }, 400);
		const out = await submitOnDeviceTranscript(captionsEnv(c), { videoId: params.videoId, language: params.language, segments: body.segments, engine: body.engine, requestId: body.requestId, requestedBy: userId });
		if (out.ok === false) {
			const { ok: _ok, status, ...error } = out;
			return c.json({ success: false, ...error }, status);
		}
		return c.json({ success: true, data: { status: 'queued' as const, segments: out.segments, versionId: out.versionId, number: out.number } }, 202);
	}
}
