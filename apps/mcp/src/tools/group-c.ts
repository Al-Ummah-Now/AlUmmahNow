/**
 * Group C (wiki AUN-AGENTS §5.2): videos and Shorts, metadata, chapters, audio tracks, publishing
 * and scheduling, bulk edits, Trash, review, and private notes.
 *
 * - Making an existing video public needs videos:publish and the person's confirmation, through
 *   aun_update_video, aun_publish_or_schedule (publish now) or aun_bulk_videos.
 * - Moving one video to Trash is not confirmed (30 days to restore); moving several is. Permanent
 *   deletes are never tools (AGT-D10).
 * - Deleting all notes is confirmed.
 */
import { agentCopy, CHAPTER_TITLE_MAX, VIDEO_TITLE_MAX } from '@al-ummah/shared-types';
import { z } from 'zod';
import { copy } from '../copy';
import { channelIdArg, confirmTokenArg, idempotencyArg, localizedText } from './args';
import { channelOrThrow } from './group-a';
import { defineTool, ToolError, type Lang, type ToolContext } from './types';

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const videoId = z.string().min(1).max(80);
const videoIds = z.array(videoId).min(1).max(50);
const LANGS = ['en', 'ar', 'ur', 'fr'] as const;
const AUDIO_LANGS = ['ar', 'en', 'ur', 'fr', 'id', 'tr', 'ms', 'bn', 'de', 'es'] as const;

function invalid(lang: Lang, issues: string): ToolError {
	return new ToolError('invalid_arguments', copy('invalid_arguments', lang, { issues }));
}

function need<T>(ctx: ToolContext, value: T | undefined, field: string, action: string): T {
	if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) throw invalid(ctx.lang, `${field} is required for ${action}`);
	return value;
}

/** A step that needs more than the call's scope: the same refusal and step-up as the handler's. */
function requireScope(ctx: ToolContext, scope: string): void {
	if (!ctx.principal.scopes.has(scope)) throw new ToolError('insufficient_scope', copy('insufficient_scope', ctx.lang, { scope }), { scope });
}

/** `{ en?: string; ar?: string }` → only the languages given. */
function clean(text: { en?: string; ar?: string } | undefined): Record<string, string> | undefined {
	if (!text) return undefined;
	const out = Object.fromEntries(Object.entries(text).filter(([, v]) => typeof v === 'string' && v.length > 0));
	return Object.keys(out).length ? (out as Record<string, string>) : undefined;
}

interface VisibilityState {
	isDraft?: boolean;
	isPublic?: boolean;
	isUnlisted?: boolean;
	title?: string;
}

/** Listed for everyone, as opposed to unlisted, private or a draft (api-videos lib/agents/gate.ts). */
export function isListedPublic(video: VisibilityState): boolean {
	return video.isDraft !== true && video.isPublic !== false && video.isUnlisted !== true;
}

async function videoState(ctx: ToolContext, id: string, channelId: string | undefined): Promise<VisibilityState> {
	const res = (await (await ctx.api()).call('get_VideoFetch', { path: { id }, query: { for: 'edit' }, channelId })) as unknown as VisibilityState & { result?: VisibilityState };
	return res.result ?? res;
}

