import { z } from 'zod';
import { LikePostResponse } from '@al-ummah/shared-types';
import { AuthenticatedRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import Queue, { MessageType } from '../../lib/queue';
import { openPost } from '../../lib/community-posts';
import { withPostCounts } from '../../lib/post-counters';
import { logger } from '../../lib/logger';

export class UnlikeCommunityPost extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ['Community'],
    summary: 'Unlike a community post',
    request: {
      params: z.object({
        channelId: z.string().describe('Channel ID that owns the post'),
        postId: z.string().describe('Post ID to unlike'),
      }),
      headers: z.object({
        channelId: z.string().optional().nullable().describe('Actor channel ID (the channel removing the like)'),
      }),
    },
    responses: {
      200: {
        description: 'Post unliked successfully',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              liked: z.boolean(),
              totalLikes: z.number(),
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
    const userChannelId = request.headers?.channelId ?? undefined;

    try {
      const opened = await openPost(c.env, postChannelId, postId, userId);
      if (!opened) {
        return c.json({ error: 'Post not found' }, 404);
      }

      const [post] = await withPostCounts(c.env.NOTIFICATIONS_DB, [opened.post]);

      // Check if user liked
      const likeKey = `likes/${postId}/${userId}.json`;
      const existingLike = await c.env.community_posts.get(likeKey);

      if (existingLike) {
        // Remove like
        await c.env.community_posts.delete(likeKey);

        // Queue message for async counter update (fix race condition)
        const queue = new Queue(c.env.queue);
        await queue.send(MessageType.CommunityPostUnliked, {
          postId,
          channelId: post.channelId,
          actor: {
            userId,
            channelId: userChannelId,
          },
          timestamp: new Date().toISOString()
        });

        // The stored counter is updated by the processor; return the projected
        // count so clients do not roll back their optimistic decrement.
        return c.json({
          success: true,
          liked: false,
          totalLikes: Math.max((post.likes || 0) - 1, 0),
        });
      } else {
        // Not liked
        return c.json({
          success: true,
          liked: false,
          totalLikes: post.likes || 0,
        });
      }
    } catch (error) {
      logger.error('Error unliking community post:', error);
      return c.json({ error: 'Failed to unlike post' }, 500);
    }
  }
}