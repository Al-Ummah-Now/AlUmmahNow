/**
 * /api/moderation/ai/* (Epic 28). Super Admin, Admin and Moderator can view and review;
 * only Super Admin and Admin change the config (kill switch, cap, policies).
 */
import { Num, Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { AdminRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { logger } from '../../lib/logger';
import { callVideos } from '../../lib/content/videosClient';
import { setPostCommentHidden } from '../../lib/moderation/reportDecision';
import { itemKey, lookupMany } from '../../lib/moderation/reportMeta';
import { apiError } from '../../lib/api-error';
import {
  getSignal,
  getSubjectContent,
  postCommentText,
  answerProblem,
  listSignals,
  markMissed,
  maySeeSignal,
  readConfig,
  readUsage,
  setCommentHidden,
  raisedTooHigh,
  validateConfigPatch,
  writeConfig,
  type D1Like,
  type R2Like,
} from '../../lib/aiModeration';
import { AI_DAILY_NEURON_CAP_RANGE, AI_MISSED_CATEGORIES, isSuperAdmin, AI_QUEUE_OUTCOMES, AI_CHECK_RESULTS, AI_QUEUE_SORTS, AI_QUEUE_TABS, MODERATION_EXTENSION_CATEGORIES, LLAMA_GUARD_CATEGORIES, MODERATION_SURFACES } from '@al-ummah/shared-types';
import { aiQueueItem, aiQueueSummary, listAiQueue } from '../../lib/queue/ai-queue';
import { queueQuery, toFilters } from '../../lib/queue/schema';
import { answerSignal, answerSignals, closeOutdated } from '../../lib/moderation/ai-answers';
import { PAGE_LIMIT_MAX } from '../../middleware/page-limit';
import { readFeedback } from '../../lib/moderation/ai-feedback';

const ok = (description: string) => ({ '200': { description } });
const db = (c: AppContext) => c.env.REPORTS_DB as unknown as D1Like;
const mayTouch = (c: AppContext, superAdmin: boolean, id: string) => maySeeSignal(db(c), id, superAdmin);
/** The reviewer as the History tab names them: id, and email when there is no profile name. */
const reviewerOf = (auth: { userId: string; email?: string }) => ({ id: auth.userId, email: auth.email || null });
/** Hides or restores a live chat message through api-videos */
const chatVisibility = (c: AppContext, actorId: string) => (id: string, action: 'removed' | 'restored') =>
  callVideos<{ found: boolean; changed: boolean }>(c.env as never, '/live-moderation', { method: 'POST', json: { entityType: 'live_chat', entityId: id, action }, actorId });
/** Hides or shows again a comment on a post through api-videos */
const postCommentVisibility = (c: AppContext, actorId: string) => (postId: string, commentId: string, hidden: boolean) => setPostCommentHidden(c.env as never, { postId, commentId, hidden, actorId });

export class AiSignalsList extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'List AI moderation signals',
    request: {
      query: z.object({
        review_status: z.enum(['pending', 'agreed', 'disagreed', 'n/a']).optional(),
        decision: z.enum(['none', 'would_flag', 'would_hide', 'flag', 'hide', 'skipped']).optional(),
        surface: z.enum(MODERATION_SURFACES).optional(),
        language: z.enum(['ar', 'en', 'other']).optional(),
        category: Str({ required: false }),
        limit: Num({ required: false }),
        offset: Num({ required: false }),
      }),
    },
    responses: ok('Signals, highest priority first'),
  });

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<typeof this.schema>();
    return { success: true, result: await listSignals(db(c), query, !isSuperAdmin(this.getRoles(c))) };
  }
}

const AI_CATEGORIES = [...Object.keys(LLAMA_GUARD_CATEGORIES), ...MODERATION_EXTENSION_CATEGORIES] as unknown as [string, ...string[]];

