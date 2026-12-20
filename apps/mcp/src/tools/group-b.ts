/**
 * Group B (wiki AUN-AGENTS §5.2, §6): uploads. A chat host has no file to send, so:
 * - aun_pull_video_from_url copies a direct HTTPS link (api-videos checks it and pulls it in the
 *   background);
 * - aun_initiate_upload / aun_initiate_batch_upload open uploads whose bytes come from the aun CLI
 *   or Studio (and later the uploader app, §5.5);
 * - aun_upload_thumbnail takes a public HTTPS image link (2 MB at most) and uploads it.
 * Leaving visibility out follows the channel's upload defaults, with no prompt (AGT-D7).
 */
import { VIDEO_TITLE_MAX } from '@al-ummah/shared-types';
import { z } from 'zod';
import { copy } from '../copy';
import { channelIdArg, idempotencyArg, localizedText } from './args';
import { defineTool, ToolError, type ToolContext } from './types';

const visibility = z.enum(['public', 'unlisted', 'private']).optional().describe('Left out: the channel’s upload default');
const format = z.enum(['short', 'video', 'auto']).optional();
const videoId = z.string().min(1).max(80);

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

async function actingChannelId(ctx: ToolContext, requested: string | undefined): Promise<string | undefined> {
	return (await ctx.channel(requested))?.id;
}

const metadata = {
	title: z.string().min(1).max(VIDEO_TITLE_MAX),
	description: z.string().max(5000).optional(),
	title_localized: localizedText,
	description_localized: localizedText,
	tags: z.string().max(500).optional().describe('Comma-separated'),
	visibility,
	format,
	is_draft: z.boolean().optional(),
};

