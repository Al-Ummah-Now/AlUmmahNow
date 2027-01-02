/**
 * Reports of our own ads (wiki AUN-ADS §7; docs/features/ads.md): what alerts the team, what a decider sees, and what a
 * decision does. A report alone never stops an ad: anyone could take a sponsor down.
 */
import { adCampaignState, AD_LIMITS, AD_REPORT_AGAIN_SQL, AD_URGENT_REASONS, featureGate, isSuperAdmin, readAdReport, type AdCampaignStatus, type AdLanguage, type AdReasonCode, type AdSponsorKind, type ReportedAdView } from '@al-ummah/shared-types';
import { dropAudit, writeAudit } from '../content/audit';
import { firstThisDay, forgetThisDay } from '../guest-report-limits';
import { logger } from '../logger';
import { flagAdmin, resolveFlags, type ChildSafetyEnv } from '../moderation/childSafety';
import { hasPermission } from '../roles';
import type { D1Database } from '../types';
import { AD_APPROVAL_TYPE, closeAdRequests } from '../workflows/ad-actions';
import { closeStaleRequest } from '../workflows/engine';
import { workflowCtx } from '../../routers/workflows.router';
import { AD_CAMPAIGN_KIND, imagesOrigin, ofSponsorSql, RUNNING_SQL, stopStatement, WAITING_SQL } from './campaigns';

/** Open reports on one version of an ad, in both its languages and from different networks, that alert the admins. */
export const AD_REPORTS_ALERT = 5;

const searchDb = (env: object) => (env as { SEARCH_DB: D1Database }).SEARCH_DB;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Is the `ads` switch on? Null when it can't be read. Ads can be reported only while it is on. */
export const adsOn = (env: object): Promise<boolean | null> =>
  featureGate(env as never, 'ads').then((gate) => gate.on, (error) => {
    logger.warn('[Ads] The switch could not be read', { error: messageOf(error) });
    return null;
  });

export interface ReportedAd {
  campaignId: string;
  revision: number;
  sponsorId: string;
  /** People can have seen it: this version or a later one was approved */
  approved: boolean;
  /** Its campaign shows or will show, in whatever version */
  running: boolean;
}

/** The version a creative belongs to; null when there is no such ad. */
export async function reportedAd(db: D1Database, creativeId: string, now = new Date()): Promise<ReportedAd | null> {
  const row = await db
    .prepare(
      `SELECT v.campaign_id AS campaignId, v.revision, r.sponsor_id AS sponsorId, COALESCE(v.revision <= ad_campaigns.approved_revision, 0) AS approved, (${RUNNING_SQL} AND ad_campaigns.deleted_at IS NULL) AS running
       FROM ad_creatives v JOIN ad_campaign_revisions r ON r.campaign_id = v.campaign_id AND r.revision = v.revision JOIN ad_campaigns ON ad_campaigns.id = v.campaign_id WHERE v.id = ?`,
    )
    .bind(now.toISOString(), creativeId)
    .first<Omit<ReportedAd, 'approved' | 'running'> & { approved: number; running: number }>();
  return row && { ...row, approved: row.approved === 1, running: row.running === 1 };
}

// ---------------------------------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------------------------------

const versionOf = (ad: Pick<ReportedAd, 'campaignId' | 'revision'>) => `${ad.campaignId}:${ad.revision}`;
const manyKey = (ad: ReportedAd) => `ad-reports:${versionOf(ad)}`;
const urgentKey = (ad: ReportedAd) => `ad-report-urgent:${versionOf(ad)}`;
const QUEUE_URL = '/moderation?entity_type=ad';
/** Stored in English; the Errors page has them in Arabic (admin-web needsActionCopy.titles) */
export const AD_ALERT_TITLES = {
  many: `${AD_REPORTS_ALERT} reports about the same ad`,
  urgent: 'An ad was reported as not modest or against Islamic teachings',
} as const;

/** The reason an urgent report is stored under (GuestReportSubmit.ts), which no other reason of an ad has. */
export const AD_URGENT_DB_REASON = 'inappropriate';

/** Open reports of a version: those that count towards the alert (one for each network and day), and the urgent ones. */
async function openReports(env: ChildSafetyEnv, ad: ReportedAd): Promise<{ counted: number; urgent: number }> {
  const { results = [] } = await searchDb(env).prepare('SELECT id FROM ad_creatives WHERE campaign_id = ? AND revision = ?').bind(ad.campaignId, ad.revision).all<{ id: string }>();
  const row = await env.REPORTS_DB
    .prepare(
      `SELECT COUNT(CASE WHEN ${AD_REPORT_AGAIN_SQL} THEN NULL ELSE 1 END) AS counted, COUNT(CASE WHEN reason = ? THEN 1 END) AS urgent
       FROM reports WHERE entity_type = 'ad' AND entity_id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'reviewing')`,
    )
    .bind(AD_URGENT_DB_REASON, JSON.stringify(results.map((r) => r.id)))
    .first<{ counted: number; urgent: number }>();
  return { counted: Number(row?.counted) || 0, urgent: Number(row?.urgent) || 0 };
}

