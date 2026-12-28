/**
 * One imported item as a community post on the channel (wiki TOOLS-ADMIN TA-9, "How imported items
 * reach the scholar page"): text → a text post, images → an image post (copied to the media host
 * first), a link → a link post, a video → the normal upload, then a video post. The post is the
 * channel's, as if the owner had posted it; it keeps the original's link and time (importedFrom), and
 * goes through the same writer and moderation as a Studio post (lib/community/writePost.ts).
 *
 * Idempotent: the post id is recorded on the item before anything is written, so a retry rewrites the
 * same post; the video is claimed by its file claim (lib/importSources/video.ts).
 */
import {
	parsePostFields,
	PostStatus,
	PostType,
	PostVisibility,
	slugify,
	storedPostText,
	type Channel,
	type CommunityPost,
	type PostImage,
	type PostMedia,
	type PostV2Fields,
	type SourceImportedFrom,
} from '@al-ummah/shared-types';
import { channelNameFields } from '../channelName';
import { loadChannelRecord } from '../channelAccess';
import { writeCommunityPost, type WritePostEnv } from '../community/writePost';
import { platformMediaHost, postFieldsMessage } from '../post-v2';
import { copyImages, copyImagesIndexed, resolveSourceUrl } from './media';
import { claimItemIds, finishItem, SourceError, type ItemRow, type SourceRow, type SourceDbEnv } from './store';
import { initiateImportVideo, markVideoImported, sourceSize, transferImportVideo, type ImportVideoEnv } from './video';
import { itemKind, type FetchedItem } from './fetchers';
import { logger } from '../logger';

export type PostItemEnv = WritePostEnv & ImportVideoEnv & SourceDbEnv & { channels: R2Bucket };

export type PostItemOutcome = { status: 'posted'; postId: string; videoId?: string } | { status: 'skipped'; note: ItemRow['note'] } | { status: 'continue' };

const linkTitle = (item: FetchedItem) => item.link?.title ?? item.title ?? null;

function toPostMedia(image: PostImage | null | undefined, alt: string | null = null): PostMedia | null {
	if (!image) return null;
	return { url: image.url, alt, width: image.width || null, height: image.height || null };
}

/** The post's own fields for the item (without the ones the channel and the writer fill). */
function postBody(
	item: FetchedItem,
	media: { images?: PostImage[]; videoId?: string; linkImage?: PostImage | null; articleFields?: PostV2Fields; articleCover?: PostImage | null },
): Partial<CommunityPost> {
	if (media.videoId) return { type: PostType.VIDEO, videoId: media.videoId, content: item.text ? storedPostText(item.text) : undefined };
	if (media.articleFields?.article) {
		return {
			type: PostType.ARTICLE,
			...media.articleFields,
			content: storedPostText(media.articleFields.article.title),
		} as Partial<CommunityPost>;
	}
	if (media.images?.length) return { type: PostType.IMAGE, images: media.images, content: item.text ? storedPostText(item.text) : undefined };
	// A link is only ever a web address (the fetchers check it; checked again here before it is published)
	if (item.link && /^https?:\/\//i.test(item.link.url)) {
		return {
			type: PostType.LINK,
			content: item.text ? storedPostText(item.text) : undefined,
			link: {
				url: item.link.url,
				title: linkTitle(item),
				siteName: null,
				description: item.link.description?.slice(0, 300) ?? null,
				image: toPostMedia(media.linkImage),
			},
		} as Partial<CommunityPost>;
	}
	// Fallback for an article whose body collapsed to empty (e.g. only uncopyable images) when a link exists
	if (item.article && item.url && /^https?:\/\//i.test(item.url)) {
		return {
			type: PostType.LINK,
			content: item.article.excerpt ? storedPostText(item.article.excerpt) : undefined,
			link: {
				url: item.url,
				title: item.article.title,
				siteName: null,
				description: null,
				image: toPostMedia(media.articleCover),
			},
		} as Partial<CommunityPost>;
	}
	return { type: PostType.TEXT, content: storedPostText(item.text) };
}

/**
 * Posts the item, or does the next step of its video. The channel must still exist and not be suspended
 * (a suspended channel publishes nothing new); a refusal skips the item with a note.
 */
