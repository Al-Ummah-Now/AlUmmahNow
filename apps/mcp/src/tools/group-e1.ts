/**
 * Group E, part 1 (wiki AUN-AGENTS §5.2): playlists, live streams, live chat and comments.
 *
 * - The stream key comes back masked; `reveal_secret: true` shows it and is logged (AGT-D11).
 * - Ending a live stream, or deleting one that is live, is confirmed.
 */
import { agentCopy, PLAYLIST_DESCRIPTION_MAX, PLAYLIST_TITLE_MAX } from '@al-ummah/shared-types';
import { z } from 'zod';
import { copy } from '../copy';
import { logger } from '../logger';
import { channelIdArg, confirmTokenArg, idempotencyArg, localizedText } from './args';
import { channelOrThrow } from './group-a';
import { defineTool, ToolError, type ToolContext } from './types';

const id = z.string().min(1).max(120);
const ids = z.array(z.string().min(1).max(80)).min(1).max(200);

export function need<T>(ctx: ToolContext, value: T | undefined, field: string, action: string): T {
	if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
		throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: `${field} is required for ${action}` }));
	}
	return value;
}

function clean(text: { en?: string; ar?: string } | undefined): Record<string, string> | undefined {
	if (!text) return undefined;
	const out = Object.fromEntries(Object.entries(text).filter(([, v]) => typeof v === 'string' && v.length > 0));
	return Object.keys(out).length ? (out as Record<string, string>) : undefined;
}

export const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));

