/**
 * Image review (VR16; docs/specs/VIDEO-REVIEW.md §8): community post images, channel avatars and
 * banners, profile pictures and banners.
 *
 * - A post with images is created held (review.status checking) and withheld from everyone but
 *   its author; an NSFW hit holds the WHOLE post for a person. When it clears, the post is
 *   published and its subscribers are told (the notice waits for the check).
 * - An avatar or banner has no post to hold: the new image waits in `pendingImages[field]` and
 *   everyone else keeps seeing the previous (or default) image until it is clean.
 *
 * Mode off, or outside production: nothing changes (images apply at once, as before).
 */
import {
  IMAGE_SUBJECT_FIELD,
  POST_PICTURES_MAX,
  MessageType,
  effectiveReviewMode,
  holdsWhileChecking,
  readVideoReviewSettings,
  scansInMode,
  shownPost,
  shownPostText,
  type CommunityPost,
  type ImageReviewResultRequest,
  type ImageReviewScanPayload,
  type ImageReviewSubject,
  type PendingImage,
  type PostReviewSubject,
  type ReviewSettingsBucket,
  type VideoReviewMode,
  type VideoReviewSettings,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import Queue from '../queue';
import { logger } from '../logger';
import { communityPostScanText } from '../moderation-scan';
import { postImageUrls } from '../community/postImages';
import { applyPostEdit, deleteWaitingEdit, passedPictures, readWaitingEdit, rememberPassed } from './post-edits';
import { enqueueNotification, type NotificationsEnv } from '../notifications';

export interface ImageReviewEnv extends NotificationsEnv {
	global_settings?: unknown;
	MODERATION_QUEUE?: { send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown> };
	VIDEO_REVIEW_ALLOWED?: string;
	channels?: R2Bucket;
	profiles?: R2Bucket;
	community_posts?: R2Bucket;
}

export interface ImageGate {
	mode: VideoReviewMode;
	settings: VideoReviewSettings;
	/** True when the image (or post) must wait for the check */
	holds: boolean;
	/** True when a scan is queued at all (shadow included) */
	scans: boolean;
}

export async function imageGate(env: ImageReviewEnv): Promise<ImageGate> {
	const settings = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined);
	const mode = effectiveReviewMode(settings, env.VIDEO_REVIEW_ALLOWED);
	return { mode, settings, holds: holdsWhileChecking(mode), scans: scansInMode(mode) };
}

