import { z } from 'zod';
import { PostStatus } from '@al-ummah/shared-types';
import { OptionalAuthRoute, AppContext } from '../../base';
import { isPostPublic, openPost, postChannelId } from '../../lib/community-posts';
import { logger } from '../../lib/logger';

const NOT_FOUND = { error: 'Post not found' };

/**
 * GET /api/community/posts/:postId
 * Where a community post lives: its id and channel only, for short links (alummahnow.link/p/<id>,
 * wiki AUN-SHORT-LINKS), which carry the post id alone. The channel comes from the search index
 * (search_posts, unique on id), else from the post's location record (posts the index leaves out:
 * an image, GIF or video with no text); the post itself is then read so a draft, scheduled, hidden or deleted
 * post, or one of a deleted channel, is "not found" as it is everywhere else. Not a view.
 *
 * A signed-in viewer is answered by the same rule (lib/community-posts.ts canOpenPost), so a subscriber
 * reaches a post for subscribers by its own link. That answer is theirs alone and never cached; a public
 * post's is the same for everyone, and shared.
 */
export class LocateCommunityPost extends OptionalAuthRoute {
  schema = {
    tags: ['Community'],
    summary: 'Locate a community post by id',
    description: '🔓 Authentication optional. The channel of a post the caller may open, for short links and the post’s own page: signed out, a public published post. 404 for any other. Does not count a view.',
    request: {
      params: z.object({ postId: z.string().min(1).max(64).describe('Post ID') }),
    },
    responses: {
      200: {
        description: 'The post and its channel',
        content: { 'application/json': { schema: z.object({ id: z.string(), channelId: z.string() }) } },
      },
      404: {
        description: 'Post not found',
        content: { 'application/json': { schema: z.object({ error: z.string() }) } },
      },
    },
  };

  async handle(c: AppContext): Promise<Response> {
    const { postId } = c.req.param();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(postId)) return c.json(NOT_FOUND, 404);
    const db = (c.env as { SEARCH_DB?: D1Database }).SEARCH_DB;
    try {
      const channelId = await postChannelId({ community_posts: c.env.community_posts, SEARCH_DB: db }, postId);
      if (!channelId) return c.json(NOT_FOUND, 404);
      const viewerId = this.getUserId(c);
      const opened = await openPost(c.env, channelId, postId, viewerId);
      if (!opened) return c.json(NOT_FOUND, 404);
      const shared = isPostPublic(opened.post);
      // Not public: only for who is asking. Until it is published, only for those who manage the posts
      if (!shared && (!viewerId || (opened.post.status !== PostStatus.PUBLISHED && !opened.reader.manager))) return c.json(NOT_FOUND, 404);
      c.header('Cache-Control', shared ? 'public, max-age=60' : 'private, no-store');
      return c.json({ id: postId, channelId });
    } catch (error) {
      logger.error('[Community] Locating a post failed', { postId, error });
      return c.json({ error: 'Failed to locate post' }, 500);
    }
  }
}
