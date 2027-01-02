/**
 * A moderator's decision on one or more open reports about the same item: the
 * per-report action (POST /api/moderation/reports/:id/action) and the item
 * action of the reports queue (POST /api/moderation/queue/items/:type/:id/action).
 *
 *   warning / removed / deleted  flags on the content document (lib/contentModeration.ts); a live stream
 *                                or a chat message is changed by api-videos (POST /internal/admin/live-moderation);
 *                                a comment is held by api-videos (removed) or deleted through the admin delete
 *                                (deleted: audited, content:delete, restorable for 30 days); a post is deleted
 *                                through the admin delete
 *   banned                       bans the item's owner through the user ban path
 *                                (lib/content/userBan.ts: users:manage, audited) and
 *                                hides the item
 *   an ad                        removed stops its campaign, banned refuses its sponsor (lib/ads/reports.ts; ads:manage), and
 *                                either closes the other open reports about what it stops. Who wrote or approved the ad
 *                                can't dismiss its reports; a super admin can, and the history says so
 *   dismissed                    nothing
 *
 * The item's owner decides none of them (own-item.ts); a super admin may, and the audit log says so.
 *
 * Which outcomes a type has is shared-types report-queue.ts (REPORT_OUTCOMES_BY_TYPE); another one is refused.
 * The reports are claimed first (only open ones), so two moderators acting at
 * once cannot both win. If the content or the ban could not be changed, or the item is not there any
 * more, the claim is given back and nothing is recorded: a report never closes as acted on when
 * nothing happened.
 */
import { hasContentPermission, isSuperAdmin, REPORT_OUTCOME_PERMISSION, reportOutcomeOptions, type AdminLookupItem, type ModerationAction, type ReportableEntityType, type ReportDecisionEffect, type ReportOutcomeReason, type ReportOutcomePermission, type ReportRestoreResult } from '@al-ummah/shared-types';
import { AD_DECISION_NOTE_MAX, decideOnAd, isOwnAd, noteOwnDismissal, openReportsBeside, settleAdAlerts } from '../ads/reports';
import { hasPermission } from '../roles';
import { applyContentModeration } from '../contentModeration';
import type { CasBucket } from '../r2Cas';
import { banVideosUser } from '../content/userBan';
import { callVideos, VideosError, type VideosClientEnv } from '../content/videosClient';
import { writeAudit, type ContentKind } from '../content/audit';
import { recordCommentVisibility } from '../aiModeration';
import { casesAbout } from '../csam';
import { DELETED_USER_ID, NOBODY_ERASED, erasedKeysOf, itemKey, lookupMany } from './reportMeta';
import { erasedUserIds } from '../errors-store';
import { closeChildSafety } from './childSafety';
import { noteVideoReport } from './openReports';
import { OWN_ITEM, OWN_ITEM_MESSAGE, ownItem, type OwnItem } from './own-item';
import { hiddenFrom } from './takedown';
import Queue, { MessageType } from '../queue';
import { logger } from '../logger';
import type { AdminBindings } from '../../base/types';
import type { Report } from '../types';
import { discardAudit, markAuditFailed, settleAudit } from '../audit/settle';

/** The item whose history keeps what was done about a report. */
export const REPORT_AUDIT_KIND: Record<Report['entity_type'], ContentKind> = { video: 'video', channel: 'channel', playlist: 'playlist', post: 'post', comment: 'comment', livestream: 'live-stream', live_chat: 'live-stream', ad: 'ad-campaign' };

export type DecisionEnv = AdminBindings & VideosClientEnv;

export class DecisionError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string, message: string) {
    super(message);
  }
}

export interface DecisionInput {
  /** Open reports about one item (same entity_type and entity_id). */
  reports: Pick<Report, 'id' | 'entity_type' | 'entity_id' | 'status'>[];
  action: ModerationAction;
  notes?: string | null;
  actorId: string;
  roles: readonly unknown[] | undefined;
}

export interface DecisionOutcome {
  closed: string[];
  contentAction: ReportDecisionEffect;
}

