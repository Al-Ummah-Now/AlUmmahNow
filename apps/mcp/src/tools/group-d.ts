/**
 * Group D (wiki AUN-AGENTS §5.2): captions, translations, title suggestions from captions, and the
 * channel's Quran translation editions. Transcription and translation jobs use the person's caption
 * minutes (tier plus grants); the API checks the features and the balance.
 */
import type { Operations } from '@al-ummah/api-client';
import { BULK_TRANSCRIBE_LIMIT } from '@al-ummah/shared-types';
import { z } from 'zod';
import { copy } from '../copy';
import { channelIdArg, idempotencyArg } from './args';
import { channelOrThrow } from './group-a';
import { defineTool, ToolError, type ToolContext } from './types';

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const videoId = z.string().min(1).max(80);
const language = z.string().regex(/^[a-z]{2}(-[A-Za-z]{2,4})?$/).describe('Language code, e.g. ar, en, ur');
/** A language can have two published tracks: the creator's own and an automatic one. */
const track = z.enum(['creator', 'machine']).optional();
/** The largest subtitle file the API takes (api-videos subtitle service). */
export const MAX_SUBTITLE_BYTES = 1024 * 1024;

function need<T>(ctx: ToolContext, value: T | undefined, field: string, action: string): T {
	if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
		throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: `${field} is required for ${action}` }));
	}
	return value;
}

export const listCaptions = defineTool({
	name: 'aun_list_captions',
	title: { en: 'Captions of a video', ar: 'ترجمات مرئي' },
	description: {
		en: 'A video’s captions: the published tracks, drafts, transcription and translation jobs and the caption minutes left (overview); one published track as text (subtitle); one draft with its lines (draft); or the title and description translated for viewers (translated_metadata).',
		ar: 'ترجمات المرئي: المسارات المنشورة والمسودات ومهام التفريغ والترجمة ودقائق الترجمة المتبقية (overview)؛ أو مسارًا منشورًا نصًا (subtitle)؛ أو مسودة بأسطرها (draft)؛ أو العنوان والوصف مترجمين للمشاهدين (translated_metadata).',
	},
	scopes: ['videos:read'],
	annotations: RO,
	input: z.object({
		video_id: videoId,
		view: z.enum(['overview', 'subtitle', 'draft', 'translated_metadata']).optional().describe('Default: overview'),
		language: language.optional().describe('subtitle, draft, translated_metadata'),
		format: z.enum(['vtt', 'srt']).optional().describe('subtitle: text format (default vtt)'),
		track: track.describe('subtitle: which track when the language has two (default: creator)'),
		channel_id: channelIdArg,
	}),
	operations: ['get_SubtitlesList', 'get_CaptionDraftsList', 'get_CaptionJobsList', 'get_CaptionMinutesGet', 'get_SubtitlesDownload', 'get_CaptionDraftGet', 'get_VideoTranslatedMetadataGet'],
	async run(args, ctx) {
		const api = await ctx.api();
		const id = args.video_id;
		const view = args.view ?? 'overview';
		if (view === 'subtitle') {
			const text = (await api.call('get_SubtitlesDownload', { path: { videoId: id, language: need(ctx, args.language, 'language', view) }, query: { format: args.format ?? 'vtt', ...(args.track ? { track: args.track } : {}) } })) as unknown;
			return { structured: { videoId: id, language: args.language, format: args.format ?? 'vtt', text: typeof text === 'string' ? text : '' } };
		}
		if (view === 'draft') return { structured: { videoId: id, draft: await api.call('get_CaptionDraftGet', { path: { videoId: id, language: need(ctx, args.language, 'language', view) } }) } };
		if (view === 'translated_metadata') {
			return { structured: { videoId: id, translated: await api.call('get_VideoTranslatedMetadataGet', { path: { videoId: id }, query: { lang: need(ctx, args.language, 'language', view) } }) } };
		}
		const quiet = <T>(p: Promise<T>) => p.catch(() => null);
		const [tracks, drafts, jobs, minutes] = await Promise.all([
			api.call('get_SubtitlesList', { path: { videoId: id }, channelId: args.channel_id }),
			quiet(api.call('get_CaptionDraftsList', { path: { videoId: id } })),
			quiet(api.call('get_CaptionJobsList', { path: { videoId: id } })),
			quiet(api.call('get_CaptionMinutesGet', { path: { videoId: id } })),
		]);
		return { structured: { videoId: id, tracks, drafts, jobs, minutes } };
	},
});

