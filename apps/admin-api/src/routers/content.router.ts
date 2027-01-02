/**
 * /api/content/* — platform content management (channels, videos, comments,
 * playlists, community posts and videos users).
 *
 * Behind authMiddleware + adminMiddleware (src/index.ts), so every caller is a
 * super admin, admin or moderator. Reads are open to all three; each change
 * needs its content permission (shared-types ROLE_CONTENT_PERMISSIONS: no new
 * roles, moderators read only, only super admins transfer channels).
 *
 * Every change writes its audit row to site_settings_log first and drops it
 * again if api-videos refuses the change, so no change happens unaudited. The
 * data itself lives in api-videos, reached over the VIDEOS service binding.
 * Users here are videos users (api-videos profiles); nothing calls Auth.
 */
import { Hono, type Context } from 'hono';
import {
  COLLABORATION_REMOVE_REASON,
  type AdminCollaboration,
  type AdminCollaborationPage,
  TIER_REQUEST_ERRORS,
  TIER_REQUEST_LIMITS,
  ADMIN_DELETION_KINDS,
  type AdminCommentRow,
  type AdminPostRow,
  ADMIN_JOB_PERMISSIONS,
  ADMIN_JOB_KINDS,
  SUPER_ADMIN_ACTION_JOB_KINDS,
  RETRY_FAILED_TARGET_ID,
  type RetryFailedProgress,
  isSuperAdmin,
  isSuperAdminOnlyJob,
  FEATURE_REGISTRY,
  type FeatureKey,
  deeplLast4,
  deeplPlanOf,
  validateDeeplKey,
  type AdminDeletionKind,
  type AdminDeletionPage,
  contentPermissionsFor,
  hasContentPermission,
  type AdminChannelDetail,
  type AdminChannelMoveOffer,
  type AdminChannelRow,
  type AdminJob,
  type AdminContentPermission,
  type AdminPage,
  type AdminUserDetail,
  type AdminCaptionVersion,
  type AdminVideoDetail,
  type AdminVideoRow,
  type LegacyRestorePlan,
  type CreatorTierAssignment,
  warningEscalation,
  type AccountEmailSettings,
  PROFILE_EMAILS_TARGET,
  type ProfileEmailsReportPage,
  type AccountNoticeRequest,
  type AccountNoticeResult,
  type IssueUserWarningRequest,
  type IssueUserWarningResult,
  type NotificationEmailLocale,
  type UserWarningList,
  cleanLiveRoutingPatch,
  isLiveProvider,
  livePatchPrevious,
  type LiveChannelOverride,
  type LiveProviderId,
  type LiveProviderUsage,
  type LiveRoutingSettings,
  DENY_CLIENT_PREFIX,
  DENY_DOMAIN_PREFIX,
  denyClientKey,
  denyDomainKey,
  parseDenyTarget,
  type AgentDenyEntry,
  captionSettingsPatchPaths,
  CHANNEL_DESIGN_RESET_REASON,
} from '@al-ummah/shared-types';
import {
  countWarnings,
  getWarning,
  insertWarning,
  listWarnings,
  markInAppSent,
  newWarningId,
  parseWarningRequest,
  recordWarningEmail,
  toWarning,
  warningCounts,
  WarningInputError,
} from '../lib/content/warnings';
import { enqueueWarningMail, flagWarningMailFailure } from '../lib/warning-mail';
import { enqueueTierRequestMail, flagTierRequestFailure, tierRequestMailJob } from '../lib/tier-request-mail';
import { callVideos, VideosError, type VideosCall, type VideosClientEnv } from '../lib/content/videosClient';
import { captionSpendToday } from '../lib/content/captionSpend';
import { loadAiFeatureRange } from '../lib/opsCost';
import { readAudit, setAuditPrevious, writeAudit, type AuditAction } from '../lib/content/audit';
import { banVideosUser } from '../lib/content/userBan';
import { openReportCounts, recentReports, reportedIds, type ReportEntity } from '../lib/content/reports';
import { STAFF_ROLES, activeStaffIds, getActiveStaff } from '../lib/admin-staff';
import { hasPermission } from '../lib/roles';
import { apiError } from '../lib/api-error';
import { proposeChange, ruleNeedsApproval, WorkflowError } from '../lib/workflows/engine';
import { planBulk, readTierOp, runTierOp, tierScope, TierOpError, DEFAULT_TIER_AUDIT_ID, TIER_ORDER_AUDIT_ID } from '../lib/workflows/tier-actions';
import { workflowCtx } from './workflows.router';
import { hiddenFrom, isHiddenItem, withoutHidden } from '../lib/moderation/takedown';
import { banAsOthersSeeIt, itemsUnderCase, uploaderOfOpenCase } from '../lib/csam';
import { stepUpAnswer } from '../middleware/passkeys';
import { logger } from '../lib/logger';
import { deeplKeyView, removeDeeplKey, saveDeeplKey, testDeeplKey } from '../lib/deepl-key';
import { inviteStatusByUser, pendingInvitesByTier, syncInvitesOnRead, type InviteQueueEnv } from '../lib/invites';
import type { AdminBindings, AuthContext } from '../base/types';
import { pageLimit } from '../middleware/page-limit';
import { settleAudit, settled } from '../lib/audit/settle';

type Env = { Bindings: AdminBindings & VideosClientEnv; Variables: { auth?: AuthContext } };
type C = Context<Env>;

const app = new Hono<Env>();

const auth = (c: C) => c.get('auth');
const actorOf = (c: C) => auth(c)?.userId ?? 'unknown';

class Forbidden extends Error {
  constructor(readonly permission: AdminContentPermission) {
    super(`The ${permission} permission is required`);
  }
}

class SuperAdminAccount extends Error {}

function need(c: C, permission: AdminContentPermission) {
  if (!hasContentPermission(auth(c)?.roles, permission)) throw new Forbidden(permission);
}

app.onError((error, c) => {
  if (error instanceof Forbidden) {
    logger.warn('[Content] Permission denied', { userId: actorOf(c as C), permission: error.permission, path: c.req.path });
    return c.json({ success: false, code: 'forbidden', error: error.message }, 403);
  }
  if (error instanceof SuperAdminAccount) return apiError(c, 403, 'forbidden', { error: 'Only a super admin can change this account' });
  if (error instanceof TierOpError) return apiError(c, error.status, error.code, { error: error.message, ...error.extra } as never);
  if (error instanceof WorkflowError) return apiError(c, error.status, error.code, error.extra as never);
  if (error instanceof VideosError) {
    return c.json({ success: false, code: error.code, error: error.message, ...(error.details ?? {}) }, error.status as 400);
  }
  logger.error('[Content] Request failed', { path: c.req.path, error: error instanceof Error ? error.message : String(error) });
  return c.json({ success: false, code: 'internal_error', error: 'Internal error' }, 500);
});

const ok = (c: C, result: unknown) => c.json({ success: true, result });
const videos = <T>(c: C, path: string, call: VideosCall = {}) => callVideos<T>(c.env, path, { actorId: actorOf(c), ...call });
const body = async (c: C) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
const changed = (result: { meta?: unknown }) => ((result.meta as { changes?: number } | undefined)?.changes ?? 0) > 0;
const duplicateCall = (c: C) => ({
  appLocale: c.req.header('X-App-Locale'),
  duplicateCanRemove: hasContentPermission(auth(c)?.roles, 'content:delete'),
});
for (const path of ['/groups', '/groups/:id', '/jobs/:id', '/trash']) {
  app.get('/duplicates' + path, async (c) => {
    need(c, 'videos:manage');
    const id = c.req.param('id');
    const internalPath = path.replace(':id', id ? encodeURIComponent(id) : '');
    return ok(c, await videos(c, '/duplicates' + internalPath, { ...duplicateCall(c), query: c.req.query() }));
  });
}

for (const [path, needsDelete, queued] of [
  ['/groups/:id/keep', false, false], ['/groups/:id/dismiss', false, false], ['/groups/:id/remove', true, true],
  ['/bulk/preview', true, false], ['/bulk/remove', true, true], ['/scans', false, true], ['/trash/:id/restore', true, true],
] as const) {
  app.post('/duplicates' + path, async (c) => {
    need(c, 'videos:manage');
    if (needsDelete) need(c, 'content:delete');
    const requestKey = c.req.header('Idempotency-Key');
    if (!requestKey || requestKey.length > 128) return apiError(c, 400, 'invalid_request');
    const input = await body(c);
    const resource = c.req.param('id') ?? '';
    const identity = new TextEncoder().encode(JSON.stringify([actorOf(c), path, resource, requestKey]));
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', identity));
    const auditId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const db = c.env.REPORTS_DB;
    const token = crypto.randomUUID();
    const pending = JSON.stringify({ pending: token });
    const staleAt = new Date(Date.now() - 120_000).toISOString();
    // The same request again, after an attempt that failed or never came back: it takes that attempt's row over
    const again = await db.prepare(`
      UPDATE site_settings_log SET old_value = ?, created_at = ?, new_value = json_remove(new_value, '$.details.failed')
      WHERE id = ? AND CASE WHEN old_value IS NULL THEN json_extract(new_value, '$.details.failed') = 1 ELSE created_at < ? END
    `).bind(pending, new Date().toISOString(), auditId, staleAt).run();
    const tookOver = changed(again);
    let created = tookOver;
    if (!created) try {
      await writeAudit(db, {
        kind: 'duplicates', action: path, id: resource || 'index', actorId: actorOf(c),
        previous: { pending: token },
      }, new Date().toISOString(), auditId);
      created = true;
    } catch (error) {
      if (!/UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error))) throw error;
      const audit = await db.prepare('SELECT old_value FROM site_settings_log WHERE id = ?')
        .bind(auditId).first<{ old_value: string | null }>();
      if (!audit || audit.old_value !== null) return apiError(c, 409, 'job_in_progress');
    }
    let result: unknown;
    try {
      result = await videos(c, '/duplicates' + path.replace(':id', encodeURIComponent(resource)), {
        ...duplicateCall(c), method: 'POST', idempotencyKey: requestKey, json: input,
      });
    } catch (error) {
      if (created) {
        // Only while the row is still this attempt's. One that was taken over stays: the first attempt may have been made
        const mine = await db.prepare('UPDATE site_settings_log SET old_value = NULL WHERE id = ? AND old_value = ?').bind(auditId, pending).run();
        if (changed(mine)) await settleAudit(db, auditId, error, tookOver);
      }
      throw error;
    }
    if (created) {
      await db.prepare('UPDATE site_settings_log SET old_value = NULL WHERE id = ? AND old_value = ?')
        .bind(auditId, pending).run();
    }
    return c.json({ success: true, result }, queued ? 202 : 200, { 'Cache-Control': 'private, no-store' });
  });
}

/** The optional reason sent with a delete (shown in Recently deleted). */
const reasonOf = async (c: C) => {
  const reason = (await body(c)).reason;
  return typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 1000) : undefined;
};
const isDeletionKind = (kind: string): kind is AdminDeletionKind => (ADMIN_DELETION_KINDS as readonly string[]).includes(kind);

/**
 * Audits then performs a change. The audit row goes in first and is settled
 * when the change fails (lib/audit/settle.ts), so the log never misses a
 * change and never records one that did not happen.
 */
async function audited<T>(c: C, entry: Omit<AuditAction, 'actorId'>, run: () => Promise<T>, previousFrom?: (result: T) => Record<string, unknown>): Promise<T> {
  const db = c.env.REPORTS_DB;
  const auditId = await writeAudit(db, { ...entry, actorId: actorOf(c) });
  const result = await settled(db, auditId, run);
  // Only api-videos knows some previous values (a stream's move): record them once it answers
  if (previousFrom) await setAuditPrevious(db, auditId, previousFrom(result)).catch((e) => logger.warn('[Content] Could not record the previous value', { auditId, error: String(e) }));
  logger.info('[Content] Action', { kind: entry.kind, id: entry.id, action: entry.action, actorId: actorOf(c) });
  return result;
}

/** The previous values of the fields an edit changes, for the audit row. */
function previousOf(current: Record<string, unknown>, edit: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(edit).map((k) => [k, current[k] ?? null]));
}

/** "has reports" filter: turns `reported=yes` into the ids of reported items (null = nothing reported). */
async function withReportedIds(c: C, type: ReportEntity, query: Record<string, string>): Promise<Record<string, string> | null> {
  const { reported, ...rest } = query;
  if (reported !== 'yes') return rest;
  const ids = await reportedIds(c.env.REPORTS_DB, type);
  if (ids.length === 0) return null;
  return { ...rest, ids: ids.join(',') };
}

const emptyPage = (query: Record<string, string>): AdminPage<never> => ({
  items: [],
  total: 0,
  page: Number(query.page ?? 1),
  pageSize: Number(query.pageSize ?? 20),
  indexComplete: true,
});

async function withReportCounts<T extends { id: string; openReports?: number }>(c: C, type: ReportEntity, page: AdminPage<T>): Promise<AdminPage<T>> {
  const counts = await openReportCounts(c.env.REPORTS_DB, type, page.items.map((i) => i.id));
  return { ...page, items: page.items.map((i) => ({ ...i, openReports: counts.get(i.id) ?? 0 })) };
}

/**
 * The item's latest admin jobs (heavy actions run as queued jobs in api-videos),
 * so its page shows "running" or "failed — Retry". A failure to read them is
 * logged and shown as unknown (null), never as "no jobs".
 */