/** Whether the roles hold a permission an outcome needs. */
export const mayReport = (roles: readonly unknown[] | undefined) => (permission: ReportOutcomePermission): boolean =>
  permission === 'ads:manage' ? hasPermission(roles as readonly string[] | undefined, permission) : hasContentPermission(roles, permission);

/** 403 when the outcome needs a content permission the roles lack (`banned` needs users:manage; an ad's outcomes ads:manage, checked with them). */
export function assertMayDecide(roles: readonly unknown[] | undefined, action: ModerationAction, type: string): void {
  if (type === 'ad') return;
  const permission = REPORT_OUTCOME_PERMISSION[action];
  if (permission && !hasContentPermission(roles, permission)) {
    throw new DecisionError(403, 'forbidden', `The ${permission} permission is required`);
  }
}

/**
 * Who made an item that is gone, as its reports keep it. Null when they do not all name the same person (an old copy,
 * a channel that changed hands) or the person's account was erased: nobody can tell who to act on.
 */
export async function knownOwner(env: Pick<DecisionEnv, 'REPORTS_DB'>, type: string, id: string): Promise<string | null> {
  const { results } = await env.REPORTS_DB.prepare('SELECT DISTINCT owner_id FROM reports WHERE entity_type = ? AND entity_id = ? AND owner_id IS NOT NULL LIMIT 2').bind(type, id).all<{ owner_id: string }>();
  const ownerId = results?.length === 1 ? results[0].owner_id : null;
  if (!ownerId || ownerId === DELETED_USER_ID) return null;
  return (await erasedUserIds(env.REPORTS_DB as never, [{ userId: ownerId }])).has(ownerId) ? null : ownerId;
}

/** The item as api-videos has it now. Null when it could not be read. */
export async function decidableItem(env: DecisionEnv, type: string, id: string): Promise<AdminLookupItem | null> {
  const lookup = await lookupMany(env, [{ type: type as ReportableEntityType, id }], []);
  return lookup?.items.get(itemKey(type, id)) ?? null;
}

/** The item and who owns it now; the owner kept with the reports when it is gone or can't be read. `needed`: 503 when nobody can say whose it is (hiding an item never waits for that). */
export async function itemAndOwner(env: DecisionEnv, type: string, id: string, needed: boolean): Promise<{ item: AdminLookupItem | null; ownerId: string | null }> {
  const item = await decidableItem(env, type, id);
  const ownerId = (item?.found ? item.ownerId : await knownOwner(env, type, id)) ?? null;
  if (needed && !item && !ownerId && type !== 'ad') throw new DecisionError(503, 'not_applied', 'The item could not be read; the report is open. Try again.');
  return { item, ownerId };
}

const REFUSAL: Record<ReportOutcomeReason, [status: 403 | 409, code: string, message: string]> = {
  not_for_type: [409, 'outcome_not_available', 'This kind of item has no such action'],
  not_for_post_comment: [409, 'outcome_not_available', 'Comments on posts can be hidden, not deleted'],
  item_gone: [409, 'item_gone', 'The item is not there any more; dismiss the report'],
  taken_down: [403, 'forbidden', 'The item is under a takedown; only super admins act on it'],
  own_ad: [403, 'own_ad', 'You wrote or approved this ad; someone else has to dismiss its reports'],
  own_item: [403, OWN_ITEM, OWN_ITEM_MESSAGE],
  permission: [403, 'forbidden', 'You do not have the permission this action needs'],
};
const refusal = (reason: keyof typeof REFUSAL) => new DecisionError(...REFUSAL[reason]);

const statusFor = (action: ModerationAction) => (action === 'dismissed' ? 'dismissed' : 'resolved');

