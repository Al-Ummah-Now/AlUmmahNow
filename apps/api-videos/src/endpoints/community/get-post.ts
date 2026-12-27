import { hydrateDesignedCard } from '../../lib/cards/publish';
import { isPostHeldByReview } from '@al-ummah/shared-types';
import { isChannelDeleted, managesChannelPosts, postForViewer, withViewerState } from '../../lib/community-posts';
import { recordPostView, withPostViews } from '../../lib/post-views';
import { writeFreezeActive } from '../../lib/write-freeze';
import { z } from 'zod';
import { isUpcoming } from '../../lib/scheduled-posts';
import { CommunityPost, PostStatus } from '@al-ummah/shared-types';
import { OptionalAuthRoute, AppContext } from '../../base';
import { withPostCounts } from '../../lib/post-counters';
import { logger } from '../../lib/logger';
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
      // Direct key lookup (O(1))
      const postKey = `posts/${postChannelId}/${postId}.json`;
      const postData = await c.env.community_posts.get(postKey);

      if (!postData) {
        return c.json({ error: 'Post not found' }, 404);
      }

      const post = (await postData.json()) as CommunityPost;

      // Don't show deleted posts, nor the posts of a deleted channel
      // A scheduled post waits for its time; only its author sees it before then (#1218)
      // Channel members with post.manage see them too (docs/specs/CHANNEL-ROLES.md)
      const viewerId = this.getUserId(c);
      const manager = !!viewerId && (await managesChannelPosts(c.env.channels, postChannelId, viewerId));
      if (post.status === PostStatus.DELETED || ((isUpcoming(post) || isPostHeldByReview(post as never)) && !manager) || (await isChannelDeleted(c.env.channels, postChannelId))) {
        return c.json({ error: 'Post not found' }, 404);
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
      const viewed = await withViewerState(c.env.community_posts, [postForViewer(post, manager)], viewerId);
      const [named] = await withChannelNames(c.env.channels, viewed);
      if (viewerId || post.designedCard?.quran) c.header('Cache-Control', 'private, no-store');
      return c.json(await hydrateDesignedCard(c.env, named));
    } catch (error) {
      logger.error('Error getting community post:', error);
      return c.json({ error: 'Failed to get post' }, 500);
    }
  }
}