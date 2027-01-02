/**
 * Reports of our own ads (wiki AUN-ADS §7; docs/features/ads.md): the alert when one version has many, and what a decision
 * does. A report alone never stops an ad: anyone could take a sponsor down.
 */
import { featureGate, type AdReasonCode, type AdSponsorKind } from '@al-ummah/shared-types';
import { dropAudit, writeAudit } from '../content/audit';
import { logger } from '../logger';
import { flagAdmin, resolveFlags, type ChildSafetyEnv } from '../moderation/childSafety';
import type { D1Database } from '../types';
import { closeAdRequests } from '../workflows/ad-actions';
import { workflowCtx } from '../../routers/workflows.router';
import { AD_CAMPAIGN_KIND, ofSponsorSql, RUNNING_SQL, stopStatement, WAITING_SQL } from './campaigns';

/** Open reports on one version of an ad, in both its languages, that alert the admins. */
export const AD_REPORTS_ALERT = 5;

/** Can ads be reported? Only while the `ads` switch is on; false when it can't be read. */
export const adsOn = (env: object): Promise<boolean> =>
  featureGate(env as never, 'ads').then((gate) => gate.on, (error) => {
    logger.warn('[Ads] The switch could not be read; no reports of ads', { error: error instanceof Error ? error.message : String(error) });
    return false;
  });

export interface ReportedAd {
  campaignId: string;
  revision: number;
  sponsorId: string;
}

/** The version a creative belongs to; null when there is no such ad. */
export const reportedAd = (db: D1Database, creativeId: string): Promise<ReportedAd | null> =>
  db
    .prepare('SELECT c.campaign_id AS campaignId, c.revision, r.sponsor_id AS sponsorId FROM ad_creatives c JOIN ad_campaign_revisions r ON r.campaign_id = c.campaign_id AND r.revision = c.revision WHERE c.id = ?')
    .bind(creativeId)
    .first<ReportedAd>();

const alertKey = (ad: ReportedAd) => `ad-reports:${ad.campaignId}:${ad.revision}`;

async function openReports(env: ChildSafetyEnv, ad: ReportedAd): Promise<number> {
  const { results = [] } = await (env.SEARCH_DB as unknown as D1Database).prepare('SELECT id FROM ad_creatives WHERE campaign_id = ? AND revision = ?').bind(ad.campaignId, ad.revision).all<{ id: string }>();
  const row = await env.REPORTS_DB
    .prepare("SELECT COUNT(*) AS n FROM reports WHERE entity_type = 'ad' AND entity_id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'reviewing')")
    .bind(JSON.stringify(results.map((r) => r.id)))
    .first<{ n: number }>();
  return Number(row?.n) || 0;
}