/** Did this network already report this version today? Then its report is kept and doesn't count. Unknown: it counts. */
export const reportedBefore = (db: D1Database, hmacKey: string, ad: ReportedAd, network: string, now: Date): Promise<boolean> =>
  firstThisDay(db, hmacKey, `ad-network|${versionOf(ad)}|${network}`, now).then((first) => !first, (error) => {
    logger.warn('[Ads] Could not tell whether a network reported before', { error: messageOf(error) });
    return false;
  });

/**
 * After a report, while the campaign shows or will show: one item on the Errors page (Needs action) when a version has
 * many, and one at once, at most once a day for a version, when it is said to be immodest or against Islamic teachings.
 */
export async function alertAdReports(env: ChildSafetyEnv, ad: ReportedAd, report: { description: string | null }, hmacKey: string, now = new Date()): Promise<void> {
  if (!ad.running) return;
  const flag = (key: string, title: string) => flagAdmin(env, { key, title, message: 'The ad is still shown. Look at the reports and decide.', itemId: ad.campaignId, itemUrl: QUEUE_URL });
  const chosen = readAdReport(report.description)?.reason;
  const attempt = async (what: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      // The reports are in the queue; the next one tries again
      logger.error('[Ads] An alert about reports could not be raised', { what, campaignId: ad.campaignId, error: messageOf(error) });
    }
  };
  if (chosen && AD_URGENT_REASONS.includes(chosen)) {
    await attempt('urgent', async () => {
      const told = `ad-urgent|${versionOf(ad)}`;
      // Unknown whether it was told today: once too often is better than not at all
      if (!(await firstThisDay(env.REPORTS_DB as never, hmacKey, told, now).catch(() => true))) return;
      await flag(urgentKey(ad), AD_ALERT_TITLES.urgent).catch(async (error) => {
        await forgetThisDay(env.REPORTS_DB as never, hmacKey, told, now).catch(() => undefined);
        throw error;
      });
    });
  }
  await attempt('many', async () => {
    if ((await openReports(env, ad)).counted >= AD_REPORTS_ALERT) await flag(manyKey(ad), AD_ALERT_TITLES.many);
  });
}

/** After a decision: an alert goes when what raised it is decided. */
export async function settleAdAlerts(env: ChildSafetyEnv, creativeIds: readonly string[]): Promise<void> {
  const versions = new Map<string, ReportedAd>();
  try {
    for (const id of new Set(creativeIds)) {
      const ad = await reportedAd(searchDb(env), id);
      if (ad) versions.set(versionOf(ad), ad);
    }
    const done: string[] = [];
    for (const ad of versions.values()) {
      const open = await openReports(env, ad);
      if (open.counted < AD_REPORTS_ALERT) done.push(manyKey(ad));
      if (!open.urgent) done.push(urgentKey(ad));
    }
    if (done.length) await resolveFlags(env, done);
  } catch (error) {
    logger.warn('[Ads] The alerts about reports could not be closed', { creativeIds, error: messageOf(error) });
  }
}

// ---------------------------------------------------------------------------------------------------
// What a decider sees and may do
// ---------------------------------------------------------------------------------------------------

/** They made the campaign, wrote this version or one before it, or approved this one. */
const OWN_SQL = `(c.created_by = ?2 OR (c.approved_revision = a.revision AND c.approved_by = ?2)
  OR EXISTS (SELECT 1 FROM ad_campaign_revisions v WHERE v.campaign_id = c.id AND v.revision <= a.revision AND v.created_by = ?2)
  OR EXISTS (SELECT 1 FROM workflow_requests w JOIN workflow_steps s ON s.request_id = w.id
             WHERE w.target_kind = '${AD_CAMPAIGN_KIND}' AND w.target_id = c.id AND w.status = 'applied' AND json_extract(w.payload, '$.revision') = a.revision AND s.kind = 'approve' AND s.actor = ?2))`;

