/**
 * Admin app alerts about the queues other than video review: overdue reports, a part of the site down, costs heading
 * over budget, approvals waiting for the person. Each is a switch a staff member turns on for themselves.
 *
 * Checked every 5 minutes. A person hears about what is new since they were last told, at most once an hour per kind;
 * the site being down is told at once. Their role is read again at every check. The text is a fixed sentence with no
 * names or figures (shared-types staff-alerts.ts); the processor writes and sends it.
 *
 * The two about the review queue are switches here too; the processor sends them as things happen (its
 * review-alerts/consumer.ts), so nothing here checks them.
 */
import { REPORT_OVERDUE_HOURS, REVIEW_PUSH_KINDS, STAFF_ALERT_KINDS, WORKFLOW_OPEN_DOMAINS, isReviewer, type AdminPushKind, type ReviewPushKind, type StaffAlertKind, type StaffAlertRequest, type StaffAlertResult } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { noCaseAboutSql } from './csam';
import { logger } from './logger';
import { callProcessor } from './processor-client';
import { hasAdminRole, hasModeratorRole, hasPermission } from './roles';

const HOUR_MS = 3_600_000;

export const ADMIN_PUSH_KINDS = [...REVIEW_PUSH_KINDS, ...STAFF_ALERT_KINDS] as const;

const isReviewKind = (kind: AdminPushKind): kind is ReviewPushKind => (REVIEW_PUSH_KINDS as readonly string[]).includes(kind);

/** Reviewers without another staff role have the first two only, and set them under /api/review/alerts/app. */
export function allowedPushAlerts(roles: readonly string[]): AdminPushKind[] {
  return ADMIN_PUSH_KINDS.filter((kind) => {
    switch (kind) {
      case 'review_waiting':
      case 'review_decided': return isReviewer(roles);
      case 'overdue_reports': return hasModeratorRole(roles);
      case 'site_down': return hasPermission(roles, 'status:manage');
      case 'costs': return hasPermission(roles, 'ops:read');
      case 'approvals': return hasAdminRole(roles);
    }
  });
}

/** What is there now: whether any of it is past `seen`, and the `seen` that covers it all. */
interface News { isNew: boolean; seen: string }

/** Rows with a rising mark (a time, a sequence number): news when the highest is past `seen`. */
async function past(db: AdminBindings['REPORTS_DB'], sql: string, binds: unknown[], seen: string): Promise<News> {
  const top = (await db.prepare(sql).bind(...binds).first<{ top: string | null }>())?.top;
  return top && top > seen ? { isNew: true, seen: top } : { isNew: false, seen };
}

const READ: Readonly<Record<StaffAlertKind, (env: AdminBindings, userId: string, seen: string, now: number) => Promise<News>>> = {
  // Child safety has its own path and is never told here
  overdue_reports: (env, _userId, seen, now) =>
    past(env.REPORTS_DB, `SELECT MAX(datetime(r.created_at)) AS top FROM reports r WHERE r.status IN ('pending', 'reviewing') AND r.reason <> 'child_safety'
      AND datetime(r.created_at) <= datetime(?) AND ${noCaseAboutSql('r')}`, [new Date(now - REPORT_OVERDUE_HOURS * HOUR_MS).toISOString()], seen),

  // alert_open is the status worker's own word for an outage: confirmed by a second check, and not planned maintenance
  site_down: async (env, _userId, seen) => {
    if (!env.STATUS_DB) return { isNew: false, seen };
    const { results } = await env.STATUS_DB.prepare('SELECT component FROM component_state WHERE alert_open = 1 ORDER BY component').all<{ component: string }>();
    const down = (results ?? []).map((row) => row.component);
    const known = new Set(seen.split(','));
    return { isNew: down.some((component) => !known.has(component)), seen: down.join(',') };
  },

  // The hourly cost check stores one event per month (lib/cost-alert-mail.ts); padded so the text compares as a number
  costs: (env, _userId, seen) =>
    past(env.REPORTS_DB, "SELECT printf('%016d', seq) AS top FROM admin_notifications WHERE category = 'costs' AND event_key GLOB 'ops-cost:projected:*' ORDER BY seq DESC LIMIT 1", [], seen),

  approvals: async (env, userId, seen) =>
    env.SEARCH_DB
      ? past(env.SEARCH_DB, `SELECT MAX(i.created_at) AS top FROM workflow_inbox i JOIN workflow_requests r ON r.id = i.request_id
          WHERE i.user_id = ? AND r.domain IN (${WORKFLOW_OPEN_DOMAINS.map(() => '?').join(', ')})`, [userId, ...WORKFLOW_OPEN_DOMAINS], seen)
      : { isNew: false, seen },
};