async function jobsFor(c: C, targetKind: AdminJob['targetKind'], targetId: string): Promise<AdminJob[] | null> {
  try {
    return (await videos<{ items: AdminJob[] }>(c, '/jobs', { query: { targetKind, targetId, limit: '5', shown: jobsShown(c) } })).items.map((j) => redactJob(c, j));
  } catch (error) {
    logger.warn('[Content] Could not read the item\'s jobs', { targetKind, targetId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Who may do what (admin-web shows only the controls a role may use)
// ---------------------------------------------------------------------------

/** A list page without the items under a takedown (super admins see them). */
async function visible<T extends { id: string }, P extends { items: T[] }>(c: C, type: ReportEntity, page: P & { items: T[] }): Promise<P> {
  return Array.isArray(page?.items) ? { ...page, items: await withoutHidden(c.env.REPORTS_DB as never, auth(c)?.roles, type, page.items) } : page;
}

/**
 * A page of channels or videos and its total, without the items the reader may not see. The same query is asked again
 * for those items alone (almost always none), so the total is right on every page and with every filter.
 */
async function visiblePage<T extends { id: string }>(c: C, type: 'channel' | 'video', query: Record<string, string>): Promise<AdminPage<T>> {
  const path = type === 'channel' ? '/channels' : '/videos';
  const [page, hiddenOnes] = await Promise.all([
    videos<AdminPage<T>>(c, path, { query }).then((p) => visible(c, type, p)),
    hiddenCount(c, type, query),
  ]);
  // -1: the caller asked for no total
  return page.total > 0 ? { ...page, total: Math.max(0, page.total - hiddenOnes) } : page;
}

/** How many of the channels or videos a query finds the reader may not see. */
async function hiddenCount(c: C, type: 'channel' | 'video', query: Record<string, string>): Promise<number> {
  if (isSuperAdmin(auth(c)?.roles)) return 0;
  // Read as api-videos reads it (its `ids` parameter): an empty value is none, blanks around an id do not count
  const asked = query.ids ? query.ids.split(',').map((id) => id.trim()).filter(Boolean) : undefined;
  const ids = (await itemsUnderCase(c.env.REPORTS_DB as never, type)).filter((id) => !asked || asked.includes(id));
  if (ids.length === 0) return 0;
  const found = await videos<AdminPage<unknown>>(c, type === 'channel' ? '/channels' : '/videos', { query: { ...query, ids: ids.join(','), page: '1', pageSize: '1' } });
  return Math.max(0, found.total);
}

const UNDER_REVIEW = 'Under review by the child safety team; only super admins can open it';

/** The page of one item under a takedown, and every change to it, are for super admins. */
for (const [type, param, path] of [['channel', 'id', '/channels/:id'], ['channel', 'id', '/channels/:id/*'], ['livestream', 'id', '/live/streams/:id/*'], ['video', 'id', '/videos/:id'], ['video', 'id', '/videos/:id/*'], ['post', 'postId', '/posts/:channelId/:postId'], ['comment', 'commentId', '/videos/:videoId/comments/:commentId']] as const) {
  app.use(path, async (c, next) => {
    const id = c.req.param(param) ?? '';
    if ((await hiddenFrom(c.env.REPORTS_DB as never, auth(c)?.roles, [{ type, id }])).size === 0) return next();
    logger.warn('[Content] Item under a takedown refused', { userId: actorOf(c), type, id });
    return apiError(c, 403, 'forbidden', { error: UNDER_REVIEW });
  });
}

/** Some accounts are changed by super admins only for now (lib/csam.ts); nobody else is told why. */
async function needAccount(c: C, userId: string) {
  if (isSuperAdmin(auth(c)?.roles) || !(await uploaderOfOpenCase(c.env.REPORTS_DB as never, userId))) return;
  logger.warn('[Content] Account changed by super admins only', { userId: actorOf(c), id: userId });
  throw new SuperAdminAccount();
}

app.get('/permissions', (c) => ok(c, { permissions: contentPermissionsFor(auth(c)?.roles) }));

// Site visits of the videos site (D-SEO-9): landing pages and sources, last ?days= (1-365)
app.get('/analytics/visits', async (c) => ok(c, await videos(c, '/analytics/visits', { query: { days: c.req.query('days') ?? '30' } })));

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

app.get('/channels', async (c) => {
  const query = await withReportedIds(c, 'channel', c.req.query());
  if (!query) return ok(c, emptyPage(c.req.query()));
  return ok(c, await withReportCounts(c, 'channel', await visiblePage<AdminChannelRow>(c, 'channel', query)));
});

app.get('/channels/:id', async (c) => {
  const id = c.req.param('id');
  const channel = await videos<AdminChannelDetail>(c, `/channels/${encodeURIComponent(id)}`);
  const [counts, reports, audit, jobs] = await Promise.all([
    openReportCounts(c.env.REPORTS_DB, 'channel', [id]),
    recentReports(c.env.REPORTS_DB, [{ type: 'channel', ids: [id] }], auth(c)?.roles),
    readAudit(c.env.REPORTS_DB, { kind: 'channel', id, limit: 20 }),
    jobsFor(c, 'channel', id),
  ]);
  return ok(c, { ...channel, openReports: counts.get(id) ?? 0, reports, audit, jobs });
});

app.patch('/channels/:id', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const edit = await body(c);
  const current = await videos<AdminChannelDetail>(c, `/channels/${encodeURIComponent(id)}`);
  return ok(c, await audited(c, { kind: 'channel', id, action: 'edit', details: edit, previous: previousOf(current as never, edit) }, () =>
    videos(c, `/channels/${encodeURIComponent(id)}`, { method: 'PATCH', json: edit })));
});

app.post('/channels/:id/images/:kind', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const kind = c.req.param('kind');
  const form = await c.req.formData();
  return ok(c, await audited(c, { kind: 'channel', id, action: `image:${kind}` }, () =>
    videos(c, `/channels/${encodeURIComponent(id)}/images/${encodeURIComponent(kind)}`, { method: 'POST', form })));
});

// Channel design (wiki AUN-CHANNEL-DESIGN §14.4): the Design panel, and the reset to the platform
// default with a required reason (audited; api-videos tells the owner)
app.get('/channels/:id/design', async (c) => ok(c, await videos(c, `/channels/${encodeURIComponent(c.req.param('id'))}/design`)));

app.post('/channels/:id/design/reset', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const input = await body(c);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < CHANNEL_DESIGN_RESET_REASON.min || reason.length > CHANNEL_DESIGN_RESET_REASON.max) {
    return apiError(c, 400, 'invalid_reason', { error: `A reason of ${CHANNEL_DESIGN_RESET_REASON.min}-${CHANNEL_DESIGN_RESET_REASON.max} characters is required` });
  }
  return ok(c, await audited(c, { kind: 'channel', id, action: 'channel-design:reset', details: { reason } }, () =>
    videos<{ reset: { version: number | null } | null }>(c, `/channels/${encodeURIComponent(id)}/design/reset`, { method: 'POST', json: { reason } }),
    (result) => ({ designVersion: result?.reset?.version ?? null })));
});

// "Transcribe videos without captions" on a channel the admin has no role on: it spends the owner's caption
// minutes, so super admins only; each start and retry is audited (api-videos lib/captions/bulk-transcribe.ts)
const transcribePath = (c: C, rest = '') => `/channels/${encodeURIComponent(c.req.param('id') ?? '')}/transcribe-missing${rest}`;
for (const [rest, keys] of [['', ['jobId', 'offset']], ['/preview', ['cursor']]] as const) {
  app.get(`/channels/:id/transcribe-missing${rest}`, async (c) => {
    needSuperAdmin(c);
    const query = Object.fromEntries(keys.flatMap((key) => {
      const value = c.req.query(key);
      return value ? [[key, value.slice(0, 100)]] : [];
    }));
    return ok(c, await videos(c, transcribePath(c, rest), { query }));
  });
}
app.post('/channels/:id/transcribe-missing', async (c) => {
  needSuperAdmin(c);
  const input = await body(c);
  return ok(c, await audited(c, { kind: 'channel', id: c.req.param('id'), action: 'channel:transcribe-missing', details: { language: input.language } }, () => videos(c, transcribePath(c), { method: 'POST', json: input })));
});
app.post('/channels/:id/transcribe-missing/:jobId/retry', async (c) => {
  needSuperAdmin(c);
  const jobId = c.req.param('jobId');
  return ok(c, await audited(c, { kind: 'channel', id: c.req.param('id'), action: 'channel:transcribe-missing-retry', details: { jobId } }, () =>
    videos(c, transcribePath(c, `/${encodeURIComponent(jobId)}/retry`), { method: 'POST' })));
});

app.post('/channels/:id/suspend', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const { reason } = await body(c);
  return ok(c, await audited(c, { kind: 'channel', id, action: 'suspend', details: { reason: reason ?? null } }, () =>
    videos(c, `/channels/${encodeURIComponent(id)}/suspend`, { method: 'POST', json: { reason } })));
});

app.post('/channels/:id/unsuspend', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  return ok(c, await audited(c, { kind: 'channel', id, action: 'unsuspend' }, () =>
    videos(c, `/channels/${encodeURIComponent(id)}/unsuspend`, { method: 'POST' })));
});

const TRANSFER_REASON_MIN = 10;
const TRANSFER_REASON_MAX = 500;

app.post('/channels/:id/transfer', async (c) => {
  need(c, 'channels:transfer');
  const id = c.req.param('id');
  const input = await body(c);
  const newOwnerId = typeof input.newOwnerId === 'string' ? input.newOwnerId.trim() : '';
  if (!newOwnerId) return c.json({ success: false, code: 'invalid_new_owner', error: 'newOwnerId (a user id) is required' }, 400);
  // A reason is kept in the audit log (wiki AUN-CHANNEL-CLAIM §3.7)
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < TRANSFER_REASON_MIN || reason.length > TRANSFER_REASON_MAX) {
    return apiError(c, 400, 'transfer_reason_required', { error: `A reason of ${TRANSFER_REASON_MIN} to ${TRANSFER_REASON_MAX} characters is required` });
  }
  const options = {
    keepPreviousOwnerAsAdmin: input.keepPreviousOwnerAsAdmin === true,
    keepContactEmail: input.keepContactEmail === true,
    // The official handle the admin ticked: that one goes with the channel, no other
    officialHandle: typeof input.officialHandle === 'string' && input.officialHandle.trim() ? input.officialHandle.trim().slice(0, 60) : null,
  };
  // To staff whatever handle it has (§3.5); api-videos refuses anyone else without the tick
  const staff = await getActiveStaff(c.env.REPORTS_DB, newOwnerId, STAFF_ROLES).catch((error: unknown) => {
    logger.warn('[Content] Could not read the staff list', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  const current = await videos<AdminChannelDetail>(c, `/channels/${encodeURIComponent(id)}`);
  let started: unknown;
  try {
    started = await audited(c, { kind: 'channel', id, action: 'transfer', details: { newOwnerId, reason, ...options }, previous: { ownerId: current.ownerId } }, () =>
      videos(c, `/channels/${encodeURIComponent(id)}/transfer`, {
        method: 'POST',
        // The reason reaches the previous owner with the notice (CC-D11)
        json: { newOwnerId, reason, keepPreviousOwnerAsAdmin: options.keepPreviousOwnerAsAdmin, keepContactEmail: options.keepContactEmail, ...(options.officialHandle ? { officialHandle: options.officialHandle } : {}), ...(staff ? { anyOfficialHandle: true } : {}) },
      }));
  } catch (error) {
    // A refusal changed nothing, so its audit row was dropped; keep a row of the refused request (wiki AUN-CHANNEL-CLAIM §3.7)
    if (error instanceof VideosError && error.status < 500) {
      await writeAudit(c.env.REPORTS_DB, { kind: 'channel', id, action: 'transfer-refused', actorId: actorOf(c), details: { newOwnerId, reason, ...options, code: error.code } })
        .catch((e) => logger.error('[Content] Could not record a refused transfer', { channelId: id, error: String(e) }));
    }
    throw error;
  }
  return ok(c, started);
});

/**
 * Admin handle tools (wiki AUN-CHANNEL-CLAIM §4), super admins only, with a reason in the audit log:
 * take an official handle back from the channel that holds it, or release a channel's handle
 * (it gets a default one at once).
 */
interface HandleTakeResult {
  handle: string;
  previousHandle: string | null;
  tookFrom: string | null;
  holderHandle: string | null;
  /** The handle as the channel it was taken from wrote it (display casing) */
  holderPreviousHandle?: string | null;
}

const handleReason = async (c: C): Promise<string | null> => {
  const reason = (await body(c)).reason;
  const text = typeof reason === 'string' ? reason.trim() : '';
  return text.length >= TRANSFER_REASON_MIN && text.length <= TRANSFER_REASON_MAX ? text : null;
};

app.post('/channels/:id/handle/take', async (c) => {
  need(c, 'channels:transfer');
  const id = c.req.param('id');
  const input = await body(c);
  const handle = typeof input.handle === 'string' ? input.handle.trim().replace(/^@/, '') : '';
  if (!handle) return apiError(c, 400, 'invalid_request', { error: 'handle is required' });
  const reason = await handleReason(c);
  if (!reason) return apiError(c, 400, 'transfer_reason_required', { error: `A reason of ${TRANSFER_REASON_MIN} to ${TRANSFER_REASON_MAX} characters is required` });
  const taken = await audited(
    c,
    { kind: 'channel', id, action: 'handle-take', details: { handle, reason } },
    () => videos<HandleTakeResult>(c, `/channels/${encodeURIComponent(id)}/handle/take`, { method: 'POST', json: { handle } }),
    (r) => ({ handle: r.previousHandle ?? null }),
  );
  // The channel the handle came from has its own row: what it lost, what it has now, and why
  if (taken.tookFrom) {
    await writeAudit(c.env.REPORTS_DB, {
      kind: 'channel',
      id: taken.tookFrom,
      action: 'handle-taken-away',
      actorId: actorOf(c),
      details: { handle: taken.holderHandle, takenFor: id, reason },
      previous: { handle: taken.holderPreviousHandle ?? taken.handle },
    }).catch((e) => logger.error('[Content] Could not audit the channel a handle was taken from', { channelId: taken.tookFrom, error: String(e) }));
  }
  return ok(c, taken);
});

// An owner's open channel offer, and stopping it (wiki AUN-CHANNEL-CLAIM §5): super admins; stopping needs a reason
app.get('/channels/:id/move-offers', async (c) => {
  need(c, 'channels:transfer');
  return ok(c, await videos<{ offers: AdminChannelMoveOffer[] }>(c, `/channels/${encodeURIComponent(c.req.param('id'))}/move-offers`));
});

// Channel team management (admin-web /channels/:id): view team (all admins) and add/update/remove
// channel admins, editors & moderators directly (channels:manage, audited).
app.get('/channels/:id/team', async (c) => ok(c, await videos(c, `/channels/${encodeURIComponent(c.req.param('id'))}/team`)));

app.get('/channels/:id/team/candidates', async (c) => {
  need(c, 'channels:manage');
  const channelId = c.req.param('id');
  const { q = '', exclude } = c.req.query();
  const found = await videos<{ items: Array<{ id: string }> }>(c, '/users/search', {
    query: { q, channelId, ...(exclude ? { exclude } : {}) },
  });
  return ok(c, Array.isArray(found?.items) ? { ...found, items: await withStaff(c, await withInvites(c, found.items)) } : found);
});

app.post('/channels/:id/team/members', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const input = await body(c);
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  const role = typeof input.role === 'string' ? input.role.trim() : '';
  if (!userId) return apiError(c, 400, 'invalid_user', { error: 'userId is required' });
  if (!['admin', 'editor', 'moderator'].includes(role)) return apiError(c, 400, 'invalid_role', { error: 'role must be admin, editor, or moderator' });
  return ok(
    c,
    await audited(c, { kind: 'channel', id, action: 'team-add', details: { userId, role } }, () =>
      videos(c, `/channels/${encodeURIComponent(id)}/team/members`, { method: 'POST', json: { userId, role } }),
    ),
  );
});

app.put('/channels/:id/team/members/:userId', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const userId = c.req.param('userId');
  const input = await body(c);
  const role = typeof input.role === 'string' ? input.role.trim() : '';
  if (!['admin', 'editor', 'moderator'].includes(role)) return apiError(c, 400, 'invalid_role', { error: 'role must be admin, editor, or moderator' });
  return ok(
    c,
    await audited(c, { kind: 'channel', id, action: 'team-role', details: { userId, role } }, () =>
      videos(c, `/channels/${encodeURIComponent(id)}/team/members/${encodeURIComponent(userId)}`, { method: 'PUT', json: { role } }),
    ),
  );
});