export class AiQueueList extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'AI moderation checks as a queue: Action needed / History / All (docs/admin/QUEUES.md)',
    description:
      'tab=action: flags awaiting review, oldest first. tab=history: reviewed flags (agree, disagree, hide, restore) with who and when, newest first. tab=all: every stored check, also what passed or was not checked, newest first. q searches the flagged item\'s title or text, its author and channel names (search index) and the category; type = surface, category = signal category, outcome = what the reviewer did, actor = who (id or me), result = what the check said. Rows carry names, a link target, where the item is and how it stands now. counts holds every tab under the same filters.',
    request: {
      query: queueQuery(AI_QUEUE_SORTS, AI_QUEUE_OUTCOMES).extend({
        type: z.enum(MODERATION_SURFACES).optional(),
        category: z.enum(AI_CATEGORIES).optional(),
        tab: z.enum(AI_QUEUE_TABS).default('action'),
        result: z.enum(AI_CHECK_RESULTS).optional(),
        language: z.enum(['ar', 'en', 'other']).optional(),
      }),
    },
    responses: ok('AiQueuePage'),
  });

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<typeof this.schema>();
    const result = await listAiQueue(
      c.env.REPORTS_DB,
      c.env.SEARCH_DB,
      { ...toFilters(query, this.getUserId(c)), result: query.result, language: query.language, withheld: !isSuperAdmin(this.getRoles(c)) },
      (postId, id) => postCommentText(c.env.community_posts as unknown as R2Like | undefined, postId, id),
    );
    logger.debug('[AiModeration] Queue listed', { tab: query.tab, total: result.total, searched: !!query.q });
    return { success: true, result };
  }
}

export class AiQueueSummaryGet extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'How much was checked in the last days, and when a check last ran',
    responses: ok('AiQueueSummary'),
  });

  async handle(c: AppContext) {
    return { success: true, result: await aiQueueSummary(c.env.REPORTS_DB, !isSuperAdmin(this.getRoles(c))) };
  }
}

export class AiSignalGet extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Get a signal with its row in the queue (names, place, how it stands), its audit trail and the live subject text',
    request: { params: z.object({ id: Str() }) },
    responses: ok('Signal'),
  });

  async handle(c: AppContext) {
    const { params } = await this.getValidatedData<typeof this.schema>();
    const found = (await mayTouch(c, isSuperAdmin(this.getRoles(c)), params.id)) ? await getSignal(db(c), params.id) : null;
    if (!found) return c.json({ success: false, error: 'not_found' }, 404);
    const item = await aiQueueItem(c.env.REPORTS_DB, c.env.SEARCH_DB, params.id);
    let content = null;
    try {
      content = await getSubjectContent(
        { videos: c.env.videos as unknown as R2Like, community_posts: c.env.community_posts as unknown as R2Like | undefined },
        found.signal,
        async (id) => {
          const item = (await lookupMany(c.env as never, [{ type: 'live_chat', id }], []))?.items.get(itemKey('live_chat', id));
          return item?.found ? item : null;
        }
      );
    } catch (error) {
      logger.warn('[AiModeration] Subject content unavailable', { id: params.id, error });
    }
    return { success: true, result: { ...found, item, content } };
  }
}

export class AiSignalReview extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Say whether the AI is right (docs/specs/AI-MODERATION.md §6)',
    description:
      'The answer takes the item off Needs you, counts towards how often the AI is right and the suggested limits, and with verdict=disagree the same text of the same item is not flagged again for that category (never for child safety). A check that passed takes no answer (409): say what it missed instead. verdict=null takes the answer back: the item waits again, and stays as it is (`stays`). restore=true with disagree also shows the item again; when that fails, nothing is recorded.',
    request: {
      params: z.object({ id: Str() }),
      body: { content: { 'application/json': { schema: z.object({ verdict: z.enum(['agree', 'disagree']).nullable(), restore: z.boolean().optional(), note: z.string().max(500).optional() }) } } },
    },
    responses: ok('Reviewed'),
  });

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    if (!(await mayTouch(c, isSuperAdmin(this.getRoles(c)), params.id))) return apiError(c, 404, 'not_found');
    const problem = await answerProblem(db(c), params.id, body.verdict ?? 'agree');
    if (problem) return problem === 'not_found' ? apiError(c, 404, 'not_found') : apiError(c, 409, 'conflict');
    if (body.restore && body.verdict === 'disagree') {
      // First: an answer that is recorded while the item stays hidden would take it off the list unseen
      const shown = await setCommentHidden(db(c), c.env.videos as unknown as R2Like, params.id, false, reviewerOf(this.getAuth(c)), body.note, undefined, chatVisibility(c, this.getUserId(c)), postCommentVisibility(c, this.getUserId(c)));
      if ('error' in shown) return shown.error === 'unsupported' ? apiError(c, 409, 'conflict') : apiError(c, 404, 'not_found');
    }
    const answered = await answerSignal(c.env.REPORTS_DB, params.id, body.verdict, { ...reviewerOf(this.getAuth(c)), roles: this.getRoles(c) }, { note: body.note });
    if (!answered) return c.json({ success: false, error: 'not_found' }, 404);
    const { category: _category, ...result } = answered;
    logger.info('[AiModeration] Signal reviewed', { id: params.id, verdict: body.verdict, restored: !!body.restore, reviewerId: this.getUserId(c) });
    return { success: true, result };
  }
}