/** Did they write or approve the version that was reported? */
export async function isOwnAd(db: D1Database, creativeId: string, userId: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS own FROM ad_creatives a JOIN ad_campaigns c ON c.id = a.campaign_id WHERE a.id = ?1 AND ${OWN_SQL}`).bind(creativeId, userId).first<{ own: number }>());
}

export interface Decider {
  userId: string;
  roles: readonly unknown[] | undefined;
}

interface ReportedRow {
  campaign_id: string;
  revision: number;
  language: AdLanguage;
  sponsor: string;
  paid_by: string | null;
  headline: string;
  body: string | null;
  alt: string;
  image_key: string;
  link_url: string;
  status: AdCampaignStatus;
  newest: number;
  approved_revision: number | null;
  starts_at: string | null;
  ends_at: string | null;
  deleted_at: string | null;
  waiting: number;
  own: number;
}

/** The reported version as people saw it, for whoever decides the report: nothing that only the Ads pages say. Null when there is no such ad. */
export async function reportedAdView(env: object, creativeId: string, reader: Decider, now = Date.now()): Promise<ReportedAdView | null> {
  const r = await searchDb(env)
    .prepare(
      `SELECT a.campaign_id, a.revision, a.language, CASE a.language WHEN 'ar' THEN r.sponsor_name_ar ELSE r.sponsor_name_en END AS sponsor, CASE a.language WHEN 'ar' THEN r.paid_by_ar ELSE r.paid_by_en END AS paid_by,
              a.headline, a.body, a.alt, r.image_key, r.link_url, c.status, c.revision AS newest, c.approved_revision, c.starts_at, c.ends_at, c.deleted_at,
              ${WAITING_SQL.replaceAll('ad_campaigns.', 'c.')} AS waiting, ${OWN_SQL} AS own
       FROM ad_creatives a JOIN ad_campaign_revisions r ON r.campaign_id = a.campaign_id AND r.revision = a.revision JOIN ad_campaigns c ON c.id = a.campaign_id WHERE a.id = ?1`,
    )
    .bind(creativeId, reader.userId)
    .first<ReportedRow>();
  if (!r) return null;
  const state = adCampaignState({ status: r.status, startsAt: r.starts_at, endsAt: r.ends_at }, now);
  return {
    campaignId: r.campaign_id,
    revision: r.revision,
    language: r.language,
    sponsor: r.sponsor,
    paidBy: r.paid_by,
    headline: r.headline,
    body: r.body,
    alt: r.alt,
    imageUrl: `${imagesOrigin(env)}${r.image_key}`,
    linkUrl: r.link_url,
    showing: !r.deleted_at && (state === 'showing' || state === 'scheduled') ? r.approved_revision : null,
    waiting: r.waiting ? r.newest : null,
    own: r.own === 1,
    canOpen: hasPermission(reader.roles as readonly string[] | undefined, 'ads:read'),
  };
}

/** For the report's page: the ad, and whether the reader has to leave its reports to someone else. Never throws. */
export async function adForReport(env: object, type: string, id: string, reader: Decider): Promise<{ ad: ReportedAdView | null; ownAd: boolean }> {
  if (type !== 'ad') return { ad: null, ownAd: false };
  const ad = await reportedAdView(env, id, reader).catch((error) => {
    logger.warn('[Ads] The reported ad could not be read', { error: messageOf(error) });
    return null;
  });
  return { ad, ownAd: !!ad?.own && !isSuperAdmin(reader.roles) };
}

// ---------------------------------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------------------------------

/** The note of a decision is the reason of the stop, so it has that one's limit. */
export const AD_DECISION_NOTE_MAX = AD_LIMITS.reason;

const changes = (r: unknown) => Number((r as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
const AFTER_REPORT: AdReasonCode = 'after_report';

/** The campaigns a decision is about: the reported one, or all of the sponsor that was refused. */
const aboutSql = (ad: ReportedAd, action: string) => (action === 'banned' ? { where: ofSponsorSql('?'), args: [ad.sponsorId, ad.sponsorId] } : { where: 'ad_campaigns.id = ?', args: [ad.campaignId] });

interface OpenReport {
  id: string;
  entity_type: 'ad';
  entity_id: string;
  status: 'pending' | 'reviewing';
}

/** The other open reports that the same decision answers: about any version of the campaigns it stops. */
export async function openReportsBeside(env: ChildSafetyEnv, creativeId: string, action: string, except: readonly string[]): Promise<OpenReport[]> {
  const ad = await reportedAd(searchDb(env), creativeId);
  if (!ad) return [];
  const { where, args } = aboutSql(ad, action);
  const { results: creatives = [] } = await searchDb(env).prepare(`SELECT a.id FROM ad_creatives a JOIN ad_campaigns ON ad_campaigns.id = a.campaign_id WHERE ${where}`).bind(...args).all<{ id: string }>();
  const { results = [] } = await env.REPORTS_DB
    .prepare(
      `SELECT id, entity_type, entity_id, status FROM reports WHERE entity_type = 'ad' AND entity_id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'reviewing')
       ORDER BY created_at LIMIT 500`,
    )
    .bind(JSON.stringify(creatives.map((c) => c.id)), JSON.stringify(except))
    .all<OpenReport>();
  return results;
}

/** A super admin dismisses reports about an ad they wrote or approved: the history says so. Returns the undo. */
export async function noteOwnDismissal(env: ChildSafetyEnv, p: { creativeId: string; actorId: string; notes: string | null; reportIds: readonly string[] }): Promise<() => Promise<void>> {
  const ad = await reportedAd(searchDb(env), p.creativeId);
  const id = await writeAudit(env.REPORTS_DB as never, { kind: AD_CAMPAIGN_KIND, id: ad?.campaignId ?? p.creativeId, action: 'ads.report-dismiss-own', actorId: p.actorId, details: { version: ad?.revision, reason: p.notes, reportIds: p.reportIds } });
  return () => dropAll(env, [id]);
}

/**
 * `removed` stops the campaign. `banned` refuses the sponsor and stops every campaign of theirs that shows or will show.
 * A request that waits for approval is closed with it, or the ad would start although its report says that it was stopped.
 * `changed: false` when it was so already. Audited first, as on the Ads page; the rows are dropped when nothing changed.
 */
export async function decideOnAd(
  env: ChildSafetyEnv,
  p: { creativeId: string; action: string; notes: string | null; actorId: string; reportIds: readonly string[] },
): Promise<{ found: boolean; changed: boolean; note: string }> {
  const db = searchDb(env);
  const ad = await reportedAd(db, p.creativeId);
  if (!ad) return { found: false, changed: false, note: '' };
  if (p.action !== 'removed' && p.action !== 'banned') throw new Error(`An ad has no outcome ${p.action}`);
  const reason = p.notes ?? AFTER_REPORT;
  const details = { reason, source: 'report', reportIds: p.reportIds };
  const refuse = p.action === 'banned';
  const sponsor = refuse ? await db.prepare('SELECT name_en, kind, refused_at FROM ad_sponsors WHERE id = ?').bind(ad.sponsorId).first<{ name_en: string; kind: AdSponsorKind; refused_at: string | null }>() : null;
  if (refuse && !sponsor) return { found: false, changed: false, note: '' };
  const { where, args } = aboutSql(ad, p.action);

  // Nothing of it runs, so the stop below changes nothing that would make a waiting request stale. Closed first: one that
  // is approved in this moment is then found running
  const closed = !refuse && !ad.running ? await closeWaitingRequest(env, ad.campaignId, { actor: p.actorId, note: reason }) : false;

  const at = new Date().toISOString();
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
    return { found: true, changed: changed || closed, note: refuse ? 'Sponsor refused and its campaigns stopped' : changed ? 'Campaign stopped' : 'Its request for approval was closed' };
  } catch (error) {
    await dropAll(env, audits);
    throw error;
  }
}

/** Throws when it is still open afterwards: the report then stays open too. */
async function closeWaitingRequest(env: ChildSafetyEnv, campaignId: string, by: { actor: string; note: string }): Promise<boolean> {
  const closed = await closeStaleRequest(workflowCtx(env as never), AD_APPROVAL_TYPE, AD_CAMPAIGN_KIND, campaignId, by);
  if (!closed && (await searchDb(env).prepare(`SELECT 1 AS x FROM ad_campaigns WHERE id = ? AND ${WAITING_SQL}`).bind(campaignId).first<{ x: number }>())) throw new Error('The request is being decided right now');
  return closed;
}

/** The change is made by now: failing here must not undo its history. */
async function closeWaiting(env: ChildSafetyEnv, where: string, args: readonly string[]): Promise<void> {
  try {
    const { results = [] } = await searchDb(env).prepare(`SELECT id FROM ad_campaigns WHERE ${where} AND ${WAITING_SQL}`).bind(...args).all<{ id: string }>();
    await closeAdRequests(workflowCtx(env as never), results.map((r) => r.id));
  } catch (error) {
    logger.error('[Ads] The requests of stopped campaigns stayed open', { error: messageOf(error) });
  }
}

async function dropAll(env: ChildSafetyEnv, audits: readonly string[]): Promise<void> {
  for (const id of audits) await dropAudit(env.REPORTS_DB as never, id).catch((error) => logger.error('[Ads] An audit row of a change that was not made stayed', { id, error: String(error) }));
}