export async function decide(env: DecisionEnv, input: DecisionInput): Promise<DecisionOutcome> {
  const { reports, action, actorId } = input;
  const notes = input.notes?.trim() ? input.notes.trim() : null;
  if (reports.length === 0) throw new DecisionError(409, 'already_closed', 'No open reports');
  const { entity_type: entityType, entity_id: entityId } = reports[0];
  assertMayDecide(input.roles, action, entityType);
  const isAd = entityType === 'ad';
  if (isAd && notes && notes.length > AD_DECISION_NOTE_MAX) throw new DecisionError(400, 'note_too_long', `A note of at most ${AD_DECISION_NOTE_MAX} characters`);
  const own = isAd && action === 'dismissed' && (await ownAd(env, entityId, actorId));
  const db = env.REPORTS_DB;
  const { item, ownerId } = await itemAndOwner(env, entityType, entityId, action === 'dismissed' && !isSuperAdmin(input.roles));
  const mine = ownItem({ id: actorId, roles: input.roles }, ownerId);
  const option = reportOutcomeOptions({ type: entityType as ReportableEntityType, item, ownerKnown: !!ownerId && ownerId !== DELETED_USER_ID, takenDown: (await hiddenFrom(db as never, input.roles, [{ type: entityType as ReportableEntityType, id: entityId }])).size > 0, ownAd: own && !isSuperAdmin(input.roles), ownItem: mine.refused, may: mayReport(input.roles) }).find((o) => o.action === action);
  if (!option) throw refusal('not_for_type');
  if (option.reason) throw refusal(option.reason);
  if (!item && action !== 'dismissed' && (entityType === 'comment' || entityType === 'post')) {
    throw new DecisionError(503, 'not_applied', 'The item could not be read; the report is open. Try again.');
  }
  const now = new Date().toISOString();
  const status = statusFor(action);

  const undoNote = own ? await noteOwnDismissal(env, { creativeId: entityId, actorId, notes, reportIds: reports.map((r) => r.id) }) : null;
  const audit = mine.details.ownItem
    ? await writeAudit(db as never, { kind: REPORT_AUDIT_KIND[entityType], id: entityId, action: 'report-decision', actorId, details: { action, reportIds: reports.map((r) => r.id), ...(notes ? { reason: notes } : {}), ...mine.details } }, now)
    : [];
  // Claim: only reports still open move; the copies are refreshed for the moderator's name
  const claim = async (report: DecisionInput['reports'][number]): Promise<boolean> => {
    const update = await db
      .prepare(
        `UPDATE reports SET status = ?, moderator_id = ?, action = ?, moderator_notes = ?, updated_at = ?, resolved_at = ?, meta_synced_at = NULL
         WHERE id = ? AND status IN ('pending', 'reviewing')`,
      )
      .bind(status, actorId, action, notes, now, now, report.id)
      .run();
    return ((update.meta as { changes?: number } | undefined)?.changes ?? 0) > 0;
  };
  const taken: DecisionInput['reports'] = [];
  try {
    for (const report of reports) if (await claim(report)) taken.push(report);
  } catch (error) {
    await markAuditFailed(db as never, audit);
    throw error;
  }
  if (taken.length === 0) {
    await undoNote?.();
    await discardAudit(db as never, audit);
    logger.warn('[Moderation] Decision lost a race: reports closed concurrently', { entityType, entityId, actorId });
    throw new DecisionError(409, 'already_closed', 'Report is already closed');
  }

  // What stops an ad answers every open report about it
  if (isAd && action !== 'dismissed') {
    const beside = await openReportsBeside(env, entityId, action, reports.map((r) => r.id)).catch((error) => {
      logger.warn('[Moderation] The other reports about an ad could not be read; they stay open', { entityId, error: error instanceof Error ? error.message : String(error) });
      return [];
    });
    for (const report of beside) if (await claim(report)) taken.push(report);
  }
  const claimed = taken.map((r) => r.id);

  let takenDownAt: string | undefined;
  let effect: ReportDecisionEffect = { performed: false, action, notes: 'No action taken' };
  if (action !== 'dismissed') {
    try {
      ({ effect, takenDownAt } = await perform(env, { entityType, entityId, action, notes, actorId, reportIds: claimed, item, ownerId, roles: input.roles }));
    } catch (error) {
      logger.error('[Moderation] Decision could not be applied; reopening the reports', {
        entityType,
        entityId,
        action,
        error: error instanceof Error ? error.message : String(error),
      });
      await giveBack(env, taken, claimed, actorId, now);
      await settleAudit(db as never, audit, error);
      // The 5-minute run may have seen them closed meanwhile
      await noteVideoReport(env, entityType, entityId);
      if (error instanceof DecisionError) throw error;
      throw new DecisionError(503, 'not_applied', 'The content could not be updated; the report is open again. Try again.');
    }
  }

  if (effect.bannedUserId) {
    for (const id of claimed) {
      // Erased while the ban was being made: the report keeps no id of theirs
      await db
        .prepare(`UPDATE reports SET banned_user_id = CASE WHEN ${NOBODY_ERASED} THEN ? ELSE ? END WHERE id = ?`)
        .bind(await erasedKeysOf([effect.bannedUserId]), effect.bannedUserId, DELETED_USER_ID, id)
        .run();
    }
  }

  const queue = new Queue(env.queue);
  for (const report of taken) {
    await queue.send(MessageType.ReportResolve, {
      reportId: report.id,
      entityType,
      entityId: report.entity_id,
      moderatorId: actorId,
      action,
      // The processor mirrors these into D1; without them it used to
      // force status to 'resolved' and wipe the notes of dismissed reports.
      status,
      moderatorNotes: notes ?? undefined,
      // The processor tells the channels credited on the video (AUN-958)
      ...(takenDownAt ? { takenDownAt } : {}),
      timestamp: now,
    });
  }

  await closeChildSafety(env, entityType, entityId);
  await noteVideoReport(env, entityType, entityId);
  if (isAd) await settleAdAlerts(env, taken.map((r) => r.entity_id));

  logger.info('[Moderation] Decision taken', { entityType, entityId, action, reports: claimed.length, actorId, banned: effect.bannedUserId ?? null });
  return { closed: claimed, contentAction: effect };
}