export const managePlaylists = defineTool({
	name: 'aun_manage_playlists',
	title: { en: 'Playlists', ar: 'قوائم التشغيل' },
	description: {
		en: 'The channel’s playlists: list, read one with its videos, create, change (title and description per language, visibility, order rules, cover) or delete one; add, remove or reorder videos (many at once run as a job you can follow and retry); or add a new upload to playlists when it is ready.',
		ar: 'قوائم تشغيل القناة: عرضها، أو قراءة قائمة بمرئياتها، أو إنشاء قائمة، أو تعديلها (العنوان والوصف بكل لغة، والظهور، وقواعد الترتيب، والغلاف)، أو حذفها؛ أو إضافة مرئيات أو إزالتها أو إعادة ترتيبها (الكثير منها يعمل مهمةً يمكن متابعتها وإعادة محاولتها)؛ أو إضافة مرئي مرفوع حديثًا إلى قوائم عند جاهزيته.',
	},
	scopes: ['playlists:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'get', 'items', 'create', 'update', 'delete', 'add_videos', 'remove_videos', 'reorder', 'job', 'retry_job', 'add_on_upload', 'upload_adds']),
		playlist_id: id.optional(),
		title: z.string().min(1).max(PLAYLIST_TITLE_MAX).optional(),
		title_localized: localizedText,
		description: z.string().max(PLAYLIST_DESCRIPTION_MAX).optional(),
		description_localized: localizedText,
		visibility: z.enum(['public', 'unlisted', 'private']).optional(),
		sort_mode: z.enum(['manual', 'auto']).optional(),
		sort_field: z.enum(['added', 'published', 'title', 'views', 'duration']).optional(),
		sort_direction: z.enum(['asc', 'desc']).optional(),
		cover_video_id: z.string().max(80).nullable().optional(),
		video_ids: ids.optional().describe('add_videos, remove_videos, reorder (the full order), create; upload_adds: the uploads to check'),
		video_id: z.string().max(80).optional().describe('add_on_upload: the new upload'),
		playlist_ids: z.array(id).min(1).max(20).optional().describe('add_on_upload'),
		order_key: z.string().max(200).optional().describe('add_on_upload: a key that orders several uploads (e.g. the file name)'),
		job_id: id.optional().describe('job, retry_job'),
		q: z.string().max(200).optional().describe('list: search titles'),
		limit: z.number().int().min(1).max(100).optional(),
		cursor: z.string().max(500).optional(),
		offset: z.number().int().min(0).optional().describe('items'),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: [
		'get_PlaylistsList',
		'get_PlaylistFetch',
		'get_PlaylistManageItems',
		'post_PlaylistCreate',
		'patch_PlaylistUpdate',
		'delete_PlaylistDelete',
		'post_PlaylistAddVideo',
		'post_PlaylistVideosBulkAdd',
		'post_PlaylistVideosBulkRemove',
		'put_PlaylistVideosReorder',
		'get_PlaylistJobFetch',
		'post_PlaylistJobRetry',
		'post_PlaylistUploadAddsCreate',
		'get_PlaylistUploadAddsStatus',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const pid = () => need(ctx, args.playlist_id, 'playlist_id', args.action);
		const fields = {
			...opt('title', args.title),
			...opt('titleLocalized', clean(args.title_localized)),
			...opt('description', args.description),
			...opt('descriptionLocalized', clean(args.description_localized)),
			...opt('visibility', args.visibility),
			...opt('sortMode', args.sort_mode),
			...opt('sortField', args.sort_field),
			...opt('sortDirection', args.sort_direction),
		};
		switch (args.action) {
			case 'list': {
				const channel = await ctx.channel(args.channel_id);
				const query = { ...opt('channelId', channel?.id), ...opt('q', args.q), ...opt('limit', args.limit), ...opt('cursor', args.cursor), ...(channel ? {} : { mine: 'true' as const }) };
				return { structured: { playlists: await api.call('get_PlaylistsList', { query }) } };
			}
			case 'get':
				return { structured: { playlist: await api.call('get_PlaylistFetch', { path: { id: pid() }, query: { includeVideos: 'true' } }) } };
			case 'items':
				return { structured: { items: await api.call('get_PlaylistManageItems', { path: { id: pid() }, query: { ...opt('offset', args.offset), ...opt('limit', args.limit) } }) } };
			case 'create': {
				const channel = await ctx.channel(args.channel_id);
				return { structured: { playlist: await api.call('post_PlaylistCreate', { channelId: channel?.id, body: { ...fields, title: need(ctx, args.title, 'title', 'create'), ...opt('videos', args.video_ids) } }) } };
			}
			case 'update': {
				const body = { ...fields, ...opt('coverVideoId', args.cover_video_id) };
				if (!Object.keys(body).length) throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: 'nothing to change' }));
				return { structured: { playlist: await api.call('patch_PlaylistUpdate', { path: { id: pid() }, body }) } };
			}
			case 'delete':
				return { structured: { deleted: await api.call('delete_PlaylistDelete', { path: { id: pid() } }) } };
			case 'add_videos': {
				const videos = need(ctx, args.video_ids, 'video_ids', 'add_videos');
				if (videos.length === 1) return { structured: { added: await api.call('post_PlaylistAddVideo', { path: { id: pid() }, body: { videoId: videos[0]! } }) } };
				return { structured: { added: await api.call('post_PlaylistVideosBulkAdd', { path: { id: pid() }, body: { videoIds: videos } }) } };
			}
			case 'remove_videos':
				return { structured: { removed: await api.call('post_PlaylistVideosBulkRemove', { path: { id: pid() }, body: { videoIds: need(ctx, args.video_ids, 'video_ids', 'remove_videos') } }) } };
			case 'reorder':
				return { structured: { order: await api.call('put_PlaylistVideosReorder', { path: { id: pid() }, body: { videoIds: need(ctx, args.video_ids, 'video_ids', 'reorder') } }) } };
			case 'job':
				return { structured: { job: await api.call('get_PlaylistJobFetch', { path: { id: pid(), jobId: need(ctx, args.job_id, 'job_id', 'job') } }) } };
			case 'retry_job':
				return { structured: { job: await api.call('post_PlaylistJobRetry', { path: { id: pid(), jobId: need(ctx, args.job_id, 'job_id', 'retry_job') } }) } };
			case 'add_on_upload': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return {
					structured: {
						rule: await api.call('post_PlaylistUploadAddsCreate', {
							channelId: channel.id,
							headers: { channelId: channel.id },
							body: { videoId: need(ctx, args.video_id, 'video_id', 'add_on_upload'), playlistIds: need(ctx, args.playlist_ids, 'playlist_ids', 'add_on_upload'), orderKey: args.order_key ?? new Date().toISOString() },
						}),
					},
				};
			}
			case 'upload_adds':
				return { structured: { status: await api.call('get_PlaylistUploadAddsStatus', { query: { videoIds: need(ctx, args.video_ids, 'video_ids', 'upload_adds').join(',') } }) } };
		}
	},
});

