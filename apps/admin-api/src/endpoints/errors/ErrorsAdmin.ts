/**
 * Errors page for admin-web (/errors). Every route needs errors:read and
 * changes need errors:manage (lib/roles.ts PERMISSIONS: admins and super
 * admins). Status changes, assignment and notes are recorded in the group's
 * activity log (audit + timeline).
 */
import { z } from 'zod';
import { CLIENT_SURFACES, ERROR_APPS, ERROR_KINDS, ERROR_QUEUE_OUTCOMES, ERROR_QUEUE_SORTS, ERROR_STATUSES, parseErrorRef } from '@al-ummah/shared-types';
import { listErrorQueue } from '../../lib/queue/errors-queue';
import { assigneeParam, queueQuery, toFilters } from '../../lib/queue/schema';
import { AdminRoute, AppContext } from '../../base';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { logger } from '../../lib/logger';
import { hasPermission, type Permission } from '../../lib/roles';
import {
  ERROR_SORTS,
  addErrorNote,
  dailyCounts,
  deleteTestGroupByRef,
  errorCounts,
  errorFacets,
  findByRef,
  getErrorGroup,
  hourlyCounts,
  listErrorGroups,
  listGroupActivity,
  groupOrigins,
  listGroupEvents,
  listGroupReleases,
  setErrorAssignee,
  setErrorStatus,
  getActionItem,
  CAUSE_KEY,
  backfillCauseKeys,
  listGroupCauses,
  listGroupItemsPage,
  listNeedsActionCauses,
  openCauseCount,
  recordActionAttempt,
  setCauseStatus,
  type ErrorActionRow,
} from '../../lib/errors-store';
import { queueCauseRetry } from '../../lib/errors-causes';
import { apiError } from '../../lib/api-error';
import { readErrorDiagnostic } from '../../lib/error-diagnostics';
import { parseRetry, retryPermissions, retrySitePermissions, runRetry, type RetryCaller } from '../../lib/errors-actions';
import { hasContentPermission, isSuperAdmin } from '@al-ummah/shared-types';

const TAGS = ['Errors'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const IdParams = z.object({ id: z.string().regex(/^eg_[0-9a-f]{16}$/) });
const NOTE_MAX = 4000;

abstract class ErrorsRoute extends AdminRoute {
  protected deny(c: AppContext, permission: Permission): Response | null {
    if (hasPermission(this.getRoles(c), permission)) return null;
    logger.warn('[Errors] Permission denied', { userId: this.getUserId(c), permission, path: c.req.path });
    return c.json({ success: false, error: `Permission required: ${permission}` }, 403);
  }

  /** Child safety and CSAM case items: seen and acted on by super admins only. */
  protected childSafety(c: AppContext): boolean {
    return isSuperAdmin(this.getRoles(c));
  }

  /** The group the reader may act on. */
  protected async mayTouch(c: AppContext, groupId: string): Promise<boolean> {
    return this.childSafety(c) || !!(await getErrorGroup(c.env.REPORTS_DB, groupId, false));
  }

  protected actor(c: AppContext) {
    const auth = this.getAuth(c);
    return { id: auth.userId, email: auth.email || null };
  }

  /** The admin running a retry, for handlers that act on other items (errors-retry-cause). */
  protected caller(c: AppContext): RetryCaller {
    return { actor: this.actor(c), roles: this.getRoles(c), childSafety: this.childSafety(c) };
  }
}

export class ErrorGroupList extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'List error groups',
    description:
      'Filters: app, environment, release, status, seen in a UTC day range, search (message, culprit, route, reference ERR-XXXX-XXXX, request id), assignee. Sort by last seen, count, users or first seen. Each group carries 14 daily counts for a sparkline. Needs errors:read.',
    request: {
      query: z.object({
        app: z.enum(ERROR_APPS).optional(),
        environment: z.string().regex(/^[a-z0-9-]{1,30}$/).optional(),
        release: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/).optional(),
        status: z.enum(ERROR_STATUSES).optional(),
        from: z.string().regex(DAY).optional(),
        to: z.string().regex(DAY).optional(),
        q: z.string().trim().max(200).optional(),
        assignee: z.enum(['me', 'unassigned']).optional(),
        sort: z.enum(ERROR_SORTS).default('last_seen'),
        includeTest: z.enum(['0', '1']).optional(),
        needsAction: z.enum(['0', '1']).optional(),
        origin: z.enum(CLIENT_SURFACES).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(25),
        offset: z.coerce.number().int().min(0).default(0),
      }),
    },
    responses: { '200': { description: 'Groups and the total matching the filters' }, '403': { description: 'errors:read required' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    const { query } = await this.getValidatedData<typeof this.schema>();
    // A pasted reference finds its group even when typed loosely ("err 3k9f 2b7q")
    const ref = query.q ? parseErrorRef(query.q) : null;
    const result = await listErrorGroups(c.env.REPORTS_DB, {
      ...query,
      q: ref ?? (query.q || undefined),
      includeTest: query.includeTest === '1' || !!ref,
      needsAction: query.needsAction === '1',
      viewerId: this.getUserId(c),
      childSafety: this.childSafety(c),
    });
    return { success: true, result: { ...result, limit: query.limit, offset: query.offset } };
  }
}