/** Whether the decider wrote or approved the reported ad. Nobody can say: it is not dismissed now. */
async function ownAd(env: DecisionEnv, creativeId: string, actorId: string): Promise<boolean> {
  try {
    return await isOwnAd(env.SEARCH_DB as never, creativeId, actorId);
  } catch (error) {
    logger.warn('[Moderation] Could not tell who wrote a reported ad', { creativeId, error: error instanceof Error ? error.message : String(error) });
    throw new DecisionError(503, 'not_applied', 'The ad could not be read; the report is open. Try again.');
  }
}

async function giveBack(env: DecisionEnv, reports: DecisionInput['reports'], claimed: string[], actorId: string, at: string) {
  for (const report of reports.filter((r) => claimed.includes(r.id))) {
    await env.REPORTS_DB.prepare(
      `UPDATE reports SET status = ?, moderator_id = NULL, action = NULL, moderator_notes = NULL, updated_at = ?, resolved_at = NULL
       WHERE id = ? AND moderator_id = ? AND updated_at = ?`,
    )
      .bind(report.status, new Date().toISOString(), report.id, actorId, at)
      .run()
      .catch((error) => logger.error('[Moderation] Could not reopen a report', { reportId: report.id, error: String(error) }));
  }
}

const BUCKET: Record<string, keyof AdminBindings> = { video: 'videos', channel: 'channels', playlist: 'playlists' };
/** Changed by api-videos, which owns their records and indexes (lib/admin/liveModeration.ts there). */
const LIVE = new Set(['livestream', 'live_chat']);

/**
 * Derives a deterministic actionId from the video id and sorted claimed report ids so retrying a
 * failed decision on the same reopened reports reuses the exact same `event_id` (E14-D8 §5.3),
 * while a later takedown from new reports gets a distinct `event_id` and higher `seq`.
 */
