import { findPostComment, publicPostComment } from './post-comment-helpers';
import { openPost } from '../../lib/community-posts';
import { maySpeakAs, ownsRecord } from '../../lib/channelAccess';
import { patchComment } from '../../lib/community-comments';
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { AuthenticatedRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { announcePostCommentEdit, editComment, type EditOutcome } from '../../lib/commentEdits';
import { cleanPostCommentText, postCommentTextSchema } from '../../lib/postCommentText';
import { commentApprovalRequired } from '../../lib/platform/limits';
import { executionCtxOf, indexPostComment } from '../../lib/channelComments';

const updateCommentRequestSchema = z.object({
  content: postCommentTextSchema,
});

const updateCommentSchema = {
  tags: ['Community Posts - Comments'],
  summary: 'Update a comment',
  description: 'Update comment content. Only the comment author can update their comment. While the site has every comment wait for approval, a new text for a public comment waits too: the answer has it with `isEditHeld: true`, and everyone else sees the earlier text until the channel approves it.',
  request: {
    params: z.object({
      channelId: Str({ description: 'Channel ID that owns the post' }),
      postId: Str({ description: 'Post ID' }),
      commentId: Str({ description: 'Comment ID' }),
    }),
    headers: z.object({
      channelId: z.string().optional().nullable().describe('Actor channel ID; none: the comment author edits their own comment'),
    }),
    body: {
      content: {
        'application/json': {
          schema: updateCommentRequestSchema,
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'Comment updated successfully',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            comment: z.any(),
          }),
        },
      },
    },
    '403': {
      description: 'Forbidden - not comment author',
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
      description: 'Comment not found',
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

export class UpdatePostComment extends AuthenticatedRoute {
  schema = addAuthToSchema(updateCommentSchema, 'required');

  async handle(c: AppContext) {
    const userId = this.getUserId(c);

    const { channelId: postChannelId, postId, commentId } = c.req.param();
    const data: any = await this.getValidatedData<z.infer<typeof updateCommentRequestSchema>>();

    if (!data.body) {
      return c.json({ success: false, error: 'Request body is required' }, 400);
    }

    const requestBody = data.body as z.infer<typeof updateCommentRequestSchema>;
    const bucket = c.env.community_posts;

    // 1. Find the comment, on a post this person may open (check both top-level and replies)
    const opened = await openPost(c.env, postChannelId, postId, userId);
    const { comment, commentKey } = opened ? await findPostComment(bucket, postId, commentId) : { comment: null, commentKey: '' };

    if (!comment) {
      return c.json(
        {
          success: false,
          error: 'Comment not found',
        },
        404
      );
    }

    // 2. Check authorization (only the comment author can update, while they may still speak as the channel it shows)
    if (comment.userId !== userId || !(await maySpeakAs(c.env as never, comment.channelId, userId))) {
      return c.json(
        {
          success: false,
          error: 'You can only update your own comments',
        },
        403
      );
    }

    // 3. Cannot update deleted comment
    if (comment.deletedAt) {
      return c.json(
        {
          success: false,
          error: 'Cannot update deleted comment',
        },
        400
      );
    }

    // 4. Update comment: cleaned as a new one is; where comments wait for approval, so does the new text.
    // The channel owner's own never wait, as when they are posted
    const content = cleanPostCommentText(requestBody.content);
    const needsApproval = (await commentApprovalRequired(c.env)) && !(await ownsRecord(c.env as never, { channelId: postChannelId }, userId));
    // On the fresh comment with a conditional write (SCALABILITY-AUDIT AV-11):
    // likes, replies or a heart that land meanwhile are kept, and a comment
    // deleted meanwhile is not edited
    let outcome = 'unchanged' as EditOutcome;
    const { data: saved, rejected } = await patchComment<'deleted'>(bucket, commentKey, (fresh) => {
      // A comment the channel removed is treated as deleted for its author too
      if (fresh.deletedAt || fresh.removedBy === 'channel') return { reject: 'deleted' };
      const at = new Date().toISOString();
      // A text stored before edits were cleaned, sent back as it was, is unchanged
      const text = cleanPostCommentText(fresh.content ?? '') === content ? fresh.content : content;
      outcome = editComment(fresh, 'content', text, needsApproval, at);
      if (outcome === 'published') fresh.updatedAt = at;
      return outcome !== 'unchanged';
    });
    if (!saved) {
      return c.json({ success: false, error: 'Comment not found' }, 404);
    }
    if (rejected) {
      return c.json({ success: false, error: 'Cannot update deleted comment' }, 400);
    }

    // Studio's comment list (its Held tab, the has-link filter; lib/channelComments)
    if (outcome !== 'unchanged') await indexPostComment(c.env as never, executionCtxOf(c as never), postId, postChannelId, saved);

    // 5. A text that waits is announced when the channel approves it
    if (outcome === 'published') await announcePostCommentEdit(c, postChannelId, saved);

    return c.json({
      success: true,
      comment: publicPostComment(saved, userId),
    });
  }
}