/** The ingest with the stream key masked everywhere it appears (AGT-D11). */
export function maskIngest(ingest: Record<string, unknown> | null): Record<string, unknown> | null {
	if (!ingest) return ingest;
	const key = typeof ingest.streamKey === 'string' ? ingest.streamKey : '';
	if (!key) return ingest;
	const masked = `••••${key.slice(-4)}`;
	const hide = (v: unknown) => (typeof v === 'string' ? v.split(key).join(masked) : v);
	return { ...ingest, streamKey: masked, url: hide(ingest.url), ffmpegExample: hide(ingest.ffmpegExample), keyMasked: true };
}

const chatSettings = {
	allow_chat: z.boolean().optional(),
	chat_replay: z.boolean().optional(),
	slow_mode_seconds: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(30), z.literal(60)]).optional(),
	subscribers_only: z.boolean().optional(),
	ai_hold: z.enum(['none', 'basic', 'strict']).optional(),
};

export const manageLiveStreams = defineTool({
	name: 'aun_manage_live_streams',
	title: { en: 'Live streams', ar: 'البث المباشر' },
	description: {
		en: 'The channel’s live streams and premieres: list, read one or its live state, schedule a new one, change it, get the encoder settings (the stream key stays hidden unless reveal_secret is true), go live, end it (confirmed), delete it (confirmed while live), or swap a premiere’s video.',
		ar: 'البث المباشر والعروض الأولى للقناة: عرضها، أو قراءة بث أو حالته المباشرة، أو جدولة بث جديد، أو تعديله، أو الحصول على إعدادات برنامج البث (يبقى مفتاح البث مخفيًا ما لم يكن reveal_secret صحيحًا)، أو بدء البث، أو إنهاؤه (بتأكيد)، أو حذفه (بتأكيد إن كان مباشرًا)، أو تبديل مرئي العرض الأول.',
	},
	scopes: ['live:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'get', 'state', 'create', 'update', 'ingest', 'start', 'end', 'delete', 'swap_premiere_video']),
		stream_id: id.optional(),
		title: z.string().min(1).max(150).optional(),
		description: z.string().max(5000).optional(),
		scheduled_start: z.iso.datetime({ offset: true }).optional(),
		private: z.boolean().optional(),
		made_for_kids: z.boolean().optional(),
		event_type: z.enum(['jumuah', 'taraweeh', 'conference', 'halqa']).nullable().optional(),
		tags: z.array(z.string().max(100)).max(30).optional(),
		...chatSettings,
		reveal_secret: z.boolean().optional().describe('ingest: show the stream key (logged)'),
		video_id: z.string().max(80).optional().describe('swap_premiere_video'),
		status: z.enum(['scheduled', 'live', 'ended', 'cancelled']).optional().describe('list'),
		kind: z.enum(['live', 'premiere']).optional().describe('list'),
		limit: z.number().int().min(1).max(100).optional(),
		cursor: z.string().max(500).optional(),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: [
		'get_LiveStreamsList',
		'get_LiveStreamGet',
		'get_LiveStreamStateGet',
		'post_LiveStreamCreate',
		'patch_LiveStreamUpdate',
		'get_LiveStreamIngestGet',
		'post_LiveStreamStart',
		'post_LiveStreamEnd',
		'delete_LiveStreamDelete',
		'patch_PremiereSwap',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const sid = () => need(ctx, args.stream_id, 'stream_id', args.action);
		const fields = {
			...opt('title', args.title),
			...opt('description', args.description),
			...opt('scheduledStartTime', args.scheduled_start),
			...opt('isPrivate', args.private),
			...opt('madeForKids', args.made_for_kids),
			...opt('eventType', args.event_type),
			...opt('tags', args.tags),
			...opt('allowChat', args.allow_chat),
			...opt('chatReplay', args.chat_replay),
			...opt('slowModeSeconds', args.slow_mode_seconds),
			...opt('subscribersOnly', args.subscribers_only),
			...opt('aiHold', args.ai_hold),
		};
		const titleOf = async (streamId: string) => {
			const s = (await api.call('get_LiveStreamGet', { path: { id: streamId } })).result.stream as { title?: string; status?: string };
			return { title: s.title ?? streamId, status: s.status };
		};
		switch (args.action) {
			case 'list': {
				const channel = await ctx.channel(args.channel_id);
				return { structured: { streams: await api.call('get_LiveStreamsList', { query: { ...opt('channelId', channel?.id), ...opt('status', args.status), ...opt('kind', args.kind), ...opt('limit', args.limit), ...opt('cursor', args.cursor) } }) } };
			}
			case 'get':
				return { structured: { stream: await api.call('get_LiveStreamGet', { path: { id: sid() } }) } };
			case 'state':
				return { structured: { state: await api.call('get_LiveStreamStateGet', { path: { id: sid() } }) } };
			case 'create': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return { structured: { stream: await api.call('post_LiveStreamCreate', { channelId: channel.id, body: { ...fields, title: need(ctx, args.title, 'title', 'create') } }) } };
			}
			case 'update':
				return { structured: { stream: await api.call('patch_LiveStreamUpdate', { path: { id: sid() }, body: fields }) } };
			case 'ingest': {
				const streamId = sid();
				const res = (await api.call('get_LiveStreamIngestGet', { path: { id: streamId } })) as { result?: { ingest?: Record<string, unknown> | null; state?: unknown } };
				const ingest = res.result?.ingest ?? null;
				if (args.reveal_secret === true) {
					logger.warn('[MCP] Stream key shown to an agent', { userId: ctx.principal.userId, clientId: ctx.principal.clientId, streamId });
					return { structured: { streamId, ingest, state: res.result?.state ?? null } };
				}
				return { structured: { streamId, ingest: maskIngest(ingest), state: res.result?.state ?? null } };
			}
			case 'start':
				return { structured: { started: await api.call('post_LiveStreamStart', { path: { id: sid() } }) } };
			case 'end': {
				const streamId = sid();
				const { title } = await titleOf(streamId);
				await ctx.confirm('end', agentCopy('confirm_end_live', ctx.lang, { title }));
				return { structured: { ended: await api.call('post_LiveStreamEnd', { path: { id: streamId } }) } };
			}
			case 'delete': {
				const streamId = sid();
				const { title, status } = await titleOf(streamId);
				if (status === 'live') await ctx.confirm('end', agentCopy('confirm_end_live', ctx.lang, { title }));
				return { structured: { deleted: await api.call('delete_LiveStreamDelete', { path: { id: streamId } }) } };
			}
			case 'swap_premiere_video':
				return { structured: { premiere: await api.call('patch_PremiereSwap', { path: { id: sid() }, body: { videoId: need(ctx, args.video_id, 'video_id', args.action) } }) } };
		}
	},
});