export class AiAnswersPut extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'One answer for several flags (up to a page); it only records, and hides or shows nothing',
    description:
      'Fills only flags without an answer. Left out, with the reason: child_safety; changes_item (the item is hidden, and "wrong" would have to show it again); not_flagged; not_found. verdict=null takes back answers that were given this way.',
    request: { body: { content: { 'application/json': { schema: z.object({ signals: z.array(z.string().min(1).max(100)).min(1).max(PAGE_LIMIT_MAX), verdict: z.enum(['agree', 'disagree']).nullable() }) } } } },
    responses: ok('Which were answered and which were left out'),
  });

  async handle(c: AppContext) {
    const { body } = await this.getValidatedData<typeof this.schema>();
    const result = await answerSignals(c.env.REPORTS_DB, [...new Set<string>(body.signals as string[])], body.verdict, { ...reviewerOf(this.getAuth(c)), roles: this.getRoles(c) }, isSuperAdmin(this.getRoles(c)));
    logger.info('[AiModeration] Several flags answered', { verdict: body.verdict, answered: result.signals.length, skipped: result.skipped.length, reviewerId: this.getUserId(c) });
    return { success: true, result };
  }
}

export class AiCloseOutdated extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Close flags on texts that were edited and checked again since (Super Admin / Admin)',
    description: 'Up to 500 a run, oldest first; never one about a child. apply=false only counts. Closed flags stay under All. New ones are closed by the next check of the item.',
    request: { body: { content: { 'application/json': { schema: z.object({ apply: z.boolean() }) } } } },
    responses: ok('{ found, closed, more }'),
  });

  async handle(c: AppContext) {
    if (!this.isAdmin(c)) throw new HTTPException(403, { message: 'Admin role required' });
    const { body } = await this.getValidatedData<typeof this.schema>();
    const result = await closeOutdated(c.env.REPORTS_DB, body.apply, this.getUserId(c));
    logger.info('[AiModeration] Outdated flags', { ...result, apply: body.apply, actorId: this.getUserId(c) });
    return { success: true, result };
  }
}

export class AiSignalMissed extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Say what the AI missed in a text it let through, or take that back (category null)',
    request: {
      params: z.object({ id: Str() }),
      body: { content: { 'application/json': { schema: z.object({ category: z.enum(AI_MISSED_CATEGORIES).nullable(), note: z.string().max(500).optional() }) } } },
    },
    responses: ok('Recorded'),
  });

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    if (!(await mayTouch(c, isSuperAdmin(this.getRoles(c)), params.id))) return apiError(c, 404, 'not_found');
    const result = await markMissed(db(c), params.id, body.category, reviewerOf(this.getAuth(c)), body.note);
    if ('error' in result) return result.error === 'not_found' ? apiError(c, 404, 'not_found') : apiError(c, 409, 'conflict');
    logger.info('[AiModeration] Missed item marked', { id: params.id, category: body.category, reviewerId: this.getUserId(c) });
    return { success: true, result: { id: params.id, missedCategory: body.category } };
  }
}

