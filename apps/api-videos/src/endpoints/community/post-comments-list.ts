import { RecordId } from '../../validation/identifiers';
import { z } from 'zod';
import { OptionalAuthRoute, AppContext } from '../../base';
import { openPost } from '../../lib/community-posts';
import { addAuthToSchema } from '../../lib/openapi-auth';
import type {
  PostComment,
  PostCommentListResponse,
  PostCommentIndex,
} from '@al-ummah/shared-types';
import {
  PinnedCommentPointer,
  pinnedPointerKey,
  presentComment,
  topLevelCommentKey,
  withAuthorHandles,
  withViewerLikes,
  withAuthorNames,
  withOwnWaitingReplies,
} from './post-comment-helpers';

const listCommentsSchema = {
  params: z.object({
    channelId: RecordId.describe('Channel ID that owns the post'),
    postId: RecordId.describe('Post ID'),
  }),
  query: z.object({
    limit: z.string().max(12).regex(/^[0-9]+$/).optional().describe('Number of comments to return (default: 20, max: 100)'),
    cursor: RecordId.describe('Pagination cursor (last comment ID)').optional(),
    sortBy: z
      .enum(['top', 'newest'])
      .optional()
      .default('top')
      .describe('Sort order: top (most liked) or newest'),
  }),
};

const responseSchema = z.object({
  success: z.boolean(),
  comments: z.array(z.any()),
  pagination: z.object({
    limit: z.number(),
    cursor: z.string().optional(),
    hasNext: z.boolean(),
  }),
});

export class ListPostComments extends OptionalAuthRoute {
  schema = addAuthToSchema(
    {
      tags: ['Community Posts - Comments'],
      summary: 'List top-level comments for a post',
      description:
        'Returns paginated list of top-level comments. Use separate endpoint to fetch replies.',
      request: listCommentsSchema,
      responses: {
        '200': {
          description: 'Comments retrieved successfully',
          content: {
            'application/json': {
              schema: responseSchema,
            },
          },
        },
        '404': {
          description: 'Post not found',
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
    },
    'optional'
  );

  async handle(c: AppContext) {
    const { params: { channelId: postChannelId, postId }, query } = await this.getValidatedData<typeof this.schema>();
    const limit = Math.min(Math.max(Number(query.limit ?? 20), 1), 100);
    const cursor = query.cursor;
    const sortBy = query.sortBy || 'top';

    const bucket = c.env.community_posts;

    // 1. The post, if this viewer may open it
    const viewerUserId = this.getUserId(c);
    if (!(await openPost(c.env, postChannelId, postId, viewerUserId))) {
      return c.json(
        {
          success: false,
          error: 'Post not found',
        },
        404
      );
    }

    // 2. Get comment index
    const indexKey = `comments/${postId}/top-level/index.json`;
    const indexObj = await bucket.get(indexKey);

    let commentIds: string[] = [];
    if (indexObj) {
      const index: PostCommentIndex = await indexObj.json();
      commentIds = index.commentIds || [];
    }

    // 3. Apply cursor pagination
    let startIndex = 0;
    if (cursor) {
      const cursorIndex = commentIds.indexOf(cursor);
      if (cursorIndex !== -1) {
        startIndex = cursorIndex + 1;
      }
    }

    const paginatedIds = commentIds.slice(startIndex, startIndex + limit);
    const hasNext = startIndex + limit < commentIds.length;

    // 4. Fetch comment objects in parallel (hidden/deleted handling in presentComment)
    const pinnedPointerObj = await bucket.get(pinnedPointerKey(postId));
    const pinnedCommentId = pinnedPointerObj
      ? (await pinnedPointerObj.json<PinnedCommentPointer>()).commentId || undefined
      : undefined;

    // The pinned comment is always shown first on the first page, wherever it
    // sits in the index, and is skipped on the page where it would normally appear.
    const idsToFetch = paginatedIds.filter((id) => id !== pinnedCommentId);
    if (!cursor && pinnedCommentId) {
      idsToFetch.unshift(pinnedCommentId);
    }

    const comments: PostComment[] = [];
    const fetchedComments = await Promise.all(
      idsToFetch.map(async (commentId) => {
        const commentObj = await bucket.get(topLevelCommentKey(postId, commentId));
        return commentObj ? presentComment(await commentObj.json<PostComment>(), viewerUserId) : null;
      })
    );
    comments.push(...fetchedComments.filter((c): c is PostComment => c !== null));
    // The pointer decides which comment is pinned (SCALABILITY-AUDIT AV-12)
    for (const comment of comments) comment.isPinned = Boolean(pinnedCommentId) && comment.id === pinnedCommentId;

    // 5. Sort comments based on sortBy
    if (sortBy === 'top') {
      // Sort by likes DESC, then by createdAt DESC
      comments.sort((a, b) => {
        if (b.likes !== a.likes) {
          return b.likes - a.likes;
        }
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
    } else {
      // Sort by createdAt DESC (newest first)
      comments.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }

    // 6. Move pinned comment to top
    const pinnedIndex = comments.findIndex((c) => c.isPinned);
    if (pinnedIndex > 0) {
      const [pinnedComment] = comments.splice(pinnedIndex, 1);
      comments.unshift(pinnedComment);
    }

    const response: PostCommentListResponse = {
      success: true,
      comments: await withViewerLikes(bucket, postId, await withAuthorHandles(c.env.profiles, await withAuthorNames(c.env, await withOwnWaitingReplies(c.env, postId, comments, viewerUserId))), viewerUserId),
      pagination: {
        limit,
        cursor: paginatedIds.length > 0 ? paginatedIds[paginatedIds.length - 1] : undefined,
        hasNext,
      },
    };

    return c.json(response);
  }

}
