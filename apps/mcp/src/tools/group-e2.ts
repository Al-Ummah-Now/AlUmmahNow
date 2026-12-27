/**
 * Group E, part 2 (wiki AUN-AGENTS §5.2): community posts and Scholar Cards, analytics, the
 * YouTube import, social auto-post and the channel's scholar site.
 *
 * - Signing in at Google or a social network goes through the one-use /connect relay
 *   (ctx.openLink); the account is linked when the person finishes in Studio.
 * - Webhook signing secrets come back masked; `reveal_secret: true` shows one and is logged (AGT-D11).
 * - Site settings and pages change only at the version read (`etag`, sent as If-Match).
 */
import { agentCopy, COMMUNITY_UPLOAD_MB_RANGE, communityUploadLimitsOf, communityUploadSizesProblem, POST_TITLE_MAX, SOCIAL_NETWORKS, SOCIAL_WEBHOOK_EVENTS, type SocialAccountView, type SocialWebhookView } from '@al-ummah/shared-types';
import { isApiClientError, type ApiClient } from '@al-ummah/api-client';
import { z } from 'zod';
import { copy } from '../copy';
import { logger } from '../logger';
import { channelIdArg, confirmTokenArg, idempotencyArg } from './args';
import { channelOrThrow } from './group-a';
import { fetchImage } from './group-b';
import { need, opt } from './group-e1';
import { defineTool, ToolError, type ToolContext } from './types';

const id = z.string().min(1).max(120);
const lang = z.enum(['en', 'ar']);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const object = z.record(z.string(), z.unknown());

const POST_TYPES = ['text', 'image', 'poll', 'quiz', 'video', 'gif', 'article', 'cards', 'link'] as const;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const GIF_TYPES = new Set(['image/gif']);

/**
 * The community image and GIF size limits the admin set (#1430), read from the public
 * GET /api/community/upload-limits each time, so a fetch is cut off where the upload would be refused.
 * When that read fails the fetch takes up to the highest limit an admin can set: the upload
 * endpoint still refuses a file over the live limit, so nothing is wrongly turned away here.
 */
export async function liveCommunityUploadLimits(api: ApiClient) {
	const doFetch = api.options.fetch ?? ((request: Request) => fetch(request));
	try {
		const res = await doFetch(new Request(new URL('/api/community/upload-limits', api.options.baseUrl), { headers: { Accept: 'application/json' } }));
		if (res.ok) {
			const body = (await res.json()) as { result?: unknown };
			if (!communityUploadSizesProblem(body.result)) return communityUploadLimitsOf(body.result as { imageMb: number; gifMb: number });
		}
		logger.warn('community upload limits unreadable', { status: res.status });
	} catch (error) {
		logger.warn('community upload limits unreadable', { error: error instanceof Error ? error.message : String(error) });
	}
	return communityUploadLimitsOf({ imageMb: COMMUNITY_UPLOAD_MB_RANGE.max, gifMb: COMMUNITY_UPLOAD_MB_RANGE.max });
}

const limitsMb = (l: { imageBytes: number; gifBytes: number }) => ({ imageMb: l.imageBytes / (1024 * 1024), gifMb: l.gifBytes / (1024 * 1024) });

function done(ctx: ToolContext, field: string): never {
	throw new ToolError('invalid_arguments', copy('invalid_arguments', ctx.lang, { issues: field }));
}

const NETWORK_LABELS: Readonly<Record<(typeof SOCIAL_NETWORKS)[number], string>> = { x: 'X', telegram: 'Telegram', bluesky: 'Bluesky', mastodon: 'Mastodon' };

// ---------------------------------------------------------------- community