export class ErrorQueue extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Errors as a queue: Action needed / History (docs/admin/QUEUES.md)',
    description:
      'tab=action: new and acknowledged groups and any group with an open needs-action item, oldest first. tab=history: resolved and ignored groups with who and when, newest first. q searches message, culprit, route, error name, app, reference ERR-XXXX-XXXX and request id; type = error kind, app, environment, outcome = resolved|ignored, actor = who (id or me), assignee = me|unassigned|id. Assignees and actors are names. counts holds both tabs under the same filters. Needs errors:read.',
    request: {
      query: queueQuery(ERROR_QUEUE_SORTS, ERROR_QUEUE_OUTCOMES).extend({
        type: z.enum(ERROR_KINDS).optional(),
        app: z.enum(ERROR_APPS).optional(),
        environment: z.string().regex(/^[a-z0-9-]{1,30}$/).optional(),
        assignee: assigneeParam,
        includeTest: z.enum(['0', '1']).optional(),
      }),
    },
    responses: { '200': { description: 'AdminQueuePage<ErrorQueueItem>' }, '403': { description: 'errors:read required' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    const { query } = await this.getValidatedData<typeof this.schema>();
    // A pasted reference finds its group even when typed loosely, test groups included
    const ref = query.q ? parseErrorRef(query.q) : null;
    const result = await listErrorQueue(c.env.REPORTS_DB, c.env.SEARCH_DB, {
      ...toFilters({ ...query, q: ref ?? query.q }, this.getUserId(c)),
      app: query.app,
      environment: query.environment,
      childSafety: this.childSafety(c),
      includeTest: query.includeTest === '1' || !!ref,
    });
    logger.debug('[Errors] Queue listed', { tab: query.tab, total: result.total, searched: !!query.q });
    return { success: true, result };
  }
}

export class ErrorCounts extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Error group counts by status, and the badge numbers',
    description:
      'Groups per status; newRecent: new groups with an event in the last 7 days (the All errors badge), newRecentWithoutItems: those without open needs-action items, quiet: new groups silent for 7 days; openCauses: causes with open needs-action items (the Needs action badge), openActions: the open items under them. The nav badge is openCauses + newRecentWithoutItems. Needs errors:read.',
    responses: { '200': { description: 'Counts per status' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    const [counts, open] = await Promise.all([errorCounts(c.env.REPORTS_DB, this.childSafety(c)), openCauseCount(c.env.REPORTS_DB, this.childSafety(c))]);
    // Badges count causes, not items (#2198): openCauses on Needs action, newRecent on All errors
    return { success: true, result: { ...counts, openActions: open.items, openCauses: open.causes } };
  }
}

export class ErrorFacets extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Filter values (apps, environments, releases)',
    responses: { '200': { description: 'Distinct values' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    return { success: true, result: await errorFacets(c.env.REPORTS_DB) };
  }
}