app.delete('/channels/:id/team/members/:userId', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const userId = c.req.param('userId');
  return ok(
    c,
    await audited(c, { kind: 'channel', id, action: 'team-remove', details: { userId } }, () =>
      videos(c, `/channels/${encodeURIComponent(id)}/team/members/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
    ),
  );
});

app.delete('/channels/:id/team/invites/:inviteId', async (c) => {
  need(c, 'channels:manage');
  const id = c.req.param('id');
  const inviteId = c.req.param('inviteId');
  return ok(
    c,
    await audited(c, { kind: 'channel', id, action: 'team-invite-cancel', details: { inviteId } }, () =>
      videos(c, `/channels/${encodeURIComponent(id)}/team/invites/${encodeURIComponent(inviteId)}`, { method: 'DELETE' }),
    ),
  );
});
app.post('/channels/:id/move-offers/:offerId/stop', async (c) => {
  need(c, 'channels:transfer');
  const id = c.req.param('id');
  const offerId = c.req.param('offerId');
  const reason = await handleReason(c);
  if (!reason) return apiError(c, 400, 'transfer_reason_required', { error: `A reason of ${TRANSFER_REASON_MIN} to ${TRANSFER_REASON_MAX} characters is required` });
  return ok(c, await audited(c, { kind: 'channel', id, action: 'move-offer-stop', details: { reason } }, () =>
    videos(c, `/channels/${encodeURIComponent(id)}/move-offers/${encodeURIComponent(offerId)}/stop`, { method: 'POST' })));
});

app.post('/channels/:id/handle/release', async (c) => {
  need(c, 'channels:transfer');
  const id = c.req.param('id');
  const reason = await handleReason(c);
  if (!reason) return apiError(c, 400, 'transfer_reason_required', { error: `A reason of ${TRANSFER_REASON_MIN} to ${TRANSFER_REASON_MAX} characters is required` });
  return ok(c, await audited(
    c,
    { kind: 'channel', id, action: 'handle-release', details: { reason } },
    () => videos<{ handle: string; previousHandle: string | null }>(c, `/channels/${encodeURIComponent(id)}/handle/release`, { method: 'POST' }),
    (r) => ({ handle: r.previousHandle ?? null }),
  ));
});

app.delete('/channels/:id', async (c) => {
  need(c, 'content:delete');
  const id = c.req.param('id');
  const reason = await reasonOf(c);
  return ok(c, await audited(c, { kind: 'channel', id, action: 'delete', details: { soft: true, ...(reason ? { reason } : {}) } }, () =>
    videos(c, `/channels/${encodeURIComponent(id)}`, { method: 'DELETE', json: { reason } })));
});

// ---------------------------------------------------------------------------
// Videos
// ---------------------------------------------------------------------------

app.get('/videos', async (c) => {
  const query = await withReportedIds(c, 'video', c.req.query());
  if (!query) return ok(c, emptyPage(c.req.query()));
  return ok(c, await withReportCounts(c, 'video', await visiblePage<AdminVideoRow>(c, 'video', query)));
});

app.get('/videos/:id', async (c) => {
  const id = c.req.param('id');
  const video = await videos<AdminVideoDetail>(c, `/videos/${encodeURIComponent(id)}`);
  const [captions, counts, reports, audit, jobs] = await Promise.all([
    // The page shows without them when they cannot be read
    videos<{ versions: AdminCaptionVersion[] }>(c, `/videos/${encodeURIComponent(id)}/caption-versions`).catch((error) => {
      logger.warn('[Content] Caption versions not read', { id, error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
    openReportCounts(c.env.REPORTS_DB, 'video', [id]),
    recentReports(c.env.REPORTS_DB, [{ type: 'video', ids: [id] }], auth(c)?.roles),
    readAudit(c.env.REPORTS_DB, { kind: 'video', id, limit: 20 }),
    jobsFor(c, 'video', id),
  ]);
  return ok(c, { ...video, ...(captions ? { captionVersions: captions.versions } : {}), openReports: counts.get(id) ?? 0, reports, audit, jobs });
});

app.patch('/videos/:id', async (c) => {
  need(c, 'videos:manage');
  const id = c.req.param('id');
  const edit = await body(c);
  const current = await videos<AdminVideoDetail>(c, `/videos/${encodeURIComponent(id)}`);
  return ok(c, await audited(c, { kind: 'video', id, action: 'edit', details: edit, previous: previousOf(current as never, edit) }, () =>
    videos(c, `/videos/${encodeURIComponent(id)}`, { method: 'PATCH', json: edit })));
});

// ---------------------------------------------------------------------------
// Collaborations (AUN-958; api-videos lib/admin/collaborations.ts). Reading: every admin role
// ---------------------------------------------------------------------------

/** A page without the rows that name a video or channel under a takedown (super admins see them). */
async function shownCollaborations(c: C, page: AdminCollaborationPage): Promise<AdminCollaborationPage> {
  const itemType = (row: AdminCollaboration) => (row.item.kind === 'video' ? 'video' : 'livestream') as 'video' | 'livestream';
  const refs = page.items.flatMap((row) => [{ type: itemType(row), id: row.item.id }, { type: 'channel' as const, id: row.ownerChannel.id }, { type: 'channel' as const, id: row.channel.id }]);
  const hidden = await hiddenFrom(c.env.REPORTS_DB as never, auth(c)?.roles, refs);
  if (hidden.size === 0) return page;
  return { ...page, items: page.items.filter((row) => ![[itemType(row), row.item.id], ['channel', row.ownerChannel.id], ['channel', row.channel.id]].some(([type, id]) => isHiddenItem(hidden, type, id))) };
}
for (const kind of ['videos', 'channels'] as const) {
  app.get(`/${kind}/:id/collaborations`, async (c) => {
    const cursor = c.req.query('cursor');
    return ok(c, await shownCollaborations(c, await videos<AdminCollaborationPage>(c, `/${kind}/${encodeURIComponent(c.req.param('id') ?? '')}/collaborations`, cursor ? { query: { cursor } } : {})));
  });
}

/** Takes a channel off a video or recording, with the reason both channels read; without one: cancels a waiting invitation. */
for (const [base, kind] of [['/videos', 'video'], ['/live/streams', 'live-stream']] as const) {
  app.post(`${base}/:id/collaborations/:collaborationId/remove`, async (c) => {
    need(c, 'videos:manage');
    const [id, collaborationId] = [c.req.param('id') ?? '', c.req.param('collaborationId') ?? ''];
    const input = await body(c);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : undefined;
    const { min, max } = COLLABORATION_REMOVE_REASON;
    if (input.reason !== undefined && (reason === undefined || reason.length < min || reason.length > max)) {
      return apiError(c, 400, 'invalid_reason', { error: `A reason of ${min}-${max} characters is required` });
    }
    if (!isSuperAdmin(auth(c)?.roles)) {
      // The video itself is checked above for every change; a channel the row names may be under a takedown too.
      // The first page has every row that can still be ended
      const page = await videos<AdminCollaborationPage>(c, `${base}/${encodeURIComponent(id)}/collaborations`);
      const items = page.items.filter((row) => row.id === collaborationId);
      if ((await shownCollaborations(c, { ...page, items })).items.length < items.length) {
        logger.warn('[Content] Collaboration with a channel under a takedown refused', { userId: actorOf(c), type: kind, id, collaborationId });
        return apiError(c, 403, 'forbidden', { error: UNDER_REVIEW });
      }
    }
    return ok(c, await audited(c, { kind, id, action: reason ? 'collaboration-remove' : 'collaboration-cancel', details: { collaborationId, ...(reason ? { reason } : {}) } }, () =>
      videos<AdminCollaboration>(c, `${base}/${encodeURIComponent(id)}/collaborations/${encodeURIComponent(collaborationId)}/remove`, { method: 'POST', json: reason ? { reason } : {} }),
      (row) => ({ channelId: row.channel.id, channelName: row.channel.name })));
  });
}

app.post('/videos/:id/thumbnail', async (c) => {
  need(c, 'videos:manage');
  const id = c.req.param('id');
  const form = await c.req.formData();
  return ok(c, await audited(c, { kind: 'video', id, action: 'thumbnail' }, () =>
    videos(c, `/videos/${encodeURIComponent(id)}/thumbnail`, { method: 'POST', form })));
});

app.post('/videos/:id/move', async (c) => {
  need(c, 'videos:manage');
  const id = c.req.param('id');
  const { channelId } = await body(c);
  const current = await videos<AdminVideoDetail>(c, `/videos/${encodeURIComponent(id)}`);
  return ok(c, await audited(c, { kind: 'video', id, action: 'move', details: { channelId }, previous: { channelId: current.channelId, ownerId: current.ownerId } }, () =>
    videos(c, `/videos/${encodeURIComponent(id)}/move`, { method: 'POST', json: { channelId } })));
});

for (const action of ['unpublish', 'republish', 'reprocess'] as const) {
  app.post(`/videos/:id/${action}`, async (c) => {
    need(c, 'videos:manage');
    const id = c.req.param('id');
    return ok(c, await audited(c, { kind: 'video', id, action }, () =>
      videos(c, `/videos/${encodeURIComponent(id)}/${action}`, { method: 'POST' })));
  });
}

app.delete('/videos/:id', async (c) => {
  need(c, 'content:delete');
  const id = c.req.param('id');
  const reason = await reasonOf(c);
  return ok(c, await audited(c, { kind: 'video', id, action: 'delete', details: { soft: true, ...(reason ? { reason } : {}) } }, () =>
    videos(c, `/videos/${encodeURIComponent(id)}`, { method: 'DELETE', json: { reason } })));
});

// ---------------------------------------------------------------------------
// Comments, playlists, community posts
// ---------------------------------------------------------------------------

app.get('/comments', async (c) => ok(c, await visible(c, 'comment', await videos<AdminPage<AdminCommentRow>>(c, '/comments', { query: c.req.query() }))));

app.delete('/videos/:videoId/comments/:commentId', async (c) => {
  need(c, 'content:delete');
  const { videoId, commentId } = c.req.param();
  const reason = await reasonOf(c);
  return ok(c, await audited(c, { kind: 'comment', id: commentId, action: 'delete', details: { videoId, soft: true, ...(reason ? { reason } : {}) } }, () =>
    videos(c, `/videos/${encodeURIComponent(videoId)}/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE', json: { reason } })));
});

app.get('/playlists', async (c) => ok(c, await videos(c, '/playlists', { query: c.req.query() })));

app.delete('/playlists/:id', async (c) => {
  need(c, 'content:delete');
  const id = c.req.param('id');
  const reason = await reasonOf(c);
  return ok(c, await audited(c, { kind: 'playlist', id, action: 'delete', details: { soft: true, ...(reason ? { reason } : {}) } }, () =>
    videos(c, `/playlists/${encodeURIComponent(id)}`, { method: 'DELETE', json: { reason } })));
});

app.get('/posts', async (c) => ok(c, await visible(c, 'post', await videos<AdminPage<AdminPostRow>>(c, '/posts', { query: c.req.query() }))));

app.delete('/posts/:channelId/:postId', async (c) => {
  need(c, 'content:delete');
  const { channelId, postId } = c.req.param();
  const reason = await reasonOf(c);
  return ok(c, await audited(c, { kind: 'post', id: postId, action: 'delete', details: { channelId, soft: true, ...(reason ? { reason } : {}) } }, () =>
    videos(c, `/posts/${encodeURIComponent(channelId)}/${encodeURIComponent(postId)}`, { method: 'DELETE', json: { reason } })));
});

// ---------------------------------------------------------------------------
// Users (videos profiles, keyed by the usr_ id; never the Auth account)
// ---------------------------------------------------------------------------

/** Invited users carry their invite status (the "Invited" badge in lists and pickers). */
async function withInvites<T extends { id: string }>(c: C, items: T[]): Promise<Array<T & { invite: { id: string; status: string } | null }>> {
  const byUser = await inviteStatusByUser(c.env.REPORTS_DB, items.map((i) => i.id)).catch(() => new Map());
  return items.map((i) => ({ ...i, invite: byUser.get(i.id) ?? null }));
}

/** Who is on the staff list (admin_staff, by primary key); left out when it cannot be read, as if nobody were. */
async function withStaff<T extends { id: string }>(c: C, items: T[]): Promise<Array<T & { isStaff?: boolean }>> {
  try {
    const staff = await activeStaffIds(c.env.REPORTS_DB, items.map((i) => i.id));
    return items.map((i) => ({ ...i, isStaff: staff.has(i.id) }));
  } catch (error) {
    logger.warn('[Content] Could not read the staff list', { users: items.length, error: error instanceof Error ? error.message : String(error) });
    return items;
  }
}

/** Users carry their warning count ("2 warnings" in lists and the report triage); left out when it cannot be read. */
async function withWarningCounts<T extends { id: string }>(c: C, items: T[]): Promise<Array<T & { warningCount?: number }>> {
  try {
    const counts = await warningCounts(c.env.REPORTS_DB, items.map((i) => i.id));
    return items.map((i) => ({ ...i, warningCount: counts.get(i.id) ?? 0 }));
  } catch (error) {
    logger.warn('[Content] Could not read warning counts', { users: items.length, error: error instanceof Error ? error.message : String(error) });
    return items;
  }
}

app.get('/users', async (c) => {
  const page = await videos<AdminPage<{ id: string }>>(c, '/users', { query: c.req.query() });
  return ok(c, Array.isArray(page?.items) ? { ...page, items: await withWarningCounts(c, await withInvites(c, page.items)) } : page);
});

/** The new-owner picker of a channel transfer: a few users by email, name, @handle or id. */
app.get('/users/search', async (c) => {
  need(c, 'channels:transfer');
  const { q = '', exclude, channelId } = c.req.query();
  const found = await videos<{ items: Array<{ id: string }> }>(c, '/users/search', { query: { q, ...(exclude ? { exclude } : {}), ...(channelId ? { channelId } : {}) } });
  // Invited users (not signed in yet) are valid new owners; the picker badges them
  return ok(c, Array.isArray(found?.items) ? { ...found, items: await withStaff(c, await withInvites(c, found.items)) } : found);
});

app.get('/users/:id', async (c) => {
  const id = c.req.param('id');
  const found = await videos<AdminUserDetail>(c, `/users/${encodeURIComponent(id)}`);
  const [owned, channels, hiddenVideos] = await Promise.all([
    videos<AdminPage<AdminVideoRow>>(c, '/videos', { query: { ownerId: id, pageSize: 100 } }),
    withoutHidden(c.env.REPORTS_DB as never, auth(c)?.roles, 'channel', found.channels),
    hiddenCount(c, 'video', { ownerId: id }),
  ]);
  const user: AdminUserDetail = { ...found, ...(isSuperAdmin(auth(c)?.roles) ? {} : { ban: banAsOthersSeeIt(found.ban) }), channels, ...(found.counts ? { counts: { ...found.counts, videos: Math.max(0, found.counts.videos - hiddenVideos) } } : {}) };
  const [reports, audit, jobs, emailLanguage] = await Promise.all([
    recentReports(c.env.REPORTS_DB, [
      { type: 'channel', ids: user.channels.map((ch) => ch.id) },
      { type: 'video', ids: owned.items.map((v) => v.id) },
    ], auth(c)?.roles),
    readAudit(c.env.REPORTS_DB, { kind: 'user', id, limit: 20 }),
    jobsFor(c, 'user', id),
    savedEmailLanguage(c, id),
  ]);
  const [withInvite] = await withWarningCounts(c, await withInvites(c, [user]));
  // An invited user's page reads the invite's status again (queued; "Signed in" within seconds)
  if (withInvite.invite) await syncInvitesOnRead(c.env as unknown as InviteQueueEnv, [withInvite.invite.id]);
  return ok(c, { ...withInvite, emailLanguage, reports, audit, jobs });
});

// ---------------------------------------------------------------------------
// Warnings (users:warn: moderators, admins, super admins). The record lives
// here (user_warnings); the user is told in-app (api-videos notification
// accountWarning, always on) and by email unless they turned it off.
// ---------------------------------------------------------------------------

/** The issuer's name as their token gives it (name, else email, else id). */
const issuerName = (c: C) => {
  const a = auth(c);
  const name = a?.payload?.name;
  return (typeof name === 'string' && name.trim()) || a?.email || a?.userId || 'unknown';
};

/**
 * The user's saved email language (the Warn dialog preselects it); null when
 * never picked, or when it cannot be read (logged; the dialog then falls back
 * to the admin's UI language).
 */
async function savedEmailLanguage(c: C, userId: string): Promise<NotificationEmailLocale | null> {
  try {
    return (await videos<AccountEmailSettings>(c, `/users/${encodeURIComponent(userId)}/email-settings`)).savedLocale ?? null;
  } catch (error) {
    if (!(error instanceof VideosError && error.status === 404)) {
      logger.warn('[Content] Could not read the user\'s email language', { userId, error: error instanceof Error ? error.message : String(error) });
    }
    return null;
  }
}

app.get('/users/:id/warnings', async (c) => {
  need(c, 'users:warn');
  const id = c.req.param('id');
  const [list, emailLanguage] = await Promise.all([listWarnings(c.env.REPORTS_DB, id), savedEmailLanguage(c, id)]);
  const result: UserWarningList = { ...list, emailLanguage };
  return ok(c, result);
});

app.post('/users/:id/warnings', async (c) => {
  need(c, 'users:warn');
  const id = c.req.param('id');
  let input: IssueUserWarningRequest;
  try {
    input = parseWarningRequest(await body(c));
  } catch (error) {
    if (error instanceof WarningInputError) return c.json({ success: false, code: error.code, error: error.message }, 400);
    throw error;
  }
  // 404 for someone who is not a videos user (no profile to notify). Videos data only: the warning and its
  // in-app notice go through while accounts cannot be read; only the queued email waits for the address
  await videos<AccountEmailSettings>(c, `/users/${encodeURIComponent(id)}/email-settings`);

  const db = c.env.REPORTS_DB;
  const warningId = newWarningId();
  const ordinal = (await countWarnings(db, id)) + 1;
  const row = {
    id: warningId,
    userId: id,
    ...input,
    issuedBy: actorOf(c),
    issuedByName: issuerName(c),
    createdAt: new Date().toISOString(),
  };
  await audited(c, {
    kind: 'user',
    id,
    action: 'warn',
    details: { warningId, reasonCode: input.reasonCode, ordinal, locale: input.locale, ...(input.note ? { note: input.note } : {}), ...(input.reportId ? { reportId: input.reportId } : {}), ...(input.entityKind ? { entityKind: input.entityKind, entityId: input.entityId } : {}) },
  }, () => insertWarning(db, row));
  const count = await countWarnings(db, id);

  // In-app notice: best effort, the warning stands either way (inAppSent shows it)
  try {
    const notice: AccountNoticeRequest = { kind: 'warning', noticeId: warningId, reasonCode: input.reasonCode, count: ordinal };
    const result = await videos<AccountNoticeResult>(c, `/users/${encodeURIComponent(id)}/account-notices`, { method: 'POST', json: notice });
    if (result?.queued) await markInAppSent(db, warningId);
  } catch (error) {
    logger.error('[Content] Warning notice not delivered in-app', { warningId, userId: id, error: error instanceof Error ? error.message : String(error) });
  }

  // Email: queued; the consumer checks the user's preference and language at send time
  await recordWarningEmail(db, warningId, 'queued');
  if (!(await enqueueWarningMail(c.env, warningId))) {
    await recordWarningEmail(db, warningId, 'failed', { error: 'could not queue the email' });
    await flagWarningMailFailure(c.env, warningId, id, 'could not queue the email');
  }

  const stored = await getWarning(db, warningId);
  const { suggestBan } = warningEscalation(count);
  const result: IssueUserWarningResult = { warning: toWarning(stored!, ordinal), count, ordinal, suggestBan };
  return ok(c, result);
});

app.patch('/users/:id', async (c) => {
  need(c, 'users:manage');
  const id = c.req.param('id');
  const edit = await body(c);
  const current = await videos<AdminUserDetail>(c, `/users/${encodeURIComponent(id)}`);
  return ok(c, await audited(c, { kind: 'user', id, action: 'edit', details: edit, previous: previousOf(current as never, edit) }, () =>
    videos(c, `/users/${encodeURIComponent(id)}`, { method: 'PATCH', json: edit })));
});

app.post('/users/:id/ban', async (c) => {
  need(c, 'users:manage');
  const id = c.req.param('id');
  const { reason } = await body(c);
  // The same path a report's "banned" outcome takes (lib/content/userBan.ts)
  return ok(c, await banVideosUser(c.env, { userId: id, actorId: actorOf(c), reason: typeof reason === 'string' ? reason : null }));
});

app.post('/users/:id/unban', async (c) => {
  need(c, 'users:manage');
  const id = c.req.param('id');
  await needAccount(c, id);
  return ok(c, await audited(c, { kind: 'user', id, action: 'unban' }, () =>
    videos(c, `/users/${encodeURIComponent(id)}/unban`, { method: 'POST' })));
});

app.post('/users/:id/delete-data', async (c) => {
  need(c, 'users:manage');
  need(c, 'content:delete');
  const id = c.req.param('id');
  await needAccount(c, id);
  // Soft delete: hidden at once, erased by the 30-day cleanup (api-videos lib/admin/deletions.ts)
  const reason = await reasonOf(c);
  return ok(c, await audited(c, { kind: 'user', id, action: 'delete-data', details: { soft: true, ...(reason ? { reason } : {}) } }, () =>
    videos(c, `/users/${encodeURIComponent(id)}/delete-data`, { method: 'POST', json: { reason } })));
});

// ---------------------------------------------------------------------------
// Recently deleted (soft deletes, api-videos lib/admin/deletions.ts): every
// admin delete above is restorable for 30 days, then the hourly cleanup purges
// it. "Delete permanently now" only queues it for the next cleanup run.
// ---------------------------------------------------------------------------

app.get('/deletions', async (c) => {
  const page = await videos<AdminDeletionPage>(c, '/deletions', { query: c.req.query() });
  const hidden = await hiddenFrom(c.env.REPORTS_DB as never, auth(c)?.roles, page.items.flatMap((d) => (d.kind === 'user' ? [] : [{ type: d.kind, id: d.id }])));
  return ok(c, { ...page, items: page.items.filter((d) => !isHiddenItem(hidden, d.kind, d.id)) });
});

/** Restoring or purging an item under a takedown is for super admins. */
app.use('/deletions/:kind/:id/*', async (c, next) => {
  const { kind, id } = c.req.param();
  if (!isDeletionKind(kind) || kind === 'user' || (await hiddenFrom(c.env.REPORTS_DB as never, auth(c)?.roles, [{ type: kind, id }])).size === 0) return next();
  logger.warn('[Content] Item under a takedown refused', { userId: actorOf(c), type: kind, id });
  return apiError(c, 403, 'forbidden', { error: UNDER_REVIEW });
});

/** The permission a restore needs on top of content:delete (a user's data also needs users:manage). */
const restoreNeeds = (kind: string) => (kind === 'user' ? (['content:delete', 'users:manage'] as const) : (['content:delete'] as const));

app.post('/deletions/:kind/:id/restore', async (c) => {
  const { kind, id } = c.req.param();
  if (!isDeletionKind(kind)) return c.json({ success: false, code: 'deletion_not_found', error: 'Unknown kind' }, 404);
  for (const permission of restoreNeeds(kind)) need(c, permission);
  if (kind === 'user') await needAccount(c, id);
  return ok(c, await audited(c, { kind, id, action: 'restore' }, () =>
    videos(c, `/deletions/${kind}/${encodeURIComponent(id)}/restore`, { method: 'POST', json: {} })));
});

app.post('/deletions/:kind/:id/purge', async (c) => {
  need(c, 'content:purge');
  const { kind, id } = c.req.param();
  if (!isDeletionKind(kind)) return c.json({ success: false, code: 'deletion_not_found', error: 'Unknown kind' }, 404);
  if (kind === 'user') await needAccount(c, id);
  return ok(c, await audited(c, { kind, id, action: 'purge-request' }, () =>
    videos(c, `/deletions/${kind}/${encodeURIComponent(id)}/purge`, { method: 'POST', json: {} })));
});

// ---------------------------------------------------------------------------
// Profile emails (api-videos lib/admin/profile-emails.ts): a check compares the
// stored emails with the sign-in accounts, a repair (after a check) writes the
// accounts'. The report names emails, so everything here is super admins only.
// ---------------------------------------------------------------------------

const superOnly = (c: C) => (isSuperAdmin(c.get('auth')?.roles) ? null : apiError(c, 403, 'forbidden', { error: 'Super admins only' }));

app.get('/profile-emails/jobs', async (c) => superOnly(c) ?? ok(c, await videos<{ items: AdminJob[] }>(c, '/profile-emails/jobs')));

app.post('/profile-emails/jobs', async (c) => {
  const refused = superOnly(c);
  if (refused) return refused;
  const input = await body(c);
  const mode = input.mode === 'repair' ? 'repair' : 'check';
  const checkJobId = typeof input.checkJobId === 'string' ? input.checkJobId : undefined;
  return ok(c, await audited(c, { kind: PROFILE_EMAILS_TARGET.kind, id: PROFILE_EMAILS_TARGET.id, action: mode === 'repair' ? 'profile-emails-repair' : 'profile-emails-check', details: checkJobId ? { checkJobId } : {} }, () =>
    videos<{ job: AdminJob }>(c, '/profile-emails/jobs', { method: 'POST', json: { mode, ...(checkJobId ? { checkJobId } : {}) } })));
});

app.get('/profile-emails/jobs/:id/report', async (c) =>
  superOnly(c) ?? ok(c, await videos<ProfileEmailsReportPage>(c, `/profile-emails/jobs/${encodeURIComponent(c.req.param('id'))}/report`, { query: { page: c.req.query('page') ?? '0' } })));

// ---------------------------------------------------------------------------
// Restore legacy profile fields: fills empty fields of usr_ profiles from the
// user's pre-SSO profile (api-videos lib/admin/legacy-restore.ts). The dry run
// writes nothing; Run audits every profile it will change (with the planned
// field changes), then queues the job, which backs each profile up first.
// ---------------------------------------------------------------------------

app.get('/legacy-profiles/plan', async (c) => {
  need(c, 'users:manage');
  return ok(c, await videos<LegacyRestorePlan>(c, '/legacy-profiles/plan'));
});

app.post('/legacy-profiles/restore', async (c) => {
  need(c, 'users:manage');
  const input = await body(c);
  const only = Array.isArray(input.ids) ? new Set(input.ids.filter((id): id is string => typeof id === 'string')) : null;
  // The fresh dry run is what gets approved and audited (never a client-supplied change list)
  const plan = await videos<LegacyRestorePlan>(c, '/legacy-profiles/plan');
  const items = plan.items.filter((item) => !only || only.has(item.id));
  if (!items.length) return c.json({ success: false, code: 'nothing_to_restore', error: 'Nothing to restore' }, 409);
  const runId = crypto.randomUUID();
  const db = c.env.REPORTS_DB;
  const auditIds: string[] = [];
  try {
    for (const item of items) {
      auditIds.push(await writeAudit(db, {
        kind: 'user',
        id: item.id,
        action: 'restore-legacy-fields',
        details: { runId, legacyId: item.legacyId, changes: item.changes.map((ch) => ({ field: ch.field, to: ch.to })) },
        previous: Object.fromEntries(item.changes.map((ch) => [ch.field, ch.from ?? null])),
        actorId: actorOf(c),
      }));
    }
    const result = await videos<{ job: AdminJob }>(c, '/legacy-profiles/restore', {
      method: 'POST',
      json: { runId, approved: items.map((item) => ({ id: item.id, legacyId: item.legacyId, fields: item.changes.map((ch) => ch.field) })) },
    });
    logger.info('[Content] Action', { kind: 'user', action: 'restore-legacy-fields', profiles: items.length, jobId: result.job.id, actorId: actorOf(c) });
    return ok(c, result);
  } catch (error) {
    await settleAudit(db, auditIds, error);
    throw error;
  }
});

// ---------------------------------------------------------------------------
// Creator tiers (videos-side; never Auth RBAC): who may upload and create
// channels. Reads for every admin; changes need creators:manage (admins and
// super admins) and are audited. A change takes effect at once (read on every API
// call) and the user is told (api-videos lib/tierChanges.ts).
// ---------------------------------------------------------------------------

type TierAssignment = Pick<CreatorTierAssignment, 'tierId' | 'source'> & Partial<Pick<CreatorTierAssignment, 'assignedBy' | 'assignedAt'>>;
/**
 * A tier change (wiki AUN-WORKFLOWS WF-10, `tiers.change`): runs now while its scope's rule is direct
 * (the default, WF-D1); once admins give the scope approvers, it becomes a change request (202) that
 * runs on approval under the proposer's name (lib/workflows/tier-actions.ts, the same checks and audit).
 */
async function tierChange(c: C, raw: Record<string, unknown>, reason?: unknown) {
  need(c, 'creators:manage');
  const op = readTierOp(raw);
  if (c.env.SEARCH_DB) {
    const ctx = workflowCtx(c.env as never, { steppedUp: stepUpAnswer(c as never) === null });
    if (await ruleNeedsApproval(ctx, 'tiers.change', tierScope(op))) {
      // Nobody in the selection would move: nothing to approve
      if (op.op === 'bulk') {
        const plan = await planBulk(c.env, actorOf(c), op);
        if (!plan.changed.length) return ok(c, plan);
      }
      const actor = await ctx.directory.actor(actorOf(c), auth(c)?.roles ?? []);
      const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 1000) : 'Tier change';
      const out = await proposeChange(ctx, actor, { type: 'tiers.change', payload: op, reason: why });
      logger.info('[Content] Tier change sent for approval', { op: op.op, scope: tierScope(op), actorId: actorOf(c), status: out.status });
      if (out.status === 'pending_approval') return c.json({ success: true, result: out }, 202);
      // The rule became direct between the two reads: the change ran, so this answers as a direct change does
      if (out.status === 'applied') return ok(c, out.result);
      return apiError(c, 500, 'internal_error', { requestId: out.request.id } as never);
    }
  }
  return ok(c, await runTierOp(c.env, actorOf(c), op));
}

app.get('/creators', async (c) => ok(c, await videos(c, '/creators', { query: c.req.query() })));
// ?counts=0 passes through: the definitions without the (full-table) counts. With counts, the
// pending invites per tier too (indexed), so the Tiers page can say why Delete is off.
/**
 * Islamic experience: the prayer-time proxy settings (wiki Epic 21 §3, story 21.1c). The
 * Features page stays the only on/off control. Every change is audited with the previous value.
 */
app.get('/islamic/prayer-settings', async (c) => {
  need(c, 'islamic:manage');
  return ok(c, await videos(c, '/prayer-settings'));
});

app.put('/islamic/prayer-settings', async (c) => {
  need(c, 'islamic:manage');
  const input = await body(c);
  const current = await videos<{ settings: Record<string, unknown> }>(c, '/prayer-settings');
  return ok(c, await audited(c, { kind: 'prayer-settings', id: 'settings', action: 'edit', details: input, previous: current.settings }, () =>
    videos(c, '/prayer-settings', { method: 'PUT', json: input })));
});

app.post('/islamic/prayer-cache/purge', async (c) => {
  need(c, 'islamic:manage');
  const input = await body(c);
  return ok(c, await audited(c, { kind: 'prayer-settings', id: 'cache', action: 'purge', details: input }, () =>
    videos(c, '/prayer-cache/purge', { method: 'POST', json: input })));
});

app.get('/creator-tiers', async (c) => {
  const list = await videos<Record<string, unknown>>(c, '/creator-tiers', { query: c.req.query() });
  if (c.req.query('counts') === '0') return ok(c, list);
  return ok(c, { ...list, pendingInvites: await pendingInvitesByTier(c.env.REPORTS_DB) });
});

app.get('/creator-tiers/audit', async (c) => {
  const tiers = await videos<{ items: Array<{ id: string }> }>(c, '/creator-tiers', { query: { counts: '0' } });
  // The default-tier changes are rows of their own ('default'), next to each tier's history
  const entries = await Promise.all([...tiers.items.map((t) => t.id), DEFAULT_TIER_AUDIT_ID, TIER_ORDER_AUDIT_ID].map((id) => readAudit(c.env.REPORTS_DB, { kind: 'creator-tier', id, limit: 20 })));
  return ok(c, { items: entries.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50) });
});