async function deterministicRevocationActionId(entityId: string, reportIds: readonly string[]): Promise<string> {
  const key = `video:${entityId}:${[...reportIds].sort().join(',')}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  return `report-${hex}`;
}

/** Applies the outcome. Throws when the change failed (the caller reopens the reports). */
async function perform(
  env: DecisionEnv,
  p: {
    entityType: string;
    entityId: string;
    action: Exclude<ModerationAction, 'dismissed'>;
    notes: string | null;
    actorId: string;
    reportIds: string[];
    item: AdminLookupItem | null;
    ownerId: string | null;
    roles: readonly unknown[] | undefined;
  },
): Promise<{ effect: ReportDecisionEffect; takenDownAt?: string }> {
  if (p.entityType === 'ad') {
    const result = await decideOnAd(env, { creativeId: p.entityId, action: p.action, notes: p.notes, actorId: p.actorId, reportIds: p.reportIds });
    if (!result.found) throw refusal('item_gone');
    return { effect: { performed: result.changed, action: p.action, notes: result.changed ? result.note : 'Nothing to change' } };
  }
  const notes: string[] = [];
  let bannedUserId: string | null | undefined;

  if (p.action === 'banned') {
    if (!p.item) throw new Error('The item\'s owner could not be looked up');
    const { ownerId } = p;
    // An owner whose account was erased is nobody to ban
    if (ownerId && ownerId !== DELETED_USER_ID) {
      await banVideosUser(env, {
        userId: ownerId,
        actorId: p.actorId,
        reason: p.notes,
        details: { source: 'report', entityType: p.entityType, entityId: p.entityId, reportIds: p.reportIds },
      });
      bannedUserId = ownerId;
      notes.push(`Owner ${ownerId} banned`);
    } else {
      bannedUserId = null;
      notes.push(`${p.entityType} ${p.entityId}: owner not found, nobody banned`);
    }
  }

  let found = false;
  let changed = false;
  let takenDownAt: string | undefined;
  try {
    const result = await changeItem(env, p);
    found = result.found;
    changed = result.changed;
    takenDownAt = result.takenDownAt;
    notes.push(!found ? `${p.entityType} not found: ${p.entityId}` : changed ? result.note ?? describe(p.action, p.notes) : 'Nothing to change');
  } catch (error) {
    // Once the owner is banned the decision stands (the ban already hides their videos and channels)
    if (!bannedUserId) throw error;
    logger.warn('[Moderation] Owner banned but the item could not be hidden', { entityType: p.entityType, entityId: p.entityId, error: error instanceof Error ? error.message : String(error) });
    notes.push('The item could not be hidden; the ban hides the owner\'s videos and channels');
    found = true;
  }
  // Neither the item nor its owner: nothing happened, so the report stays open
  if (!found && !bannedUserId) throw refusal('item_gone');

  return {
    effect: {
      performed: changed || !!bannedUserId,
      action: p.action,
      notes: notes.join('; '),
      ...(bannedUserId !== undefined ? { bannedUserId } : {}),
    },
    ...(takenDownAt ? { takenDownAt } : {}),
  };
}

interface CommentRef { on: 'video' | 'post'; parentId: string; commentId: string }

/**
 * Hides a comment, or shows one that moderation hid again: api-videos holds it, or lifts that hold. Kept in the audit
 * log (written first, dropped when nothing changed) and, for the AI moderation list, in moderation_actions.
 */
async function setHeld(env: DecisionEnv, p: CommentRef & { hidden: boolean; actorId: string; notes: string | null; reportIds?: string[]; own?: OwnItem['details'] }): Promise<{ found: boolean; changed: boolean; waiting?: boolean }> {
  const { on, parentId, commentId, hidden, actorId, notes } = p;
  const audit = await writeAudit(env.REPORTS_DB as never, { kind: 'comment', id: commentId, action: hidden ? 'hide' : 'restore', actorId, details: { on, parentId, ...reportDetails(p), ...p.own } });
  let result: { found: boolean; changed: boolean; waiting?: boolean };
  try {
    result = await callVideos(env, '/comment-moderation', { method: 'POST', json: { on, parentId, commentId, ...(hidden ? {} : { hidden }) }, actorId });
  } catch (error) {
    await settleAudit(env.REPORTS_DB as never, audit, error);
    throw error;
  }
  if (!result.changed) await discardAudit(env.REPORTS_DB as never, audit);
  else {
    // The comment is changed and audited: a list that does not show it yet is no reason to say it failed
    await recordCommentVisibility(env.REPORTS_DB as never, { on, commentId, hidden, actorId, reason: notes }).catch((e) =>
      logger.error('[Moderation] Could not record how a comment stands for AI moderation', { commentId, hidden, error: String(e) }),
    );
  }
  return result;
}

/** Hides or shows again a comment on a post for the AI moderation page, which keeps its own record of it. */
export const setPostCommentHidden = (env: DecisionEnv, p: { postId: string; commentId: string; hidden: boolean; actorId: string }) =>
  callVideos<{ found: boolean; changed: boolean }>(env, '/comment-moderation', { method: 'POST', json: { on: 'post', parentId: p.postId, commentId: p.commentId, hidden: p.hidden }, actorId: p.actorId });

/**
 * Shows a comment again that moderation hid (POST /api/moderation/queue/items/comment/:id/restore), for whoever may hide
 * it. Its reports stay closed as they were decided. `waiting`: its channel still has to approve it. One that is under a
 * takedown, or on something that is, is not shown from here, whoever asks.
 */
export async function restoreItem(env: DecisionEnv, p: { type: ReportableEntityType; id: string; notes: string | null; actorId: string; roles: readonly unknown[] | undefined }): Promise<ReportRestoreResult> {
  if (p.type !== 'comment') throw refusal('not_for_type');
  const item = await decidableItem(env, p.type, p.id);
  if (!item) throw notApplied('The comment could not be read. Try again.');
  if (!item.found || !item.parentId || !item.parentType) throw gone();
  const mine = ownItem({ id: p.actorId, roles: p.roles }, item.ownerId);
  if (mine.refused) throw refusal('own_item');
  const cases = await casesAbout(env.REPORTS_DB as never, [{ type: 'comment', id: p.id }, { type: item.parentType, id: item.parentId }]);
  if (cases.size > 0) throw refusal('taken_down');
  const notes = p.notes?.trim() || null;
  let result: Awaited<ReturnType<typeof setHeld>>;
  try {
    result = await setHeld(env, { on: item.parentType, parentId: item.parentId, commentId: p.id, hidden: false, actorId: p.actorId, notes, own: mine.details });
  } catch (error) {
    logger.error('[Moderation] A comment could not be shown again', { commentId: p.id, error: error instanceof Error ? error.message : String(error) });
    throw notApplied('The comment could not be shown again. Try again.');
  }
  if (!result.found) throw gone();
  logger.info('[Moderation] Comment shown again', { commentId: p.id, on: item.parentType, changed: result.changed, waiting: result.waiting === true, actorId: p.actorId });
  return { changed: result.changed, waiting: result.waiting === true };
}
const notApplied = (message: string) => new DecisionError(503, 'not_applied', message);
const gone = () => new DecisionError(409, 'item_gone', 'The comment is not there any more');

/** Changes the item itself. `changed: false` when it already is as the outcome wants it; `takenDownAt`: since when a decision hides this video. */
async function changeItem(
  env: DecisionEnv,
  p: { entityType: string; entityId: string; action: Exclude<ModerationAction, 'dismissed'>; notes: string | null; actorId: string; reportIds: string[]; item: AdminLookupItem | null; roles: readonly unknown[] | undefined },
): Promise<{ found: boolean; changed: boolean; note?: string; takenDownAt?: string }> {
  if (LIVE.has(p.entityType)) {
    return callVideos<{ found: boolean; changed: boolean }>(env, '/live-moderation', { method: 'POST', json: { entityType: p.entityType, entityId: p.entityId, action: p.action, notes: p.notes }, actorId: p.actorId });
  }
  if (p.entityType === 'comment') {
    const { parentId, parentType } = p.item ?? {};
    if (!parentId || !parentType) return { found: false, changed: false };
    if (p.action === 'deleted') {
      return adminDelete(env, p, 'comment', `/videos/${encodeURIComponent(parentId)}/comments/${encodeURIComponent(p.entityId)}`, { videoId: parentId });
    }
    const result = await setHeld(env, { on: parentType, parentId, commentId: p.entityId, hidden: true, actorId: p.actorId, notes: p.notes, reportIds: p.reportIds });
    return { ...result, note: 'Comment hidden' };
  }
  if (p.entityType === 'post') {
    const channelId = p.item?.channelId;
    if (!channelId) return { found: false, changed: false };
    // A post is hidden by the admin delete (content:delete, checked with the outcome): a ban alone leaves one
    // written on someone else's channel
    if (p.item?.isDeleted) return { found: true, changed: false };
    return adminDelete(env, p, 'post', `/posts/${encodeURIComponent(channelId)}/${encodeURIComponent(p.entityId)}`, { channelId });
  }
  const bucketName = BUCKET[p.entityType];
  const bucket = bucketName ? (env[bucketName] as unknown as CasBucket | undefined) : undefined;
  if (!bucket) throw new Error(`Entity type ${p.entityType} has no store to change`);
  const updated = await applyContentModeration(bucket, p.entityId, p.action, { moderatorId: p.actorId, notes: p.notes ?? undefined });
  // A permanent video takedown purges the renditions and records the revocation after blocking metadata.
  if (updated && p.entityType === 'video' && p.action === 'deleted') {
    const actionId = await deterministicRevocationActionId(p.entityId, p.reportIds);
    await callVideos(env, `/videos/${encodeURIComponent(p.entityId)}/revoke-downloads`, {
      method: 'POST',
      actorId: p.actorId,
      json: { eventId: `admin:${actionId}`, reason: callReason(p.notes) },
    });
  }
  const since = updated && p.entityType === 'video' && p.action !== 'warning' ? updated.value.hiddenAt : undefined;
  return { found: !!updated, changed: !!updated, ...(typeof since === 'string' ? { takenDownAt: since } : {}) };
}

/** api-videos takes a reason of at most 1,000 characters, notes may have 2,000: the audit row and the report keep them whole. */
const callReason = (notes: string | null) => notes?.slice(0, 1000);

const reportDetails = (p: { notes: string | null; reportIds?: string[] }) => ({ source: 'report', ...(p.reportIds ? { reportIds: p.reportIds } : {}), ...(p.notes ? { reason: p.notes } : {}) });

/** The admin delete of the content lists (content.router.ts): audited first, restorable for 30 days. */
async function adminDelete(env: DecisionEnv, p: { entityId: string; actorId: string; notes: string | null; reportIds: string[] }, kind: 'comment' | 'post', path: string, details: Record<string, unknown>): Promise<{ found: boolean; changed: boolean; note?: string }> {
  const audit = await writeAudit(env.REPORTS_DB as never, { kind, id: p.entityId, action: 'delete', actorId: p.actorId, details: { ...details, soft: true, ...reportDetails(p) } });
  try {
    await callVideos(env, path, { method: 'DELETE', json: { reason: callReason(p.notes) }, actorId: p.actorId });
    return { found: true, changed: true, note: 'Deleted (restorable for 30 days)' };
  } catch (error) {
    await settleAudit(env.REPORTS_DB as never, audit, error);
    if (error instanceof VideosError && error.status === 404) return { found: false, changed: false };
    throw error;
  }
}

function describe(action: Exclude<ModerationAction, 'dismissed'>, notes: string | null): string {
  switch (action) {
    case 'removed':
      return `Content marked as hidden: ${notes || 'Moderation action'}`;
    case 'warning':
      return `Warning added to content: ${notes || 'Policy violation'}`;
    case 'banned':
      return `Content hidden: ${notes || 'Owner banned'}`;
    default:
      return `Content permanently removed: ${notes || 'Severe violation'}`;
  }
}
