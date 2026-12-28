/**
 * Caption versions (AUN-CAPTIONS; lib/captions/versions.ts): every transcription, translation, upload
 * and import of a video, each with its own id.
 *
 *   GET    /api/videos/:videoId/captions/versions?language=                  newest first
 *   GET    /api/videos/:videoId/captions/versions/:versionId                 one with its cues
 *   PUT    /api/videos/:videoId/captions/versions/:versionId                 save edited cues over baseVersion
 *   DELETE /api/videos/:videoId/captions/versions/:versionId                 delete it; 409 when it is published
 *   POST   /api/videos/:videoId/captions/versions/:versionId/publish         make it the one viewers see
 *   POST   /api/videos/:videoId/captions/versions/:versionId/unpublish       take it down; it stays as a version
 *   GET    /api/videos/:videoId/captions/versions/:versionId/download        as a file, Quran filled
 *
 * Owner or a channel role with `video.edit`: versions are never shown to viewers, by id or otherwise.
 */
import { Enumeration, Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { CAPTION_VERSION_ID, CAPTION_VERSION_KINDS, CAPTION_VERSION_STATES } from '@al-ummah/shared-types';
import { AuthenticatedRoute, type AppContext } from '../../base';
import { apiError } from '../../lib/api-error';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { ensureVersions } from '../../lib/captions/versionAdopt';
import { creatorNames, deleteVersion, describeVersion, publishVersion, readVersion, saveVersion, toVersion, unpublishVersion } from '../../lib/captions/versions';
import type { SubtitleDownloadFormat } from '../../lib/captions/download';
import { clearStudioCaptionTimingReview } from '../../lib/videoWrites';
import { Cue, announceCaptions, captionsEnv, checkedCues, editableVideo, quranEditionOf, versionDownload, versionFailure } from './captionDrafts';

const Version = z.object({
	id: z.string().describe('Permanent id: `cv_` and a ULID'),
	number: z.number().int().describe('"Version 3": counts up per video and language'),
	videoId: z.string(),
	language: z.string(),
	kind: z.enum(CAPTION_VERSION_KINDS).describe('How it was made. device: a transcript from the creator\'s computer; review: the video review\'s transcript'),
	version: z.number().int().describe('Goes up on every save: what `baseVersion` is checked against. 0 until there is text'),
	state: z.enum(CAPTION_VERSION_STATES),
	error: z.string().optional().describe('failed: why, as in the job'),
	edited: z.boolean(),
	cues: z.number().int().describe('How many lines'),
	pendingQuran: z.number().int().describe('Quran suggestions not yet accepted'),
	linesNeedingReview: z.number().int(),
	createdAt: z.string(),
	updatedAt: z.string(),
	createdBy: z.object({ id: z.string(), name: z.string() }).optional().describe('Absent for automatic runs'),
	jobId: z.string().optional(),
	sourceVersionId: z.string().optional().describe('A translation: the version it was made from (it may have been deleted since)'),
	sourceLanguage: z.string().optional(),
	sourceNumber: z.number().int().optional(),
	published: z.boolean().describe('Whether it is the one viewers see in its language'),
	publishedAt: z.string().optional(),
	publishedVersion: z.number().int().optional().describe('The save viewers see: lower than `version` when it was edited since'),
});
const Detail = Version.extend({
	cues: z.array(Cue),
	cueCount: z.number().int(),
	quranEdition: z.object({ name: z.string() }).nullable().optional().describe('A translation with Quran: the Quran Foundation translation its viewers see there'),
});
const Err = { 'application/json': { schema: z.object({ success: z.literal(false), error: z.string() }) } };
const videoParams = z.object({ videoId: Str({ description: 'Video ID' }) });
const params = videoParams.extend({ versionId: z.string().describe('Version id') });
const refusals = {
	'403': { description: 'Not allowed', content: Err },
	'404': { description: 'No such video, or `version_not_found`: the video has no version with this id', content: Err },
};
const one = (description: string) => ({ '200': { description, content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ version: Version }) }) } } } });