export const moderateLiveChat = defineTool({
	name: 'aun_moderate_live_chat',
	title: { en: 'Live chat', ar: 'دردشة البث المباشر' },
	description: {
		en: 'A live stream’s chat: read messages or the ones held for review, post as the channel, remove, restore, pin or unpin a message, block its author, or change the chat settings (on or off, replay, slow mode, subscribers only, automatic holding).',
		ar: 'دردشة البث المباشر: قراءة الرسائل أو المحتجزة للمراجعة، أو النشر باسم القناة، أو حذف رسالة أو استعادتها أو تثبيتها أو إلغاء تثبيتها، أو حظر كاتبها، أو تغيير إعدادات الدردشة (تشغيل أو إيقاف، الإعادة، الوضع البطيء، للمشتركين فقط، الاحتجاز التلقائي).',
	},
	scopes: ['comments:moderate', 'live:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['list', 'held', 'post', 'moderate', 'settings']),
		stream_id: id,
		message_id: id.optional().describe('moderate'),
		moderation: z.enum(['remove', 'restore', 'pin', 'unpin', 'block_author']).optional().describe('moderate'),
		text: z.string().min(1).max(500).optional().describe('post'),
		after_id: z.string().max(120).optional().describe('list: newer than this message'),
		limit: z.number().int().min(1).max(200).optional(),
		...chatSettings,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'settings' ? 'live:write' : 'comments:moderate'),
	operations: ['get_LiveChatList', 'get_LiveChatHeld', 'post_LiveChatPost', 'post_LiveChatModerate', 'patch_LiveChatSettingsUpdate'],
	async run(args, ctx) {
		const api = await ctx.api();
		const path = { id: args.stream_id };
		switch (args.action) {
			case 'list':
				return { structured: { messages: await api.call('get_LiveChatList', { path, query: { ...opt('afterId', args.after_id), ...opt('limit', args.limit) } }) } };
			case 'held':
				return { structured: { held: await api.call('get_LiveChatHeld', { path }) } };
			case 'post':
				return { structured: { message: await api.call('post_LiveChatPost', { path, body: { text: need(ctx, args.text, 'text', 'post') } }) } };
			case 'moderate':
				return {
					structured: {
						result: await api.call('post_LiveChatModerate', { path: { id: args.stream_id, messageId: need(ctx, args.message_id, 'message_id', 'moderate') }, body: { action: need(ctx, args.moderation, 'moderation', 'moderate') } }),
					},
				};
			case 'settings': {
				const body = { ...opt('allowChat', args.allow_chat), ...opt('chatReplay', args.chat_replay), ...opt('slowModeSeconds', args.slow_mode_seconds), ...opt('subscribersOnly', args.subscribers_only), ...opt('aiHold', args.ai_hold) };
				return { structured: { settings: await api.call('patch_LiveChatSettingsUpdate', { path, body }) } };
			}
		}
	},
});

