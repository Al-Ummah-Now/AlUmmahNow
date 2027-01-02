import { postFields } from '../../lib/answerFields';
import { openPost } from '../../lib/community-posts';
import { withPostViews } from '../../lib/post-views';
import R2Repository, { ConcurrentUpdateError, rethrowBusy } from '../../lib/r2Repo';
import { z } from 'zod';
import {
  CommunityPost,
  PostStatus,
  PostVisibility,
  UpdateCommunityPostRequest,
} from '@al-ummah/shared-types';
import { AuthenticatedRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { audienceProblem, postAudience, validateUpdatePost } from '../../validation/community-posts';
import { withPostCounts } from '../../lib/post-counters';
import { logger } from '../../lib/logger';
import Queue, { MessageType } from '../../lib/queue';
import { scanInBackground, communityPostScanText } from '../../lib/moderation-scan';
import { goLive, markScheduled } from '../../lib/scheduled-posts';
import { postScheduleProblem } from '../../lib/post-schedule';
import { checkPostScheduleAllowed } from '../../lib/studioLimits';
import { can, isPostHeldByReview, parsePostFields, shownPost, storedPostText, type PostV2Fields } from '@al-ummah/shared-types';
import { roleOnChannel } from '../../lib/channelAccess';
import { platformMediaHost, postFieldsMessage } from '../../lib/post-v2';
import { apiError } from '../../lib/api-error';
import { postTitleText } from '../../lib/videoTitle';
import { postImageUrls } from '../../lib/community/postImages';
import { closeImageReview, imageGate, queueImageScan, type ImageReviewEnv } from '../../lib/review/images';
import { applyPostEdit, deleteWaitingEdit, editStateOf, passedPictures, readWaitingEdit, saveWaitingEdit, type PostEdit, type StoredPost } from '../../lib/review/post-edits';

const mediaSchema = z.object({
  url: z.string().max(2048),
  alt: z.string().max(300).nullable().optional(),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
});

/** The PostV2 fields an edit may send (replaced whole); checked by parsePostFields for the post's kind. */
const V2_KEYS = ['locale', 'translationKey', 'slug', 'title', 'article', 'slides', 'link'] as const;

const updatePostSchema = z.object({
  content: z.string().max(5000).optional(),
  visibility: postAudience().optional(),
  commentsEnabled: z.boolean().optional(),
  /** A scheduled post only: its new time, 5 minutes to a year ahead */
  scheduledAt: z.string().datetime().optional(),
  /** A scheduled post only: publish it now (Story 29.4) */
  publishNow: z.literal(true).optional(),
  pinned: z.boolean().optional(),
  locale: z.enum(['en', 'ar']).optional(),
  translationKey: z.string().max(64).optional(),
  slug: z.string().max(120).optional(),
  title: postTitleText().optional(),
  article: z.object({
    title: postTitleText(),
    excerpt: z.string().max(300).nullable().optional(),
    body: z.string().max(100_000),
    cover: mediaSchema.nullable().optional(),
  }).optional(),
  slides: z.array(z.object({
    id: z.string().max(40).optional(),
    image: mediaSchema,
    heading: z.string().max(140).nullable().optional(),
    body: z.string().max(400).nullable().optional(),
    position: z.enum(['top', 'middle', 'bottom']).optional(),
  })).max(40).optional(),
  link: z.object({
    url: z.string().max(2048),
    title: postTitleText().nullable().optional(),
    siteName: z.string().max(80).nullable().optional(),
    description: z.string().max(300).nullable().optional(),
    image: mediaSchema.nullable().optional(),
  }).optional(),
});

/**
 * Where a post stands when an edit brings it new pictures: `out` (people can see it: the edit waits next to it), `unseen`
 * (scheduled: the post takes the edit and waits with it), `held` (a person decides on it already) or `checking` (its
 * check looks at the post again when it ends).
 */
function standing(post: StoredPost): 'out' | 'unseen' | 'held' | 'checking' {
  if (isPostHeldByReview(post as never)) return (post as { review?: { status?: string } }).review?.status === 'checking' ? 'checking' : 'held';
  return post.status === PostStatus.PUBLISHED ? 'out' : 'unseen';
}

export class UpdateCommunityPost extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Community'],
    summary: 'Update a community post',
    request: {
      params: z.object({
        channelId: z.string().describe('Channel ID that owns the post'),
        postId: z.string().describe('Post ID to update'),
      }),
      headers: z.object({
        channelId: z.string().describe('Actor channel ID (the channel, as its owner or a member with post.manage)'),
      }),
      body: {
        content: {
          'application/json': {
            schema: updatePostSchema,
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Post updated successfully',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              post: z.any(),
            }),
          },
        },
      },
      400: {
        description: 'Invalid request (code not_scheduled: scheduledAt or publishNow on a post that is not scheduled; schedule_too_soon / schedule_too_far; an audience that is not offered: visibility_unavailable)',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
              code: z.string().optional(),
            }),
          },
        },
      },
      402: {
        description: 'The plan does not include scheduled posts (posts.scheduled)',
        content: {
          'application/json': {
            schema: z.object({ success: z.literal(false), error: z.literal('upgrade_required'), entitlement: z.string(), message: z.string() }),
          },
        },
      },
      403: {
        description: 'Forbidden - not the post owner',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
            }),
          },
        },
      },
      404: {
        description: 'Post not found',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
            }),
          },
        },
      },
    },
  });

  async handle(c: AppContext): Promise<Response> {
    const userId = this.getUserId(c);

    const { channelId: postChannelId, postId } = c.req.param();
    const request: any = await this.getValidatedData<typeof this.schema>();
    const body: any = request.body;
    const userChannelId = request.headers?.channelId;

    if (!body) {
      return c.json({ error: 'Request body is required' }, 400);
    }

    // The owner, or a member whose channel role grants post.manage (admin, editor); never a site role
    if (!can(await roleOnChannel(c.env as never, postChannelId, userId).catch(() => null), 'post.manage')) {
      return c.json({ error: 'You may not edit posts on this channel' }, 403);
    }

    const auth = this.getAuth(c);
    const user = {
      ...auth,
      channelId: postChannelId,
      userId,
    };

    try {
      const postKey = `posts/${postChannelId}/${postId}.json`;
      const post = (await openPost(c.env, postChannelId, postId, userId))?.post;

      if (!post) {
        return c.json({ error: 'Post not found' }, 404);
      }

      const audience = audienceProblem(body.visibility, post.visibility);
      if (audience) return c.json(audience, 400);

      // Validate update
      const validation = await validateUpdatePost(body, post, user);
      if (!validation.valid) {
        return c.json({ error: validation.error }, 400);
      }

      // Scheduling (Story 29.4): a scheduled post can move to another time or go live now; a
      // published post cannot be scheduled again
      if (body.publishNow && body.scheduledAt !== undefined) {
        return c.json({ error: 'Send either scheduledAt or publishNow', code: 'invalid_schedule' }, 400);
      }
      if (body.scheduledAt !== undefined) {
        const problem = postScheduleProblem(body.scheduledAt);
        if (problem) return c.json({ error: problem.message, code: problem.code, field: 'scheduledAt' }, 400);
        const refusal = await checkPostScheduleAllowed(c.env, { userId, channelId: postChannelId });
        if (refusal) return c.json(refusal, 402);
      }

      // Apply the allowed fields to the fresh post with a conditional write
      // (SCALABILITY-AUDIT AV-9): a concurrent comment, like or poll count is
      // kept, and a post deleted meanwhile is not brought back
      // PostV2 edits: the post's kind decides which fields count; unsent ones keep their value.
      let v2: PostV2Fields | null = null;
      // What the author has written so far, an edit that still waits included
      const waiting = await readWaitingEdit(c.env.community_posts, postChannelId, postId, (post as StoredPost).editReview?.reviewId);
      const written = waiting ? applyPostEdit({ ...post }, waiting.edit) : post;
      if (V2_KEYS.some((k) => body[k] !== undefined)) {
        const merged: Record<string, unknown> = {
          locale: body.locale ?? written.locale,
          translationKey: body.translationKey ?? written.translationKey,
          slug: body.slug ?? written.slug,
          title: body.title ?? written.title,
          article: body.article ?? written.article,
          slides: body.slides ?? written.slides,
          link: body.link ?? written.link,
        };
        const parsed = parsePostFields(post.type, merged, { mediaHost: platformMediaHost(c.env) });
        if ('error' in parsed) {
          return c.json({ error: postFieldsMessage(parsed), code: parsed.error, field: parsed.field }, 400);
        }
        v2 = parsed.value;
      }

      if (post.designedCard) return c.json({ error: 'Generated cards cannot be edited', code: 'immutable_card' }, 409);

      // Content the edit replaces. One that waits already is replaced whole: what it had and this one does not send goes along
      const edits = body.content !== undefined || v2 !== null;
      const edit: PostEdit = {
        ...(body.content !== undefined ? { content: storedPostText(body.content) } : waiting?.edit.content !== undefined ? { content: waiting.edit.content } : {}),
        ...(v2 ? { fields: v2 } : waiting?.edit.fields ? { fields: waiting.edit.fields } : {}),
      };
      // New pictures are checked first (docs/specs/VIDEO-REVIEW.md §8); those that were on the post and passed are not looked at again
      const env = c.env as unknown as ImageReviewEnv;
      const edited = edits ? applyPostEdit({ ...post }, edit) : post;
      const pictures = edit.fields?.article || edit.fields?.slides || edit.fields?.link ? postImageUrls(edited) : [];
      const gate = pictures.length ? await imageGate(env) : null;
      const passed = gate?.scans ? await passedPictures(c.env.community_posts, postChannelId, postId) : new Set<string>();
      // Where the check only records, what the post shows already is not checked again either
      if (gate?.scans && !gate.holds) for (const url of postImageUrls(post)) passed.add(url);
      const unchecked = gate?.scans ? pictures.filter((url) => !passed.has(url)) : [];
      const plan = gate?.holds && unchecked.length ? standing(post as StoredPost) : null;
      const reviewId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      // What readers see changed at once: of an edit that waits, only the post's settings
      const sent = Object.keys(body).filter((k) => body[k] !== undefined);
      const changedNow = plan === 'out' ? (['visibility', 'commentsEnabled', 'pinned'] as const).filter((k) => sent.includes(k) && body[k] !== post[k]) : sent;
      if (plan === 'out') await saveWaitingEdit(c.env.community_posts, postChannelId, postId, { reviewId, at: nowIso, edit, pictures });
      // Queued before the edit is saved, for a moment later: an edit that waits always has a check coming. When the save
      // does not happen, the check finds nothing that waits for it
      const scan = plan === 'out' || plan === 'unseen' || (unchecked.length > 0 && !gate?.holds);
      if (scan && !(await queueImageScan(env, gate!, { subject: 'post', subjectId: `${postChannelId}/${postId}`, reviewId, ownerId: post.userId, channelId: postChannelId, images: unchecked, text: communityPostScanText(edited) }, 10)) && gate!.holds) {
        await deleteWaitingEdit(c.env.community_posts, postChannelId, postId, reviewId);
        return apiError(c, 503, 'service_unavailable');
      }

      let replaced: string | undefined;
      const { data: saved, rejected } = await new R2Repository<StoredPost>(c.env.community_posts).updateObjectOrReject<'deleted' | 'not_scheduled' | 'changed'>(postKey, (fresh) => {
        if (fresh.status === PostStatus.DELETED) return { reject: 'deleted' };
        // Published, held or edited since it was read: what was decided above is about another state of it
        if ((plan && standing(fresh) !== plan) || (edits && fresh.editReview?.reviewId !== (post as StoredPost).editReview?.reviewId)) return { reject: 'changed' };
        if ((body.scheduledAt !== undefined || body.publishNow) && fresh.status !== PostStatus.SCHEDULED) return { reject: 'not_scheduled' };
        // `members` got here only as the post's own unchanged value
        if (body.visibility !== undefined && body.visibility !== PostVisibility.MEMBERS) {
          fresh.visibility = body.visibility;
        }
        if (body.commentsEnabled !== undefined) {
          fresh.commentsEnabled = body.commentsEnabled;
        }
        if (body.scheduledAt !== undefined) {
          fresh.scheduledAt = body.scheduledAt;
        }
        if (body.pinned !== undefined) {
          fresh.pinned = body.pinned;
        }
        if (edits) {
          replaced = fresh.editReview?.reviewId;
          delete fresh.editReview;
          if (plan === 'out') fresh.editReview = { status: 'checking', reviewId, since: nowIso };
          else applyPostEdit(fresh, edit);
          const held = fresh as { review?: Record<string, unknown> };
          if (plan === 'unseen') held.review = { status: 'checking', reviewId, timing: 'pre', since: nowIso };
          // Its reviewer may have it open: they decide on the pictures it has now (lib/review/images.ts)
          if (plan === 'held') held.review = { ...held.review, editedAt: nowIso };
        }
        if (plan !== 'out' || changedNow.length) fresh.updatedAt = nowIso;
        return true;
      });
      if (plan === 'out' && (rejected || !saved)) await deleteWaitingEdit(c.env.community_posts, postChannelId, postId, reviewId);
      if (rejected === 'changed') throw new ConcurrentUpdateError(postKey, 1);
      if (rejected === 'not_scheduled') {
        return c.json({ error: 'Only a scheduled post can be rescheduled or published now', code: 'not_scheduled' }, 400);
      }
      if (!saved || rejected) {
        return c.json({ error: 'Post not found' }, 404);
      }
      if (replaced) {
        await deleteWaitingEdit(c.env.community_posts, postChannelId, postId, replaced);
        await closeImageReview(env, { subjectId: `${postChannelId}/${postId}`, reviewId: replaced, channelId: postChannelId, ownerId: post.userId });
      }
      delete (post as StoredPost).editReview;
      Object.assign(post, saved);
      // Publish now: the same step as the scheduled-posts cron (index, CommunityPostCreated → subscribers
      // notified); its marker is dropped when it comes due
      if (body.publishNow) {
        const live = await goLive(c.env as never, postChannelId, postId, null, nowIso, nowIso, { userId, channelId: userChannelId });
        if (live) Object.assign(post, live);
      }
      // Rescheduled: a marker for the new time (the old one is dropped when it comes due; #1218)
      if (body.scheduledAt !== undefined && saved.status === PostStatus.SCHEDULED && saved.scheduledAt) {
        await markScheduled(c.env.community_posts, postChannelId, postId, saved.scheduledAt);
      }

      // Send queue event
      if (plan !== 'out' || changedNow.length) {
        await new Queue(c.env.queue).send(MessageType.CommunityPostUpdated, {
          postId,
          channelId: postChannelId,
          actor: {
            userId,
            channelId: userChannelId,
          },
          updatedFields: changedNow,
          timestamp: post.updatedAt,
        });
      }

      if (body.content !== undefined || v2) {
        scanInBackground(c, { surface: 'community_post', event: 'edit', subjectId: postId, authorId: userId, channelId: postChannelId, text: communityPostScanText(edited) });
      }

      // Like / vote totals live in D1 (the document's may be stale)
      await withPostCounts(c.env.NOTIFICATIONS_DB, [post]);
      await withPostViews(c.env.NOTIFICATIONS_DB, [post]);
      return c.json({ success: true, post: { ...postFields(shownPost(post)), ...editStateOf(post) } });
    } catch (error) {
      rethrowBusy(error);
      logger.error('Error updating community post:', error);
      return c.json({ error: 'Failed to update post' }, 500);
    }
  }
}