// Add tier: admins never type ids; api-videos makes it from the name. The audit row is written
// first (no unaudited change) and moved to the new tier's id once api-videos has made it
app.post('/creator-tiers', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'create', input }, input.reason);
});

/**
 * The default tier (every user without an assignment holds it; effective, never
 * copied): a tier id or 'none'. Audited with the previous default, which the
 * admin's Undo sets back through this same route.
 */
app.put('/creator-tiers/default', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'setDefault', tierId: input.tierId, undo: input.undo }, input.reason);
});

/**
 * Rank: every tier in its new order, lowest first (the Tiers list's drag or
 * move up/down). Audited with the previous order, which Undo sends back.
 */
app.put('/creator-tiers/order', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'reorder', ids: input.ids, undo: input.undo }, input.reason);
});

app.put('/creator-tiers/:id', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'edit', id: c.req.param('id'), input }, input.reason);
});

/** Soft delete: restorable for 30 days in Recently deleted (/api/trash), then purged by the hourly cleanup. */
app.delete('/creator-tiers/:id', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'delete', id: c.req.param('id'), reason: input.reason }, input.reason);
});

app.get('/users/:id/creator-tier', async (c) => {
  const id = c.req.param('id');
  const [current, audit] = await Promise.all([
    videos<{ assignment: TierAssignment | null }>(c, `/users/${encodeURIComponent(id)}/creator-tier`),
    readAudit(c.env.REPORTS_DB, { kind: 'user', id, limit: 50 }),
  ]);
  return ok(c, { ...current, audit: audit.filter((e) => e.action === 'creator-tier') });
});