/** Which waiting text was read (inbox tab held: `textVersion`) */
const textVersion = z.string().max(64).optional();

export const moderateComments = defineTool({
	name: 'aun_moderate_comments',
	title: { en: 'Comments', ar: 'التعليقات' },
	description: {
		en: 'Comments on the channel’s videos and posts: the inbox, held and removed comments with counts; a video’s comments and replies; reply as the channel, edit or delete the channel’s own comment; approve, hold, restore, pin or heart one, or act on up to 50 at once; and block or unblock commenters.',
		ar: 'التعليقات على مرئيات القناة ومنشوراتها: الوارد والمحتجز والمحذوف مع الأعداد؛ وتعليقات مرئي وردودها؛ والرد باسم القناة، أو تعديل تعليق القناة أو حذفه؛ والموافقة على تعليق أو احتجازه أو استعادته أو تثبيته أو الإعجاب به، أو العمل على ما يصل إلى ٥٠ معًا؛ وحظر المعلّقين أو إلغاء حظرهم.',
	},
	scopes: ['comments:moderate', 'videos:read'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['inbox', 'summary', 'video_comments', 'replies', 'reply', 'edit', 'delete', 'approve', 'hold', 'restore', 'pin', 'unpin', 'heart', 'unheart', 'bulk', 'blocks', 'block', 'unblock']),
		video_id: z.string().max(80).optional().describe('video_comments, replies, reply, edit, delete, approve, hold, restore, pin, heart'),
		comment_id: id.optional(),
		text: z.string().min(1).max(5000).optional().describe('reply, edit'),
		tab: z.enum(['inbox', 'held', 'removed']).optional().describe('inbox'),
		q: z.string().max(200).optional().describe('inbox: search'),
		bulk_action: z.enum(['approve', 'remove', 'restore', 'hold', 'pin', 'unpin', 'heart', 'unheart', 'discard_edit']).optional(),
		items: z
			.array(z.object({ kind: z.enum(['video', 'post']), target_id: z.string().max(120), comment_id: id, text_version: textVersion }))
			.min(1)
			.max(50)
			.optional()
			.describe('bulk'),
		text_version: textVersion.describe('approve: the `textVersion` of the waiting text you read; if its writer changed it since, nothing is published and the answer is text_changed with the new text'),
		user_id: z.string().max(120).optional().describe('block, unblock'),
		sort: z.enum(['newest', 'top']).optional(),
		limit: z.number().int().min(1).max(100).optional(),
		cursor: z.string().max(500).optional(),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	scopeFor: (args) => (args.action === 'video_comments' || args.action === 'replies' ? 'videos:read' : 'comments:moderate'),
	operations: [
		'get_ChannelCommentsList',
		'get_ChannelCommentsSummary',
		'get_CommentList',
		'get_CommentRepliesList',
		'post_CommentCreate',
		'put_CommentUpdate',
		'delete_CommentDelete',
		'post_CommentApprove',
		'post_CommentHold',
		'post_CommentRestore',
		'post_CommentPin',
		'post_CommentHeart',
		'post_ChannelCommentsBulk',
		'get_ChannelBlocksList',
		'post_ChannelBlockAdd',
		'delete_ChannelBlockRemove',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const vid = () => need(ctx, args.video_id, 'video_id', args.action);
		const comment = () => ({ id: vid(), cid: need(ctx, args.comment_id, 'comment_id', args.action) });
		const page = { ...opt('limit', args.limit), ...opt('cursor', args.cursor) };
		switch (args.action) {
			case 'video_comments':
				return { structured: { comments: await api.call('get_CommentList', { path: { id: vid() }, query: { ...page, ...opt('sort', args.sort) } }) } };
			case 'replies':
				return { structured: { replies: await api.call('get_CommentRepliesList', { path: comment(), query: page }) } };
			case 'reply': {
				const channel = await channelOrThrow(ctx, args.channel_id);
				return {
					structured: { comment: await api.call('post_CommentCreate', { path: { id: vid() }, channelId: channel.id, body: { text: need(ctx, args.text, 'text', 'reply'), ...opt('parentCommentId', args.comment_id) } }) },
				};
			}
			case 'edit':
				return { structured: { comment: await api.call('put_CommentUpdate', { path: comment(), body: { text: need(ctx, args.text, 'text', 'edit') } }) } };
			case 'delete':
				return { structured: { deleted: await api.call('delete_CommentDelete', { path: comment() }) } };
			case 'approve':
				return { structured: { result: await api.call('post_CommentApprove', { path: comment(), query: { ...opt('textVersion', args.text_version) } }) } };
			case 'hold':
				return { structured: { result: await api.call('post_CommentHold', { path: comment() }) } };
			case 'restore':
				return { structured: { result: await api.call('post_CommentRestore', { path: comment() }) } };
			case 'pin':
			case 'unpin':
				return { structured: { result: await api.call('post_CommentPin', { path: comment(), body: { pinned: args.action === 'pin' } }) } };
			case 'heart':
			case 'unheart':
				return { structured: { result: await api.call('post_CommentHeart', { path: comment(), body: { hearted: args.action === 'heart' } }) } };
		}
		const channel = await channelOrThrow(ctx, args.channel_id);
		const path = { id: channel.id };
		switch (args.action) {
			case 'inbox':
				return { structured: { channelId: channel.id, comments: await api.call('get_ChannelCommentsList', { path, query: { ...page, ...opt('tab', args.tab), ...opt('q', args.q) } }) } };
			case 'summary':
				return { structured: { channelId: channel.id, summary: await api.call('get_ChannelCommentsSummary', { path }) } };
			case 'bulk':
				return {
					structured: {
						result: await api.call('post_ChannelCommentsBulk', {
							path,
							body: {
								action: need(ctx, args.bulk_action, 'bulk_action', 'bulk'),
								items: need(ctx, args.items, 'items', 'bulk').map((i) => ({ kind: i.kind, targetId: i.target_id, commentId: i.comment_id, ...opt('textVersion', i.text_version) })),
							},
						}),
					},
				};
			case 'blocks':
				return { structured: { channelId: channel.id, blocked: await api.call('get_ChannelBlocksList', { path }) } };
			case 'block':
				return { structured: { blocked: await api.call('post_ChannelBlockAdd', { path, body: { userId: need(ctx, args.user_id, 'user_id', 'block') } }) } };
			case 'unblock':
				return { structured: { unblocked: await api.call('delete_ChannelBlockRemove', { path: { id: channel.id, userId: need(ctx, args.user_id, 'user_id', 'unblock') } }) } };
		}
	},
});

export const GROUP_E1 = [managePlaylists, manageLiveStreams, moderateLiveChat, moderateComments];