/** The switches this person may have, and which are on. */
export async function pushAlertSwitches(env: AdminBindings, userId: string, roles: readonly string[]): Promise<Partial<Record<AdminPushKind, boolean>>> {
  const { results } = await env.REPORTS_DB.prepare(`SELECT kind FROM admin_push_alerts WHERE user_id = ? AND enabled = 1
    UNION ALL SELECT kind FROM admin_review_push WHERE user_id = ? AND enabled = 1`).bind(userId, userId).all<{ kind: AdminPushKind }>();
  const on = new Set((results ?? []).map((row) => row.kind));
  return Object.fromEntries(allowedPushAlerts(roles).map((kind) => [kind, on.has(kind)]));
}

/** On: what is already there is not news. `sent_at` stays, so off and on again does not bring a second alert in the hour. */
export async function setPushAlert(env: AdminBindings, userId: string, kind: AdminPushKind, enabled: boolean, now = Date.now()): Promise<void> {
  if (isReviewKind(kind)) {
    await env.REPORTS_DB.prepare(`INSERT INTO admin_review_push (user_id, kind, enabled) VALUES (?, ?, ?)
      ON CONFLICT (user_id, kind) DO UPDATE SET enabled = excluded.enabled`).bind(userId, kind, Number(enabled)).run();
    return;
  }
  if (!enabled) {
    await env.REPORTS_DB.prepare('UPDATE admin_push_alerts SET enabled = 0 WHERE user_id = ? AND kind = ?').bind(userId, kind).run();
    return;
  }
  const { seen } = await READ[kind](env, userId, '', now);
  await env.REPORTS_DB.prepare(`INSERT INTO admin_push_alerts (user_id, kind, enabled, seen) VALUES (?, ?, 1, ?)
    ON CONFLICT (user_id, kind) DO UPDATE SET enabled = 1, seen = excluded.seen WHERE enabled = 0`).bind(userId, kind, seen).run();
}

interface AlertRow { user_id: string; kind: StaffAlertKind; seen: string; sent_at: number; role: string }

/** Moves the row on only if nobody else has since it was read: one check sends an alert, not two. */
async function move(db: AdminBindings['REPORTS_DB'], row: AlertRow, to: { seen: string; sentAt: number }): Promise<boolean> {
  const result = await db.prepare('UPDATE admin_push_alerts SET seen = ?, sent_at = ? WHERE user_id = ? AND kind = ? AND enabled = 1 AND seen = ? AND sent_at = ?')
    .bind(to.seen, to.sentAt, row.user_id, row.kind, row.seen, row.sent_at).run();
  return Number((result.meta as { changes?: number } | undefined)?.changes) > 0;
}

async function checkOne(env: AdminBindings, row: AlertRow, now: number): Promise<void> {
  const news = await READ[row.kind](env, row.user_id, row.seen, now);
  if (!news.isNew) {
    // A part of the site that is back can be news again later
    if (news.seen !== row.seen) await move(env.REPORTS_DB, row, { seen: news.seen, sentAt: row.sent_at });
    return;
  }
  if (row.kind !== 'site_down' && now - row.sent_at < HOUR_MS) return;
  if (!(await move(env.REPORTS_DB, row, { seen: news.seen, sentAt: now }))) return;
  const back = () => move(env.REPORTS_DB, { ...row, seen: news.seen, sent_at: now }, { seen: row.seen, sentAt: row.sent_at });
  try {
    const request: StaffAlertRequest = { kind: row.kind, userId: row.user_id };
    const { status, body } = await callProcessor<StaffAlertResult>(env, '/internal/staff-alerts', 'POST', request);
    // No device took it, but one may at the next check
    if (status !== 200 || (body.sent === 0 && body.failed > 0)) await back();
  } catch (error) {
    await back();
    throw error;
  }
}

export async function sendPushAlerts(env: AdminBindings, now: number): Promise<void> {
  const { results } = await env.REPORTS_DB.prepare(`SELECT a.user_id, a.kind, a.seen, a.sent_at, s.role FROM admin_push_alerts a
    JOIN admin_staff s ON s.user_id = a.user_id WHERE a.enabled = 1 AND s.active = 1`).all<AlertRow>();
  for (const row of results ?? []) {
    if (!allowedPushAlerts([row.role]).includes(row.kind)) continue;
    try {
      await checkOne(env, row, now);
    } catch (error) {
      logger.error('[PushAlerts] Alert not sent; the next check tries again', { userId: row.user_id, kind: row.kind, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