/** Never throws: an image whose scan cannot be queued stays pending (fail safe), and is logged. */
export async function queueImageScan(env: ImageReviewEnv, gate: ImageGate, input: Omit<ImageReviewScanPayload, 'mode' | 'settings' | 'queuedAt'>, delaySeconds?: number): Promise<boolean> {
	if (!gate.scans || !env.MODERATION_QUEUE) return false;
	const tooMany = input.images.length > POST_PICTURES_MAX;
	const payload: ImageReviewScanPayload = { ...input, ...(tooMany ? { images: input.images.slice(0, POST_PICTURES_MAX), tooMany } : {}), mode: gate.mode as ImageReviewScanPayload['mode'], settings: gate.settings, queuedAt: new Date().toISOString() };
	try {
		await env.MODERATION_QUEUE.send({ id: crypto.randomUUID(), type: MessageType.ImageReviewScan, payload, timestamp: Date.now() }, ...(delaySeconds ? [{ delaySeconds }] : []));
		return true;
	} catch (error) {
		logger.error('[Review] Image scan not queued; the image stays pending', { subject: input.subject, subjectId: input.subjectId, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

/** A review whose edit was replaced or taken back leaves the queue: nobody has to decide on it. Best effort: a decision on it changes nothing. */
export async function closeImageReview(env: ImageReviewEnv, input: Pick<ImageReviewScanPayload, 'subjectId' | 'reviewId' | 'channelId' | 'ownerId'>): Promise<void> {
	// A little later: the check of this moment, or a decision on it, has ended by then
	await queueImageScan(env, { ...(await imageGate(env)), scans: true }, { subject: 'post', ...input, images: [], closed: true }, 60);
}

/**
 * The patch for a new channel/profile image: the field itself (not gated), or a pending entry.
 * `current` is the stored record's pendingImages, so another field's pending image is kept.
 */
export function newImagePatch(
	gate: ImageGate,
	subject: Exclude<ImageReviewSubject, 'post' | 'channel_design'>,
	url: string,
	current: Record<string, PendingImage> | undefined,
	reviewId = crypto.randomUUID(),
): { patch: Record<string, unknown>; reviewId: string | null } {
	const field = IMAGE_SUBJECT_FIELD[subject];
	if (!gate.holds) return { patch: { [field]: url }, reviewId: gate.scans ? reviewId : null };
	const pending: PendingImage = { url, reviewId, since: new Date().toISOString(), status: 'checking' };
	return { patch: { pendingImages: { ...(current ?? {}), [field]: pending } }, reviewId };
}

// ---------- applying results ----------

/**
 * `unchanged`: it had this result already, or an automated one came after a person's decision. `edited`: a person decided
 * on a version of a post that an edit has replaced; says whether the version it has now still waits.
 */
export type ImageApply = { applied: true; unchanged?: true } | { applied: false; status: 400 | 404 | 409 | 503; why: string; edited?: { waits: boolean } };

/** Followers are not told of a post the check cleared later than this */
export const TELL_FOLLOWERS_WITHIN_MS = 2 * 86_400_000;

async function updateRecord(bucket: R2Bucket | undefined, id: string, mutate: (r: Record<string, any>) => boolean | 'refuse'): Promise<ImageApply> {
	if (!bucket) return { applied: false, status: 404, why: 'store not bound' };
	let refused = false;
	const saved = await new R2Repository<Record<string, any>>(bucket).updateObject(id, (r) => {
		const v = mutate(r);
		if (v === 'refuse') {
			refused = true;
			return false;
		}
		return v;
	});
	if (!saved) return { applied: false, status: 404, why: 'not found' };
	if (refused) return { applied: false, status: 409, why: 'not the current review' };
	return { applied: true };
}

/** A channel/profile image: approve swaps it in, hold keeps it pending for a person, reject drops it. */
async function applyToPendingImage(env: ImageReviewEnv, req: ImageReviewResultRequest): Promise<ImageApply> {
	const subject = req.subject as Exclude<ImageReviewSubject, 'post' | 'channel_design'>;
	const field = IMAGE_SUBJECT_FIELD[subject];
	const channel = subject === 'avatar' || subject === 'banner';
	const bucket = channel ? env.channels : env.profiles;
	let ownerId = null as string | null;
	let unchanged = false;
	const res = await updateRecord(bucket, req.subjectId, (r) => {
		const pending = r.pendingImages?.[field] as PendingImage | undefined;
		if (!pending || pending.reviewId !== req.reviewId) return 'refuse';
		unchanged = !req.reviewerId && pending.status !== 'checking';
		if (unchanged) return false;
		if (req.result === 'approve') {
			ownerId = typeof r.userId === 'string' ? r.userId : null;
			r[field] = pending.url;
			delete r.pendingImages[field];
		} else if (req.result === 'hold') {
			pending.status = 'in_review';
		} else {
			delete r.pendingImages[field];
		}
		if (r.pendingImages && Object.keys(r.pendingImages).length === 0) delete r.pendingImages;
		return true;
	});
	if (res.applied && unchanged) return { applied: true, unchanged: true };
	// A channel's new avatar or banner is live: the processor makes its share cards now (link previews),
	// as after any other channel change. Best effort: the image is applied either way.
	if (res.applied && channel && ownerId) {
		await new Queue(env.queue as never).send(MessageType.ChannelUpdate, { channelId: req.subjectId, userId: ownerId, action: 'image-approved', timestamp: new Date().toISOString() }).catch(() => undefined);
	}
	return res;
}

/** The post was edited after its check began: what it shows now is checked instead, or, with the check off or no picture left, released. */
async function checkPostAgain(env: ImageReviewEnv, req: ImageReviewResultRequest, channelId: string, postId: string): Promise<ImageApply> {
	const key = `posts/${channelId}/${postId}.json`;
	// Before the read: an edit that comes after it counts as one
	const since = new Date().toISOString();
	const object = await env.community_posts?.get(key);
	if (!object) return { applied: false, status: 404, why: 'not found' };
	const post = await object.json<CommunityPost>();
	const images = postImageUrls(post);
	const gate = await imageGate(env);
	const reviewId = crypto.randomUUID();
	const check = gate.holds && images.length > 0;
	const passed = check ? await passedPictures(env.community_posts!, channelId, postId) : new Set<string>();
	if (check && !(await queueImageScan(env, gate, { subject: 'post', subjectId: req.subjectId, reviewId, ownerId: post.userId, channelId, images: images.filter((url) => !passed.has(url)), text: communityPostScanText(post) }))) {
		return { applied: false, status: 503, why: 'the edited post could not be checked again' };
	}
	const moved = await updateRecord(env.community_posts, key, (p) => {
		if (!p.review || p.csamTakedown || p.review.reviewId !== req.reviewId || (p.review.status !== 'checking' && !req.reviewerId)) return 'refuse';
		const { editedAt: _editedAt, ...review } = p.review;
		p.review = { ...review, since, ...(check ? { reviewId, status: 'checking' } : {}) };
		return true;
	});
	if (!moved.applied) return moved;
	if (check && req.reviewerId) await closeImageReview(env, { subjectId: req.subjectId, reviewId: req.reviewId, channelId, ownerId: post.userId });
	return check ? { applied: false, status: 409, why: 'edited since; checked again' } : applyToPost(env, req);
}

/** Only what a later edit costs depends on it, so the result stands without it. */
async function passed(env: ImageReviewEnv, channelId: string, postId: string, pictures: string[]): Promise<void> {
	await rememberPassed(env.community_posts!, channelId, postId, pictures).catch((error: unknown) => logger.warn('[Review] Checked pictures not noted; the next edit checks them again', { channelId, postId, error: error instanceof Error ? error.message : String(error) }));
}

/** A person's decision, to the author. */
async function tellAuthor(env: ImageReviewEnv, req: ImageReviewResultRequest, p: Record<string, any>, channelId: string, postId: string): Promise<void> {
	if (!req.reviewerId || !p.userId || req.result === 'hold') return;
	await enqueueNotification(env, {
		notificationId: crypto.randomUUID(),
		recipientUserId: p.userId,
		notificationKey: req.result === 'approve' ? 'reviewApproved' : 'reviewRejected',
		params: { videoTitle: String(p.title ?? shownPostText(p.content)).slice(0, 80), ...(req.result === 'reject' ? { reason: req.reasonCode ?? 'other' } : {}) },
		actionUrl: `/studio/${channelId}/content/posts`,
		entityId: postId,
		dedupeKey: `review:${req.reviewId}:${req.result}`,
		createdAt: Date.now(),
	});
}

/** The result of an edit that waits next to its post: approve puts it on the post, hold waits for a person, reject drops it. Null: this review is not about one. */
async function applyToEdit(env: ImageReviewEnv, req: ImageReviewResultRequest, channelId: string, postId: string): Promise<ImageApply | null> {
	const waiting = env.community_posts ? await readWaitingEdit(env.community_posts, channelId, postId, req.reviewId) : null;
	if (!waiting) return null;
	let unchanged = false;
	let quiet = false;
	let post = {} as Record<string, any>;
	const result = await updateRecord(env.community_posts, `posts/${channelId}/${postId}.json`, (p) => {
		if (p.csamTakedown || p.editReview?.reviewId !== req.reviewId) return 'refuse';
		post = p;
		unchanged = !req.reviewerId && p.editReview.status !== 'checking';
		if (unchanged) return false;
		if (req.result === 'hold') {
			quiet = p.isDeleted === true || p.status === 'deleted';
			p.editReview = { ...p.editReview, status: 'in_review', since: new Date().toISOString() };
			return true;
		}
		delete p.editReview;
		if (req.result === 'approve') {
			applyPostEdit(p as CommunityPost, waiting.edit);
			p.updatedAt = new Date().toISOString();
		}
		return true;
	});
	if (!result.applied) return result;
	if (unchanged || req.result === 'hold') return unchanged || quiet ? { applied: true, unchanged: true } : result;
	if (req.result === 'approve') {
		await passed(env, channelId, postId, waiting.pictures);
		await new Queue(env.queue as never).send(MessageType.CommunityPostUpdated, { postId, channelId, actor: { userId: post.userId, channelId }, updatedFields: [...(waiting.edit.content !== undefined ? ['content'] : []), ...Object.keys(waiting.edit.fields ?? {})], timestamp: post.updatedAt }).catch((error: unknown) => logger.error('[Review] Edited post not announced to search', { channelId, postId, error: error instanceof Error ? error.message : String(error) }));
	}
	await deleteWaitingEdit(env.community_posts!, channelId, postId, req.reviewId);
	await tellAuthor(env, req, post, channelId, postId);
	return result;
}

/** A post: approve publishes it (and its subscribers are told), hold waits for a person, reject keeps it from everyone else. */
async function applyToPost(env: ImageReviewEnv, req: ImageReviewResultRequest): Promise<ImageApply> {
	const [channelId, postId] = req.subjectId.split('/');
	if (!channelId || !postId) return { applied: false, status: 400, why: 'subjectId must be <channelId>/<postId>' };
	let publish = false;
	let unchanged = false;
	let edited = false;
	let quiet = false;
	let post: Record<string, any> | null = null;
	const edit = await applyToEdit(env, req, channelId, postId);
	if (edit) return edit;
	const result = await updateRecord(env.community_posts, `posts/${channelId}/${postId}.json`, (p) => {
		// An image of a channel or an account that is taken down is gone from pendingImages; a post is marked
		if (!p.review || p.csamTakedown || p.review.reviewId !== req.reviewId) return 'refuse';
		const was = p.review.status;
		const now = new Date().toISOString();
		// The check's own result is only for a post that waits for it, as it was when it was checked
		unchanged = !req.reviewerId && was !== 'checking';
		// A person decided on what they saw: a picture that came later has not been looked at by anyone
		edited = !unchanged && req.result === 'approve' && (req.reviewerId ? !!p.review.editedAt : Date.parse(p.updatedAt) > Date.parse(p.review.since));
		post = p;
		if (unchanged || edited) return false;
		if (req.result === 'approve') {
			p.review = { ...p.review, status: 'approved', since: now, ...(req.reviewerId ? { decidedAt: now } : {}) };
			publish = was !== 'approved';
		} else if (req.result === 'hold') {
			if (was === 'checking') p.review = { ...p.review, status: 'in_review', since: now };
			// Nobody has to look at a deleted post now
			quiet = p.isDeleted === true || p.status === 'deleted';
		} else {
			p.review = { ...p.review, status: 'rejected', since: now, decidedAt: now, ...(req.reasonCode ? { reasonCode: req.reasonCode } : {}) };
		}
		return true;
	});
	if (!result.applied || !post) return result;
	const p = post as Record<string, any>;
	if (unchanged) return { applied: true, unchanged: true };
	if (edited) return checkPostAgain(env, req, channelId, postId);
	if (req.result === 'approve') await passed(env, channelId, postId, postImageUrls(p as CommunityPost));
	if (publish && p.status === 'published') {
		// The notice to subscribers waited for the check (create-post). After days it would be old news: the post is
		// there, with its own date, and only what else follows a post (the scholar reference) hears of it
		const late = !req.reviewerId && Date.now() - Date.parse(p.createdAt) > TELL_FOLLOWERS_WITHIN_MS;
		await new Queue(env.queue as never).send(late ? MessageType.CommunityPostUpdated : MessageType.CommunityPostCreated, { postId, channelId, actor: { userId: p.userId, channelId }, timestamp: p.createdAt }).catch(() => undefined);
	}
	await tellAuthor(env, req, p, channelId, postId);
	return quiet ? { applied: true, unchanged: true } : result;
}

/** A person's decision that was refused: was it on a version of the post that is no longer the one under review? */
async function editedSince(env: ImageReviewEnv, req: ImageReviewResultRequest, refused: ImageApply): Promise<ImageApply> {
	if (!req.reviewerId || !('why' in refused) || refused.status !== 409) return refused;
	const [channelId, postId] = req.subjectId.split('/');
	const post = await env.community_posts?.get(`posts/${channelId}/${postId}.json`).then((o) => o?.json<CommunityPost & { csamTakedown?: unknown; review?: { status: string; reviewId: string }; editReview?: { reviewId: string } }>());
	if (!post || post.csamTakedown || post.review?.reviewId === req.reviewId || post.editReview?.reviewId === req.reviewId) return refused;
	return { ...refused, edited: { waits: !!post.editReview || post.review?.status === 'checking' || post.review?.status === 'in_review' } };
}

/** What a reviewer sees of a post: its words and every picture. `edit`: the version that waits, not the one people see. */
export async function postReviewSubject(env: ImageReviewEnv, channelId: string, postId: string, reviewId: string | undefined): Promise<PostReviewSubject | null> {
	if (![channelId, postId].every((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id))) return null;
	const post = await env.community_posts?.get(`posts/${channelId}/${postId}.json`).then((o) => o?.json<CommunityPost & { csamTakedown?: unknown; review?: { status?: string }; editReview?: { status: string } }>());
	if (!post || post.csamTakedown) return null;
	const waiting = await readWaitingEdit(env.community_posts, channelId, postId, reviewId);
	const seen = waiting ? applyPostEdit(post, waiting.edit) : post;
	return {
		id: postId,
		channelId,
		ownerId: post.userId,
		title: seen.title ?? seen.article?.title ?? '',
		text: communityPostScanText(shownPost(seen)),
		pictures: postImageUrls(seen),
		edit: !!waiting,
		currentStatus: (waiting ? post.editReview?.status : post.review?.status) ?? null,
	};
}

export async function applyImageResult(env: ImageReviewEnv, req: ImageReviewResultRequest): Promise<ImageApply> {
	// A channel design image is applied by lib/channel-design/images.ts (routed in endpoints/review/reviewInternal.ts)
	if (req.subject === 'channel_design') return { applied: false, status: 400, why: 'channel design images are applied by the channel design library' };
	const res = req.subject === 'post' ? await editedSince(env, req, await applyToPost(env, req)) : await applyToPendingImage(env, req);
	if (res.applied && !res.unchanged) logger.info('[Review] Image result applied', { subject: req.subject, subjectId: req.subjectId, result: req.result, by: req.reviewerId ? 'reviewer' : 'automated' });
	return res;
}