/** After a report: one item on the Errors page (Needs action) for the version. One key, so more reports make no second item. */
export async function alertAdReports(env: ChildSafetyEnv, ad: ReportedAd): Promise<void> {
  try {
    if ((await openReports(env, ad)) < AD_REPORTS_ALERT) return;
    await flagAdmin(env, { key: alertKey(ad), title: 'An ad has many reports', message: 'Several people reported the same ad. It is still shown: look at it and decide.', itemId: ad.campaignId, itemUrl: '/moderation?entity_type=ad' });
  } catch (error) {
    // The reports are in the queue; the next one tries again
    logger.error('[Ads] The alert about reports could not be raised', { campaignId: ad.campaignId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** After a decision: the alert goes when the version has fewer open reports than raise it. */
export async function settleAdAlert(env: ChildSafetyEnv, creativeId: string): Promise<void> {
  try {
    const ad = await reportedAd(env.SEARCH_DB as unknown as D1Database, creativeId);
    if (ad && (await openReports(env, ad)) < AD_REPORTS_ALERT) await resolveFlags(env, [alertKey(ad)]);
  } catch (error) {
    logger.warn('[Ads] The alert about reports could not be closed', { creativeId, error: error instanceof Error ? error.message : String(error) });
  }
}

const changes = (r: unknown) => Number((r as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
const AFTER_REPORT: AdReasonCode = 'after_report';

/**
 * `removed` stops the campaign. `banned` refuses the sponsor and stops every campaign of theirs that shows or will show.
 * `changed: false` when it was so already. Audited first, as on the Ads page; the rows are dropped when nothing changed.
 */
export async function decideOnAd(
  env: ChildSafetyEnv,
  p: { creativeId: string; action: string; notes: string | null; actorId: string; reportIds: readonly string[] },
): Promise<{ found: boolean; changed: boolean; note: string }> {
  const db = env.SEARCH_DB as unknown as D1Database;
  const ad = await reportedAd(db, p.creativeId);
  if (!ad) return { found: false, changed: false, note: '' };
  if (p.action !== 'removed' && p.action !== 'banned') throw new Error(`An ad has no outcome ${p.action}`);
  const at = new Date().toISOString();
  const reason = p.notes ?? AFTER_REPORT;
  const details = { reason, source: 'report', reportIds: p.reportIds };
  const refuse = p.action === 'banned';
  const sponsor = refuse ? await db.prepare('SELECT name_en, kind, refused_at FROM ad_sponsors WHERE id = ?').bind(ad.sponsorId).first<{ name_en: string; kind: AdSponsorKind; refused_at: string | null }>() : null;
  if (refuse && !sponsor) return { found: false, changed: false, note: '' };
  const where = refuse ? ofSponsorSql('?') : 'ad_campaigns.id = ?';
  const args = refuse ? [ad.sponsorId, ad.sponsorId] : [ad.campaignId];
  const { results: running = [] } = await db.prepare(`SELECT id FROM ad_campaigns WHERE ${where} AND ${RUNNING_SQL}`).bind(...args, at).all<{ id: string }>();

  const audits: string[] = [];
  const reports = env.REPORTS_DB as never;
  try {
    if (sponsor && !sponsor.refused_at) audits.push(await writeAudit(reports, { kind: 'ad-sponsor', id: ad.sponsorId, action: 'ads.sponsor-refuse', actorId: p.actorId, details: { ...details, name: sponsor.name_en } }));
    for (const { id } of running) audits.push(await writeAudit(reports, { kind: AD_CAMPAIGN_KIND, id, action: 'ads.campaign-stop', actorId: p.actorId, details }));
    const done = await db.batch([
      ...(refuse
        ? [db.prepare('UPDATE ad_sponsors SET refused_at = ?, refused_by = ?, refuse_reason = ?, updated_at = ? WHERE id = ? AND refused_at IS NULL').bind(at, p.actorId, reason, at, ad.sponsorId)]
        : []),
      stopStatement(db, { where, args }, { actor: p.actorId, reason, at }),
    ]);
    const changed = done.some((r) => changes(r) > 0);
    if (!changed) await dropAll(env, audits);
    else await closeWaiting(env, where, args);
    return { found: true, changed, note: refuse ? 'Sponsor refused and its campaigns stopped' : 'Campaign stopped' };
  } catch (error) {
    await dropAll(env, audits);
    throw error;
  }
}

/** The change is made by now: failing here must not undo its history. */
async function closeWaiting(env: ChildSafetyEnv, where: string, args: readonly string[]): Promise<void> {
  try {
    const { results = [] } = await (env.SEARCH_DB as unknown as D1Database).prepare(`SELECT id FROM ad_campaigns WHERE ${where} AND ${WAITING_SQL}`).bind(...args).all<{ id: string }>();
    await closeAdRequests(workflowCtx(env as never), results.map((r) => r.id));
  } catch (error) {
    logger.error('[Ads] The requests of stopped campaigns stayed open', { error: error instanceof Error ? error.message : String(error) });
  }
}

async function dropAll(env: ChildSafetyEnv, audits: readonly string[]): Promise<void> {
  for (const id of audits) await dropAudit(env.REPORTS_DB as never, id).catch((error) => logger.error('[Ads] An audit row of a change that was not made stayed', { id, error: String(error) }));
}