export class AiFeedbackGet extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'How often the AI is right per category and language, and limits the answers suggest',
    description: 'From what people answered on flagged items, so it measures false alarms; what was missed is known only where a person marked it. Items under a takedown count for super admins only. A suggestion is never applied by itself.',
    responses: ok('AiFeedbackView'),
  });

  async handle(c: AppContext) {
    return { success: true, result: await readFeedback(db(c), !isSuperAdmin(this.getRoles(c))) };
  }
}

export class AiSignalVisibility extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Hide or restore the subject (comments and live chat messages; reversible)',
    request: {
      params: z.object({ id: Str() }),
      body: { content: { 'application/json': { schema: z.object({ hidden: z.boolean(), reason: z.string().max(500).optional() }) } } },
    },
    responses: ok('Visibility changed'),
  });

  async handle(c: AppContext) {
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    if (!(await mayTouch(c, isSuperAdmin(this.getRoles(c)), params.id))) return apiError(c, 404, 'not_found');
    const result = await setCommentHidden(db(c), c.env.videos as unknown as R2Like, params.id, body.hidden, reviewerOf(this.getAuth(c)), body.reason, undefined, chatVisibility(c, this.getUserId(c)), postCommentVisibility(c, this.getUserId(c)));
    if ('error' in result) {
      const status = result.error === 'not_found' || result.error === 'subject_missing' ? 404 : 400;
      return c.json({ success: false, error: result.error }, status);
    }
    logger.info('[AiModeration] Visibility changed', { id: params.id, hidden: body.hidden, changed: result.changed, reviewerId: this.getUserId(c) });
    return { success: true, result };
  }
}

export class AiConfigGet extends AdminRoute {
  schema = addAuthToSchema({ tags: ['AI Moderation'], summary: 'AI moderation config', responses: ok('Config') });

  async handle(c: AppContext) {
    const config = await readConfig(db(c));
    return { success: true, result: { ...config, canEdit: this.isAdmin(c) } };
  }
}

const policySchema = z.object({
  mode: z.enum(['shadow', 'enforce']).optional(),
  threshold: z.number().min(0).max(1).optional(),
  action: z.enum(['none', 'flag', 'hide']).optional(),
  enabled: z.boolean().optional(),
});

export class AiConfigUpdate extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Update AI moderation config (Super Admin / Admin)',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              enabled: z.boolean().optional(),
              dailyNeuronCap: z.number().int().min(AI_DAILY_NEURON_CAP_RANGE.min).max(AI_DAILY_NEURON_CAP_RANGE.max).optional(),
              liveChatShare: z.number().min(0).max(1).optional(),
              extensionsEnabled: z.boolean().optional(),
              policies: z.record(z.string(), policySchema).optional(),
            }),
          },
        },
      },
    },
    responses: ok('Updated'),
  });

  async handle(c: AppContext) {
    if (!this.isAdmin(c)) throw new HTTPException(403, { message: 'Admin role required' });
    const { body } = await this.getValidatedData<typeof this.schema>();
    const error = validateConfigPatch(body);
    if (error) return c.json({ success: false, error }, 400);
    const tooHigh = raisedTooHigh(body, (await readConfig(db(c))).policies);
    if (tooHigh) return apiError(c, 409, 'limit_too_high', { category: tooHigh });
    await writeConfig(db(c), body, this.getUserId(c));
    logger.info('[AiModeration] Config changed', { actorId: this.getUserId(c), keys: Object.keys(body) });
    return { success: true, result: await readConfig(db(c)) };
  }
}

export class AiUsageGet extends AdminRoute {
  schema = addAuthToSchema({
    tags: ['AI Moderation'],
    summary: 'Workers AI usage for moderation (per day × model) and today against the cap',
    request: { query: z.object({ days: Num({ required: false }) }) },
    responses: ok('Usage'),
  });

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<typeof this.schema>();
    const usage = await readUsage(db(c), query.days ?? 30);
    const config = await readConfig(db(c));
    return { success: true, result: { ...usage, dailyNeuronCap: config.dailyNeuronCap } };
  }
}
