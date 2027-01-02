/**
 * "Start review": a moderator marks an open report as under review, or puts it back (#2015). While a report
 * about a channel is under review its owner can't hand the channel over (routers/channelReports.router.ts,
 * wiki AUN-CHANNEL-CLAIM §5). A pending report alone blocks nothing: anyone can file one.
 */
import { isSuperAdmin } from '@al-ummah/shared-types';
import { writeAudit } from '../content/audit';
import { OWN_ITEM, OWN_ITEM_MESSAGE, ownItem } from './own-item';
import { DecisionError, itemAndOwner, REPORT_AUDIT_KIND, type DecisionEnv } from './reportDecision';
import { hiddenFrom } from './takedown';
import { logger } from '../logger';
import type { Report } from '../types';
import { discardAudit, settleAudit } from '../audit/settle';

export async function setReportReview(env: DecisionEnv, reportId: string, reviewing: boolean, actorId: string, roles?: readonly unknown[]): Promise<{ report: Report; changed: boolean }> {
  const db = env.REPORTS_DB as unknown as D1Database;
  const read = () => db.prepare('SELECT * FROM reports WHERE id = ?').bind(reportId).first<Report>();
  const report = await read();
  if (!report) throw new DecisionError(404, 'not_found', 'Report not found');
  if ((await hiddenFrom(db as never, roles, [{ type: report.entity_type, id: report.entity_id }])).size > 0) {
    throw new DecisionError(403, 'forbidden', 'The item is under a takedown; only super admins act on it');
  }
  const mine = ownItem({ id: actorId, roles }, (await itemAndOwner(env, report.entity_type, report.entity_id, !isSuperAdmin(roles))).ownerId);
  if (mine.refused) throw new DecisionError(403, OWN_ITEM, OWN_ITEM_MESSAGE);
  const [from, to] = reviewing ? (['pending', 'reviewing'] as const) : (['reviewing', 'pending'] as const);
  // As it is asked to be already (a second click, another moderator): nothing to change or record
  if (report.status === to) return { report, changed: false };
  const closed = () => new DecisionError(409, 'already_closed', 'Report is already closed');
  if (report.status !== from) throw closed();
  const at = new Date().toISOString();
  const audit = await writeAudit(db as never, {
    kind: REPORT_AUDIT_KIND[report.entity_type] ?? 'live-stream',
    // In the history of the ad's campaign, kept with the report
    id: report.entity_type === 'ad' ? report.entity_parent_id ?? report.entity_id : report.entity_id,
    action: reviewing ? 'report-review-start' : 'report-review-stop',
    actorId,
    details: { reportId, reason: report.reason, ...mine.details },
    previous: { status: from },
  }, at);
  try {
    // Only an open report moves; the copy of the moderator's name is refreshed
    const moved = await db
      .prepare('UPDATE reports SET status = ?, moderator_id = ?, moderator_name = NULL, updated_at = ?, meta_synced_at = NULL WHERE id = ? AND status = ?')
      .bind(to, reviewing ? actorId : null, at, reportId, from)
      .run();
    const now = await read();
    if (((moved.meta as { changes?: number } | undefined)?.changes ?? 0) === 0) {
      // Another moderator's change came first: theirs is recorded
      await discardAudit(db as never, audit);
      if (now?.status === to) return { report: now, changed: false };
      throw closed();
    }
    logger.info('[Moderation] Report review', { reportId, entityType: report.entity_type, entityId: report.entity_id, status: to, actorId });
    return { report: now!, changed: true };
  } catch (error) {
    if (!(error instanceof DecisionError)) await settleAudit(db as never, audit, error);
    throw error;
  }
}