export class ErrorRefLookup extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Find the group of a reference a user quoted',
    request: { params: z.object({ ref: z.string().min(8).max(20) }) },
    responses: { '200': { description: 'Group id and event id' }, '404': { description: 'Unknown reference' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    const { params } = await this.getValidatedData<typeof this.schema>();
    const ref = parseErrorRef(params.ref);
    const hit = ref ? await findByRef(c.env.REPORTS_DB, ref, this.childSafety(c)) : null;
    if (!hit) return c.json({ success: false, error: 'Reference not found' }, 404);
    return { success: true, result: { ref, groupId: hit.group_id, eventId: hit.event_id } };
  }
}

export class ErrorDiagnosticGet extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Read or download a scrubbed R2 diagnostic log bundle by ERR-XXXX-XXXX reference',
    request: {
      params: z.object({ ref: z.string().min(8).max(20) }),
      query: z.object({
        format: z.enum(['json', 'text']).optional(),
        download: z.enum(['0', '1']).optional(),
      }),
    },
    responses: { '200': { description: 'Diagnostic log content' }, '404': { description: 'Not found' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    if (!c.env.DIAGNOSTICS) return apiError(c, 503, 'service_unavailable', { error: 'Diagnostic storage not configured' });
    const { params, query } = await this.getValidatedData<typeof this.schema>();
    const ref = parseErrorRef(params.ref);
    if (!ref) return apiError(c, 404, 'not_found', { error: 'Diagnostic log not found' });
    // Respect child-safety access control both via persisted flag (fail-closed) and live error_refs lookup
    const anyHit = await findByRef(c.env.REPORTS_DB, ref, true);
    if (anyHit && !this.childSafety(c) && !(await getErrorGroup(c.env.REPORTS_DB, anyHit.group_id, false))) {
      return apiError(c, 404, 'not_found', { error: 'Diagnostic log not found' });
    }
    const bundle = await readErrorDiagnostic(c.env.REPORTS_DB, c.env.DIAGNOSTICS, ref);
    if (!bundle) {
      return apiError(c, 404, 'not_found', { error: 'Diagnostic log not found' });
    }
    // Fail closed: any persisted child_safety bundle, or any non-tools bundle whose error_refs row
    // is missing (e.g. group deleted while upload was in flight), is super-admin only.
    if (!this.childSafety(c) && (bundle.meta.child_safety === 1 || (!anyHit && bundle.meta.app !== 'tools'))) {
      return apiError(c, 404, 'not_found', { error: 'Diagnostic log not found' });
    }
    if (query.download === '1' || query.format === 'text') {
      const headers: Record<string, string> = {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (query.download === '1') headers['Content-Disposition'] = `attachment; filename="diagnostic-${ref}.log"`;
      return new Response(bundle.content, { status: 200, headers });
    }
    return {
      success: true,
      result: {
        ref: bundle.meta.ref,
        app: bundle.meta.app,
        environment: bundle.meta.environment,
        release: bundle.meta.release,
        sizeBytes: bundle.meta.size_bytes,
        storedBytes: bundle.meta.stored_bytes,
        entryCount: bundle.meta.entry_count,
        createdAt: bundle.meta.created_at,
        content: bundle.content,
      },
    };
  }
}

export class ErrorGroupGet extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Get an error group',
    description: 'The group, its latest samples (symbolicated stack when the source maps were available), releases, 48 hourly and 30 daily counts and the activity timeline. Needs errors:read.',
    request: {
      params: IdParams,
      query: z.object({
        /** Only this cause's items (ec_…; "none": items without a cause yet) */
        cause: z.union([z.string().regex(CAUSE_KEY), z.literal('none')]).optional(),
        itemsOffset: z.coerce.number().int().min(0).max(100_000).default(0),
        itemsLimit: z.coerce.number().int().min(1).max(100).default(GROUP_ITEMS_PAGE),
      }),
    },
    responses: { '200': { description: 'Group detail' }, '404': { description: 'Not found' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    const { params, query } = await this.getValidatedData<typeof this.schema>();
    const db = c.env.REPORTS_DB;
    const group = await getErrorGroup(db, params.id, this.childSafety(c));
    if (!group) return c.json({ success: false, error: 'Error group not found' }, 404);
    // Rows from before the causes migration get theirs now, so the page shows them under their cause
    await backfillCauseKeys(db, 500, params.id);
    const cause = query.cause === undefined ? undefined : query.cause === 'none' ? null : query.cause;
    const [page, causes, events, releases, activity, hourly, daily, origins] = await Promise.all([
      listGroupItemsPage(db, params.id, { cause, limit: query.itemsLimit, offset: query.itemsOffset }),
      listGroupCauses(db, params.id),
      listGroupEvents(db, params.id, 20),
      listGroupReleases(db, params.id),
      listGroupActivity(db, params.id),
      hourlyCounts(db, params.id, 48),
      dailyCounts(db, [params.id], 30),
      groupOrigins(db, params.id),
    ]);
    // The retry spec stays server side: the page only needs to know a Retry exists
    const items = page.items.map(withoutSpec);
    return {
      success: true,
      result: {
        group,
        actions: items,
        actionsTotal: page.total,
        itemsOffset: query.itemsOffset,
        itemsLimit: query.itemsLimit,
        cause: query.cause ?? null,
        causes,
        events,
        releases,
        activity,
        hourly,
        daily: daily.get(params.id) ?? [],
        origins,
      },
    };
  }
}

export class ErrorGroupUpdate extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Change an error group status or assignee',
    description:
      'status: acknowledged, resolved (reopens automatically if it recurs in a newer release), ignored or new. assignee: "me" assigns it to the caller, null unassigns. Recorded in the activity log. Needs errors:manage.',
    request: {
      params: IdParams,
      body: {
        content: {
          'application/json': {
            schema: z
              .object({ status: z.enum(ERROR_STATUSES).optional(), assignee: z.enum(['me']).nullable().optional() })
              .refine((b) => b.status !== undefined || b.assignee !== undefined, 'Nothing to change'),
          },
        },
      },
    },
    responses: { '200': { description: 'The updated group' }, '404': { description: 'Not found' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    const db = c.env.REPORTS_DB;
    const actor = this.actor(c);
    const now = new Date();
    if (!(await this.mayTouch(c, params.id))) return apiError(c, 404, 'not_found', { error: 'Error group not found' });
    if (body.status !== undefined && !(await setErrorStatus(db, params.id, body.status, actor, now))) {
      return c.json({ success: false, error: 'Error group not found' }, 404);
    }
    if (body.assignee !== undefined && !(await setErrorAssignee(db, params.id, body.assignee === 'me' ? actor : null, actor, now))) {
      return c.json({ success: false, error: 'Error group not found' }, 404);
    }
    logger.info('[Errors] Group updated', { id: params.id, status: body.status, assignee: body.assignee, by: actor.id });
    return { success: true, result: { group: await getErrorGroup(db, params.id) } };
  }
}

const NoteBody = z.object({ body: z.string().trim().min(1).max(NOTE_MAX) });

export class ErrorGroupAddNote extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Add a note to an error group',
    request: { params: IdParams, body: { content: { 'application/json': { schema: NoteBody } } } },
    responses: { '200': { description: 'The note' }, '404': { description: 'Not found' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    if (!(await this.mayTouch(c, params.id))) return apiError(c, 404, 'not_found', { error: 'Error group not found' });
    const note = await addErrorNote(c.env.REPORTS_DB, params.id, body.body, this.actor(c), new Date());
    if (!note) return c.json({ success: false, error: 'Error group not found' }, 404);
    return { success: true, result: { note } };
  }
}

export class ErrorTestGroupDelete extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Delete a release E2E test error group by reference',
    description: 'Only groups whose every occurrence was a controlled test error (the release E2E cleans up after itself). Needs errors:manage.',
    request: { params: z.object({ ref: z.string().min(8).max(20) }) },
    responses: { '200': { description: 'Deleted count (0 when not a test group)' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { params } = await this.getValidatedData<typeof this.schema>();
    const ref = parseErrorRef(params.ref);
    const deleted = ref ? await deleteTestGroupByRef(c.env.REPORTS_DB, ref) : 0;
    logger.info('[Errors] Test group cleanup', { ref, deleted, by: this.getUserId(c) });
    return { success: true, result: { deleted } };
  }
}

const ActionParams = z.object({ id: z.string().regex(/^act_[0-9a-f]{20}$/) });

/** Items per page of a group (its cause's affected things). */
export const GROUP_ITEMS_PAGE = 25;

/** An item as the page gets it: whether a Retry exists, never the spec. */
function withoutSpec({ retry_json, ...a }: ErrorActionRow) {
  return { ...a, can_retry: !!parseRetry(retry_json) };
}

/** A cause in a request body: its group and its key (null: the group's items without a cause yet). */
const CauseBody = z.object({ groupId: z.string().regex(/^eg_[0-9a-f]{16}$/), cause: z.string().regex(CAUSE_KEY).nullable() });

export class ErrorCauseList extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Needs action, one row per cause (#2198)',
    description:
      'Causes with open needs-action items (group = reporter + title, plus the normalised failure reason), newest first: the count, first and last seen, the current Retry result and the newest 5 items. total = causes, items = open items under them. Filters: app, environment, items seen in a UTC day range, search. Needs errors:read.',
    request: {
      query: z.object({
        app: z.enum(ERROR_APPS).optional(),
        environment: z.string().regex(/^[a-z0-9-]{1,30}$/).optional(),
        from: z.string().regex(DAY).optional(),
        to: z.string().regex(DAY).optional(),
        q: z.string().trim().max(200).optional(),
        includeTest: z.enum(['0', '1']).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(25),
        offset: z.coerce.number().int().min(0).default(0),
      }),
    },
    responses: { '200': { description: 'Causes, their count and the open items' }, '403': { description: 'errors:read required' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:read');
    if (denied) return denied;
    const { query } = await this.getValidatedData<typeof this.schema>();
    const db = c.env.REPORTS_DB;
    await backfillCauseKeys(db, 500);
    const result = await listNeedsActionCauses(db, {
      app: query.app,
      environment: query.environment,
      from: query.from,
      to: query.to,
      q: query.q || undefined,
      includeTest: query.includeTest === '1',
      childSafety: this.childSafety(c),
      limit: query.limit,
      offset: query.offset,
    });
    const causes = result.causes.map((cause) => ({ ...cause, preview: cause.preview.map(withoutSpec) }));
    return { success: true, result: { causes, total: result.total, items: result.items, limit: query.limit, offset: query.offset } };
  }
}

export class ErrorCauseRetry extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Retry all items of a cause',
    description:
      "Queues one idempotent run (lib/errors-causes.ts) over the cause's open items that have a Retry the caller may use: each runs its registered retry, with the ingest queue's backoff; a run that gives up reopens its items and flags \"Retry all did not finish\" with its own Retry. Needs errors:manage.",
    request: { body: { content: { 'application/json': { schema: CauseBody } } } },
    responses: { '202': { description: 'How many items were queued' }, '404': { description: 'Not found' }, '409': { description: 'Nothing to retry' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { body } = await this.getValidatedData<typeof this.schema>();
    // Each item's Retry needs what its own Retry button needs (child safety groups: super admins only);
    // the run checks each item again against these roles before it retries it
    const actor = this.actor(c);
    const out = await queueCauseRetry(c.env, body.groupId, body.cause, this.caller(c));
    if (out.missing) return apiError(c, 404, 'not_found', { error: 'Error group not found' });
    logger.info('[Errors] Retry all queued', { groupId: body.groupId, cause: body.cause, queued: out.queued, skipped: out.skipped, by: actor.id });
    if (!out.queued) return apiError(c, 409, 'conflict', { error: out.skipped ? 'No item of this cause has a Retry you may use' : 'Nothing to retry', result: out });
    return c.json({ success: true, result: out }, 202);
  }
}

export class ErrorCauseUpdate extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Dismiss (or resolve) every open item of a cause',
    description: 'One timeline entry on the group. An item that fails again reopens itself. Needs errors:manage.',
    request: { body: { content: { 'application/json': { schema: CauseBody.extend({ status: z.enum(['resolved', 'dismissed']) }) } } } },
    responses: { '200': { description: 'How many items were closed' }, '404': { description: 'Not found' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { body } = await this.getValidatedData<typeof this.schema>();
    if (!(await this.mayTouch(c, body.groupId))) return apiError(c, 404, 'not_found', { error: 'Error group not found' });
    const actor = this.actor(c);
    const closed = await setCauseStatus(c.env.REPORTS_DB, body.groupId, body.cause, body.status, actor, new Date());
    logger.info('[Errors] Cause closed', { groupId: body.groupId, cause: body.cause, status: body.status, closed, by: actor.id });
    return { success: true, result: { closed } };
  }
}

export class ErrorActionRetry extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Retry a needs-action item',
    description:
      "Runs the item's registered retry (lib/errors-actions.ts). Resolved when it works, open with the reason when it does not; recorded in the activity log. Needs errors:manage.",
    request: { params: ActionParams },
    responses: { '200': { description: 'Outcome and the updated item' }, '404': { description: 'Not found' }, '409': { description: 'Already closed or no retry' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { params } = await this.getValidatedData<typeof this.schema>();
    const db = c.env.REPORTS_DB;
    const item = await getActionItem(db, params.id, this.childSafety(c));
    if (!item) return c.json({ success: false, error: 'Item not found' }, 404);
    const spec = parseRetry(item.retry_json);
    if (!spec) return c.json({ success: false, error: 'This item has no retry action' }, 409);
    for (const permission of retrySitePermissions(spec)) {
      if (hasPermission(this.getRoles(c), permission)) continue;
      logger.warn('[Errors] Retry permission denied', { userId: this.getUserId(c), permission, item: item.id });
      return apiError(c, 403, 'forbidden', { error: `Permission required: ${permission}` });
    }
    for (const permission of retryPermissions(spec)) {
      if (hasContentPermission(this.getRoles(c), permission)) continue;
      logger.warn('[Errors] Retry permission denied', { userId: this.getUserId(c), permission, item: item.id });
      return c.json({ success: false, error: `Permission required: ${permission}` }, 403);
    }
    const actor = this.actor(c);
    const now = new Date();
    const outcome = await runRetry(c.env, spec, `${now.getTime()}`, this.caller(c));
    await recordActionAttempt(db, item, { status: outcome.status, result: outcome.result }, actor, now);
    logger.info('[Errors] Item retried', { id: item.id, key: item.item_key, ok: outcome.ok, by: actor.id });
    const { retry_json, ...updated } = (await getActionItem(db, params.id))!;
    return { success: true, result: { outcome, action: { ...updated, can_retry: !!parseRetry(retry_json) } } };
  }
}

export class ErrorActionUpdate extends ErrorsRoute {
  schema = addAuthToSchema({
    tags: TAGS,
    summary: 'Resolve, dismiss or reopen a needs-action item',
    description: 'Recorded in the activity log. Needs errors:manage.',
    request: {
      params: ActionParams,
      body: { content: { 'application/json': { schema: z.object({ status: z.enum(['open', 'resolved', 'dismissed']) }) } } },
    },
    responses: { '200': { description: 'The updated item' }, '404': { description: 'Not found' } },
  });

  async handle(c: AppContext) {
    const denied = this.deny(c, 'errors:manage');
    if (denied) return denied;
    const { params, body } = await this.getValidatedData<typeof this.schema>();
    const db = c.env.REPORTS_DB;
    const item = await getActionItem(db, params.id, this.childSafety(c));
    if (!item) return c.json({ success: false, error: 'Item not found' }, 404);
    await recordActionAttempt(db, item, { status: body.status, result: `Marked ${body.status}` }, this.actor(c), new Date(), 'item');
    const { retry_json, ...updated } = (await getActionItem(db, params.id))!;
    return { success: true, result: { action: { ...updated, can_retry: !!parseRetry(retry_json) } } };
  }
}
