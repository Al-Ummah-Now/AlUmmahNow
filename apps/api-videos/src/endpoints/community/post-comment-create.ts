import { addToCommentIndex, patchComment } from '../../lib/community-comments';
import { bumpPostComments, openPost } from '../../lib/community-posts';
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import sanitizeHtml from 'sanitize-html';
import { AuthenticatedRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { ownsRecord } from '../../lib/channelAccess';
import { commentApprovalRequired } from '../../lib/platform/limits';
import { countPublishedReply, notifyReplied, sendPostCommentCreated } from '../../lib/postCommentPublish';
import type {
  PostComment,
  PostCommentCreateRequest,
  PostCommentCreateResponse,
  PostCommentIndex,
  Channel,
} from '@al-ummah/shared-types';
import { findPostComment, getChannelObject, mayReplyTo, publicPostComment, topLevelCommentKey, recordReplyParent } from './post-comment-helpers';
import { scanInBackground } from '../../lib/moderation-scan';
import { can, channelRoleOf, localizedChannelNames, localizedDisplayNames, resolveDisplayName, type NameFields } from '@al-ummah/shared-types';
import { executionCtxOf, indexPostComment } from '../../lib/channelComments';
import { isBlocked } from '../../lib/channelComments/blocks';
import { logger } from '../../lib/logger';

// Sanitization configuration for comments
// Allows basic formatting while preventing XSS attacks
const sanitizeOptions = {
  allowedTags: ['b', 'i', 'em', 'strong', 'a', 'p', 'br'],
  allowedAttributes: {
    'a': ['href']
  },
  allowedSchemes: ['http', 'https'],
  disallowedTagsMode: 'discard' as const
};

const createCommentRequestSchema = z.object({
  content: z
    .string()
    .min(1, 'Comment cannot be empty')
    .max(10000, 'Comment cannot exceed 10,000 characters')
    .transform((val) => val.trim()),
  parentCommentId: Str({ description: 'Parent comment ID for threaded replies' }).optional(),
});

const createCommentSchema = {
  tags: ['Community Posts - Comments'],
  summary: 'Create a comment on a post',
  description:
    'Create a new top-level comment or reply to an existing comment. Threading depth limited to 1 level. While the site has every comment wait for approval, the comment is stored for the channel to review (`isHeld: true`) and only its author sees it until then.',
  request: {
    params: z.object({
      channelId: Str({ description: 'Channel ID that owns the post' }),
      postId: Str({ description: 'Post ID' }),
    }),
    headers: z.object({
      channelId: z.string().optional().nullable().describe('Actor channel ID (the channel posting the comment); none: the user comments as themselves'),
    }),
    body: {
      content: {
        'application/json': {
          schema: createCommentRequestSchema,
        },
      },
    },
  },
  responses: {
    '201': {
      description: 'Comment created successfully',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            comment: z.any(),
          }),
        },
      },
    },
    '400': {
      description: 'Bad request (validation error)',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            error: z.string(),
          }),
        },
      },
    },
    '404': {
      description: 'Post or parent comment not found',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            error: z.string(),
          }),
        },
      },
    },
  },
};

export class CreatePostComment extends AuthenticatedRoute {
  schema = addAuthToSchema(createCommentSchema, 'required');