export const uploadCaptions = defineTool({
	name: 'aun_upload_captions',
	title: { en: 'Add or edit captions', ar: 'إضافة الترجمات أو تعديلها' },
	description: {
		en: 'Adds a caption track from SRT, WebVTT or SBV text (1 MB at most), makes a track the default or removes one; or works on a draft: save its lines (send back the lines from aun_list_captions view=draft with its version), publish it, or discard it.',
		ar: 'يضيف مسار ترجمة من نص SRT أو WebVTT أو SBV (لا يتجاوز ١ ميجابايت)، أو يجعل مسارًا افتراضيًا أو يزيله؛ أو يعمل على مسودة: يحفظ أسطرها (أعد الأسطر من aun_list_captions مع view=draft ورقم نسختها)، أو ينشرها، أو يتجاهلها.',
	},
	scopes: ['captions:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
	input: z.object({
		action: z.enum(['upload', 'set_default', 'remove', 'save_draft', 'publish_draft', 'discard_draft']),
		video_id: videoId,
		language,
		track: track.describe('set_default, remove: which track when the language has two: the creator’s own or the automatic one. remove needs it then'),
		content: z.string().max(MAX_SUBTITLE_BYTES).optional().describe('upload: the SRT, WebVTT or SBV text'),
		format: z.enum(['srt', 'vtt', 'sbv']).optional().describe('upload: the text’s format (default: worked out from the text)'),
		label: z.string().max(80).optional().describe('upload: the name viewers see'),
		is_default: z.boolean().optional().describe('upload: make it the default track'),
		base_version: z.number().int().min(1).optional().describe('save_draft, publish_draft: the draft version you read'),
		cues: z.array(z.record(z.string(), z.unknown())).max(5000).optional().describe('save_draft: every line of the draft, edited'),
		replace_upload: z.boolean().optional().describe('Ignored: publishing never replaces an uploaded track'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_SubtitlesUpload', 'put_SubtitlesSetDefault', 'delete_SubtitlesDelete', 'put_CaptionDraftSave', 'post_CaptionDraftPublish', 'delete_CaptionDraftDelete'],
	async run(args, ctx) {
		const api = await ctx.api();
		const videoId = args.video_id;
		const path = { videoId, language: args.language };
		const channelId = args.channel_id;
		const query = args.track ? { track: args.track } : undefined;
		switch (args.action) {
			case 'upload': {
				const text = need(ctx, args.content, 'content', 'upload');
				if (new TextEncoder().encode(text).byteLength > MAX_SUBTITLE_BYTES) throw new ToolError('captions_too_large', copy('captions_too_large', ctx.lang));
				const format = args.format ?? (text.trimStart().startsWith('WEBVTT') ? 'vtt' : /^\d+:\d{2}:\d{2}\.\d{3},\d+:\d{2}:\d{2}\.\d{3}/m.test(text) ? 'sbv' : 'srt');
				const form = new FormData();
				form.set('subtitle', new Blob([text], { type: format === 'vtt' ? 'text/vtt' : 'text/plain' }), `${args.language}.${format}`);
				form.set('language', args.language);
				if (args.label) form.set('label', args.label);
				if (args.is_default) form.set('isDefault', 'true');
				return { structured: { videoId, track: await api.call('post_SubtitlesUpload', { path: { videoId }, channelId, body: form }) } };
			}
			case 'set_default':
				return { structured: { videoId, track: await api.call('put_SubtitlesSetDefault', { path, query, channelId }) } };
			case 'remove':
				return { structured: { videoId, removed: await api.call('delete_SubtitlesDelete', { path, query, channelId }) } };
			case 'save_draft':
				return {
					structured: {
						videoId,
						draft: await api.call('put_CaptionDraftSave', { path, body: { baseVersion: need(ctx, args.base_version, 'base_version', 'save_draft'), cues: need(ctx, args.cues, 'cues', 'save_draft') } }),
					},
				};
			case 'publish_draft':
				return {
					structured: {
						videoId,
						published: await api.call('post_CaptionDraftPublish', {
							path,
							body: { baseVersion: need(ctx, args.base_version, 'base_version', 'publish_draft') },
						}),
					},
				};
			case 'discard_draft':
				return { structured: { videoId, discarded: await api.call('delete_CaptionDraftDelete', { path }) } };
		}
	},
});

export const startCaptionJob = defineTool({
	name: 'aun_start_caption_job',
	title: { en: 'Transcribe or translate captions', ar: 'تفريغ الترجمات أو ترجمتها' },
	description: {
		en: 'Starts captions for a video: transcribe its speech into a draft in one language, or translate a draft or published track into other languages; or cancels a job. Jobs use the person’s caption minutes; Quran recitation is matched to the official text. Follow them with aun_list_captions.',
		ar: 'يبدأ ترجمات المرئي: تفريغ الكلام إلى مسودة بلغة واحدة، أو ترجمة مسودة أو مسار منشور إلى لغات أخرى؛ أو يلغي مهمة. تستهلك المهام دقائق الترجمة لدى الشخص، وتُطابق تلاوة القرآن مع النص الرسمي. تابعها بالأداة aun_list_captions.',
	},
	scopes: ['captions:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['transcribe', 'translate', 'cancel']),
		video_id: videoId,
		language: language.optional().describe('transcribe: the spoken language'),
		source_language: language.optional().describe('translate: from'),
		languages: z.array(language).min(1).max(10).optional().describe('translate: into'),
		replace: z.boolean().optional().describe('Replace a draft that exists'),
		job_id: z.string().max(120).optional().describe('cancel'),
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_CaptionJobCreate', 'post_CaptionTranslateCreate', 'post_CaptionJobCancel'],
	async run(args, ctx) {
		const api = await ctx.api();
		const videoId = args.video_id;
		const replace = args.replace !== undefined ? { replace: args.replace } : {};
		switch (args.action) {
			case 'transcribe':
				return { structured: { videoId, ...(await api.call('post_CaptionJobCreate', { path: { videoId }, body: { language: need(ctx, args.language, 'language', 'transcribe'), ...replace } })) } };
			case 'translate':
				return {
					structured: {
						videoId,
						jobs: await api.call('post_CaptionTranslateCreate', {
							path: { videoId },
							body: { sourceLanguage: need(ctx, args.source_language, 'source_language', 'translate'), languages: need(ctx, args.languages, 'languages', 'translate'), ...replace },
						}),
					},
				};
			case 'cancel':
				return { structured: { videoId, cancelled: await api.call('post_CaptionJobCancel', { path: { videoId, jobId: need(ctx, args.job_id, 'job_id', 'cancel') } }) } };
		}
	},
});

export const transcribeMissingCaptions = defineTool({
	name: 'aun_transcribe_missing_captions',
	title: { en: 'Transcribe videos without captions', ar: 'تفريغ المرئيات التي لا ترجمة لها' },
	description: {
		en: 'For a whole channel: preview the videos with no captions, drafts or jobs (a page at a time, with the caption minutes each takes and the minutes left), start one run over the videos the person confirmed, follow it, or retry the failed ones. Uses the channel owner’s caption minutes: show the preview and ask before starting.',
		ar: 'لقناة كاملة: معاينة المرئيات التي لا ترجمة لها ولا مسودة ولا مهمة جارية (صفحة بعد صفحة، مع الدقائق التي يحتاجها كل مرئي والدقائق المتبقية)، أو بدء عملية واحدة للمرئيات التي أكّدها الشخص، أو متابعتها، أو إعادة محاولة ما تعذّر منها. تستهلك دقائق الترجمة لدى مالك القناة: اعرض المعاينة واستأذن قبل البدء.',
	},
	scopes: ['captions:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['preview', 'start', 'status', 'retry']),
		cursor: z.string().max(9).optional().describe('preview: the next page'),
		video_ids: z.array(videoId).min(1).max(BULK_TRANSCRIBE_LIMIT).optional().describe('start: the previewed videos, in order'),
		language: z.enum(['auto', 'ar', 'en', 'ur', 'fr', 'id', 'tr', 'ms', 'bn', 'de', 'es']).optional().describe('start: the spoken language of every video; auto (the default) detects each one'),
		operation_id: z.string().uuid().optional().describe('start: a new UUID per confirmed start; sending it again returns the same run'),
		job_id: z.string().max(120).optional().describe('status (omit for the last run), retry'),
		offset: z.number().int().nonnegative().optional().describe('status: the next page of videos'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_BulkTranscribe', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const api = await ctx.api();
		const channelId = (await channelOrThrow(ctx, args.channel_id)).id;
		const call = (body: Operations['post_BulkTranscribe']['body']) => api.call('post_BulkTranscribe', { body });
		switch (args.action) {
			case 'preview':
				return { structured: { channelId, ...(await call({ channelId, action: 'preview', ...(args.cursor ? { cursor: args.cursor } : {}) })) } };
			case 'start':
				return {
					structured: {
						channelId,
						...(await call({
							channelId,
							action: 'start',
							operationId: need(ctx, args.operation_id, 'operation_id', 'start'),
							language: args.language ?? 'auto',
							videoIds: need(ctx, args.video_ids, 'video_ids', 'start'),
						})),
					},
				};
			case 'status':
				return { structured: { channelId, ...(await call({ channelId, action: 'status', ...(args.job_id ? { jobId: args.job_id } : {}), ...(args.offset ? { offset: args.offset } : {}) })) } };
			case 'retry':
				return { structured: { channelId, ...(await call({ channelId, action: 'retry', jobId: need(ctx, args.job_id, 'job_id', 'retry') })) } };
		}
	},
});

export const manageCaptionTitles = defineTool({
	name: 'aun_manage_caption_titles',
	title: { en: 'Titles from captions', ar: 'عناوين من الترجمات' },
	description: {
		en: 'Titles suggested from a video’s captions, in Arabic and English: see the suggestion, ask for one, apply it (pass the title you expect to replace) or dismiss it; or for several videos at once: preview, apply, follow, retry or undo.',
		ar: 'عناوين مقترحة من ترجمات المرئي بالعربية والإنجليزية: عرض الاقتراح، أو طلب اقتراح، أو تطبيقه (مع العنوان المتوقع استبداله)، أو تجاهله؛ أو لعدة مرئيات معًا: معاينة، تطبيق، متابعة، إعادة محاولة، أو تراجع.',
	},
	scopes: ['captions:write', 'videos:read'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['status', 'suggest', 'apply', 'dismiss', 'bulk_preview', 'bulk_apply', 'bulk_status', 'bulk_retry', 'bulk_undo']),
		video_id: videoId.optional().describe('status, suggest, apply, dismiss, bulk_undo'),
		title_ar: z.string().min(1).max(100).optional().describe('apply'),
		title_en: z.string().min(1).max(100).optional().describe('apply'),
		expected: z.string().max(100).optional().describe('apply: the current title, so a title someone changed meanwhile is not overwritten'),
		video_ids: z.array(videoId).min(1).max(50).optional().describe('bulk_preview'),
		items: z
			.array(z.object({ video_id: videoId, review: z.string().max(100).optional(), overwrite: z.literal(true).optional() }))
			.min(1)
			.max(50)
			.optional()
			.describe('bulk_apply'),
		operation_id: z.string().max(120).optional().describe('bulk_apply, bulk_retry'),
		job_id: z.string().max(120).optional().describe('bulk_status, bulk_retry, bulk_undo'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'status' ? 'videos:read' : 'captions:write'),
	operations: ['get_CaptionTitleStatus', 'post_CaptionTitleSuggest', 'put_CaptionTitleApply', 'delete_CaptionTitleDismiss', 'post_BulkCaptionTitles', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const api = await ctx.api();
		const id = () => need(ctx, args.video_id, 'video_id', args.action);
		switch (args.action) {
			case 'status':
				return { structured: { suggestion: await api.call('get_CaptionTitleStatus', { path: { videoId: id() } }) } };
			case 'suggest':
				return { structured: { suggestion: await api.call('post_CaptionTitleSuggest', { path: { videoId: id() } }) } };
			case 'apply':
				return {
					structured: {
						applied: await api.call('put_CaptionTitleApply', {
							path: { videoId: id() },
							body: { ar: need(ctx, args.title_ar, 'title_ar', 'apply'), en: need(ctx, args.title_en, 'title_en', 'apply'), expected: args.expected ?? '' },
						}),
					},
				};
			case 'dismiss':
				return { structured: { dismissed: await api.call('delete_CaptionTitleDismiss', { path: { videoId: id() } }) } };
		}
		const channelId = (await channelOrThrow(ctx, args.channel_id)).id;
		const bulk = (body: Operations['post_BulkCaptionTitles']['body']) => api.call('post_BulkCaptionTitles', { body });
		switch (args.action) {
			case 'bulk_preview':
				return { structured: { bulk: await bulk({ channelId, action: 'preview', ids: need(ctx, args.video_ids, 'video_ids', args.action) }) } };
			case 'bulk_apply':
				return {
					structured: {
						bulk: await bulk({
							channelId,
							action: 'apply',
							operationId: need(ctx, args.operation_id, 'operation_id', args.action),
							items: need(ctx, args.items, 'items', args.action).map((i) => ({ videoId: i.video_id, ...(i.review ? { review: i.review } : {}), ...(i.overwrite ? { overwrite: true as const } : {}) })),
						}),
					},
				};
			case 'bulk_status':
				return { structured: { bulk: await bulk({ channelId, action: 'status', jobId: need(ctx, args.job_id, 'job_id', args.action) }) } };
			case 'bulk_retry':
				return { structured: { bulk: await bulk({ channelId, action: 'retry', jobId: need(ctx, args.job_id, 'job_id', args.action), operationId: need(ctx, args.operation_id, 'operation_id', args.action) }) } };
			case 'bulk_undo':
				return { structured: { bulk: await bulk({ channelId, action: 'undo', jobId: need(ctx, args.job_id, 'job_id', args.action), videoId: id() }) } };
		}
	},
});

export const manageQuranSettings = defineTool({
	name: 'aun_manage_quran_settings',
	title: { en: 'Quran translations of a channel', ar: 'ترجمات القرآن للقناة' },
	description: {
		en: 'Which Quran translation viewers see beside recited verses on this channel’s videos, per language, and whether viewers see titles translated into their language: see the settings, list the translations available for a language, choose one, go back to the site’s default, or turn translated titles on or off.',
		ar: 'ترجمة القرآن التي يراها المشاهدون بجانب الآيات المتلوّة في مرئيات القناة لكل لغة، وهل يرى المشاهدون العناوين مترجمة إلى لغتهم: عرض الإعدادات، أو عرض الترجمات المتاحة للغة، أو اختيار ترجمة، أو العودة إلى ترجمة الموقع الافتراضية، أو تشغيل العناوين المترجمة أو إيقافها.',
	},
	scopes: ['channels:read', 'captions:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		action: z.enum(['get', 'catalog', 'set', 'reset', 'viewer_titles']),
		language: language.optional().describe('catalog, set, reset'),
		translation_id: z.number().int().positive().optional().describe('set: an id from catalog'),
		enabled: z.boolean().optional().describe('viewer_titles'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'get' || args.action === 'catalog' ? 'channels:read' : 'captions:write'),
	operations: [
		'get_ChannelQuranTranslationsGet',
		'get_ChannelTranslationSettingsGet',
		'get_QuranTranslationsList',
		'put_ChannelQuranTranslationSet',
		'delete_ChannelQuranTranslationReset',
		'put_ChannelTranslationSettingsSet',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		if (args.action === 'catalog') return { structured: { translations: await api.call('get_QuranTranslationsList', { query: args.language ? { language: args.language } : {} }) } };
		const channel = await channelOrThrow(ctx, args.channel_id);
		const channelId = channel.id;
		switch (args.action) {
			case 'get': {
				const [quran, settings] = await Promise.all([
					api.call('get_ChannelQuranTranslationsGet', { path: { channelId } }),
					api.call('get_ChannelTranslationSettingsGet', { path: { channelId } }),
				]);
				return { structured: { channelId, quran, settings } };
			}
			case 'set':
				return {
					structured: {
						channelId,
						quran: await api.call('put_ChannelQuranTranslationSet', {
							path: { channelId, language: need(ctx, args.language, 'language', 'set') },
							body: { id: need(ctx, args.translation_id, 'translation_id', 'set') },
						}),
					},
				};
			case 'reset':
				return { structured: { channelId, quran: await api.call('delete_ChannelQuranTranslationReset', { path: { channelId, language: need(ctx, args.language, 'language', 'reset') } }) } };
			case 'viewer_titles':
				return { structured: { channelId, settings: await api.call('put_ChannelTranslationSettingsSet', { path: { channelId }, body: { viewerTitles: need(ctx, args.enabled, 'enabled', 'viewer_titles') } }) } };
		}
	},
});

export const GROUP_D = [listCaptions, uploadCaptions, startCaptionJob, transcribeMissingCaptions, manageCaptionTitles, manageQuranSettings];
