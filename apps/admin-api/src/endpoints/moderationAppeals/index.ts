/**
 * /api/moderation/appeals: the author of a comment or live chat message that text moderation hid asks for a person to look
 * again (docs/specs/EPIC-28-PLAN.md §6). Super Admin, Admin and Moderator, as the AI moderation queue.
 */
import { z } from 'zod';
import { APPEAL_OUTCOMES, ADMIN_QUEUE_BASE_SORTS, MODERATION_SURFACES, isSuperAdmin } from '@al-ummah/shared-types';
import { AdminRoute, AppContext } from '../../base';
import { postCommentText, type R2Like } from '../../lib/aiModeration';
import { apiError } from '../../lib/api-error';
import { Str } from '../../lib/chanfana-params';
import { callVideos } from '../../lib/content/videosClient';
import { logger } from '../../lib/logger';
import { setPostCommentHidden } from '../../lib/moderation/reportDecision';
import { decideAppeal, getAppeal, listAppeals } from '../../lib/moderation/appeals';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { queueQuery, toFilters } from '../../lib/queue/schema';

const ok = (description: string) => ({ '200': { description } });
const postComment = (c: AppContext) => (postId: string, id: string) => postCommentText(c.env.community_posts as unknown as R2Like | undefined, postId, id);

export class AppealsList extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Appeals against a text decision as a queue: Action needed / History (docs/admin/QUEUES.md)',
    description: 'tab=action: open appeals, oldest first. tab=history: decided ones with who and when, newest first. type = surface, outcome = upheld or overturned. Appeals about something under a takedown are in no row and no count except for super admins.',
    request: { query: queueQuery(ADMIN_QUEUE_BASE_SORTS, APPEAL_OUTCOMES).omit({ q: true }).extend({ type: z.enum(MODERATION_SURFACES).optional() }) },
    responses: ok('AdminQueuePage<AppealQueueItem>'),
  });

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<typeof this.schema>();
    const result = await listAppeals(c.env.REPORTS_DB, c.env.SEARCH_DB, { ...toFilters(query, this.getUserId(c)), withheld: !isSuperAdmin(this.getRoles(c)) }, postComment(c));
    return { success: true, result };
  }
}

export class AppealGet extends AdminRoute {
  schema = addAuthToSchema({ tags: ['AI Moderation'], summary: 'One appeal', request: { params: z.object({ id: Str() }) }, responses: ok('AppealQueueItem') });

  async handle(c: AppContext) {
    const { params } = await this.getValidatedData<typeof this.schema>();
    const result = await getAppeal(c.env.REPORTS_DB, c.env.SEARCH_DB, params.id, isSuperAdmin(this.getRoles(c)), postComment(c));
    return result ? { success: true, result } : apiError(c, 404, 'not_found');
  }
}

const STATUS = { not_found: 404, already_decided: 409, different_reviewer: 403, unsupported: 409 } as const;

export class AppealDecide extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Decide an appeal: upheld (stays hidden) or overturned (shown again)',
    description: '403 different_reviewer: nobody decides on their own appeal, or on one against their own hiding of the item. 409 already_decided. 409 conflict: its check is gone, so it cannot be shown again from here.',
    request: { params: z.object({ id: Str() }), body: { content: { 'application/json': { schema: z.object({ outcome: z.enum(APPEAL_OUTCOMES), note: z.string().max(500).optional() }) } } } },
    responses: ok('Decided'),
  });

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    const auth = this.getAuth(c);
    const superAdmin = isSuperAdmin(this.getRoles(c));
    const done = await decideAppeal(
      c.env.REPORTS_DB,
      c.env.videos as unknown as R2Like,
      { id: params.id, outcome: body.outcome, note: body.note, reviewer: { id: auth.userId, email: auth.email || null }, superAdmin },
      (id, action) => callVideos<{ found: boolean; changed: boolean }>(c.env as never, '/live-moderation', { method: 'POST', json: { entityType: 'live_chat', entityId: id, action }, actorId: auth.userId }),
      (postId, commentId, hidden) => setPostCommentHidden(c.env as never, { postId, commentId, hidden, actorId: auth.userId }),
    );
    if ('error' in done) return apiError(c, STATUS[done.error], done.error === 'unsupported' ? 'conflict' : done.error);
    logger.info('[Appeals] Decided', { id: params.id, outcome: body.outcome, restored: done.restored, reviewerId: auth.userId });
    return { success: true, result: await getAppeal(c.env.REPORTS_DB, c.env.SEARCH_DB, params.id, superAdmin, postComment(c)) };
  }
}