  async handle(c: AppContext) {
    const userId = this.getUserId(c);

    const { channelId: postChannelId, postId } = c.req.param();
    const data: any = await this.getValidatedData<z.infer<typeof createCommentRequestSchema>>();
    const userChannelId = data.headers?.channelId ?? undefined;

    if (!data.body) {
      return c.json({ success: false, error: 'Request body is required' }, 400);
    }

    const requestBody = data.body as z.infer<typeof createCommentRequestSchema>;
    const bucket = c.env.community_posts;

    // 1. The post, if this person may open it, with comments enabled
    const postKey = `posts/${postChannelId}/${postId}.json`;
    const opened = await openPost(c.env, postChannelId, postId, userId);
    if (!opened) {
      return c.json(
        {
          success: false,
          error: 'Post not found',
        },
        404
      );
    }

    if (!opened.post.commentsEnabled) {
      return c.json(
        {
          success: false,
          error: 'Comments are disabled on this post',
        },
        400
      );
    }

    // 2. If reply, validate parent comment exists and is top-level
    let parentComment: PostComment | null = null;
    // Author of the comment being replied to (notified, Story 29.10)
    let replyToUserId: string | undefined;
    const replyToId = requestBody.parentCommentId;
    const viewer = { userId, moderator: opened.reader.moderator === true };
    if (requestBody.parentCommentId) {
      const parentObj = await bucket.get(topLevelCommentKey(postId, requestBody.parentCommentId));

      if (parentObj) {
        parentComment = await parentObj.json();
        replyToUserId = parentComment?.userId;
      } else {
        // Threads are one level deep. A reply to a reply is attached to the
        // top-level comment of that thread (YouTube-style) rather than rejected,
        // so the conversation stays together and clients need no special case.
        const { comment: replyTarget } = await findPostComment(bucket, postId, requestBody.parentCommentId);
        if (replyTarget?.parentCommentId && mayReplyTo(replyTarget, viewer)) {
          replyToUserId = replyTarget.userId;
          const rootObj = await bucket.get(topLevelCommentKey(postId, replyTarget.parentCommentId));
          if (rootObj) {
            parentComment = await rootObj.json();
            requestBody.parentCommentId = parentComment.id;
          }
        }
      }

      // One held from this person is not there for them
      if (!parentComment || !mayReplyTo(parentComment, viewer)) {
        return c.json(
          {
            success: false,
            error: 'Parent comment not found',
          },
          404
        );
      }

      // Cannot reply to a deleted comment, or one the channel removed
      if (parentComment.deletedAt || parentComment.removedBy === 'channel') {
        return c.json(
          {
            success: false,
            error: 'Cannot reply to deleted comment',
          },
          400
        );
      }
    }

    // 3. Create comment object with sanitized content
    // Commenter identity comes from the actor channel (never the account email).
    // The channel must belong to the authenticated user.
    let actorChannel: Channel | null = null;
    if (userChannelId) {
      const channelObj = await getChannelObject(c.env.channels, userChannelId);
      if (channelObj) {
        const channel = await channelObj.json<Channel>();
        // The owner, or a member who may speak as the channel (channel roles, never site roles)
        if (!can(channelRoleOf(channel as never, userId), 'channel.speak')) {
          return c.json(
            {
              success: false,
              error: 'You can only comment as a channel you own or manage',
            },
            403
          );
        }
        actorChannel = channel;
      }
    }

    // Posted as a channel: the channel's name. Without one: the user's resolved name (display name, else first + last)
    let profileName = '';
    let profileNames: Record<string, string> = {};
    if (!actorChannel?.name?.trim()) {
      const profileObj = await c.env.profiles?.get(userId).catch(() => null);
      const profile = profileObj ? ((await profileObj.json().catch(() => null)) as NameFields | null) : null;
      profileName = resolveDisplayName(profile);
      profileNames = localizedDisplayNames(profile);
    }

    // A person the post's channel blocked is held silently: only they see it (#771).
    // A member of the channel is never blocked (the block route refuses them).
    const blocked = await isBlocked(c.env.SEARCH_DB as never, postChannelId, userId);

    // Site-wide: every comment waits for its channel, but its owner's own (as on a video that holds comments)
    const waits = !blocked && (await commentApprovalRequired(c.env)) && !(await ownsRecord(c.env as never, { channelId: postChannelId }, userId));

    const comment: PostComment = {
      id: crypto.randomUUID(),
      postId,
      channelId: actorChannel?.id || userChannelId || userId,
      userId: userId,
      parentCommentId: requestBody.parentCommentId,
      content: sanitizeHtml(requestBody.content, sanitizeOptions),
      userDisplayName: actorChannel?.name?.trim() || profileName || 'Anonymous',
      userAvatarUrl: actorChannel?.avatarUrl,
      channelVerified: Boolean(actorChannel?.isVerified),
      likes: 0,
      repliesCount: 0,
      isPinned: false,
      isEdited: false,
      isHeartedByCreator: false,
      createdAt: new Date().toISOString(),
      ...(blocked ? { status: 'held' as const, heldBy: 'channel_block' as const } : {}),
      ...(waits ? { status: 'held' as const, waiting: { replies: 0, ...(replyToId ? { replyToId } : {}) } } : {}),
    };

    // 4. Store comment
    if (requestBody.parentCommentId) {
      // Store as reply
      const replyKey = `comments/${postId}/replies/${requestBody.parentCommentId}/${comment.id}.json`;
      await bucket.put(replyKey, JSON.stringify(comment));
      await recordReplyParent(bucket, postId, comment.id, requestBody.parentCommentId);

      // Update parent's replies index
      await this.updateRepliesIndex(
        bucket,
        postId,
        requestBody.parentCommentId,
        comment.id
      );

      // Its thread counts it once it is public (parallel replies all count, SCALABILITY-AUDIT AV-11)
      if (blocked) {
        await patchComment<never>(bucket, topLevelCommentKey(postId, requestBody.parentCommentId), (fresh) => {
          fresh.repliesCount = (fresh.repliesCount || 0) + 1;
        });
      } else if (!waits) {
        await countPublishedReply(bucket, postKey, postId, requestBody.parentCommentId);
      }
    } else {
      // Store as top-level comment
      const commentKey = `comments/${postId}/top-level/${comment.id}.json`;
      await bucket.put(commentKey, JSON.stringify(comment));

      // Update top-level comments index
      await this.updateTopLevelIndex(bucket, postId, comment.id);
    }

    // Studio's comment list (lib/channelComments)
    await indexPostComment(c.env as never, executionCtxOf(c as never), postId, postChannelId, comment);

    // A held comment is not public: no count, no notifications (the blocked person is not told either)
    if (blocked) {
      logger.debug('[CreatePostComment] Held for a channel block', { postId, commentId: comment.id });
      return c.json({ success: true, comment: { ...comment, status: undefined, heldBy: undefined } } as PostCommentCreateResponse, 201);
    }

    scanInBackground(c, { surface: 'post_comment', event: 'create', subjectId: comment.id, parentId: postId, authorId: userId, channelId: postChannelId, text: comment.content });

    if (waits) {
      // Counted and announced when the channel approves it (lib/postCommentPublish)
      logger.debug('[CreatePostComment] Waiting for approval', { postId, commentId: comment.id });
    } else {
      // 5. Count it: a top-level comment here, a reply with its thread above
      // Conditional write of the counter only (SCALABILITY-AUDIT AV-9)
      if (!requestBody.parentCommentId) await bumpPostComments(bucket, postKey, 1);

      // 6. Tell the queue, and the author of the comment that was replied to
      await sendPostCommentCreated(c.env, postChannelId, comment, userChannelId);
      notifyReplied(c, comment, replyToUserId, actorChannel);
    }

    const answer = publicPostComment(comment);
    const response: PostCommentCreateResponse = {
      success: true,
      // The channel's names per language on the answer only (never stored), as the lists add them (#1610)
      comment: actorChannel?.name?.trim()
        ? (Object.keys(localizedChannelNames(actorChannel)).length ? { ...answer, userDisplayNameLocalized: localizedChannelNames(actorChannel) } : answer)
        : (Object.keys(profileNames).length ? { ...answer, userDisplayNameLocalized: profileNames } : answer),
    };

    return c.json(response, 201);
  }

  // Comment indexes change with a conditional write (SCALABILITY-AUDIT AV-10):
  // two comments at once are both listed
  private async updateTopLevelIndex(
    bucket: R2Bucket,
    postId: string,
    commentId: string
  ): Promise<void> {
    // Newest first
    await addToCommentIndex(bucket, `comments/${postId}/top-level/index.json`, postId, commentId, 'start');
  }

  private async updateRepliesIndex(
    bucket: R2Bucket,
    postId: string,
    parentCommentId: string,
    replyId: string
  ): Promise<void> {
    // Chronological order for replies
    await addToCommentIndex(bucket, `comments/${postId}/replies/${parentCommentId}/index.json`, postId, replyId, 'end');
  }
}