export async function postItem(env: PostItemEnv, ctx: ExecutionContext, source: SourceRow, row: ItemRow, actorId: string, f: typeof fetch = fetch): Promise<PostItemOutcome> {
	const item = JSON.parse(row.payload ?? '{}') as FetchedItem;
	// A YouTube record whose file came from the owner's Takeout export: the app uploaded it, the video
	// exists (lib/importSources/takeout.ts); only its post is left
	const takeoutVideoId = item.awaiting === 'takeout_file' && row.video_id ? row.video_id : null;
	if (!takeoutVideoId && !itemKind(item)) return { status: 'skipped', note: 'empty' };
	const channel = (await loadChannelRecord(env as never, source.channel_id)) as (Channel & { isDeleted?: boolean; isSuspended?: boolean }) | null;
	if (!channel?.userId || channel.isDeleted || channel.isSuspended) throw new SourceError(409, 'channel_unavailable', 'The channel is deleted or suspended');
	const ownerId = channel.userId;
	const key = `${source.id}:${row.item_id}`;
	const importedFrom: SourceImportedFrom = { platform: source.network as SourceImportedFrom['platform'], url: item.url, postedAt: item.postedAt ? new Date(item.postedAt).toISOString() : null, sourceId: source.id };
	// A YouTube video carries the YouTube import's own marker (on the video); its post has none
	const postOrigin = source.network === 'youtube' ? {} : { importedFrom };

	const media: { images?: PostImage[]; videoId?: string; linkImage?: PostImage | null; articleFields?: PostV2Fields; articleCover?: PostImage | null } = {};
	if (takeoutVideoId) {
		media.videoId = takeoutVideoId;
	} else if (item.video) {
		let videoId = row.video_id;
		let size = item.video.bytes ?? null;
		if (!size) {
			const resolved = await resolveSourceUrl(env, source.network, item.video.url, f);
			size = resolved ? (resolved.bytes ?? (await sourceSize(resolved.url, null, f).catch(() => null))) : null;
		}
		if (!size) return { status: 'skipped', note: 'media_unavailable' };
		if (!videoId) {
			const title = (item.title || item.text.split('\n')[0] || '').trim();
			({ videoId } = await initiateImportVideo(env, ctx, { channelId: source.channel_id, actorId, sourceId: source.id, itemId: row.item_id, title, description: item.text, bytes: size, mimeType: item.video.mimeType ?? 'video/mp4' }));
			await claimItemIds(env, source.id, row.item_id, { videoId });
			await markVideoImported(env, videoId, ownerId, importedFrom);
		}
		const transfer = await transferImportVideo(env, { videoId, actorId, sourceId: source.id, network: source.network, itemId: row.item_id, video: item.video, bytes: size }, f);
		if (transfer.status === 'continue') return { status: 'continue' };
		if (transfer.status === 'skipped') return { status: 'skipped', note: transfer.note };
		media.videoId = videoId;
	} else if (item.article) {
		const coverCopied = item.article.coverImage
			? ((await copyImages(env, { channelId: source.channel_id, network: source.network, ownerId, key: `${key}:cover`, images: [item.article.coverImage] }, f))[0] ?? null)
			: null;
		media.articleCover = coverCopied;
		const inlineCopied = item.article.inlineImages?.length
			? await copyImagesIndexed(env, { channelId: source.channel_id, network: source.network, ownerId, key: `${key}:inline`, images: item.article.inlineImages }, f)
			: [];
		const resolvedBody = item.article.markdown
			.replace(/\[\[AUN_IMG_(\d+)\]\]/g, (match, idxText: string) => {
				const idx = Number(idxText);
				if (idx < 0 || idx >= (item.article!.inlineImages?.length ?? 0)) return match;
				const copied = inlineCopied[idx];
				if (!copied) return '';
				const alt = (item.article!.inlineImages?.[idx]?.alt ?? '').replace(/[\r\n\[\]]+/g, ' ').trim();
				return `![${alt}](${copied.url})`;
			})
			.replace(/\n{3,}/g, '\n\n')
			.trim();
		if (resolvedBody) {
			const coverMedia = toPostMedia(coverCopied, item.article.coverImage?.alt ?? null);
			const parsed = parsePostFields(
				'article',
				{
					slug: slugify(item.article.title) || undefined,
					article: {
						title: item.article.title,
						excerpt: item.article.excerpt,
						body: resolvedBody,
						cover: coverMedia,
					},
				},
				{ mediaHost: platformMediaHost(env) },
			);
			if ('error' in parsed) throw new SourceError(422, 'post_refused', postFieldsMessage(parsed));
			media.articleFields = parsed.value;
		} else if (!item.url || !/^https?:\/\//i.test(item.url)) {
			return { status: 'skipped', note: 'empty' };
		}
	} else if (item.images.length) {
		media.images = await copyImages(env, { channelId: source.channel_id, network: source.network, ownerId, key, images: item.images }, f);
		if (!media.images.length && !item.text.trim()) return { status: 'skipped', note: 'media_unavailable' };
	} else if (item.link?.image) {
		media.linkImage = (await copyImages(env, { channelId: source.channel_id, network: source.network, ownerId, key: `${key}:link`, images: [{ url: item.link.image }] }, f))[0] ?? null;
	}

	const postId = row.post_id ?? crypto.randomUUID();
	if (!row.post_id) await claimItemIds(env, source.id, row.item_id, { postId });
	const now = new Date().toISOString();
	const post: CommunityPost = {
		id: postId,
		channelId: source.channel_id,
		userId: ownerId,
		...(postBody(item, media) as Pick<CommunityPost, 'type'>),
		likes: 0,
		comments: 0,
		shares: 0,
		views: 0,
		createdAt: now,
		pinned: false,
		status: PostStatus.PUBLISHED,
		visibility: PostVisibility.PUBLIC,
		commentsEnabled: true,
		...channelNameFields(channel),
		channelAvatar: channel.avatarUrl,
		channelVerified: channel.isVerified || false,
		...postOrigin,
	};
	// A retry keeps the post as first written (its time, its counters)
	const existing = await env.community_posts.get(`posts/${source.channel_id}/${postId}.json`);
	if (existing) {
		logger.debug('[ImportSources] Post already written', { sourceId: source.id, itemId: row.item_id, postId });
	} else {
		await writeCommunityPost({ env, executionCtx: ctx }, post, { userId: actorId });
	}
	await finishItem(env, source.id, row.item_id, { state: 'posted' });
	return { status: 'posted', postId, ...(media.videoId ? { videoId: media.videoId } : {}) };
}

/** Records a skipped item (the post or upload was refused, or the media is gone). */
export async function skipItem(env: SourceDbEnv, source: SourceRow, row: ItemRow, note: ItemRow['note']): Promise<void> {
	await finishItem(env, source.id, row.item_id, { state: 'skipped', note });
}