/**
 * A super admin's automatic Unlimited is never changed by mistake: the change
 * needs `confirmSuperAdmin: true` (the admin's explicit second confirmation).
 */
app.put('/users/:id/creator-tier', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'assign', userId: c.req.param('id'), tierId: input.tierId, source: input.source, confirmSuperAdmin: input.confirmSuperAdmin }, input.reason);
});

/**
 * Agent access per user (wiki AUN-AGENTS §6.4): an admin's allow or deny that beats the user's
 * tier ("override": "allow" | "deny" | null to follow the tier). Read by every admin; changed
 * with creators:manage, audited on the user with the previous value (Undo sends it back).
 */
type AgentOverrideRow = { override: 'allow' | 'deny'; reason: string | null } | null;
app.get('/users/:id/agent-access', async (c) => ok(c, await videos(c, `/users/${encodeURIComponent(c.req.param('id'))}/agent-access`)));
app.put('/users/:id/agent-access', async (c) => {
  need(c, 'creators:manage');
  const id = c.req.param('id');
  const input = await body(c);
  const override = input.override === 'allow' || input.override === 'deny' ? input.override : input.override === null ? null : undefined;
  if (override === undefined) return apiError(c, 400, 'invalid_request', { error: 'override must be "allow", "deny" or null' });
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : null;
  const current = await videos<{ override: AgentOverrideRow }>(c, `/users/${encodeURIComponent(id)}/agent-access`);
  return ok(c, await audited(c, {
    kind: 'user', id, action: 'agent-access',
    details: { override, ...(reason ? { reason } : {}), ...(input.undo === true ? { undo: true } : {}) },
    previous: { override: current.override?.override ?? null },
  }, () => videos(c, `/users/${encodeURIComponent(id)}/agent-access`, { method: 'PUT', json: { override, reason } })));
});

/**
 * Operations -> Agents (wiki AUN-AGENTS AGT-D3, §8.3). The block list is the agent kill switch:
 * each block is a `deny:` key in TOKEN_REVOCATIONS, which Auth (sign-in, refresh, token exchange),
 * the MCP gateway and the videos API read and refuse (fail closed). Every admin reads; blocking
 * and unblocking need creators:manage and are audited with the previous state (Undo).
 * Usage is the videos API's per-app request counts (D1 agent_usage, kept 30 days).
 */