export const listContent = defineTool({
	name: 'aun_list_content',
	title: { en: 'List channel content', ar: 'عرض محتوى القناة' },
	description: {
		en: 'Lists a channel’s videos and Shorts as Studio shows them (published, scheduled, drafts, processing, in review, not approved, failed), with filters and paging; `summary` counts each status; `trash` lists videos in Trash with when they are removed for good.',
		ar: 'يعرض مرئيات القناة ومقاطعها القصيرة كما يعرضها الاستوديو (منشورة، مجدولة، مسودات، قيد المعالجة، قيد المراجعة، غير معتمدة، أخفقت)، مع عوامل التصفية والتنقل بين الصفحات؛ ويعدّ `summary` كل حالة؛ ويعرض `trash` المرئيات في سلة المهملات وموعد حذفها نهائيًا.',
	},
	scopes: ['videos:read'],
	annotations: RO,
	input: z.object({
		view: z.enum(['content', 'summary', 'trash']).optional().describe('Default: content'),
		status: z.enum(['published', 'scheduled', 'drafts', 'processing', 'in_review', 'not_approved', 'failed']).optional(),
		q: z.string().max(200).optional().describe('Search titles'),
		visibility: z.enum(['all', 'public', 'private']).optional(),
		type: z.enum(['all', 'videos', 'shorts']).optional(),
		duration: z.enum(['all', 'short', 'medium', 'long']).optional(),
		category: z.string().max(40).optional(),
		language: z.string().max(10).optional(),
		sort: z.enum(['newest', 'oldest', 'views', 'title']).optional(),
		limit: z.number().int().min(1).max(100).optional(),
		cursor: z.string().max(500).optional(),
		channel_id: channelIdArg,
	}),
	operations: ['get_ChannelContentList', 'get_ChannelContentSummary', 'get_ChannelDeletedVideos', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channel = await channelOrThrow(ctx, args.channel_id);
		const api = await ctx.api();
		const path = { id: channel.id };
		if (args.view === 'summary') return { structured: { channelId: channel.id, ...(await api.call('get_ChannelContentSummary', { path })).result } };
		if (args.view === 'trash') {
			const res = await api.call('get_ChannelDeletedVideos', { path, query: { ...(args.limit ? { limit: args.limit } : {}), ...(args.cursor ? { cursor: args.cursor } : {}) } });
			return { structured: { channelId: channel.id, ...res.result } };
		}
		const query = {
			...(args.status ? { status: args.status } : {}),
			...(args.q ? { q: args.q } : {}),
			...(args.visibility ? { visibility: args.visibility } : {}),
			...(args.type ? { type: args.type } : {}),
			...(args.duration ? { duration: args.duration } : {}),
			...(args.category ? { category: args.category } : {}),
			...(args.language ? { language: args.language } : {}),
			...(args.sort ? { sort: args.sort } : {}),
			...(args.limit ? { limit: args.limit } : {}),
			...(args.cursor ? { cursor: args.cursor } : {}),
		};
		const res = await api.call('get_ChannelContentList', { path, query });
		return { summary: `${res.result.items.length}`, structured: { channelId: channel.id, items: res.result.items, cursor: res.result.cursor } };
	},
});

export const getVideo = defineTool({
	name: 'aun_get_video',
	title: { en: 'Get a video', ar: 'عرض مرئي' },
	description: {
		en: 'One video with everything Studio edits: titles and descriptions in each language, visibility, status, category and tags; optionally its chapters, recitation details and publishing schedule.',
		ar: 'مرئي واحد بكل ما يحرّره الاستوديو: العناوين والأوصاف بكل لغة، والظهور، والحالة، والتصنيف، والوسوم؛ ويمكن إضافة فصوله وبيانات التلاوة وموعد نشره.',
	},
	scopes: ['videos:read'],
	annotations: RO,
	input: z.object({
		video_id: videoId,
		include: z.array(z.enum(['chapters', 'recitation', 'schedule'])).max(3).optional(),
		channel_id: channelIdArg,
	}),
	operations: ['get_VideoFetch', 'get_VideoChaptersGet', 'get_VideoRecitationGet', 'get_VideoScheduleFetch'],
	async run(args, ctx) {
		const api = await ctx.api();
		const include = new Set(args.include ?? []);
		const id = args.video_id;
		const channelId = args.channel_id;
		const optional = <T>(on: boolean, load: () => Promise<T>) => (on ? load().catch(() => null) : Promise.resolve(undefined));
		const [video, chapters, recitation, schedule] = await Promise.all([
			api.call('get_VideoFetch', { path: { id }, query: { for: 'edit' }, channelId }),
			optional(include.has('chapters'), () => api.call('get_VideoChaptersGet', { path: { id }, channelId })),
			optional(include.has('recitation'), () => api.call('get_VideoRecitationGet', { path: { videoId: id } })),
			optional(include.has('schedule'), () => api.call('get_VideoScheduleFetch', { path: { id }, channelId })),
		]);
		return {
			summary: (video as { title?: string }).title,
			structured: {
				video,
				...(chapters !== undefined ? { chapters } : {}),
				...(recitation !== undefined ? { recitation } : {}),
				...(schedule !== undefined ? { schedule } : {}),
			},
		};
	},
});