export const pullVideoFromUrl = defineTool({
	name: 'aun_pull_video_from_url',
	title: { en: 'Upload a video from a link', ar: 'رفع مرئي من رابط' },
	description: {
		en: 'Uploads a video from a direct HTTPS link to the file (MP4, MOV, M4V, WebM, MKV, AVI, WMV or FLV). The file is copied in the background and processed like any upload; follow it with aun_get_upload_status.',
		ar: 'يرفع مرئيًا من رابط HTTPS مباشر إلى الملف (MP4 أو MOV أو M4V أو WebM أو MKV أو AVI أو WMV أو FLV). يُنسخ الملف في الخلفية ويُعالج مثل أي رفع، وتابعه بالأداة aun_get_upload_status.',
	},
	scopes: ['videos:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
	input: z.object({
		url: z.url().max(2048).describe('Direct HTTPS link to the video file'),
		...metadata,
		category: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/).optional(),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_UploadPullEndpoint', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channelId = await actingChannelId(ctx, args.channel_id);
		const res = await (await ctx.api()).call('post_UploadPullEndpoint', {
			channelId,
			body: {
				url: args.url,
				title: args.title,
				...(args.description !== undefined ? { description: args.description } : {}),
				...(args.title_localized ? { titleLocalized: clean(args.title_localized) } : {}),
				...(args.description_localized ? { descriptionLocalized: clean(args.description_localized) } : {}),
				...(args.tags !== undefined ? { tags: args.tags } : {}),
				...(args.visibility ? { visibility: args.visibility } : {}),
				...(args.format ? { format: args.format } : {}),
				...(args.is_draft !== undefined ? { isDraft: args.is_draft } : {}),
				...(args.category ? { category: args.category } : {}),
			},
		});
		return { summary: res.result.videoId, structured: { ...res.result, channelId: channelId ?? null } };
	},
});

/** `{ en?: string; ar?: string }` → only the languages given. */
function clean(text: { en?: string; ar?: string }): Record<string, string> {
	return Object.fromEntries(Object.entries(text).filter(([, v]) => typeof v === 'string' && v.length > 0)) as Record<string, string>;
}

export const initiateUpload = defineTool({
	name: 'aun_initiate_upload',
	title: { en: 'Start an upload', ar: 'بدء رفع' },
	description: {
		en: 'Opens an upload for a file of the given size and type and returns its video id. The file itself is sent with the aun CLI (aun videos upload) or Studio; for a link, use aun_pull_video_from_url.',
		ar: 'يفتح رفعًا لملف بالحجم والنوع المحددين ويعيد معرّف المرئي. يُرسل الملف نفسه بأداة aun (aun videos upload) أو من الاستوديو، وللرابط استخدم aun_pull_video_from_url.',
	},
	scopes: ['videos:write'],
	annotations: WRITE,
	input: z.object({
		...metadata,
		file_size: z.number().int().positive().describe('Bytes'),
		mime_type: z.string().min(3).max(100).describe('e.g. video/mp4'),
		file_name: z.string().max(255).optional(),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_UploadInitiateEndpoint', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channelId = await actingChannelId(ctx, args.channel_id);
		const res = await (await ctx.api()).call('post_UploadInitiateEndpoint', {
			channelId,
			body: {
				title: args.title,
				fileSize: args.file_size,
				mimeType: args.mime_type,
				...(args.description !== undefined ? { description: args.description } : {}),
				...(args.title_localized ? { titleLocalized: clean(args.title_localized) } : {}),
				...(args.description_localized ? { descriptionLocalized: clean(args.description_localized) } : {}),
				...(args.tags !== undefined ? { tags: args.tags } : {}),
				...(args.visibility ? { visibility: args.visibility } : {}),
				...(args.format ? { format: args.format } : {}),
				...(args.is_draft !== undefined ? { isDraft: args.is_draft } : {}),
			},
		});
		const r = res.result;
		return {
			summary: copy('upload_bytes_hint', ctx.lang),
			structured: {
				videoId: r.videoId,
				tusSessionId: r.tusSessionId,
				chunkSize: r.chunkSize,
				resumable: r.resumable,
				expiresAt: r.expiresAt ?? null,
				channelId: channelId ?? null,
				next: copy('upload_bytes_hint', ctx.lang),
			},
		};
	},
});

export const initiateBatchUpload = defineTool({
	name: 'aun_initiate_batch_upload',
	title: { en: 'Start several uploads', ar: 'بدء عدة عمليات رفع' },
	description: {
		en: 'Opens up to 15 uploads at once (one per file) and returns their video ids. Files are sent with the aun CLI or Studio. Uploads over the person’s limit come back as deferred, with when to retry.',
		ar: 'يفتح حتى ١٥ عملية رفع معًا (واحدة لكل ملف) ويعيد معرّفات المرئيات. تُرسل الملفات بأداة aun أو من الاستوديو، وما يتجاوز حد الشخص يعود مؤجلًا مع موعد إعادة المحاولة.',
	},
	scopes: ['videos:write'],
	annotations: WRITE,
	input: z.object({
		videos: z
			.array(
				z.object({
					title: z.string().min(1).max(VIDEO_TITLE_MAX),
					description: z.string().max(5000).optional(),
					file_size: z.number().int().positive(),
					mime_type: z.string().min(3).max(100),
					file_name: z.string().max(255).optional(),
					tags: z.string().max(500).optional(),
					visibility,
					format,
				}),
			)
			.min(1)
			.max(15),
		category: z.string().max(40).optional(),
		channel_id: channelIdArg,
		idempotency_key: idempotencyArg,
	}),
	operations: ['post_UploadBatchInitiateEndpoint', 'get_ChannelAccessList'],
	async run(args, ctx) {
		const channelId = await actingChannelId(ctx, args.channel_id);
		const res = await (await ctx.api()).call('post_UploadBatchInitiateEndpoint', {
			channelId,
			body: {
				videos: args.videos.map((v) => ({
					title: v.title,
					fileSize: v.file_size,
					mimeType: v.mime_type,
					...(v.description !== undefined ? { description: v.description } : {}),
					...(v.file_name ? { fileName: v.file_name } : {}),
					...(v.tags !== undefined ? { tags: v.tags } : {}),
					...(v.visibility ? { visibility: v.visibility } : {}),
					...(v.format ? { format: v.format } : {}),
				})),
				...(channelId || args.category ? { sharedMetadata: { ...(channelId ? { channelId } : {}), ...(args.category ? { category: args.category } : {}) } } : {}),
			},
		});
		return {
			summary: copy('upload_bytes_hint', ctx.lang),
			structured: { uploads: res.result, deferred: res.deferred ?? null, channelId: channelId ?? null, next: copy('upload_bytes_hint', ctx.lang) },
		};
	},
});

export const getUploadStatus = defineTool({
	name: 'aun_get_upload_status',
	title: { en: 'Upload status', ar: 'حالة الرفع' },
	description: {
		en: 'Where an upload is: uploading, processing (with progress) or ready, or why it failed; with include_resume, what the upload still needs to continue.',
		ar: 'مرحلة الرفع: جارٍ الرفع أو قيد المعالجة (مع نسبة التقدم) أو جاهز، أو سبب الإخفاق، ومع include_resume ما يحتاجه الرفع ليكتمل.',
	},
	scopes: ['videos:read'],
	annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
	input: z.object({ video_id: videoId, include_resume: z.boolean().optional(), channel_id: channelIdArg, idempotency_key: idempotencyArg }),
	operations: ['get_VideoUploadStatus', 'get_UploadResumeEndpoint'],
	async run(args, ctx) {
		const api = await ctx.api();
		const channelId = args.channel_id;
		const [status, resume] = await Promise.all([
			api.call('get_VideoUploadStatus', { path: { id: args.video_id }, channelId }),
			args.include_resume ? api.call('get_UploadResumeEndpoint', { path: { videoId: args.video_id }, channelId }).then((r) => r.result).catch(() => null) : Promise.resolve(undefined),
		]);
		return { summary: status.result.status, structured: { ...status.result, ...(resume !== undefined ? { resume } : {}) } };
	},
});

const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
const THUMBNAIL_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_REDIRECTS = 3;

/** A host we never fetch: IP literals, localhost and internal names (the image must be public). */
export function isBlockedHost(hostname: string): boolean {
	const h = hostname.toLowerCase().replace(/\.$/, '');
	if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[')) return true;
	return !h.includes('.');
}

export interface ImageRules {
	types: ReadonlySet<string>;
	maxBytes: number;
}

/** The image behind a public HTTPS link (a thumbnail: JPEG, PNG or WebP, 2 MB at most); null when it can't be used. */
export async function fetchImage(
	url: string,
	doFetch: (request: Request) => Promise<Response> = (r) => fetch(r),
	rules: ImageRules = { types: THUMBNAIL_TYPES, maxBytes: THUMBNAIL_MAX_BYTES },
): Promise<{ bytes: Uint8Array; type: string } | null> {
	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		let parsed: URL;
		try {
			parsed = new URL(current);
		} catch {
			return null;
		}
		if (parsed.protocol !== 'https:' || parsed.username || parsed.password || isBlockedHost(parsed.hostname)) return null;
		const res = await doFetch(new Request(parsed.toString(), { redirect: 'manual', headers: { Accept: [...rules.types].join(', ') } })).catch(() => null);
		if (!res) return null;
		if (res.status >= 300 && res.status < 400) {
			const location = res.headers.get('location');
			if (!location) return null;
			current = new URL(location, parsed).toString();
			continue;
		}
		if (!res.ok || !res.body) return null;
		const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
		if (!rules.types.has(type)) return null;
		const declared = Number(res.headers.get('content-length'));
		if (Number.isFinite(declared) && declared > rules.maxBytes) return null;
		const reader = res.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > rules.maxBytes) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(value);
		}
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const c of chunks) {
			bytes.set(c, offset);
			offset += c.byteLength;
		}
		return { bytes, type };
	}
	return null;
}

