/**
 * An edit that brings new pictures to a post people can see (docs/specs/VIDEO-REVIEW.md §8). The edited content waits
 * in a copy of its own next to the post, `post-edits/<channelId>/<postId>/<reviewId>.json`, while everyone keeps
 * seeing the post as it was. The post itself only says that an edit waits (`editReview`: never a picture's address), so
 * whatever reads the post cannot show, index or announce what is not checked yet.
 *
 * `passed.json` beside the copies: the pictures of the post that were checked, so an edit pays only for new ones.
 */
import type { CommunityPost, PostEditReview, PostV2Fields } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';

const PREFIX = 'post-edits/';
/** Pictures remembered for one post, the latest ones */
const REMEMBERED = 1000;

export const postEditsPrefix = (channelId: string, postId?: string) => `${PREFIX}${channelId}/${postId === undefined ? '' : `${postId}/`}`;
const editKey = (channelId: string, postId: string, reviewId: string) => `${postEditsPrefix(channelId, postId)}${reviewId}.json`;
const passedKey = (channelId: string, postId: string) => `${postEditsPrefix(channelId, postId)}passed.json`;

/** The content an edit replaces: the text as it is stored, and the fields of the post's kind (post-schema.ts), whole. */
export interface PostEdit {
	content?: string;
	fields?: PostV2Fields;
}

export interface WaitingEdit {
	reviewId: string;
	at: string;
	edit: PostEdit;
	/** The pictures of the edited post */
	pictures: string[];
}

export type StoredPost = CommunityPost & { editReview?: PostEditReview; csamTakedown?: unknown };

export function applyPostEdit<T extends CommunityPost>(post: T, edit: PostEdit): T {
	if (edit.content !== undefined) post.content = edit.content;
	if (edit.fields) {
		// The www address and the CMS key are not the author's to change.
		const { url, externalId } = post.article ?? {};
		Object.assign(post, edit.fields);
		if (post.article) post.article = { ...post.article, ...(url !== undefined ? { url } : {}), ...(externalId !== undefined ? { externalId } : {}) };
	}
	return post;
}

type Bucket = R2Bucket | undefined;

export async function saveWaitingEdit(bucket: R2Bucket, channelId: string, postId: string, waiting: WaitingEdit): Promise<void> {
	await bucket.put(editKey(channelId, postId, waiting.reviewId), JSON.stringify(waiting), { httpMetadata: { contentType: 'application/json' } });
}

export async function readWaitingEdit(bucket: Bucket, channelId: string, postId: string, reviewId: string | undefined): Promise<WaitingEdit | null> {
	const object = reviewId ? await bucket?.get(editKey(channelId, postId, reviewId)) : null;
	return object ? object.json<WaitingEdit>() : null;
}

export async function deleteWaitingEdit(bucket: R2Bucket, channelId: string, postId: string, reviewId: string): Promise<void> {
	await bucket.delete(editKey(channelId, postId, reviewId));
}

/** Everything kept about a post's edits: when the post itself goes. */
export async function deletePostEdits(bucket: Bucket, channelId: string, postId: string): Promise<void> {
	if (!bucket) return;
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: postEditsPrefix(channelId, postId), ...(cursor ? { cursor } : {}) });
		if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/** The stored post together with the edit that waits, for what has to know every picture of it (takedown, erasure, export). Never an answer. */
export async function withWaitingEdit<T>(bucket: Bucket, post: T, channelId: string, postId: string): Promise<T> {
	const reviewId = (post as { editReview?: PostEditReview } | null | undefined)?.editReview?.reviewId;
	const waiting = await readWaitingEdit(bucket, channelId, postId, reviewId);
	// Flat like the post, so what walks a post to a limited depth reaches the edit's pictures too
	return waiting ? { ...post, waitingEdit: { ...waiting.edit.fields, ...(waiting.edit.content !== undefined ? { content: waiting.edit.content } : {}) } } : post;
}

export async function passedPictures(bucket: R2Bucket, channelId: string, postId: string): Promise<Set<string>> {
	const object = await bucket.get(passedKey(channelId, postId));
	return new Set(object ? (await object.json<{ pictures: string[] }>()).pictures : []);
}

export async function rememberPassed(bucket: R2Bucket, channelId: string, postId: string, pictures: string[]): Promise<void> {
	if (!pictures.length) return;
	await new R2Repository<{ pictures: string[] }>(bucket).updateObject(
		passedKey(channelId, postId),
		(record) => {
			if (pictures.every((url) => record.pictures.includes(url))) return false;
			record.pictures = [...new Set([...record.pictures.filter((url) => !pictures.includes(url)), ...pictures])].slice(-REMEMBERED);
			return true;
		},
		{ initial: () => ({ pictures: [] }) },
	);
}

/** What the people who manage a channel's posts are told about an edit that waits. */
export function editStateOf(post: unknown): { editReview?: Pick<PostEditReview, 'status' | 'since'> } {
	const review = (post as { editReview?: PostEditReview }).editReview;
	return review ? { editReview: { status: review.status, since: review.since } } : {};
}