export const updateVideo = defineTool({
	name: 'aun_update_video',
	title: { en: 'Edit a video', ar: 'تعديل مرئي' },
	description: {
		en: 'Changes a video’s title, description (each language), visibility, category, tags, language, comments, audience settings, format or reciter. Making a video that is not public public needs the publish permission and the person’s confirmation.',
		ar: 'يغيّر عنوان المرئي ووصفه (بكل لغة)، وظهوره، وتصنيفه، ووسومه، ولغته، والتعليقات، وإعدادات الجمهور، والشكل، أو القارئ. جعل مرئي غير عام عامًا يحتاج إلى صلاحية النشر وتأكيد الشخص.',
	},
	scopes: ['videos:write'],
	annotations: WRITE,
	input: z.object({
		video_id: videoId,
		title: z.string().min(1).max(VIDEO_TITLE_MAX).optional(),
		title_localized: localizedText,
		description: z.string().max(5000).optional(),
		description_localized: localizedText,
		visibility: z.enum(['public', 'unlisted', 'private']).optional(),
		category: z.string().max(40).nullable().optional().describe('null clears it'),
		tags: z.array(z.string().max(100)).max(50).optional().describe('Replaces the tags'),
		language: z.enum(LANGS).optional(),
		comment_settings: z.enum(['on', 'held', 'off']).optional(),
		allow_downloads: z.boolean().optional(),
		age_restricted: z.boolean().optional(),
		made_for_kids: z.boolean().optional(),
		format: z.enum(['short', 'video', 'auto']).optional(),
		reciter: z
			.object({ name_localized: localizedText, riwayah: z.string().max(100).optional() })
			.nullable()
			.optional()
			.describe('Recitation videos: who recites, in which riwayah; null clears it'),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['get_VideoFetch', 'put_VideoUpdate', 'put_VideoRecitationMetadataPut'],
	async run(args, ctx) {
		const api = await ctx.api();
		const id = args.video_id;
		const channelId = args.channel_id;
		if (args.visibility === 'public') {
			const current = await videoState(ctx, id, channelId);
			if (!isListedPublic(current)) {
				requireScope(ctx, 'videos:publish');
				await ctx.confirm('publish', agentCopy('confirm_publish_now', ctx.lang, { title: current.title ?? id }));
			}
		}
		const body = {
			...(args.title !== undefined ? { title: args.title } : {}),
			...(clean(args.title_localized) ? { titleLocalized: clean(args.title_localized) } : {}),
			...(args.description !== undefined ? { description: args.description } : {}),
			...(clean(args.description_localized) ? { descriptionLocalized: clean(args.description_localized) } : {}),
			...(args.visibility ? { visibility: args.visibility } : {}),
			...(args.category !== undefined ? { category: args.category } : {}),
			...(args.tags ? { tags: args.tags } : {}),
			...(args.language ? { language: args.language } : {}),
			...(args.comment_settings ? { commentSettings: args.comment_settings } : {}),
			...(args.allow_downloads !== undefined ? { allowDownloads: args.allow_downloads } : {}),
			...(args.age_restricted !== undefined ? { ageRestricted: args.age_restricted } : {}),
			...(args.made_for_kids !== undefined ? { madeForKids: args.made_for_kids } : {}),
			...(args.format ? { format: args.format } : {}),
		};
		if (Object.keys(body).length === 0 && args.reciter === undefined) throw invalid(ctx.lang, 'nothing to change');
		const video = Object.keys(body).length ? await api.call('put_VideoUpdate', { path: { id }, channelId, body }) : undefined;
		const recitation =
			args.reciter !== undefined
				? await api.call('put_VideoRecitationMetadataPut', {
						path: { videoId: id },
						body: { reciter: args.reciter === null ? null : { ...(clean(args.reciter.name_localized) ? { nameLocalized: clean(args.reciter.name_localized) } : {}), ...(args.reciter.riwayah ? { riwayah: args.reciter.riwayah } : {}) } },
					})
				: undefined;
		return { structured: { videoId: id, ...(video !== undefined ? { video } : {}), ...(recitation !== undefined ? { recitation } : {}) } };
	},
});

export const setChapters = defineTool({
	name: 'aun_set_chapters',
	title: { en: 'Set chapters', ar: 'تعيين الفصول' },
	description: {
		en: 'Replaces a video’s chapters. Give each chapter’s start in seconds (the first starts at 0) and a title; each runs to the next one’s start and the last to the end of the video. Chapters are at least 10 seconds long; at most 100.',
		ar: 'يستبدل فصول المرئي. حدّد بداية كل فصل بالثواني (يبدأ الأول عند ٠) وعنوانه؛ يمتد كل فصل إلى بداية الذي يليه، والأخير إلى نهاية المرئي. لا يقل الفصل عن ١٠ ثوانٍ، وأقصى عدد ١٠٠ فصل.',
	},
	scopes: ['videos:write'],
	annotations: WRITE,
	input: z.object({
		video_id: videoId,
		chapters: z
			.array(z.object({ start: z.number().min(0), title: z.string().min(1).max(CHAPTER_TITLE_MAX), title_localized: localizedText }))
			.min(1)
			.max(100),
		end: z.number().positive().optional().describe('Where the last chapter ends (seconds). Default: the video’s length'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['get_VideoFetch', 'put_VideoChaptersUpdate'],
	async run(args, ctx) {
		const api = await ctx.api();
		const sorted = [...args.chapters].sort((a, b) => a.start - b.start);
		let end = args.end;
		if (end === undefined) {
			const video = (await api.call('get_VideoFetch', { path: { id: args.video_id }, channelId: args.channel_id })) as { duration?: number };
			end = video.duration;
		}
		if (!end) throw invalid(ctx.lang, 'end is required: the video’s length is not known yet');
		const chapters = sorted.map((c, i) => ({
			id: crypto.randomUUID(),
			startTime: c.start,
			endTime: i + 1 < sorted.length ? sorted[i + 1].start : end,
			title: c.title,
			...(clean(c.title_localized) ? { titleLocalized: clean(c.title_localized) } : {}),
		}));
		const res = await api.call('put_VideoChaptersUpdate', { path: { id: args.video_id }, channelId: args.channel_id, body: { chapters } });
		return { structured: { videoId: args.video_id, chapters: res } };
	},
});

export const manageAudioTracks = defineTool({
	name: 'aun_manage_audio_tracks',
	title: { en: 'Audio tracks', ar: 'المسارات الصوتية' },
	description: {
		en: 'A video’s extra audio tracks (dubs, commentary, audio description): list them, detect tracks inside the uploaded file, add one from the file’s own streams or as an upload (the audio file is sent with the aun CLI: aun videos audio upload), change, retry, finish or delete one.',
		ar: 'المسارات الصوتية الإضافية للمرئي (الدبلجة، التعليق، الوصف الصوتي): عرضها، واكتشاف المسارات داخل الملف المرفوع، وإضافة مسار من مسارات الملف نفسه أو برفع ملف صوتي (يُرسل بأداة aun: aun videos audio upload)، وتعديل مسار أو إعادة محاولته أو إكماله أو حذفه.',
	},
	scopes: ['videos:read', 'videos:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'detect', 'add', 'update', 'retry', 'complete', 'delete']),
		video_id: videoId,
		track_id: z.string().max(120).optional().describe('update, retry, complete, delete'),
		language: z.enum(AUDIO_LANGS).optional(),
		original_language: z.enum(AUDIO_LANGS).optional(),
		label: z.string().max(80).optional(),
		kind: z.enum(['original', 'dub', 'commentary', 'description']).optional(),
		is_default: z.boolean().optional(),
		stream_index: z.number().int().min(0).optional().describe('add: a stream found by detect'),
		file_size: z.number().int().positive().optional().describe('add: bytes of an audio file to upload'),
		file_name: z.string().max(255).optional(),
		content_type: z.string().max(100).optional(),
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'list' ? 'videos:read' : 'videos:write'),
	operations: ['get_AudioTracksList', 'post_AudioTracksDetect', 'post_AudioTrackCreate', 'patch_AudioTrackUpdate', 'post_AudioTrackRetry', 'post_AudioTrackComplete', 'delete_AudioTrackDelete'],
	async run(args, ctx) {
		const api = await ctx.api();
		const videoId = args.video_id;
		const trackId = () => need(ctx, args.track_id, 'track_id', args.action);
		switch (args.action) {
			case 'list':
				return { structured: { videoId, tracks: await api.call('get_AudioTracksList', { path: { videoId } }) } };
			case 'detect':
				return { structured: { videoId, detected: await api.call('post_AudioTracksDetect', { path: { videoId } }) } };
			case 'add': {
				const source =
					args.stream_index !== undefined
						? ({ type: 'source_stream', streamIndex: args.stream_index } as const)
						: ({ type: 'upload', bytes: need(ctx, args.file_size, 'stream_index or file_size', 'add'), ...(args.file_name ? { fileName: args.file_name } : {}), ...(args.content_type ? { contentType: args.content_type } : {}) } as const);
				const track = await api.call('post_AudioTrackCreate', {
					path: { videoId },
					body: {
						language: need(ctx, args.language, 'language', 'add'),
						kind: args.kind ?? 'dub',
						source,
						...(args.label ? { label: args.label } : {}),
						...(args.is_default !== undefined ? { isDefault: args.is_default } : {}),
						...(args.original_language ? { originalLanguage: args.original_language } : {}),
					},
				});
				return { structured: { videoId, track, ...(source.type === 'upload' ? { next: copy('audio_bytes_hint', ctx.lang) } : {}) } };
			}
			case 'update': {
				const body = {
					...(args.language ? { language: args.language } : {}),
					...(args.label !== undefined ? { label: args.label } : {}),
					...(args.kind ? { kind: args.kind } : {}),
					...(args.is_default === true ? { isDefault: true as const } : {}),
				};
				return { structured: { videoId, track: await api.call('patch_AudioTrackUpdate', { path: { videoId, trackId: trackId() }, body }) } };
			}
			case 'retry':
				return { structured: { videoId, track: await api.call('post_AudioTrackRetry', { path: { videoId, trackId: trackId() } }) } };
			case 'complete':
				return { structured: { videoId, track: await api.call('post_AudioTrackComplete', { path: { videoId, trackId: trackId() } }) } };
			case 'delete':
				return { structured: { videoId, deleted: await api.call('delete_AudioTrackDelete', { path: { videoId, trackId: trackId() } }) } };
		}
	},
});

export const publishOrSchedule = defineTool({
	name: 'aun_publish_or_schedule',
	title: { en: 'Publish or schedule', ar: 'النشر أو الجدولة' },
	description: {
		en: 'Publishes a video now (the person confirms), schedules it for a date and time (ISO 8601 with a time zone), changes or cancels its schedule, sets it up as a premiere (5 minutes to a year ahead), or lists scheduled videos. Pre-publication review still applies.',
		ar: 'ينشر المرئي الآن (بعد تأكيد الشخص)، أو يجدوله لتاريخ ووقت (بصيغة ISO 8601 مع المنطقة الزمنية)، أو يغيّر جدولته أو يلغيها، أو يجعله عرضًا أول (من ٥ دقائق إلى سنة مقدمًا)، أو يعرض المرئيات المجدولة. تظل المراجعة قبل النشر سارية.',
	},
	scopes: ['videos:publish', 'videos:read'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['publish_now', 'schedule', 'reschedule', 'unschedule', 'premiere', 'list_scheduled']),
		video_id: videoId.optional().describe('Every action but list_scheduled'),
		at: z.iso.datetime({ offset: true }).optional().describe('schedule, reschedule, premiere: when'),
		timezone: z.string().max(64).optional().describe('IANA zone, e.g. Asia/Riyadh (schedule, reschedule)'),
		notify_subscribers: z.boolean().optional(),
		title: z.string().max(VIDEO_TITLE_MAX).optional().describe('premiere'),
		description: z.string().max(5000).optional().describe('premiere'),
		event_type: z.enum(['jumuah', 'taraweeh', 'conference', 'halqa']).optional().describe('premiere'),
		allow_chat: z.boolean().optional().describe('premiere'),
		status: z.enum(['scheduled', 'publishing', 'published', 'failed', 'cancelled']).optional().describe('list_scheduled'),
		cursor: z.string().max(500).optional(),
		limit: z.number().int().min(1).max(100).optional(),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'list_scheduled' ? 'videos:read' : 'videos:publish'),
	operations: ['get_VideoScheduleList', 'get_VideoFetch', 'post_VideoSchedulePublishNow', 'post_VideoScheduleCreate', 'patch_VideoScheduleUpdate', 'delete_VideoScheduleDelete', 'post_VideoPremiereCreate'],
	async run(args, ctx) {
		const api = await ctx.api();
		const channelId = args.channel_id;
		if (args.action === 'list_scheduled') {
			const res = await api.call('get_VideoScheduleList', {
				channelId,
				query: { ...(channelId ? { channelId } : {}), ...(args.status ? { status: args.status } : {}), ...(args.cursor ? { cursor: args.cursor } : {}), ...(args.limit ? { limit: args.limit } : {}) },
			});
			return { structured: { scheduled: res } };
		}
		const id = need(ctx, args.video_id, 'video_id', args.action);
		switch (args.action) {
			case 'publish_now': {
				const current = await videoState(ctx, id, channelId);
				await ctx.confirm('publish', agentCopy('confirm_publish_now', ctx.lang, { title: current.title ?? id }));
				return { structured: { videoId: id, published: await api.call('post_VideoSchedulePublishNow', { path: { id }, channelId }) } };
			}
			case 'schedule':
				return {
					structured: {
						videoId: id,
						schedule: await api.call('post_VideoScheduleCreate', {
							path: { id },
							channelId,
							body: { scheduledPublishDate: need(ctx, args.at, 'at', 'schedule'), timezone: need(ctx, args.timezone, 'timezone', 'schedule'), ...(args.notify_subscribers !== undefined ? { notifyOnPublish: args.notify_subscribers } : {}) },
						}),
					},
				};
			case 'reschedule':
				return {
					structured: {
						videoId: id,
						schedule: await api.call('patch_VideoScheduleUpdate', {
							path: { id },
							channelId,
							body: { ...(args.at ? { scheduledPublishDate: args.at } : {}), ...(args.timezone ? { timezone: args.timezone } : {}), ...(args.notify_subscribers !== undefined ? { notifyOnPublish: args.notify_subscribers } : {}) },
						}),
					},
				};
			case 'unschedule':
				return { structured: { videoId: id, cancelled: await api.call('delete_VideoScheduleDelete', { path: { id }, channelId }) } };
			case 'premiere':
				return {
					structured: {
						videoId: id,
						premiere: await api.call('post_VideoPremiereCreate', {
							path: { id },
							body: {
								scheduledStartTime: need(ctx, args.at, 'at', 'premiere'),
								...(args.title ? { title: args.title } : {}),
								...(args.description ? { description: args.description } : {}),
								...(args.event_type ? { eventType: args.event_type } : {}),
								...(args.allow_chat !== undefined ? { allowChat: args.allow_chat } : {}),
							},
						}),
					},
				};
		}
	},
});

const bulkChanges = z
	.object({
		visibility: z.enum(['public', 'unlisted', 'private']).optional(),
		category: z.string().max(40).nullable().optional(),
		add_tags: z.array(z.string().max(100)).max(50).optional(),
		remove_tags: z.array(z.string().max(100)).max(50).optional(),
		replace_tags: z.array(z.string().max(100)).max(50).optional(),
		language: z.enum(LANGS).optional(),
		comment_settings: z.enum(['on', 'held', 'off']).optional(),
		description_en: z.object({ mode: z.enum(['append', 'prepend', 'replace']), text: z.string().max(5000) }).optional(),
		description_ar: z.object({ mode: z.enum(['append', 'prepend', 'replace']), text: z.string().max(5000) }).optional(),
		add_playlists: z.array(z.string().max(80)).max(20).optional(),
		remove_playlists: z.array(z.string().max(80)).max(20).optional(),
	})
	.optional();

export const bulkVideos = defineTool({
	name: 'aun_bulk_videos',
	title: { en: 'Edit videos in bulk', ar: 'تعديل المرئيات دفعة واحدة' },
	description: {
		en: 'Acts on up to 50 videos at once: edits metadata (visibility, category, tags, language, comments, descriptions, playlists), undoes such an edit, schedules them one after another, moves them to Trash (the person confirms; restorable for 30 days), restores them, or processes failed videos again. Making videos public needs the publish permission and the person’s confirmation.',
		ar: 'يعمل على ما يصل إلى ٥٠ مرئيًا معًا: يعدّل البيانات (الظهور، التصنيف، الوسوم، اللغة، التعليقات، الأوصاف، قوائم التشغيل)، أو يتراجع عن تعديل، أو يجدولها واحدًا بعد الآخر، أو ينقلها إلى سلة المهملات (بعد تأكيد الشخص، ويمكن استعادتها خلال ٣٠ يومًا)، أو يستعيدها، أو يعيد معالجة المرئيات التي أخفقت.',
	},
	scopes: ['videos:write', 'videos:publish', 'videos:delete'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['update', 'undo', 'schedule', 'delete', 'restore', 'reprocess']),
		video_ids: videoIds.optional().describe('Every action but reprocess with all'),
		changes: bulkChanges.describe('update'),
		operation_id: z.string().max(120).optional().describe('undo: the operationId an update returned'),
		start_at: z.iso.datetime({ offset: true }).optional().describe('schedule: the first video’s time'),
		interval_minutes: z.number().int().min(0).max(10080).optional().describe('schedule: minutes between videos'),
		timezone: z.string().max(64).optional().describe('schedule: IANA zone'),
		all_failed: z.boolean().optional().describe('reprocess: every failed video of the channel'),
		cursor: z.string().max(500).optional().describe('reprocess with all_failed: continue'),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'schedule' ? 'videos:publish' : args.action === 'delete' || args.action === 'restore' ? 'videos:delete' : 'videos:write'),
	operations: ['patch_VideoBulkUpdate', 'post_VideoBulkUndo', 'post_VideoBulkSchedule', 'post_VideoBulkDelete', 'post_VideoBulkRestore', 'post_ChannelReprocess', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const api = await ctx.api();
		const ids = () => need(ctx, args.video_ids, 'video_ids', args.action);
		switch (args.action) {
			case 'update': {
				const c = need(ctx, args.changes, 'changes', 'update');
				const videos = ids();
				if (c.visibility === 'public') {
					requireScope(ctx, 'videos:publish');
					await ctx.confirm('publish', agentCopy('confirm_bulk_publish', ctx.lang, { count: videos.length }));
				}
				const description = c.description_en || c.description_ar ? { ...(c.description_en ? { en: c.description_en } : {}), ...(c.description_ar ? { ar: c.description_ar } : {}) } : undefined;
				const changes = {
					...(c.visibility ? { visibility: c.visibility } : {}),
					...(c.category !== undefined ? { category: c.category } : {}),
					...(c.add_tags ? { addTags: c.add_tags } : {}),
					...(c.remove_tags ? { removeTags: c.remove_tags } : {}),
					...(c.replace_tags ? { replaceTags: c.replace_tags } : {}),
					...(c.language ? { language: c.language } : {}),
					...(c.comment_settings ? { commentSettings: c.comment_settings } : {}),
					...(description ? { description } : {}),
					...(c.add_playlists ? { addPlaylists: c.add_playlists } : {}),
					...(c.remove_playlists ? { removePlaylists: c.remove_playlists } : {}),
				};
				return { structured: { ...(await api.call('patch_VideoBulkUpdate', { channelId: args.channel_id, body: { videoIds: videos, changes } })) } };
			}
			case 'undo':
				return { structured: { ...(await api.call('post_VideoBulkUndo', { body: { operationId: need(ctx, args.operation_id, 'operation_id', 'undo'), ids: ids() } })) } };
			case 'schedule':
				return {
					structured: {
						scheduled: await api.call('post_VideoBulkSchedule', {
							body: {
								videoIds: ids(),
								startAt: need(ctx, args.start_at, 'start_at', 'schedule'),
								timezone: need(ctx, args.timezone, 'timezone', 'schedule'),
								...(args.interval_minutes !== undefined ? { intervalMinutes: args.interval_minutes } : {}),
							},
						}),
					},
				};
			case 'delete': {
				const videos = ids();
				const channel = await channelOrThrow(ctx, args.channel_id);
				await ctx.confirm('delete', agentCopy('confirm_bulk_delete', ctx.lang, { count: videos.length }));
				return { structured: { deleted: await api.call('post_VideoBulkDelete', { channelId: channel.id, headers: { channelId: channel.id }, body: { videoIds: videos } }) } };
			}
			case 'restore':
				return { structured: { restored: await api.call('post_VideoBulkRestore', { body: { videoIds: ids() } }) } };
			case 'reprocess': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				if (args.all_failed) return { structured: { reprocess: await api.call('post_ChannelReprocess', { path: { id: channel.id }, body: { all: true, ...(args.cursor ? { cursor: args.cursor } : {}) } }) } };
				const videos = ids();
				if (videos.length !== 1) throw invalid(ctx.lang, 'reprocess takes one video id, or all_failed');
				return { structured: { reprocess: await api.call('post_ChannelReprocess', { path: { id: channel.id }, body: { videoId: videos[0] } }) } };
			}
		}
	},
});

export const deleteVideo = defineTool({
	name: 'aun_delete_video',
	title: { en: 'Move a video to Trash', ar: 'نقل مرئي إلى سلة المهملات' },
	description: {
		en: 'Moves one video to Trash. It can be restored for 30 days (aun_restore_video), then it is removed for good. Videos are never deleted permanently here.',
		ar: 'ينقل مرئيًا واحدًا إلى سلة المهملات. يمكن استعادته خلال ٣٠ يومًا (aun_restore_video)، ثم يُحذف نهائيًا. لا تُحذف المرئيات نهائيًا من هنا.',
	},
	scopes: ['videos:delete'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({ video_id: videoId, channel_id: channelIdArg, idempotency_key: idempotencyArg }),
	operations: ['delete_VideoDelete', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channel = await channelOrThrow(ctx, args.channel_id);
		const res = await (await ctx.api()).call('delete_VideoDelete', { path: { id: args.video_id }, channelId: channel.id, headers: { channelId: channel.id } });
		return { structured: { videoId: args.video_id, trashed: res } };
	},
});

export const restoreVideo = defineTool({
	name: 'aun_restore_video',
	title: { en: 'Restore a video from Trash', ar: 'استعادة مرئي من سلة المهملات' },
	description: {
		en: 'Brings a video back from Trash, as it was (within 30 days of moving it there).',
		ar: 'يعيد مرئيًا من سلة المهملات كما كان (خلال ٣٠ يومًا من نقله إليها).',
	},
	scopes: ['videos:delete'],
	annotations: WRITE,
	input: z.object({ video_id: videoId, idempotency_key: idempotencyArg }),
	operations: ['post_VideoRestore'],
	async run(args, ctx) {
		return { structured: { videoId: args.video_id, restored: await (await ctx.api()).call('post_VideoRestore', { path: { id: args.video_id } }) } };
	},
});

export const reviewAction = defineTool({
	name: 'aun_review_action',
	title: { en: 'Appeal or resubmit for review', ar: 'الاعتراض أو إعادة الإرسال للمراجعة' },
	description: {
		en: 'For a video held or not approved in pre-publication review: appeal the decision with a message, or send it for review again after fixing it. Reviewers decide; agents can’t approve videos.',
		ar: 'لمرئي محتجز أو غير معتمد في المراجعة قبل النشر: الاعتراض على القرار برسالة، أو إرساله للمراجعة مرة أخرى بعد إصلاحه. القرار للمراجعين، ولا يستطيع الوكلاء اعتماد المرئيات.',
	},
	scopes: ['videos:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	input: z.object({ action: z.enum(['appeal', 'resubmit']), video_id: videoId, message: z.string().min(1).max(2000).optional().describe('appeal'), idempotency_key: idempotencyArg }),
	operations: ['post_VideoReviewAppeal', 'post_VideoReviewResubmit'],
	async run(args, ctx) {
		const api = await ctx.api();
		const path = { id: args.video_id };
		if (args.action === 'appeal') return { structured: { videoId: args.video_id, appeal: await api.call('post_VideoReviewAppeal', { path, body: { message: need(ctx, args.message, 'message', 'appeal') } }) } };
		return { structured: { videoId: args.video_id, resubmitted: await api.call('post_VideoReviewResubmit', { path }) } };
	},
});

export const manageNotes = defineTool({
	name: 'aun_manage_notes',
	title: { en: 'Private notes', ar: 'الملاحظات الخاصة' },
	description: {
		en: 'The person’s private, timestamped notes on videos: list (all or one video’s), add, change or delete one, delete all of them or one video’s (the person confirms), or export them as Markdown.',
		ar: 'ملاحظات الشخص الخاصة المرتبطة بأوقات في المرئيات: عرضها (كلها أو ملاحظات مرئي واحد)، أو إضافة ملاحظة أو تعديلها أو حذفها، أو حذفها كلها أو ملاحظات مرئي واحد (بعد تأكيد الشخص)، أو تصديرها بصيغة Markdown.',
	},
	scopes: ['videos:read', 'videos:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'create', 'update', 'delete', 'delete_all', 'export']),
		note_id: z.string().max(120).optional().describe('update, delete'),
		video_id: videoId.optional().describe('create; list, delete_all and export: only this video’s'),
		start_ms: z.number().int().min(0).optional().describe('create, update: where in the video (milliseconds)'),
		end_ms: z.number().int().min(0).nullable().optional(),
		body: z.string().min(1).max(10000).optional().describe('create, update: the note (Markdown)'),
		cursor: z.string().max(500).optional(),
		limit: z.number().int().min(1).max(200).optional(),
		lang: z.enum(['en', 'ar']).optional().describe('export: headings language'),
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'list' || args.action === 'export' ? 'videos:read' : 'videos:write'),
	operations: ['get_NotesList', 'post_NoteCreate', 'put_NoteUpdate', 'delete_NoteDelete', 'delete_NotesDeleteAll', 'get_NotesExport'],
	async run(args, ctx) {
		const api = await ctx.api();
		const forVideo = args.video_id ? { videoId: args.video_id } : {};
		switch (args.action) {
			case 'list':
				return { structured: { notes: await api.call('get_NotesList', { query: { ...forVideo, ...(args.cursor ? { cursor: args.cursor } : {}), ...(args.limit ? { limit: args.limit } : {}) } }) } };
			case 'create':
				return {
					structured: {
						note: await api.call('post_NoteCreate', {
							body: { videoId: need(ctx, args.video_id, 'video_id', 'create'), startMs: need(ctx, args.start_ms, 'start_ms', 'create'), body: need(ctx, args.body, 'body', 'create'), ...(args.end_ms !== undefined ? { endMs: args.end_ms } : {}) },
						}),
					},
				};
			case 'update':
				return {
					structured: {
						note: await api.call('put_NoteUpdate', {
							path: { id: need(ctx, args.note_id, 'note_id', 'update') },
							body: { startMs: need(ctx, args.start_ms, 'start_ms', 'update'), body: need(ctx, args.body, 'body', 'update'), ...(args.end_ms !== undefined ? { endMs: args.end_ms } : {}) },
						}),
					},
				};
			case 'delete':
				return { structured: { deleted: await api.call('delete_NoteDelete', { path: { id: need(ctx, args.note_id, 'note_id', 'delete') } }) } };
			case 'delete_all':
				await ctx.confirm('notes', args.video_id ? agentCopy('confirm_notes_delete_video', ctx.lang, { video: args.video_id }) : agentCopy('confirm_notes_delete_all', ctx.lang));
				return { structured: { deleted: await api.call('delete_NotesDeleteAll', { query: forVideo }) } };
			case 'export': {
				const markdown = (await api.call('get_NotesExport', { query: { ...forVideo, lang: args.lang ?? ctx.lang } })) as unknown;
				return { summary: typeof markdown === 'string' ? markdown.slice(0, 200) : undefined, structured: { markdown: typeof markdown === 'string' ? markdown : '' } };
			}
		}
	},
});

export const GROUP_C = [listContent, getVideo, updateVideo, setChapters, manageAudioTracks, publishOrSchedule, bulkVideos, deleteVideo, restoreVideo, reviewAction, manageNotes];
