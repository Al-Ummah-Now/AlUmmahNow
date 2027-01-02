import { postFields } from '../../lib/answerFields';
import { hydrateDesignedCard } from '../../lib/cards/publish';
import { isPostHeldByReview, shownPost } from '@al-ummah/shared-types';
import { openPost, withViewerState } from '../../lib/community-posts';
import { recordPostView, withPostViews } from '../../lib/post-views';
import { writeFreezeActive } from '../../lib/write-freeze';
import { z } from 'zod';
import { isUpcoming } from '../../lib/scheduled-posts';
import { OptionalAuthRoute, AppContext } from '../../base';
import { withPostCounts } from '../../lib/post-counters';
import { logger } from '../../lib/logger';
import { applyPostEdit, editStateOf, readWaitingEdit, type StoredPost } from '../../lib/review/post-edits';
import { withChannelNames } from '../../lib/channelNames';

export class GetCommunityPost extends OptionalAuthRoute {
  schema = {
    tags: ['Community'],
    summary: 'Get a single community post',
    request: {
      params: z.object({
        channelId: z.string().describe('Channel ID that owns the post'),
        postId: z.string().describe('Post ID'),
      }),
      query: z.object({
        version: z.literal('waiting').optional().describe('Those who manage the channel’s posts: the post with its edit that waits for a check, to go on editing'),
      }),
    },
    responses: {
      200: {
        description: 'Community post details',
        content: {
          'application/json': {
            schema: z.any(), // CommunityPost schema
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
  };

  async handle(c: AppContext): Promise<Response> {
    const { channelId: postChannelId, postId } = c.req.param();

    try {
      const viewerId = this.getUserId(c);
      const opened = await openPost(c.env, postChannelId, postId, viewerId);
      if (!opened) {
        return c.json({ error: 'Post not found' }, 404);
      }
      const { post } = opened;
      // The edit form goes on from the edit that waits, which nobody else is shown (lib/review/post-edits.ts)
      if (c.req.query('version') === 'waiting' && opened.reader.manager) {
        const waiting = await readWaitingEdit(c.env.community_posts, postChannelId, postId, (post as StoredPost).editReview?.reviewId);
        if (waiting) applyPostEdit(post, waiting.edit);
      }

      // Check if poll/quiz has ended
      if (post.poll?.votingEndsAt) {
        const endTime = new Date(post.poll.votingEndsAt);
        if (endTime < new Date()) {
          post.poll.showResults = true;
        }
      }

      // Count the view atomically in D1 (SCALABILITY-AUDIT AV-8). Reads never
      // write the post JSON: a stale copy written back here used to undo
      // deletes, edits and the like / comment / poll counters.
      // The view counter batches the D1 writes (AV-17); its unflushed views are
      // added so the viewer sees their own view at once.
      const unseen = isUpcoming(post) || isPostHeldByReview(post as never);
      const view = unseen || await writeFreezeActive(c.env.APP_CONFIG)
        ? undefined
        : await recordPostView(c.env, post.id || postId);
      await withPostViews(c.env.NOTIFICATIONS_DB, [post]);
      post.views = (Number(post.views) || 0) + (view?.unflushed ?? 0);

      // Like / vote totals live in D1 (the processor no longer writes them into the document)
      await withPostCounts(c.env.NOTIFICATIONS_DB, [post]);

      // What this viewer did with it, then the channel's name in every language (lib/channelNames.ts)
      const viewed = await withViewerState(c.env.community_posts, [postFields(post)], viewerId);
      const [named] = await withChannelNames(c.env.channels, viewed);
      if (viewerId || post.designedCard?.quran) c.header('Cache-Control', 'private, no-store');
      return c.json({ ...(await hydrateDesignedCard(c.env, shownPost(named))), ...(opened.reader.manager ? editStateOf(post) : {}) });
    } catch (error) {
      logger.error('Error getting community post:', error);
      return c.json({ error: 'Failed to get post' }, 500);
    }
  }
}