export const manageCommunity = defineTool({
	name: 'aun_manage_community',
	title: { en: 'Community posts and cards', ar: 'منشورات المجتمع والبطاقات' },
	description: {
		en: 'The channel’s community posts: list, read, create (text, image, poll, quiz, video, GIF, article, cards or link), change or delete one (confirmed); upload images or a GIF from public HTTPS links for a post; preview a link. Scholar Cards: check they are on, preview one and publish it as a post (a Quran ayah, a Qaf passage or a message), then follow the job. Qaf sources: search passages, read one, look up authors and books.',
		ar: 'منشورات مجتمع القناة: عرضها، أو قراءة منشور، أو إنشاء منشور (نص، أو صور، أو استطلاع، أو اختبار، أو مرئي، أو صورة متحركة، أو مقال، أو بطاقات، أو رابط)، أو تعديله، أو حذفه (بتأكيد)؛ ورفع صور أو صورة متحركة من روابط HTTPS عامة؛ ومعاينة رابط. بطاقات العلماء: التحقق من تفعيلها، ومعاينة بطاقة ونشرها منشورًا (آية من القرآن، أو نص من قاف، أو رسالة)، ثم متابعة المهمة. مصادر قاف: البحث في النصوص، وقراءة نص، والبحث عن المؤلفين والكتب.',
	},
	scopes: ['social:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
	input: z.object({
		action: z.enum(['list', 'get', 'create', 'update', 'delete', 'upload_images', 'upload_gif', 'link_preview', 'cards_available', 'card_preview', 'card_publish', 'card_status', 'sources_available', 'source_search', 'source_passage', 'source_catalog']),
		post_id: id.optional(),
		type: z.enum(POST_TYPES).optional().describe('create: the kind of post; list: only this kind'),
		status: z.enum(['published', 'scheduled', 'draft', 'deleted']).optional().describe('list'),
		content: z.string().max(10_000).optional(),
		title: z.string().max(POST_TITLE_MAX).optional(),
		slug: z.string().max(200).optional(),
		locale: lang.optional().describe('the language the post is written in'),
		translation_key: z.string().max(200).optional().describe('the same key on the en and ar versions of one post'),
		visibility: z.enum(['public', 'subscribers']).optional().describe('who sees the post: everyone, or the channel’s subscribers'),
		comments_enabled: z.boolean().optional(),
		scheduled_at: z.iso.datetime({ offset: true }).optional(),
		pinned: z.boolean().optional().describe('update'),
		images: z.array(object).max(10).optional().describe('create: the images upload_images returned'),
		video_id: z.string().max(80).optional().describe('create (video post)'),
		gif: object.optional().describe('create: what upload_gif returned'),
		poll: object.optional().describe('{ question, options: [{ text }], multipleChoice?, votingEndsAt? }'),
		quiz: object.optional().describe('{ question, options: [{ text }], correctOptionId, explanation? }'),
		article: object.optional().describe('{ title, excerpt?, body, cover? }'),
		slides: z.array(object).max(10).optional().describe('cards post: [{ image: { url, alt? }, heading?, body?, position? }]'),
		link: object.optional().describe('link post: what link_preview returned, or { url, title? }'),
		image_urls: z.array(z.url().max(2048)).min(1).max(10).optional().describe('upload_images: public HTTPS links (JPEG, PNG, WebP or GIF; each within the admin-set image limit, GET /api/community/upload-limits)'),
		gif_url: z.url().max(2048).optional().describe('upload_gif: a public HTTPS link to a GIF (within the admin-set GIF limit, GET /api/community/upload-limits)'),
		url: z.url().max(2048).optional().describe('link_preview'),
		card: z
			.object({
				source: z.discriminatedUnion('kind', [
					z.object({ kind: z.literal('quran'), surah: z.number().int().min(1).max(114), ayah: z.number().int().min(1).max(286) }),
					z.object({ kind: z.literal('qaf'), passageId: z.string().min(1).max(200) }),
					z.object({ kind: z.literal('message'), text: z.string().min(1).max(600) }),
				]),
				template: z.enum(['fawanees', 'folio', 'editorial']).default('fawanees'),
				palette: z.number().int().min(0).max(20).default(0),
				format: z.enum(['square', 'portrait']).default('square'),
				locale: lang.optional(),
			})
			.optional()
			.describe('card_preview, card_publish'),
		job_id: id.optional().describe('card_status'),
		query: z.string().min(1).max(500).optional().describe('source_search, source_catalog'),
		catalog_type: z.enum(['author', 'book']).optional().describe('source_catalog'),
		passage_id: z.string().max(200).optional().describe('source_passage'),
		page: z.number().int().min(1).optional(),
		limit: z.number().int().min(1).max(50).optional(),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: [
		'get_ListCommunityPosts',
		'get_GetCommunityPost',
		'post_CreateCommunityPost',
		'put_UpdateCommunityPost',
		'delete_DeleteCommunityPost',
		'post_UploadCommunityPostImages',
		'post_UploadCommunityPostGif',
		'post_CommunityLinkPreview',
		'get_CardAvailability',
		'post_CardPreview',
		'post_PublishCard',
		'get_CardPublishStatus',
		'get_QafAvailability',
		'post_QafSearch',
		'get_QafReadPassage',
		'get_QafCatalogLookup',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const channel = await channelOrThrow(ctx, args.channel_id);
		const channelId = channel.id;
		const postId = () => need(ctx, args.post_id, 'post_id', args.action);
		const fields = {
			...opt('content', args.content),
			...opt('title', args.title),
			...opt('slug', args.slug),
			...opt('locale', args.locale),
			...opt('translationKey', args.translation_key),
			...opt('visibility', args.visibility),
			...opt('commentsEnabled', args.comments_enabled),
			...opt('scheduledAt', args.scheduled_at),
			...opt('article', args.article),
			...opt('slides', args.slides),
			...opt('link', args.link),
		};
		const card = () => {
			const c = need(ctx, args.card, 'card', args.action);
			return { id: crypto.randomUUID(), source: c.source, design: { template: c.template, palette: c.palette, format: c.format }, locale: c.locale ?? ctx.lang };
		};
		switch (args.action) {
			case 'list':
				return { structured: { posts: await api.call('get_ListCommunityPosts', { path: { channelId }, query: { ...opt('type', args.type), ...opt('status', args.status), ...opt('page', args.page), ...opt('limit', args.limit) } }) } };
			case 'get':
				return { structured: { post: (await api.call('get_GetCommunityPost', { path: { channelId, postId: postId() } })) as unknown as Record<string, unknown> } };
			case 'create': {
				const body = { ...fields, type: need(ctx, args.type, 'type', 'create'), ...opt('images', args.images), ...opt('videoId', args.video_id), ...opt('gif', args.gif), ...opt('poll', args.poll), ...opt('quiz', args.quiz) };
				return { structured: { post: await api.call('post_CreateCommunityPost', { path: { channelId }, channelId, headers: { channelId }, body: body as never }) } };
			}
			case 'update': {
				const body = { ...fields, ...opt('pinned', args.pinned) };
				if (!Object.keys(body).length) done(ctx, 'nothing to change');
				return { structured: { post: await api.call('put_UpdateCommunityPost', { path: { channelId, postId: postId() }, channelId, headers: { channelId }, body: body as never }) } };
			}
			case 'delete': {
				const pid = postId();
				await ctx.confirm(`delete:${pid}`, agentCopy('confirm_post_delete', ctx.lang));
				return { structured: { deleted: await api.call('delete_DeleteCommunityPost', { path: { channelId, postId: pid }, channelId, headers: { channelId } }) } };
			}
			case 'upload_images': {
				const urls = need(ctx, args.image_urls, 'image_urls', 'upload_images');
				const limits = await liveCommunityUploadLimits(api);
				const images = await Promise.all(urls.map((u) => fetchImage(u, undefined, { types: IMAGE_TYPES, maxBytes: limits.imageBytes })));
				const bad = urls.filter((_, i) => !images[i]);
				if (bad.length) throw new ToolError('image_fetch_failed', copy('community_image_failed', ctx.lang, { urls: bad.join(', '), ...limitsMb(limits) }));
				const form = new FormData();
				images.forEach((img, i) => form.append('images', new Blob([img!.bytes], { type: img!.type }), `image-${i + 1}.${img!.type.split('/')[1]}`));
				return { structured: { uploaded: await api.call('post_UploadCommunityPostImages', { channelId, headers: { channelId }, body: form }) } };
			}
			case 'upload_gif': {
				const gifUrl = need(ctx, args.gif_url, 'gif_url', 'upload_gif');
				const limits = await liveCommunityUploadLimits(api);
				const gif = await fetchImage(gifUrl, undefined, { types: GIF_TYPES, maxBytes: limits.gifBytes });
				if (!gif) throw new ToolError('image_fetch_failed', copy('community_image_failed', ctx.lang, { urls: gifUrl, ...limitsMb(limits) }));
				const form = new FormData();
				form.set('gif', new Blob([gif.bytes], { type: 'image/gif' }), 'post.gif');
				return { structured: { uploaded: (await api.call('post_UploadCommunityPostGif', { channelId, headers: { channelId }, body: form })) as unknown as Record<string, unknown> } };
			}
			case 'link_preview':
				return { structured: { preview: await api.call('post_CommunityLinkPreview', { channelId, headers: { channelId }, body: { url: need(ctx, args.url, 'url', 'link_preview') } }) } };
			case 'cards_available':
				return { structured: { cards: await api.call('get_CardAvailability', { path: { channelId } }) } };
			case 'card_preview':
				return { structured: { preview: (await api.call('post_CardPreview', { path: { channelId }, body: card() })) as Record<string, unknown> } };
			case 'card_publish':
				return { structured: { job: await api.call('post_PublishCard', { path: { channelId }, body: card() }) } };
			case 'card_status':
				return { structured: { job: (await api.call('get_CardPublishStatus', { path: { channelId, jobId: need(ctx, args.job_id, 'job_id', 'card_status') } })) as Record<string, unknown> } };
			case 'sources_available':
				return { structured: await api.call('get_QafAvailability', { path: { channelId } }) };
			case 'source_search':
				return { structured: await api.call('post_QafSearch', { path: { channelId }, body: { query: need(ctx, args.query, 'query', 'source_search'), locale: ctx.lang, ...opt('limit', args.limit) } }) };
			case 'source_passage':
				return { structured: { passage: await api.call('get_QafReadPassage', { path: { channelId, id: need(ctx, args.passage_id, 'passage_id', 'source_passage') }, query: { locale: ctx.lang } }) } };
			case 'source_catalog':
				return { structured: await api.call('get_QafCatalogLookup', { path: { channelId }, query: { type: need(ctx, args.catalog_type, 'catalog_type', 'source_catalog'), query: need(ctx, args.query, 'query', 'source_catalog'), locale: ctx.lang } }) };
		}
	},
});

// ---------------------------------------------------------------- analytics

export const getAnalytics = defineTool({
	name: 'aun_get_analytics',
	title: { en: 'Analytics', ar: 'الإحصاءات' },
	description: {
		en: 'Channel and video analytics: a summary, daily metrics, one channel or video, a video’s audience retention, the top content (by views, watch time or average view duration), or a series by entity and granularity. Dates are YYYY-MM-DD; tz is an IANA time zone.',
		ar: 'إحصاءات القناة والمرئيات: ملخص، أو مقاييس يومية، أو قناة أو مرئي بعينه، أو مدى احتفاظ المرئي بالمشاهدين، أو أفضل المحتوى (حسب المشاهدات أو وقت المشاهدة أو متوسط مدة المشاهدة)، أو سلسلة حسب العنصر والفترة. التواريخ بصيغة YYYY-MM-DD، وtz منطقة زمنية من IANA.',
	},
	scopes: ['analytics:read'],
	annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({
		report: z.enum(['summary', 'metrics', 'channel', 'video', 'retention', 'top_content', 'series']),
		video_id: z.string().max(80).optional().describe('video, retention'),
		date_from: date.optional(),
		date_to: date.optional(),
		tz: z.string().max(64).optional(),
		sort: z.enum(['views', 'watchTime', 'avgViewDuration']).optional().describe('top_content'),
		entity_type: z.enum(['video', 'channel', 'playlist', 'livestream']).optional().describe('series'),
		entity_id: z.string().max(80).optional().describe('series'),
		metrics: z.array(z.enum(['views', 'likes', 'comments', 'shares', 'watch_time', 'engagement_rate'])).min(1).optional().describe('series'),
		granularity: z.enum(['hour', 'day', 'week', 'month']).optional().describe('series'),
		limit: z.number().int().min(1).max(100).optional(),
		cursor: z.string().max(500).optional(),
		channel_id: channelIdArg,
	}),
	operations: ['get_AnalyticsSummaryGet', 'get_AnalyticsMetricsGet', 'get_AnalyticsChannelGet', 'get_AnalyticsVideoGet', 'get_AnalyticsRetentionGet', 'get_ChannelTopContent', 'get_AnalyticsGet', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const api = await ctx.api();
		const range = { ...opt('dateFrom', args.date_from), ...opt('dateTo', args.date_to), ...opt('tz', args.tz) };
		const videoId = () => need(ctx, args.video_id, 'video_id', args.report);
		const channelId = async () => (await channelOrThrow(ctx, args.channel_id)).id;
		switch (args.report) {
			case 'summary':
				return { structured: { report: 'summary', data: await api.call('get_AnalyticsSummaryGet', { query: { ...range, channelId: await channelId() } }) } };
			case 'metrics':
				return { structured: { report: 'metrics', data: await api.call('get_AnalyticsMetricsGet', { query: { ...range, channelId: await channelId(), ...opt('limit', args.limit) } }) } };
			case 'channel':
				return { structured: { report: 'channel', data: await api.call('get_AnalyticsChannelGet', { path: { channelId: await channelId() }, query: range }) } };
			case 'video':
				return { structured: { report: 'video', data: await api.call('get_AnalyticsVideoGet', { path: { videoId: videoId() }, query: range }) } };
			case 'retention':
				return { structured: { report: 'retention', data: await api.call('get_AnalyticsRetentionGet', { path: { videoId: videoId() }, query: range }) } };
			case 'top_content':
				return { structured: { report: 'top_content', data: await api.call('get_ChannelTopContent', { path: { id: await channelId() }, query: { ...range, ...opt('sort', args.sort), ...opt('limit', args.limit), ...opt('cursor', args.cursor) } }) } };
			case 'series': {
				const cid = await channelId();
				const query = {
					...opt('entityType', args.entity_type),
					...opt('entityId', args.entity_id),
					...opt('startDate', args.date_from),
					...opt('endDate', args.date_to),
					...opt('metrics', args.metrics),
					...opt('granularity', args.granularity),
				};
				return { structured: { report: 'series', data: await api.call('get_AnalyticsGet', { query, channelId: cid, headers: { channelId: cid } }) } };
			}
		}
	},
});

// ---------------------------------------------------------------- YouTube import

export const manageYoutubeImport = defineTool({
	name: 'aun_manage_youtube_import',
	title: { en: 'Move from YouTube', ar: 'الانتقال من يوتيوب' },
	description: {
		en: 'Moves a YouTube channel’s videos to this channel. Check it is available and the channel’s imports; connect (a link the person opens to allow access at Google, then finishes in Studio); read an import; pick the videos and playlists; match the person’s Takeout files; start; cancel (confirmed); retry one video; or get the link-back CSV for adding the new links on YouTube.',
		ar: 'ينقل مرئيات قناة على يوتيوب إلى هذه القناة. التحقق من توفّره ومن عمليات استيراد القناة؛ والربط (رابط يفتحه الشخص ليسمح بالوصول في Google، ثم يكمل في الاستوديو)؛ وقراءة عملية استيراد؛ واختيار المرئيات وقوائم التشغيل؛ ومطابقة ملفات Takeout؛ والبدء؛ والإلغاء (بتأكيد)؛ وإعادة محاولة مرئي؛ أو الحصول على ملف CSV بالروابط الجديدة لإضافتها على يوتيوب.',
	},
	scopes: ['import:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
	input: z.object({
		action: z.enum(['available', 'status', 'connect', 'get', 'select', 'matches', 'start', 'cancel', 'retry_item', 'link_back']),
		import_id: id.optional(),
		item_id: id.optional().describe('retry_item'),
		captions: z.boolean().optional().describe('connect: also bring captions (asks Google for one more permission)'),
		item_ids: z.array(id).min(1).max(5000).optional().describe('select: the videos to bring'),
		playlist_ids: z.array(id).max(500).optional().describe('select'),
		visibility_mode: z.enum(['keep', 'private']).optional().describe('select: keep YouTube’s visibility, or import everything private'),
		matches: z.array(object).min(1).max(5000).optional().describe('matches: [{ itemId, match: { zipName, entryName, fileName, size, by } | null }]'),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: [
		'get_YoutubeImportAvailable',
		'get_YoutubeImportStatus',
		'post_YoutubeImportOAuthStart',
		'get_YoutubeImportGet',
		'put_YoutubeImportSelection',
		'put_YoutubeImportMatches',
		'post_YoutubeImportStart',
		'post_YoutubeImportCancel',
		'post_YoutubeImportRetryItem',
		'get_YoutubeImportLinkBack',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const importId = () => need(ctx, args.import_id, 'import_id', args.action);
		const loose = (value: unknown) => (value ?? {}) as Record<string, unknown>;
		switch (args.action) {
			case 'available':
				return { structured: loose(await api.call('get_YoutubeImportAvailable')) };
			case 'status':
				return { structured: loose(await api.call('get_YoutubeImportStatus', { query: { channelId: (await channelOrThrow(ctx, args.channel_id)).id } })) };
			case 'connect': {
				const channelId = (await channelOrThrow(ctx, args.channel_id)).id;
				const label = 'YouTube';
				const link = await ctx.openLink('youtube', label, copy('open_link_prompt', ctx.lang, { label }), async () => {
					const res = loose(await api.call('post_YoutubeImportOAuthStart', { body: { channelId, locale: ctx.lang, ...opt('captions', args.captions) } }));
					if (typeof res.url !== 'string') throw new ToolError('connect_unavailable', copy('connect_unavailable', ctx.lang));
					return res.url;
				});
				if ('opened' in link) return { structured: { status: 'opened', next: 'status' } };
				return { summary: copy('open_link', ctx.lang, { label, url: link.url }), structured: { status: 'open_link', url: link.url, expires_in: 600 } };
			}
			case 'get':
				return { structured: loose(await api.call('get_YoutubeImportGet', { path: { importId: importId() } })) };
			case 'select':
				return {
					structured: loose(
						await api.call('put_YoutubeImportSelection', {
							path: { importId: importId() },
							body: { itemIds: need(ctx, args.item_ids, 'item_ids', 'select'), ...opt('playlistIds', args.playlist_ids), ...opt('visibilityMode', args.visibility_mode) },
						}),
					),
				};
			case 'matches':
				return { structured: loose(await api.call('put_YoutubeImportMatches', { path: { importId: importId() }, body: { matches: need(ctx, args.matches, 'matches', 'matches') as never } })) };
			case 'start':
				return { structured: loose(await api.call('post_YoutubeImportStart', { path: { importId: importId() } })) };
			case 'cancel': {
				const iid = importId();
				await ctx.confirm(`cancel:${iid}`, agentCopy('confirm_import_cancel', ctx.lang));
				return { structured: loose(await api.call('post_YoutubeImportCancel', { path: { importId: iid } })) };
			}
			case 'retry_item':
				return { structured: loose(await api.call('post_YoutubeImportRetryItem', { path: { importId: importId(), itemId: need(ctx, args.item_id, 'item_id', 'retry_item') } })) };
			case 'link_back': {
				const csv = (await api.call('get_YoutubeImportLinkBack', { path: { importId: importId() } })) as unknown;
				return { structured: { format: 'csv', csv: typeof csv === 'string' ? csv : '' } };
			}
		}
	},
});

// ---------------------------------------------------------------- social

/** `whsec_…` → `whsec_••••abcd` */
export function maskSecret(secret: string): string {
	return `${secret.startsWith('whsec_') ? 'whsec_' : ''}••••${secret.slice(-4)}`;
}

export const manageSocial = defineTool({
	name: 'aun_manage_social',
	title: { en: 'Social auto-post and webhooks', ar: 'النشر التلقائي والإشعارات التلقائية' },
	description: {
		en: 'Posts new uploads to the channel’s social accounts. See the accounts, templates, recent deliveries and webhooks; connect an account (a link the person opens, then finishes in Studio; Telegram gives a code to post to the bot); change an account’s language or rules; disconnect one (confirmed); set the post templates; retry a delivery; add, change, test or delete (confirmed) a webhook; make a new signing secret (confirmed); or get a video’s share kit. Signing secrets stay hidden unless reveal_secret is true.',
		ar: 'ينشر المرئيات الجديدة على حسابات القناة في مواقع التواصل. عرض الحسابات والقوالب وعمليات الإرسال الأخيرة والإشعارات التلقائية (Webhooks)؛ وربط حساب (رابط يفتحه الشخص ثم يكمل في الاستوديو؛ وفي تيليجرام رمز يُرسل إلى البوت)؛ وتغيير لغة الحساب أو قواعده؛ وفصله (بتأكيد)؛ وتعيين قوالب المنشورات؛ وإعادة محاولة إرسال؛ وإضافة إشعار تلقائي أو تعديله أو اختباره أو حذفه (بتأكيد)؛ وإنشاء سرّ توقيع جديد (بتأكيد)؛ أو الحصول على حزمة مشاركة مرئي. تبقى أسرار التوقيع مخفية ما لم يكن reveal_secret صحيحًا.',
	},
	scopes: ['social:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
	input: z.object({
		action: z.enum(['overview', 'connect', 'telegram_status', 'update_account', 'disconnect', 'set_templates', 'deliveries', 'retry_delivery', 'create_webhook', 'update_webhook', 'delete_webhook', 'test_webhook', 'rotate_secret', 'webhook_deliveries', 'share_kit']),
		network: z.enum(SOCIAL_NETWORKS).optional().describe('connect'),
		handle: z.string().max(253).optional().describe('connect: Bluesky handle'),
		instance: z.string().max(512).optional().describe('connect: Mastodon server'),
		language: lang.optional().describe('connect, update_account: the language posts go out in'),
		code: z.string().max(64).optional().describe('telegram_status'),
		account_id: id.optional(),
		rules: z.array(object).max(20).optional().describe('update_account: [{ event, enabled, format? }]'),
		templates: z.array(object).max(20).optional().describe('set_templates: the full list'),
		delivery_id: id.optional().describe('retry_delivery'),
		format: z.enum(['video', 'link']).optional().describe('retry_delivery'),
		webhook_id: id.optional(),
		url: z.url().max(2048).optional().describe('create_webhook: an HTTPS endpoint'),
		events: z.array(z.enum(SOCIAL_WEBHOOK_EVENTS)).min(1).optional().describe('create_webhook, update_webhook'),
		enabled: z.boolean().optional().describe('update_webhook'),
		reveal_secret: z.boolean().optional().describe('create_webhook, rotate_secret: show the signing secret (logged)'),
		video_id: z.string().max(80).optional().describe('share_kit'),
		clip: z.string().max(80).optional().describe('share_kit: a Short made from the video'),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: [
		'get_SocialOverview',
		'post_SocialConnect',
		'get_SocialTelegramPending',
		'patch_SocialAccount',
		'delete_SocialAccount',
		'put_SocialTemplates',
		'get_SocialDeliveries',
		'post_SocialDeliveryRetry',
		'post_SocialWebhookCreate',
		'patch_SocialWebhook',
		'delete_SocialWebhook',
		'post_SocialWebhookTest',
		'post_SocialWebhookSecret',
		'get_SocialWebhookDeliveries',
		'get_SocialShareKit',
		'get_ChannelAccessList',
	],
	async run(args, ctx) {
		const api = await ctx.api();
		const channelId = (await channelOrThrow(ctx, args.channel_id)).id;
		const accountId = () => need(ctx, args.account_id, 'account_id', args.action);
		const webhookId = () => need(ctx, args.webhook_id, 'webhook_id', args.action);
		const overview = () => api.call('get_SocialOverview', { path: { channelId } });
		const webhookHost = async (wid: string) => {
			const hook = ((await overview()).webhooks ?? []).find((w: SocialWebhookView) => w.id === wid);
			return hook ? new URL(hook.url).host : wid;
		};
		const secretOut = (secret: string, action: string) => {
			if (args.reveal_secret !== true) return { secret: maskSecret(secret), secret_hidden: true, note: copy('secret_masked', ctx.lang) };
			logger.warn('[MCP] Webhook secret shown to an agent', { userId: ctx.principal.userId, clientId: ctx.principal.clientId, channelId, action });
			return { secret };
		};
		switch (args.action) {
			case 'overview':
				return { structured: { channelId, ...(await overview()) } };
			case 'connect': {
				const network = need(ctx, args.network, 'network', 'connect');
				const body = { network, language: args.language ?? ctx.lang, returnLang: ctx.lang, ...opt('handle', args.handle), ...opt('instance', args.instance) };
				if (network === 'telegram') {
					const res = await api.call('post_SocialConnect', { path: { channelId }, body });
					return { structured: { status: 'telegram_code', ...res } };
				}
				const label = NETWORK_LABELS[network];
				const link = await ctx.openLink(`social:${network}`, label, copy('open_link_prompt', ctx.lang, { label }), async () => {
					const res = await api.call('post_SocialConnect', { path: { channelId }, body });
					if (res.kind !== 'redirect') throw new ToolError('connect_unavailable', copy('connect_unavailable', ctx.lang));
					return res.authorizeUrl;
				});
				if ('opened' in link) return { structured: { status: 'opened', next: 'overview' } };
				return { summary: copy('open_link', ctx.lang, { label, url: link.url }), structured: { status: 'open_link', url: link.url, expires_in: 600 } };
			}
			case 'telegram_status':
				return { structured: await api.call('get_SocialTelegramPending', { path: { channelId, code: need(ctx, args.code, 'code', 'telegram_status') } }) };
			case 'update_account': {
				const body = { ...opt('language', args.language), ...opt('rules', args.rules) };
				if (!Object.keys(body).length) done(ctx, 'nothing to change');
				return { structured: await api.call('patch_SocialAccount', { path: { channelId, accountId: accountId() }, body }) };
			}
			case 'disconnect': {
				const aid = accountId();
				const account = (await overview()).accounts.find((a: SocialAccountView) => a.id === aid);
				const values = { network: account ? NETWORK_LABELS[account.network] : '', account: account?.handle || account?.displayName || aid };
				await ctx.confirm(`disconnect:${aid}`, agentCopy('confirm_social_disconnect', ctx.lang, values));
				return { structured: await api.call('delete_SocialAccount', { path: { channelId, accountId: aid } }) };
			}
			case 'set_templates':
				return { structured: await api.call('put_SocialTemplates', { path: { channelId }, body: { templates: need(ctx, args.templates, 'templates', 'set_templates') as never } }) };
			case 'deliveries':
				return { structured: await api.call('get_SocialDeliveries', { path: { channelId } }) };
			case 'retry_delivery':
				return { structured: await api.call('post_SocialDeliveryRetry', { path: { channelId, id: need(ctx, args.delivery_id, 'delivery_id', 'retry_delivery') }, body: { ...opt('format', args.format) } }) };
			case 'create_webhook': {
				const res = await api.call('post_SocialWebhookCreate', { path: { channelId }, body: { url: need(ctx, args.url, 'url', 'create_webhook'), events: need(ctx, args.events, 'events', 'create_webhook') } });
				return { structured: { webhook: res.webhook, ...secretOut(res.secret, 'create') } };
			}
			case 'update_webhook': {
				const body = { ...opt('enabled', args.enabled), ...opt('events', args.events) };
				if (!Object.keys(body).length) done(ctx, 'nothing to change');
				return { structured: await api.call('patch_SocialWebhook', { path: { channelId, id: webhookId() }, body }) };
			}
			case 'delete_webhook': {
				const wid = webhookId();
				await ctx.confirm(`webhook-delete:${wid}`, agentCopy('confirm_webhook_delete', ctx.lang, { host: await webhookHost(wid) }));
				return { structured: await api.call('delete_SocialWebhook', { path: { channelId, id: wid } }) };
			}
			case 'test_webhook':
				return { structured: await api.call('post_SocialWebhookTest', { path: { channelId, id: webhookId() } }) };
			case 'rotate_secret': {
				const wid = webhookId();
				await ctx.confirm(`webhook-rotate:${wid}`, agentCopy('confirm_webhook_rotate', ctx.lang, { host: await webhookHost(wid) }));
				const res = await api.call('post_SocialWebhookSecret', { path: { channelId, id: wid } });
				return { structured: { webhookId: wid, ...secretOut(res.secret, 'rotate') } };
			}
			case 'webhook_deliveries':
				return { structured: await api.call('get_SocialWebhookDeliveries', { path: { channelId, id: webhookId() } }) };
			case 'share_kit':
				return { structured: await api.call('get_SocialShareKit', { path: { channelId, videoId: need(ctx, args.video_id, 'video_id', 'share_kit') }, query: { ...opt('clip', args.clip) } }) };
		}
	},
});

// ---------------------------------------------------------------- scholar site

/** A stale etag (412 changed_elsewhere) → read again, then change. */
async function atVersion<T>(ctx: ToolContext, call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		if (isApiClientError(error) && error.status === 412) throw new ToolError('changed_elsewhere', copy('site_changed', ctx.lang));
		throw error;
	}
}

export const manageScholarSite = defineTool({
	name: 'aun_manage_scholar_site',
	title: { en: 'Scholar site', ar: 'موقع العالم' },
	description: {
		en: 'The channel’s own website (when the channel has one): read its settings and themes, change them (name, logo, theme, languages, navigation, about, home page, SEO, redirects) at the version read (etag), get a preview link, and manage its pages: list, read, create, change (at the etag read), restore an earlier version or delete one (confirmed). Pages are drafts until status is published.',
		ar: 'الموقع الخاص بالقناة (إن كان لها موقع): قراءة إعداداته وقوالبه، وتعديلها (الاسم، والشعار، والقالب، واللغات، والتنقّل، والتعريف، والصفحة الرئيسية، وتحسين الظهور في البحث، وإعادات التوجيه) عند النسخة المقروءة (etag)، والحصول على رابط معاينة، وإدارة صفحاته: عرضها، أو قراءة صفحة، أو إنشاؤها، أو تعديلها (عند النسخة المقروءة)، أو استعادة نسخة سابقة، أو حذفها (بتأكيد). تبقى الصفحات مسودات حتى تصبح حالتها published.',
	},
	scopes: ['sites:write'],
	annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
	input: z.object({
		action: z.enum(['get', 'update', 'preview', 'pages', 'page_get', 'page_create', 'page_update', 'page_restore', 'page_delete']),
		settings: object.optional().describe('update, preview: { themeRef?, name?: {en,ar}, logoUrl?, faviconUrl?, locales?, navigation?, about?: {en,ar}, home?: { pageId }, seo?, redirects? }'),
		etag: z.string().min(1).max(200).optional().describe('update, page_update: the etag from get / page_get'),
		page_id: z.string().max(27).optional(),
		page: object.optional().describe('page_create, page_update: { slug, title: {en,ar}, description?: {en,ar}, blocks?: { en: [...], ar: [...] }, status?: draft|published }'),
		revision: z.number().int().min(0).max(100).optional().describe('page_restore: which earlier version (0 = the newest kept)'),
		channel_id: channelIdArg,
		confirm_token: confirmTokenArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['get_SiteGet', 'put_SiteUpdate', 'post_SitePreview', 'get_SitePages', 'post_SitePageCreate', 'get_SitePage', 'put_SitePage', 'post_SitePageRestore', 'delete_SitePage', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const api = await ctx.api();
		const channelId = (await channelOrThrow(ctx, args.channel_id)).id;
		const pageId = () => need(ctx, args.page_id, 'page_id', args.action);
		const etag = () => need(ctx, args.etag, 'etag', args.action);
		switch (args.action) {
			case 'get':
				return { structured: await api.call('get_SiteGet', { path: { channelId } }) };
			case 'update': {
				const tag = etag();
				return { structured: await atVersion(ctx, () => api.call('put_SiteUpdate', { path: { channelId }, headers: { 'If-Match': tag }, body: need(ctx, args.settings, 'settings', 'update') as never })) };
			}
			case 'preview':
				return { structured: await api.call('post_SitePreview', { path: { channelId }, body: (args.settings ?? {}) as never }) };
			case 'pages':
				return { structured: await api.call('get_SitePages', { path: { channelId } }) };
			case 'page_get':
				return { structured: await api.call('get_SitePage', { path: { channelId, pageId: pageId() } }) };
			case 'page_create':
				return { structured: await api.call('post_SitePageCreate', { path: { channelId }, body: need(ctx, args.page, 'page', 'page_create') as never }) };
			case 'page_update': {
				const tag = etag();
				const pid = pageId();
				return { structured: await atVersion(ctx, () => api.call('put_SitePage', { path: { channelId, pageId: pid }, headers: { 'If-Match': tag }, body: need(ctx, args.page, 'page', 'page_update') as never })) };
			}
			case 'page_restore':
				return { structured: await api.call('post_SitePageRestore', { path: { channelId, pageId: pageId() }, body: { index: need(ctx, args.revision, 'revision', 'page_restore') } }) };
			case 'page_delete': {
				const pid = pageId();
				const current = await api.call('get_SitePage', { path: { channelId, pageId: pid } });
				const title = current.page.title?.[ctx.lang] ?? current.page.title?.en ?? current.page.title?.ar ?? current.page.slug;
				await ctx.confirm(`page-delete:${pid}`, agentCopy('confirm_site_page_delete', ctx.lang, { title }));
				return { structured: await api.call('delete_SitePage', { path: { channelId, pageId: pid } }) };
			}
		}
	},
});

export const GROUP_E2 = [manageCommunity, getAnalytics, manageYoutubeImport, manageSocial, manageScholarSite];