abstract class VersionRoute extends AuthenticatedRoute {
	/** The video when the caller may edit it and the id can be a version's; else the refusal. */
	protected async open(c: AppContext, p: { videoId: string; versionId: string }) {
		const access = await editableVideo(c, p.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		if (!CAPTION_VERSION_ID.test(p.versionId)) return apiError(c, 404, 'version_not_found');
		return access.video;
	}
}

export class CaptionVersionsList extends AuthenticatedRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'List the caption versions of a video',
			description: 'Every transcription, translation, upload and import, newest first, with the runs at work (`in_progress`) and those that failed. At most one per language is `published`: the one viewers see.',
			request: { params: videoParams, query: z.object({ language: Str({ description: 'Only this language' }).optional() }) },
			responses: {
				'200': { description: 'The versions', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: z.object({ versions: z.array(Version) }) }) } } },
				'403': { description: 'Not allowed', content: Err },
				'404': { description: 'Video not found', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		const access = await editableVideo(c, params.videoId, this.getUserId(c));
		if ('response' in access) return access.response;
		try {
			const language = (query.language as string | undefined)?.toLowerCase();
			const rows = (await ensureVersions(captionsEnv(c), params.videoId)).filter((r) => !language || r.language.toLowerCase() === language);
			const names = await creatorNames(captionsEnv(c), rows.map((r) => r.created_by));
			c.header('Cache-Control', 'private, no-store');
			return c.json({ success: true, data: { versions: rows.map((r) => toVersion(r, names)) } });
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}

export class CaptionVersionGet extends VersionRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Get a caption version with its cues',
			request: { params },
			responses: {
				'200': { description: 'The version', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: Detail }) } } },
				...refusals,
				'409': { description: '`version_not_ready`: its run has not finished, or failed', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const video = await this.open(c, params);
		if (video instanceof Response) return video;
		try {
			const { row, file } = await readVersion(captionsEnv(c), params.videoId, params.versionId);
			c.header('Cache-Control', 'private, no-store');
			return c.json({
				success: true,
				data: { ...(await describeVersion(captionsEnv(c), row)), version: file.version, cues: file.cues, cueCount: file.cues.length, quranEdition: await quranEditionOf(c, video, file) },
			});
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}

export class CaptionVersionSave extends VersionRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Save edited cues of a caption version',
			description: 'Changes this version only. Saves over `baseVersion`, the `version` the editor loaded; 409 `draft_conflict` with the current `version` when it changed meanwhile. What viewers see stays as it was published until it is published again.',
			request: {
				params,
				body: { content: { 'application/json': { schema: z.object({ baseVersion: z.number().int().min(1), cues: z.array(z.any()) }) } } },
			},
			responses: {
				'200': { description: 'Saved', content: { 'application/json': { schema: z.object({ success: z.literal(true), data: Version }) } } },
				'400': { description: 'Invalid cues', content: Err },
				...refusals,
				'409': { description: '`draft_conflict`: it changed since it was loaded', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const video = await this.open(c, params);
		if (video instanceof Response) return video;
		const cues = checkedCues(c, body.cues);
		if (cues instanceof Response) return cues;
		try {
			const row = await saveVersion(captionsEnv(c), params.videoId, params.versionId, body.baseVersion, cues, this.getUserId(c));
			await clearStudioCaptionTimingReview(c.env.videos, params.videoId, video.userId);
			return c.json({ success: true, data: await describeVersion(captionsEnv(c), row) });
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}

export class CaptionVersionDelete extends VersionRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Delete a caption version',
			description: 'For good. The published one is refused: publish another or take it down first. Translations made from it stay. A run at work is canceled instead (POST /captions/jobs/:jobId/cancel).',
			request: { params },
			responses: {
				'200': { description: 'Deleted', content: { 'application/json': { schema: z.object({ success: z.literal(true) }) } } },
				...refusals,
				'409': { description: '`version_published`: viewers see it; `version_in_progress`: its run is at work', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const video = await this.open(c, params);
		if (video instanceof Response) return video;
		try {
			await deleteVersion(captionsEnv(c), params.videoId, params.versionId);
			return c.json({ success: true });
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}

export class CaptionVersionPublish extends VersionRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Publish a caption version',
			description:
				'Makes `baseVersion` of it the one track viewers see in its language, in place of the one before, which stays as a version. 409 `draft_conflict` when it changed since. Quran the creator accepted shows the official text from Quran Foundation when served; unconfirmed suggestions show a reference with a quran.com link.',
			request: { params, body: { content: { 'application/json': { schema: z.object({ baseVersion: z.number().int().min(1) }) } } } },
			responses: {
				...one('Published'),
				'400': { description: '`draft_empty`: no line has text', content: Err },
				...refusals,
				'409': { description: '`draft_conflict`: it changed since it was loaded; `version_not_ready`: its run has not finished', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const video = await this.open(c, params);
		if (video instanceof Response) return video;
		try {
			const { row } = await publishVersion(captionsEnv(c), { videoId: params.videoId, id: params.versionId, baseVersion: body.baseVersion, userId });
			await announceCaptions(c, video, userId, 'caption_publish', row.language);
			return c.json({ success: true, data: { version: await describeVersion(captionsEnv(c), row) } });
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}

export class CaptionVersionUnpublish extends VersionRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Take a caption version down',
			description: 'Viewers have no captions in its language until a version is published; the version stays. One that is not published stays as it is.',
			request: { params },
			responses: { ...one('Taken down'), ...refusals },
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const video = await this.open(c, params);
		if (video instanceof Response) return video;
		try {
			const { row } = await unpublishVersion(captionsEnv(c), params.videoId, params.versionId);
			await announceCaptions(c, video, userId, 'caption_unpublish', row.language);
			return c.json({ success: true, data: { version: await describeVersion(captionsEnv(c), row) } });
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}

export class CaptionVersionDownload extends VersionRoute {
	schema = addAuthToSchema(
		{
			tags: ['Captions'],
			summary: 'Download a caption version as a file',
			description:
				'The version as it is or would be published, as an attachment (WebVTT or SubRip). Quran verse text the creator accepted is filled at download time from the Quran Foundation copy, unaltered, with the attribution and edition inside the file; unconfirmed suggestions are references. Owner or a channel role with `video.edit`. Never cached or stored. 400 `draft_empty` when no line has text.',
			request: { params, query: z.object({ format: Enumeration({ description: 'File format', values: ['vtt', 'srt'], default: 'vtt' }) }) },
			responses: {
				'200': { description: 'The file (attachment)', content: { 'text/vtt': { schema: z.string() }, 'application/x-subrip': { schema: z.string() } } },
				'400': { description: 'Nothing in it yet', content: Err },
				...refusals,
				'409': { description: '`version_not_ready`: its run has not finished, or failed', content: Err },
			},
		},
		'required',
	);

	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		const video = await this.open(c, params);
		if (video instanceof Response) return video;
		try {
			return await versionDownload(c, video, params.versionId, ((query.format as string) || 'vtt') as SubtitleDownloadFormat, (file, row) => `${params.videoId}-${file.language}-version-${row.number}`);
		} catch (error) {
			return versionFailure(c, error);
		}
	}
}