const AGENT_BLOCK_KINDS = ['client', 'domain'] as const;
type AgentBlockKind = (typeof AGENT_BLOCK_KINDS)[number];
const blockKey = (kind: AgentBlockKind, target: string) => (kind === 'client' ? denyClientKey(target) : denyDomainKey(target));
const revocations = (c: C) => {
  const kv = c.env.TOKEN_REVOCATIONS;
  if (!kv) throw new VideosError(503, 'service_unavailable', 'The block list is not available');
  return kv;
};

function blockTarget(input: Record<string, unknown>): { kind: AgentBlockKind; target: string } | null {
  const kind = AGENT_BLOCK_KINDS.find((k) => k === input.kind);
  if (!kind || typeof input.value !== 'string') return null;
  const target = parseDenyTarget(kind, input.value);
  return target ? { kind, target } : null;
}

app.get('/agents/blocks', async (c) => {
  const kv = revocations(c);
  const blocks: Array<{ kind: AgentBlockKind; target: string } & Partial<AgentDenyEntry>> = [];
  for (const kind of AGENT_BLOCK_KINDS) {
    const prefix = kind === 'client' ? DENY_CLIENT_PREFIX : DENY_DOMAIN_PREFIX;
    let cursor: string | undefined;
    // A short list by nature (an emergency switch); 1,000 keys a page, at most 5 pages
    for (let page = 0; page < 5; page++) {
      const listed = await kv.list<AgentDenyEntry>({ prefix, cursor });
      for (const key of listed.keys) blocks.push({ kind, target: key.name.slice(prefix.length), ...(key.metadata ?? {}) });
      if (listed.list_complete || !('cursor' in listed)) break;
      cursor = listed.cursor;
    }
  }
  return ok(c, { blocks });
});

app.put('/agents/blocks', async (c) => {
  need(c, 'creators:manage');
  const input = await body(c);
  const parsed = blockTarget(input);
  if (!parsed || typeof input.blocked !== 'boolean') {
    return apiError(c, 400, 'invalid_request', { error: 'kind ("client" or "domain"), a valid value and blocked (true or false) are required' });
  }
  const kv = revocations(c);
  const key = blockKey(parsed.kind, parsed.target);
  const before = await kv.get<AgentDenyEntry>(key, { type: 'json' });
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 500) : null;
  const entry: AgentDenyEntry = { by: actorOf(c), at: new Date().toISOString(), reason };
  return ok(c, await audited(c, {
    kind: 'agent-block', id: `${parsed.kind}:${parsed.target}`, action: input.blocked ? 'block' : 'unblock',
    details: { blocked: input.blocked, ...(reason ? { reason } : {}), ...(input.undo === true ? { undo: true } : {}) },
    previous: { blocked: before !== null },
  }, async () => {
    // The entry rides as metadata too, so the list reads without a get per key
    if (input.blocked) await kv.put(key, JSON.stringify(entry), { metadata: entry });
    else await kv.delete(key);
    return { kind: parsed.kind, target: parsed.target, blocked: input.blocked, ...(input.blocked ? entry : {}) };
  }));
});

app.get('/agents/usage', async (c) => ok(c, await videos(c, '/agents/usage', { query: { days: c.req.query('days') ?? '7' } })));
// Operations -> Troubleshooting: URL pulls (feature job video_pull_ingest); the link is never sent
app.get('/agents/pulls', async (c) => ok(c, await videos(c, '/agents/pulls', { query: { status: c.req.query('status'), video: c.req.query('video'), limit: c.req.query('limit') } })));

/**
 * Tier requests (wiki AUN-TIER-REQUESTS): the queue reads for every admin;
 * approving or declining needs creators:manage. Approving assigns the tier
 * (api-videos, one D1 batch with the decision) and is audited like any tier
 * change (kind 'user', action 'creator-tier', so the user page's tier history
 * shows it) plus a 'tier-request' row; declining writes the 'tier-request'
 * row. Either way the decision is delivered (in-app notice + email) by a
 * queued job with retries; if even queueing fails, the Errors page gets an item
 * with Retry.
 */
type TierRequestRow = { id: string; userId: string; tierId: string; status: string; currentTierId: string; currentIsDefault?: boolean; decidedAt: string | null };

async function deliverDecision(c: C, requestId: string, decidedAt: string | null) {
  if (!decidedAt) return;
  const job = tierRequestMailJob(requestId, decidedAt);
  if (!(await enqueueTierRequestMail(c.env, job))) await flagTierRequestFailure(c.env, job, 'could not queue the delivery');
}

/**
 * "Allow tier requests" (owner rule 2026-11-15, shared-types UPGRADE_MODES):
 * read by every admin; changed with creators:manage, audited with the previous
 * value (Undo sends it back). The answer carries the resulting page mode.
 */
app.get('/tier-requests/settings', async (c) => ok(c, await videos(c, '/tier-requests/settings')));
app.put('/tier-requests/settings', async (c) => {
  need(c, 'creators:manage');
  const input = await body(c);
  if (typeof input.allowed !== 'boolean') return c.json({ success: false, code: 'invalid_request', error: 'allowed (true or false) is required' }, 400);
  const current = await videos<{ allowed: boolean }>(c, '/tier-requests/settings');
  return ok(c, await audited(c, {
    kind: 'tier-request', id: 'settings', action: 'allow-requests',
    details: { allowed: input.allowed, ...(input.undo === true ? { undo: true } : {}) },
    previous: { allowed: current.allowed },
  }, () => videos(c, '/tier-requests/settings', { method: 'PUT', json: { allowed: input.allowed } })));
});
app.get('/tier-requests', async (c) => ok(c, await videos(c, '/tier-requests', { query: c.req.query() })));
app.get('/tier-requests/:id', async (c) => {
  const id = c.req.param('id');
  const [current, audit] = await Promise.all([
    videos<{ request: TierRequestRow }>(c, `/tier-requests/${encodeURIComponent(id)}`),
    readAudit(c.env.REPORTS_DB, { kind: 'tier-request', id, limit: 20 }),
  ]);
  return ok(c, { ...current, audit });
});
app.post('/tier-requests/:id/approve', async (c) => tierChange(c, { op: 'approveRequest', requestId: c.req.param('id') }, (await body(c)).reason));
app.post('/tier-requests/:id/decline', async (c) => {
  need(c, 'creators:manage');
  const id = c.req.param('id');
  const raw = (await body(c)).reason;
  const reason = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, TIER_REQUEST_LIMITS.declineReason.max) : null;
  const { request } = await videos<{ request: TierRequestRow }>(c, `/tier-requests/${encodeURIComponent(id)}`);
  if (request.status !== 'pending') return c.json({ success: false, code: TIER_REQUEST_ERRORS.notPending, error: 'This request was already decided' }, 409);
  const result = await audited(c, {
    kind: 'tier-request', id, action: 'decline',
    details: { userId: request.userId, tierId: request.tierId, ...(reason ? { reason } : {}) },
  }, () => videos<{ request: TierRequestRow }>(c, `/tier-requests/${encodeURIComponent(id)}/decide`, { method: 'POST', json: { decision: 'decline', reason } }));
  await deliverDecision(c, id, result.request.decidedAt);
  return ok(c, result);
});

/**
 * Caption minutes (AUN-CAPTIONS §6, owner decision 2026-11-14): the user's month
 * (tier minutes + grants) and the admin's grants. Reads for every admin; a
 * grant or a revoke needs creators:manage, a reason, and is audited.
 */
app.get('/users/:id/caption-minutes', async (c) => {
  const id = c.req.param('id');
  const [current, audit] = await Promise.all([
    videos<Record<string, unknown>>(c, `/users/${encodeURIComponent(id)}/caption-minutes`),
    readAudit(c.env.REPORTS_DB, { kind: 'user', id, limit: 50 }),
  ]);
  return ok(c, { ...current, audit: audit.filter((e) => e.action === 'caption-grant' || e.action === 'caption-grant-revoke') });
});

app.post('/users/:id/caption-minutes/grants', async (c) => {
  need(c, 'creators:manage');
  const id = c.req.param('id');
  const input = await body(c);
  const details = { minutes: input.minutes, scope: input.scope, reason: typeof input.reason === 'string' ? input.reason.trim() : input.reason };
  return ok(c, await audited(c, { kind: 'user', id, action: 'caption-grant', details }, () =>
    videos(c, `/users/${encodeURIComponent(id)}/caption-minutes/grants`, { method: 'POST', json: details })));
});

app.post('/users/:id/caption-minutes/grants/:grantId/revoke', async (c) => {
  need(c, 'creators:manage');
  const id = c.req.param('id');
  const grantId = c.req.param('grantId');
  const reason = (await body(c)).reason;
  return ok(c, await audited(c, { kind: 'user', id, action: 'caption-grant-revoke', details: { grantId, reason } }, () =>
    videos(c, `/users/${encodeURIComponent(id)}/caption-minutes/grants/${encodeURIComponent(grantId)}/revoke`, { method: 'POST', json: { reason } })));
});

/**
 * Captions & translation settings (AUN-CAPTIONS §10, O2, O4–O7): the caption budget, translation
 * models and DeepL (off by default), inline translation's kill switch, daily fair-use limit and
 * budget, viewer-side titles (off by default) and the platform's Quran edition per language.
 * Reads for every admin; changes need creators:manage and are audited with the previous values.
 */
const CAPTION_LANG = /^[a-z]{2,3}$/;
type CaptionSettingsView = { settings: Record<string, unknown>; editions: Array<{ language: string; id: number; name: string }>; deeplKeySource?: 'admin' | 'binding' | null };

/** The DeepL key's state (never the key); api-videos says whether a deployment AI_KEY_DEEPL secret is the one in use. */
const deeplEnv = (c: C, current?: CaptionSettingsView) => ({ ...c.env, deeplBound: current?.deeplKeySource === 'binding' });

/** What the caption and inline budgets spent today and this month (UTC), from the AI usage the processor records. */
async function captionBudgetSpend(db: Parameters<typeof readAudit>[0], now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const month = `${day.slice(0, 7)}-01`;
  const rows = await db
    .prepare("SELECT feature, SUM(CASE WHEN day = ? THEN usd ELSE 0 END) AS today, SUM(usd) AS month FROM ai_usage_daily WHERE day >= ? AND feature IN ('captions', 'inline_translate') GROUP BY feature")
    .bind(day, month)
    .all<{ feature: string; today: number | null; month: number | null }>();
  const of = (feature: string) => {
    const r = (rows.results ?? []).find((x) => x.feature === feature);
    return { todayUsd: Number(r?.today ?? 0), monthUsd: Number(r?.month ?? 0) };
  };
  return { day, month, captions: of('captions'), inline: of('inline_translate') };
}