export const uploadThumbnail = defineTool({
	name: 'aun_upload_thumbnail',
	title: { en: 'Set a video thumbnail', ar: 'تعيين صورة مصغّرة لمرئي' },
	description: {
		en: 'Sets a video’s thumbnail from a public HTTPS link to a JPEG, PNG or WebP image (2 MB at most, at least 320×180).',
		ar: 'يعيّن الصورة المصغّرة لمرئي من رابط HTTPS عام لصورة JPEG أو PNG أو WebP (لا تتجاوز ٢ ميجابايت، وبحجم ٣٢٠×١٨٠ على الأقل).',
	},
	scopes: ['videos:write'],
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
	input: z.object({ video_id: videoId, image_url: z.url().max(2048), channel_id: channelIdArg, idempotency_key: idempotencyArg }),
	operations: ['post_VideoThumbnailUpload'],
	async run(args, ctx) {
		const image = await fetchImage(args.image_url);
		if (!image) throw new ToolError('thumbnail_fetch_failed', copy('thumbnail_fetch_failed', ctx.lang));
		const ext = image.type === 'image/png' ? 'png' : image.type === 'image/webp' ? 'webp' : 'jpg';
		const form = new FormData();
		form.set('thumbnail', new Blob([image.bytes], { type: image.type }), `thumbnail.${ext}`);
		const res = await (await ctx.api()).call('post_VideoThumbnailUpload', { path: { id: args.video_id }, channelId: args.channel_id, body: form });
		return { structured: { videoId: args.video_id, thumbnail: res } };
	},
});

export const GROUP_B = [initiateUpload, pullVideoFromUrl, initiateBatchUpload, getUploadStatus, uploadThumbnail];
