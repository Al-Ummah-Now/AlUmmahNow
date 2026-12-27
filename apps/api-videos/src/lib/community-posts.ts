/**
 * Writes to a community post JSON (`posts/<channelId>/<postId>.json`) that
 * other writers share: comments, likes, poll counts, edits, deletes. Each one
 * changes only its own field on the fresh object with a conditional write
 * (SCALABILITY-AUDIT AV-9), so none of them undoes another's.
 */
import R2Repository from './r2Repo';
import { isUpcoming } from './scheduled-posts';
import { subscribedAmong } from './subscription-store';
import { can, channelRoleOf, isPostHeldByReview, PostStatus, PostType, PostVisibility, type CommunityPost, type VoteRecord } from '@al-ummah/shared-types';

/** Adds `delta` to the post's `comments` count (never below 0). Resolves false when the post is gone. */
export async function bumpPostComments(bucket: R2Bucket, postKey: string, delta: number): Promise<boolean> {
	const saved = await new R2Repository<{ comments?: number }>(bucket).updateObject(postKey, (post) => {
		post.comments = Math.max(0, (Number(post.comments) || 0) + delta);
	});
	return saved !== null;
}

/** What the post's channel says about a reader: whether they manage its posts or subscribe to it, and whether it is deleted. */
export interface PostReader {
	/**
	 * Its owner, or a member whose channel role grants post.manage (docs/specs/CHANNEL-ROLES.md). They
	 * see scheduled and held posts, and who wrote each one (`authorId`).
	 */
	manager: boolean;
	/** Their channel role lets them moderate comments (comment.moderate): they open posts for subscribers without subscribing. */
	moderator?: boolean;
	/** An admin soft delete keeps a channel, hidden and restorable, for 30 days: its posts are not shown meanwhile. */
	channelDeleted: boolean;
	/** Subscribes to the channel now. Looked up only when a post turns on it (openLoadedPosts); until then absent, which opens nothing. */
	subscribed?: boolean;
}

/** Anyone, signed in or not, with no role on a live channel and no subscription. */
export const ANY_READER: PostReader = { manager: false, channelDeleted: false };

/** `viewerId` as a reader of the channel's posts (one channel read). */
export async function postReader(channels: R2Bucket | undefined, channelId: string, viewerId: string | null | undefined): Promise<PostReader> {
	const object = await channels?.get(channelId);
	const channel = object ? ((await object.json()) as { userId?: string; members?: unknown; isDeleted?: boolean } | null) : null;
	if (!channel) return ANY_READER;
	const role = viewerId ? channelRoleOf(channel, viewerId) : null;
	return { manager: can(role, 'post.manage'), moderator: can(role, 'comment.moderate'), channelDeleted: channel.isDeleted === true };
}

type PostState = Partial<Pick<CommunityPost, 'status' | 'scheduledAt' | 'isDeleted' | 'isHidden'>> & { visibility?: string | null };

/**
 * Who may open a community post: the one rule for every read, write and list that takes a post.
 *
 * - deleted, hidden by moderation, or on a deleted channel: nobody (admin pages read their own way);
 * - a draft, waiting for its time, or held by review: those who manage the channel's posts;
 * - for subscribers: those who subscribe to the channel now, who moderate its comments, or who manage its posts;
 * - for members (no longer offered) or an audience we do not know: those who manage the channel's posts;
 * - anything else: everyone.
 *
 * A post its reader may not open is answered exactly as one that does not exist.
 */
export function canOpenPost(post: PostState, reader: PostReader): boolean {
	if (reader.channelDeleted || post.status === PostStatus.DELETED || post.isDeleted || post.isHidden) return false;
	const waiting = post.status === PostStatus.DRAFT || isUpcoming(post as CommunityPost) || isPostHeldByReview(post as never);
	if (reader.manager) return true;
	if (waiting) return false;
	const audience = post.visibility || PostVisibility.PUBLIC;
	return audience === PostVisibility.PUBLIC || (audience === PostVisibility.SUBSCRIBERS && (reader.moderator === true || reader.subscribed === true));
}

/** Whether a post on a live channel is out for everyone: published, and open to any reader. */
export function isPostPublic(post: PostState): boolean {
	return post.status === PostStatus.PUBLISHED && canOpenPost(post, ANY_READER);
}

export interface OpenPost {
	post: CommunityPost;
	reader: PostReader;
}

/**
 * Each stored post with its reader when `viewerId` may open it, else null. Subscriptions are read once
 * for all of them, and only when a post turns on one.
 */