app.get('/captions/settings', async (c) => {
  const [current, audit, spend] = await Promise.all([
    videos<CaptionSettingsView>(c, '/captions/settings'),
    readAudit(c.env.REPORTS_DB, { kind: 'captions-settings', id: 'settings', limit: 20 }),
    captionBudgetSpend(c.env.REPORTS_DB).catch((error) => {
      logger.warn('[Captions] Budget spend unreadable', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
  ]);
  const deeplKey = await deeplKeyView(deeplEnv(c, current)).catch((error) => {
    logger.warn('[Captions] DeepL key state unavailable', { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  return ok(c, { ...current, deeplKey, audit, spend });
});

/**
 * The DeepL API key (AUN-CAPTIONS DEEPL-KEY): super admins only. Write-only: the key is sealed into
 * SEARCH_DB service_credentials (lib/deepl-key.ts) and never returned; the page sees last4, the plan
 * (Free for ':fx' keys), who set it and when, and the last /v2/usage test. Every change is audited
 * under captions-settings/deepl-key with the last four characters only.
 */
function needSuperAdmin(c: C) {
  if (!isSuperAdmin(auth(c)?.roles)) throw new Forbidden('creators:manage');
}
const deeplActor = (c: C) => {
  const p = auth(c)?.payload ?? {};
  const name = [p.name, p.display_name, p.displayName, p.properties?.name].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  return { id: actorOf(c), name: name?.trim().slice(0, 120) ?? auth(c)?.email ?? null };
};
const DEEPL_KEY_ERRORS: Record<NonNullable<ReturnType<typeof validateDeeplKey>>, string> = {
  not_text: 'The key must be text',
  length: 'That does not look like a DeepL key (20–200 characters)',
  spaces: 'A key has no spaces or line breaks',
  shape: 'That does not look like a DeepL key',
};
const deeplUnavailable = (c: C) => apiError(c, 503, 'not_configured', { error: 'The DeepL key cannot be stored here (SEARCH_DB is not bound)' });

app.get('/captions/deepl-key', async (c) => {
  if (!c.env.SEARCH_DB) return deeplUnavailable(c);
  const current = await videos<CaptionSettingsView>(c, '/captions/settings');
  return ok(c, { deeplKey: await deeplKeyView(deeplEnv(c, current)) });
});

app.put('/captions/deepl-key', async (c) => {
  needSuperAdmin(c);
  if (!c.env.SEARCH_DB) return deeplUnavailable(c);
  const value = (await body(c)).value;
  const problem = validateDeeplKey(value);
  if (problem) return apiError(c, 400, 'invalid_key', { reason: problem, error: DEEPL_KEY_ERRORS[problem] });
  const before = await deeplKeyView(c.env);
  const plan = deeplPlanOf(String(value));
  const last4 = deeplLast4(String(value));
  // Audited first with last4 and plan only; a failed save drops the row again
  const out = await audited(c, { kind: 'captions-settings', id: 'deepl-key', action: before.set ? 'deepl-key-replace' : 'deepl-key-set', details: { last4, plan }, ...(before.set ? { previous: { last4: before.last4, plan: before.plan } } : {}) }, () =>
    saveDeeplKey(c.env, String(value), deeplActor(c)));
  return ok(c, { deeplKey: out.view, test: out.test });
});

app.post('/captions/deepl-key/test', async (c) => {
  needSuperAdmin(c);
  if (!c.env.SEARCH_DB) return deeplUnavailable(c);
  const out = await testDeeplKey(c.env, deeplActor(c));
  if (!out) return apiError(c, 404, 'not_set', { error: 'No DeepL key is set' });
  await writeAudit(c.env.REPORTS_DB, { kind: 'captions-settings', id: 'deepl-key', action: 'deepl-key-test', actorId: actorOf(c), details: { last4: out.last4, ok: out.test.ok, code: out.test.code } });
  return ok(c, { deeplKey: out.view, test: out.test });
});

app.delete('/captions/deepl-key', async (c) => {
  needSuperAdmin(c);
  if (!c.env.SEARCH_DB) return deeplUnavailable(c);
  const before = await deeplKeyView(c.env);
  if (!before.set) return apiError(c, 404, 'not_set', { error: 'No DeepL key is set' });
  await audited(c, { kind: 'captions-settings', id: 'deepl-key', action: 'deepl-key-remove', details: { last4: before.last4 }, previous: { last4: before.last4, plan: before.plan } }, () => removeDeeplKey(c.env, deeplActor(c)));
  const current = await videos<CaptionSettingsView>(c, '/captions/settings');
  return ok(c, { deeplKey: await deeplKeyView(deeplEnv(c, current)) });
});

/** The settings an edit changes, each with its old and new value (the audit row; the page sends the whole form). */
function captionSettingChanges(before: Record<string, unknown>, patch: unknown): Array<{ path: string; from: unknown; to: unknown }> {
  return captionSettingsPatchPaths(patch)
    .map(([path, to]) => ({ path, from: fieldAt(before, path.split('.')), to }))
    .filter((ch) => JSON.stringify(ch.from) !== JSON.stringify(ch.to));
}

/**
 * Caption settings fields that are also super-admin-only Features page switches (their registry
 * `legacy` path under `captions.`): changing one here needs super admin too, so the old page can't
 * bypass the Features page's rule (viewer caption download, QF terms). Unchanged values pass, as
 * the page sends the whole form.
 */
const SUPER_ADMIN_CAPTION_FIELDS: ReadonlyArray<{ key: FeatureKey; path: string[] }> = FEATURE_REGISTRY
  .filter((d) => d.toggle === 'superAdmin' && d.legacy?.startsWith('captions.'))
  .map((d) => ({ key: d.key, path: d.legacy!.slice('captions.'.length).split('.') }));

function fieldAt(obj: unknown, path: string[]): unknown {
  return path.reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

app.put('/captions/settings', async (c) => {
  need(c, 'creators:manage');
  const patch = await body(c);
  const current = await videos<CaptionSettingsView>(c, '/captions/settings');
  if (!isSuperAdmin(c.get('auth')?.roles ?? [])) {
    const changed = SUPER_ADMIN_CAPTION_FIELDS.find(({ path }) => {
      const next = fieldAt(patch, path);
      return next !== undefined && next !== fieldAt(current.settings, path);
    });
    if (changed) {
      logger.warn('[Captions] Super-admin-only switch change refused', { userId: c.get('auth')?.userId, feature: changed.key });
      return apiError(c, 403, 'forbidden', { feature: changed.key, error: 'Only a super admin can change this' });
    }
  }
  const changes = captionSettingChanges(current.settings, patch);
  if (!changes.length) return ok(c, { settings: current.settings, unchanged: true });
  return ok(c, await audited(c, { kind: 'captions-settings', id: 'settings', action: 'edit', details: { changes }, previous: current.settings }, () =>
    videos(c, '/captions/settings', { method: 'PUT', json: patch })));
});

/** A settings save's wake of the waiting caption jobs (the save notice polls it): every admin reads it. */
app.get('/captions/settings/resume/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return apiError(c, 400, 'invalid_id');
  return ok(c, await videos(c, `/captions/settings/resume/${encodeURIComponent(id)}`));
});

/**
 * Captions jobs view (Operations): every transcription and translation job by state, with
 * today's caption spend against the day's share of the monthly budget. Reads for every admin;
 * Retry, Cancel and Cancel duplicates need creators:manage and are audited.
 */
type CaptionJobsPage = { jobs: unknown[]; dailyCapUsd: number; spentTodayUsd?: number | null } & Record<string, unknown>;
const CAPTION_JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const captionJobId = (c: C) => {
  const id = c.req.param('jobId') ?? '';
  if (!CAPTION_JOB_ID.test(id)) throw new VideosError(400, 'invalid_request', 'Invalid job id');
  return id;
};

app.get('/captions/jobs', async (c) => {
  const query: Record<string, string> = {};
  for (const key of ['filter', 'limit', 'cursor']) {
    const v = c.req.query(key);
    if (v) query[key] = v.slice(0, 400);
  }
  const [page, spend] = await Promise.all([
    videos<CaptionJobsPage>(c, '/captions/jobs', { query }),
    captionSpendToday(c.env.REPORTS_DB).catch((error) => {
      logger.warn('[Content] Caption spend unreadable', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
  ]);
  return ok(c, { ...page, spentTodayUsd: spend ? spend.reservedUsd : null, chargedTodayUsd: spend ? spend.chargedUsd : null });
});

app.post('/captions/jobs/cancel-duplicates', async (c) => {
  need(c, 'creators:manage');
  return ok(c, await audited(c, { kind: 'caption-job', id: 'duplicates', action: 'cancel-duplicates' }, () =>
    videos<{ cancelled: number; skipped: number; remaining: number; jobIds: string[] }>(c, '/captions/jobs/cancel-duplicates', { method: 'POST' })));
});

for (const action of ['cancel', 'retry'] as const) {
  app.post(`/captions/jobs/:jobId/${action}`, async (c) => {
    need(c, 'creators:manage');
    const id = captionJobId(c);
    return ok(c, await audited(c, { kind: 'caption-job', id, action }, () => videos(c, `/captions/jobs/${encodeURIComponent(id)}/${action}`, { method: 'POST' })));
  });
}

/**
 * Shorts jobs (Operations): Short suggestion runs and Shorts exports with the range's numbers, their
 * lists, a job's detail and current-attempt log, its full history, and Retry / Cancel (wiki
 * AUN-SHORTS-SUGGEST, AUN-SHORTS-EXTRACT). Reads for every admin; Retry and Cancel need
 * creators:manage and are audited. The numbers' AI cost comes from REPORTS_DB ai_usage_daily, the
 * same rows as Costs → AI spend.
 */
const SHORTS_JOB_KIND = /^(runs|extracts)$/;
const SHORTS_DAY = /^\d{4}-\d{2}-\d{2}$/;
const shortsJobPath = (c: C) => {
  const kind = c.req.param('kind') ?? '';
  const id = c.req.param('id') ?? '';
  if (!SHORTS_JOB_KIND.test(kind) || !CAPTION_JOB_ID.test(id)) throw new VideosError(400, 'invalid_request', 'Invalid job');
  return { kind, id, path: `/shorts/${kind}/${encodeURIComponent(id)}` };
};
const shortsRangeQuery = (c: C) => {
  const from = c.req.query('from') ?? '';
  const to = c.req.query('to') ?? '';
  if (!SHORTS_DAY.test(from) || !SHORTS_DAY.test(to)) throw new VideosError(400, 'invalid_range', 'from and to are required (YYYY-MM-DD)');
  return { from, to };
};

app.get('/shorts/summary', async (c) => {
  const range = shortsRangeQuery(c);
  const [summary, aiSpend] = await Promise.all([
    videos<Record<string, unknown>>(c, '/shorts/summary', { query: range }),
    loadAiFeatureRange(c.env.REPORTS_DB, 'shorts_suggest', range.from, range.to),
  ]);
  return ok(c, { ...summary, aiSpend });
});

app.get('/shorts/jobs', async (c) => {
  const query: Record<string, string> = { ...shortsRangeQuery(c) };
  for (const key of ['kind', 'state', 'channel', 'limit', 'cursor']) {
    const v = c.req.query(key);
    if (v) query[key] = v.slice(0, 400);
  }
  return ok(c, await videos(c, '/shorts/jobs', { query }));
});

app.get('/shorts/:kind/:id', async (c) => ok(c, await videos(c, shortsJobPath(c).path)));
app.get('/shorts/:kind/:id/log', async (c) => ok(c, await videos(c, `${shortsJobPath(c).path}/log`)));

for (const action of ['cancel', 'retry'] as const) {
  app.post(`/shorts/:kind/:id/${action}`, async (c) => {
    need(c, 'creators:manage');
    const job = shortsJobPath(c);
    const auditId = `${job.kind === 'runs' ? 'suggest' : 'extract'}:${job.id}`;
    return ok(c, await audited(c, { kind: 'shorts-job', id: auditId, action }, () => videos(c, `${job.path}/${action}`, { method: 'POST' })));
  });
}

app.get('/captions/quran-translations/editions', async (c) => {
  const language = c.req.query('language') ?? '';
  if (!CAPTION_LANG.test(language)) return c.json({ success: false, code: 'invalid_request', error: 'A language code is required' }, 400);
  return ok(c, await videos(c, '/captions/quran-translations/editions', { query: { language } }));
});

app.put('/captions/quran-translations/:lang', async (c) => {
  need(c, 'creators:manage');
  const lang = c.req.param('lang');
  if (!CAPTION_LANG.test(lang)) return c.json({ success: false, code: 'invalid_request', error: 'A language code is required' }, 400);
  const id = Number((await body(c)).id);
  const before = (await videos<CaptionSettingsView>(c, '/captions/settings')).editions.find((e) => e.language === lang);
  return ok(c, await audited(c, { kind: 'captions-settings', id: `quran-${lang}`, action: 'quran-edition', details: { language: lang, edition: id }, ...(before ? { previous: { edition: before.id, name: before.name } } : {}) }, () =>
    videos(c, `/captions/quran-translations/${lang}`, { method: 'PUT', json: { id } })));
});

app.delete('/captions/quran-translations/:lang', async (c) => {
  need(c, 'creators:manage');
  const lang = c.req.param('lang');
  if (!CAPTION_LANG.test(lang)) return c.json({ success: false, code: 'invalid_request', error: 'A language code is required' }, 400);
  return ok(c, await audited(c, { kind: 'captions-settings', id: `quran-${lang}`, action: 'quran-edition-reset', details: { language: lang } }, () =>
    videos(c, `/captions/quran-translations/${lang}`, { method: 'DELETE' })));
});

/**
 * One tier (or none) for the selected users. Light work (one D1 batch of at
 * most MAX_BULK_CREATOR_TIER rows), so it runs inline rather than as a queued
 * admin job. Plans first (dry run), audits each user who changes, then
 * applies; a failed apply drops the audit rows again. Super admins are
 * skipped and users already on the tier are left alone, so a retry is safe.
 */
app.post('/creators/tier', async (c) => {
  const input = await body(c);
  return tierChange(c, { op: 'bulk', userIds: input.userIds, tierId: input.tierId }, input.reason);
});

// ---------------------------------------------------------------------------
// Admin jobs: heavy actions (deletes, suspend/ban cascades, transfers, moves)
// run from a queue in api-videos. Failed ones flag the admin here, with Retry.
// ---------------------------------------------------------------------------

/** A CSAM takedown job names the case and the matched URL: only super admins see its details. */
const CSAM_JOB_KINDS = new Set<string>(['csam.contain']);
/** Kinds only a super admin may retry or cancel (shared-types SUPER_ADMIN_ACTION_JOB_KINDS, the same list admin-web uses). */
const SUPER_ADMIN_JOB_KINDS = new Set<string>([...CSAM_JOB_KINDS, ...SUPER_ADMIN_ACTION_JOB_KINDS]);
/** Which jobs the reader's lists and counts hold: not those only super admins see, for anyone else. */
const jobsShown = (c: C): 'all' | 'admins' => (isSuperAdmin(c.get('auth')?.roles) ? 'all' : 'admins');
function redactJob(c: C, job: AdminJob): AdminJob {
  if (!CSAM_JOB_KINDS.has(job.kind) || isSuperAdmin(c.get('auth')?.roles)) return job;
  return {
    ...job,
    params: {},
    result: null,
    lastError: job.lastError ? 'hidden' : null,
    ...(job.log ? { log: job.log.map((line) => (line.error ? { ...line, error: 'hidden' } : line)) } : {}),
  };
}

/** The job, for an action on it: refuses CSAM jobs and social import syncs to anyone but a super admin, then needs the kind's own permissions. */
async function jobForAction(c: C, jobId: string): Promise<AdminJob | Response> {
  const job = await videos<AdminJob>(c, `/jobs/${encodeURIComponent(jobId)}`);
  const superAdmin = isSuperAdmin(c.get('auth')?.roles);
  if (SUPER_ADMIN_JOB_KINDS.has(job.kind) && !superAdmin) return c.json({ success: false, code: 'forbidden', error: 'Super admins only' }, 403);
  // A "Retry all failed" run: only the admin who started it, or a super admin, acts on it
  if (job.kind === RETRY_FAILED_KIND && !superAdmin && job.actorId !== actorOf(c)) return apiError(c, 403, 'forbidden', { error: 'Only the admin who started it' });
  for (const permission of ADMIN_JOB_PERMISSIONS[job.kind] ?? ['content:delete']) need(c, permission);
  return job;
}

const RETRY_FAILED_KIND = 'jobs.retry-failed';

/**
 * The job kinds this admin may retry: the same rule as one job's Retry (jobForAction), kind by kind. "Retry all
 * failed" retries only these, so it never reruns a job the admin's own Retry would refuse.
 */
function retryableKinds(c: C): string[] {
  const roles = auth(c)?.roles;
  const superAdmin = isSuperAdmin(roles);
  return ADMIN_JOB_KINDS.filter((kind) =>
    kind !== RETRY_FAILED_KIND &&
    (superAdmin || !(SUPER_ADMIN_JOB_KINDS.has(kind) || isSuperAdminOnlyJob(kind))) &&
    (ADMIN_JOB_PERMISSIONS[kind] ?? ['content:delete']).every((permission) => hasContentPermission(roles, permission)));
}

type RetryFailedFilter = { kind?: string; targetKind?: string; targetId?: string };
/** The Jobs page's filters a bulk retry keeps to: a job kind, and one target. Null for a kind that is not one. */
function retryFailedFilter(input: Record<string, unknown>): RetryFailedFilter | null {
  const out: RetryFailedFilter = {};
  if (typeof input.kind === 'string' && input.kind) {
    if (!(ADMIN_JOB_KINDS as readonly string[]).includes(input.kind) || input.kind === RETRY_FAILED_KIND) return null;
    out.kind = input.kind;
  }
  if (typeof input.targetKind === 'string' && input.targetKind && typeof input.targetId === 'string' && input.targetId) {
    out.targetKind = input.targetKind;
    out.targetId = input.targetId.slice(0, 200);
  }
  return out;
}
const badFilter = (c: C) => apiError(c, 400, 'invalid_request', { error: 'Unknown job kind' });

app.get('/jobs', async (c) => {
  const out = await videos<{ items: AdminJob[] }>(c, '/jobs', { query: { ...c.req.query(), shown: jobsShown(c) } });
  return ok(c, Array.isArray(out?.items) ? { ...out, items: out.items.map((j) => redactJob(c, j)) } : out);
});
app.get('/jobs/counts', async (c) => ok(c, await videos(c, '/jobs/counts', { query: { shown: jobsShown(c) } })));

// The watchdog for stalled jobs (#2458 review S3; api-videos lib/admin/jobs.ts sweepStalledJobs): every 10 minutes it
// sends an unfinished job whose row stopped moving once more, and stops it as failed if it still does not move. Super
// admins see its last run on Operations › Jobs and can run it now (it acts on jobs of every kind).
app.get('/jobs/watchdog', async (c) => superOnly(c) ?? ok(c, await videos(c, '/jobs/watchdog')));
app.post('/jobs/watchdog', async (c) =>
  superOnly(c) ??
  ok(c, await audited(c, { kind: 'video', id: 'stalled-jobs', action: 'job-watchdog-run', details: {} }, () => videos(c, '/jobs/watchdog', { method: 'POST' }))),
);

// "Retry all failed" (owner, 2026-12-01): the Jobs page's Failed view retries every failed job its filters show, in
// one queued admin job in api-videos (no loop in this request). Only the kinds this admin's own Retry may rerun.
app.get('/jobs/retry-failed/count', async (c) => {
  const filter = retryFailedFilter(c.req.query());
  if (!filter) return badFilter(c);
  const kinds = retryableKinds(c);
  if (!kinds.length) return ok(c, { count: 0 });
  return ok(c, await videos<{ count: number }>(c, '/jobs/retry-failed/count', { query: { ...filter, kinds: kinds.join(',') } as Record<string, string> }));
});
app.post('/jobs/retry-failed', async (c) => {
  const input = await body(c);
  const requestId = typeof input.requestId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(input.requestId) ? input.requestId : null;
  if (!requestId) return apiError(c, 400, 'invalid_request', { error: 'requestId is required' });
  const filter = retryFailedFilter(input);
  if (!filter) return badFilter(c);
  const kinds = retryableKinds(c);
  if (!kinds.length) return apiError(c, 403, 'forbidden', { error: 'No job kinds this admin may retry' });
  return ok(c, await audited(c, { kind: 'video', id: RETRY_FAILED_TARGET_ID, action: 'job-retry-all', details: { requestId, ...filter } }, () =>
    videos<AdminJob>(c, '/jobs/retry-failed', { method: 'POST', json: { requestId, kinds, ...filter } })));
});
app.get('/jobs/retry-failed/:id', async (c) => {
  const job = await jobForAction(c, c.req.param('id'));
  if (job instanceof Response) return job;
  if (job.kind !== RETRY_FAILED_KIND) return apiError(c, 404, 'job_not_found', { error: 'Job not found' });
  return ok(c, await videos<RetryFailedProgress>(c, `/jobs/retry-failed/${encodeURIComponent(job.id)}`));
});
app.get('/jobs/:id', async (c) => {
  const job = await videos<AdminJob>(c, `/jobs/${encodeURIComponent(c.req.param('id'))}`);
  // One only super admins see: as if there were none
  if (job?.kind && isSuperAdminOnlyJob(job.kind) && !isSuperAdmin(c.get('auth')?.roles)) return apiError(c, 404, 'job_not_found', { error: 'Job not found' });
  return ok(c, job?.kind ? redactJob(c, job) : job);
});

app.post('/jobs/:id/retry', async (c) => {
  const jobId = c.req.param('id');
  // Retrying runs the action again: it needs the permissions the action itself needs
  const job = await jobForAction(c, jobId);
  if (job instanceof Response) return job;
  return ok(c, await audited(c, { kind: job.targetKind, id: job.targetId, action: 'job-retry', details: { jobId, jobKind: job.kind } }, () =>
    videos(c, `/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' })));
});

// Stops a job that has not finished (TA-8). The same permissions as starting it again: whoever may
// run the action may stop it. Audited with the status it had.
app.post('/jobs/:id/cancel', async (c) => {
  const jobId = c.req.param('id');
  const job = await jobForAction(c, jobId);
  if (job instanceof Response) return job;
  return ok(c, await audited(c, { kind: job.targetKind, id: job.targetId, action: 'job-cancel', details: { jobId, jobKind: job.kind, status: job.status } }, () =>
    videos(c, `/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' })));
});

// ---------------------------------------------------------------------------
// Live streaming providers (D3): which provider new live streams go to. Reads
// for every admin; changes need live:manage (admins and super admins) and are
// audited with the values they replace, so the page's Undo and the history
// can put them back. Changes apply to new streams within 15 s (api-videos
// cache) and never cut a session that is live.
// ---------------------------------------------------------------------------

interface LiveSettingsView {
  settings: LiveRoutingSettings;
  usage: Record<LiveProviderId, LiveProviderUsage>;
  overrides: LiveChannelOverride[];
}

const LIVE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const badRequest = (c: C, error: string) => c.json({ success: false, code: 'invalid_request', error }, 400);
const liveNote = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : null);

app.get('/live/settings', async (c) => ok(c, await videos<LiveSettingsView>(c, '/live/settings')));

app.get('/live/sessions', async (c) => {
  const q = c.req.query();
  const query: Record<string, string> = {};
  if (q.status === 'active' || q.status === 'recent') query.status = q.status;
  if (isLiveProvider(q.provider)) query.provider = q.provider;
  if (q.limit && /^\d{1,3}$/.test(q.limit)) query.limit = q.limit;
  if (q.offset && /^\d{1,7}$/.test(q.offset)) query.offset = q.offset;
  const page = await videos<{ items?: { stream_id?: string | null }[]; more?: boolean }>(c, '/live/sessions', { query });
  const hidden = await hiddenFrom(c.env.REPORTS_DB as never, auth(c)?.roles, (page.items ?? []).flatMap((s) => (s.stream_id ? [{ type: 'livestream' as const, id: s.stream_id }] : [])));
  return ok(c, hidden.size === 0 ? page : { ...page, items: page.items!.filter((s) => !s.stream_id || !isHiddenItem(hidden, 'livestream', s.stream_id)) });
});

app.get('/live/compare', async (c) => {
  const q = c.req.query();
  const query: Record<string, string> = { tests: q.tests === '1' ? '1' : '0' };
  for (const k of ['from', 'to'] as const) if (q[k] && /^\d{4}-\d{2}-\d{2}$/.test(q[k])) query[k] = q[k];
  return ok(c, await videos(c, '/live/compare', { query }));
});

/** The live streaming changes, newest first (the page's History). */
app.get('/live/audit', async (c) => {
  const limit = pageLimit(c.req.query('limit'), 50);
  return ok(c, { items: await readAudit(c.env.REPORTS_DB, { live: true, limit }) });
});

/** A partial change (mode, split, a provider's toggles or caps, rates, self-hosted options, QoE rate). */
app.put('/live/settings', async (c) => {
  need(c, 'live:manage');
  const patch = cleanLiveRoutingPatch(await body(c));
  if (!patch) return badRequest(c, 'Nothing to change');
  const current = await videos<LiveSettingsView>(c, '/live/settings');
  return ok(c, await audited(c, { kind: 'live-settings', id: 'routing', action: 'edit', details: patch as Record<string, unknown>, previous: livePatchPrevious(current.settings, patch) as Record<string, unknown> }, () =>
    videos(c, '/live/settings', { method: 'PUT', json: patch })));
});

/** Reset to the shipped defaults (audited with the settings it replaced). */
app.delete('/live/settings', async (c) => {
  need(c, 'live:manage');
  const current = await videos<LiveSettingsView>(c, '/live/settings');
  return ok(c, await audited(c, { kind: 'live-settings', id: 'routing', action: 'reset', previous: current.settings as unknown as Record<string, unknown> }, () =>
    videos(c, '/live/settings', { method: 'DELETE' })));
});

app.put('/live/overrides/:channelId', async (c) => {
  need(c, 'live:manage');
  const channelId = c.req.param('channelId');
  const input = await body(c);
  if (!LIVE_ID.test(channelId) || !isLiveProvider(input.provider)) return badRequest(c, 'A channel and a provider (bunny or selfhosted) are required');
  const note = liveNote(input.note);
  const before = (await videos<LiveSettingsView>(c, '/live/settings')).overrides.find((o) => o.channelId === channelId);
  return ok(c, await audited(c, {
    kind: 'live-override', id: channelId, action: 'set',
    details: { provider: input.provider, note },
    previous: { provider: before?.provider ?? null, note: before?.note ?? null },
  }, () => videos(c, `/live/overrides/${encodeURIComponent(channelId)}`, { method: 'PUT', json: { provider: input.provider, note } })));
});

app.delete('/live/overrides/:channelId', async (c) => {
  need(c, 'live:manage');
  const channelId = c.req.param('channelId');
  if (!LIVE_ID.test(channelId)) return badRequest(c, 'Invalid channel');
  const before = (await videos<LiveSettingsView>(c, '/live/settings')).overrides.find((o) => o.channelId === channelId);
  return ok(c, await audited(c, { kind: 'live-override', id: channelId, action: 'remove', previous: { provider: before?.provider ?? null, note: before?.note ?? null } }, () =>
    videos(c, `/live/overrides/${encodeURIComponent(channelId)}`, { method: 'DELETE' })));
});

/** The stream's next session goes to `provider` (null cancels). The audit row gets the previous move once api-videos reports it. */
app.post('/live/streams/:id/move', async (c) => {
  need(c, 'live:manage');
  const id = c.req.param('id');
  const input = await body(c);
  if (!LIVE_ID.test(id) || !(input.provider === null || isLiveProvider(input.provider))) return badRequest(c, 'provider must be bunny, selfhosted or null');
  return ok(c, await audited(c, { kind: 'live-stream', id, action: 'move', details: { provider: input.provider } },
    () => videos<{ previous: LiveProviderId | null; currentProvider: LiveProviderId | null }>(c, `/live/streams/${encodeURIComponent(id)}/move`, { method: 'POST', json: { provider: input.provider } }),
    (out) => ({ provider: out.previous ?? null })));
});

/** End a stuck session (confirmed in the page). Not undoable: the creator starts a new session. */
app.post('/live/sessions/:id/end', async (c) => {
  need(c, 'live:manage');
  const id = c.req.param('id');
  if (!LIVE_ID.test(id)) return badRequest(c, 'Invalid session');
  return ok(c, await audited(c, { kind: 'live-session', id, action: 'end' }, () =>
    videos(c, `/live/sessions/${encodeURIComponent(id)}/end`, { method: 'POST', json: {} })));
});

export default app;