export async function openLoadedPosts(
	db: D1Database | undefined,
	viewerId: string | null | undefined,
	loaded: ({ channelId: string } & OpenPost)[],
): Promise<(OpenPost | null)[]> {
	const ask = viewerId
		? loaded.filter(({ post, reader }) => !canOpenPost(post, reader) && canOpenPost(post, { ...reader, subscribed: true })).map(({ channelId }) => channelId)
		: [];
	const subscribed = ask.length ? await subscribedAmong(db, viewerId!, ask) : null;
	return loaded.map(({ channelId, post, reader: known }) => {
		const reader = subscribed?.has(channelId) ? { ...known, subscribed: true } : known;
		return canOpenPost(post, reader) ? { post, reader } : null;
	});
}

export interface OpenPostEnv {
	community_posts: R2Bucket;
	channels?: R2Bucket;
	NOTIFICATIONS_DB?: D1Database;
}

/** The posts at posts/<channelId>/<postId>.json, in order, each null when `viewerId` may not open it, the same as for a missing one. */
export async function openPosts(env: OpenPostEnv, refs: { channelId: string; postId: string }[], viewerId: string | null | undefined): Promise<(OpenPost | null)[]> {
	const loaded = await Promise.all(
		refs.map(async ({ channelId, postId }) => {
			const object = await env.community_posts.get(`posts/${channelId}/${postId}.json`);
			if (!object) return null;
			const post = (await object.json()) as CommunityPost;
			return { channelId, post, reader: await postReader(env.channels, channelId, viewerId) };
		}),
	);
	const opened = await openLoadedPosts(env.NOTIFICATIONS_DB, viewerId, loaded.filter((entry) => entry !== null));
	let next = 0;
	return loaded.map((entry) => (entry ? opened[next++] : null));
}

/** One post (openPosts). */
export async function openPost(env: OpenPostEnv, channelId: string, postId: string, viewerId: string | null | undefined): Promise<OpenPost | null> {
	return (await openPosts(env, [{ channelId, postId }], viewerId))[0];
}

/** A post as a viewer sees it: `authorId` only for those who manage the channel's posts. */
export function postForViewer<T extends { authorId?: string }>(post: T, manager: boolean): T {
	if (manager || post.authorId === undefined) return post;
	const { authorId: _authorId, ...rest } = post;
	return rest as T;
}

/**
 * The posts with what this viewer did with each: `viewerHasLiked`, and `viewerPollVote` on a poll they
 * voted in. Signed out, neither. Always copies, so the fields never reach the stored post; an answer
 * that carries them is the viewer's alone (`Cache-Control: private, no-store`).
 */
export async function withViewerState(bucket: R2Bucket, posts: CommunityPost[], viewerId: string | null | undefined): Promise<CommunityPost[]> {
	return Promise.all(
		posts.map(async (post) => {
			const { viewerHasLiked: _liked, viewerPollVote: _vote, ...shared } = post;
			if (!viewerId) return shared;
			const [like, vote] = await Promise.all([
				bucket.head(`likes/${post.id}/${viewerId}.json`),
				post.type === PostType.POLL ? bucket.get(`votes/${post.id}/${viewerId}.json`) : null,
			]);
			return {
				...shared,
				viewerHasLiked: like !== null,
				...(vote ? { viewerPollVote: ((await vote.json()) as VoteRecord).optionIds } : {}),
			};
		}),
	);
}

/**
 * Where a post lives, by its id alone (`post-locations/<postId>` → `{ channelId }`), for the post
 * permalink /{locale}/post/{id} and short links (wiki AUN-SEO). The search index finds most posts;
 * this also finds the ones it leaves out (an image, GIF or video with no text). Never a visibility
 * answer: readers still check the post itself.
 */
export const postLocationKey = (postId: string) => `post-locations/${postId}`;

export async function rememberPostLocation(bucket: R2Bucket, postId: string, channelId: string): Promise<void> {
	await bucket.put(postLocationKey(postId), JSON.stringify({ channelId }), { httpMetadata: { contentType: 'application/json' } });
}

export async function readPostLocation(bucket: R2Bucket, postId: string): Promise<string | null> {
	const object = await bucket.get(postLocationKey(postId));
	const record = object ? ((await object.json().catch(() => null)) as { channelId?: unknown } | null) : null;
	const channelId = record?.channelId;
	return typeof channelId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(channelId) ? channelId : null;
}

/** The channel a post was published on, from its id alone: the search index, else its location record. */
export async function postChannelId(env: { community_posts: R2Bucket; SEARCH_DB?: D1Database }, postId: string): Promise<string | null> {
	const row = env.SEARCH_DB ? await env.SEARCH_DB.prepare('SELECT channel_id FROM search_posts WHERE id = ?1').bind(postId).first<{ channel_id: string | null }>() : null;
	return row?.channel_id || (await readPostLocation(env.community_posts, postId));
}
