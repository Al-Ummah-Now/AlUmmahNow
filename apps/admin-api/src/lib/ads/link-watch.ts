/**
 * The daily look at the links of the ads that show (wiki AUN-ADS §9; docs/features/ads.md §Links). A link that fails two days
 * in a row, or that now leads to another site, stops the campaign and alerts the admins: nobody from outside can cause
 * that, unlike a report. `dns_failed`, and our own checker not answering, say nothing about the page and never count.
 */
import type { AdLinkCheck, AdReasonCode, AdSponsorKind } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { dropAudit, writeAudit } from '../content/audit';
import { callVideos, type VideosClientEnv } from '../content/videosClient';
import { logger } from '../logger';
import { flagAdmin, resolveFlags, type ChildSafetyEnv } from '../moderation/childSafety';
import type { D1Database } from '../types';
import { closeAdRequests } from '../workflows/ad-actions';
import { workflowCtx } from '../../routers/workflows.router';
import { adsOn } from './reports';
import { AD_CAMPAIGN_KIND, stopStatement } from './campaigns';

const FAILURES_TO_STOP = 2;
/** Looked at once a day: a job that runs twice, or again after a failure, must not count one bad day as two */
const AGAIN_AFTER_MS = 20 * 3_600_000;
/** An older bad day is not the day before: the switch was off, or nights were missed */
const IN_A_ROW_MS = 48 * 3_600_000;
const AT_ONCE = 5;
const REASON: AdReasonCode = 'link_failed';
const alertKey = (campaignId: string) => `ad-link:${campaignId}`;
const changes = (r: unknown) => Number((r as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);

interface Live {
  id: string;
  approved_revision: number;
  link_failures: number;
  link_checked_at: string | null;
  link_url: string;
  sponsor_website: string;
  sponsor_kind: AdSponsorKind;
}

type Env = AdminBindings & VideosClientEnv;

async function lookAt(env: Env, db: D1Database, c: Live, at: string): Promise<'works' | 'failed' | 'stopped' | 'unknown'> {
  const check = await callVideos<AdLinkCheck>(env, '/ads/link-check', { method: 'POST', json: { url: c.link_url, website: c.sponsor_website, kind: c.sponsor_kind } });
  const problem = check.ok === false ? check.problem : null;
  if (problem === 'dns_failed') return 'unknown';
  const inARow = Date.parse(at) - Date.parse(c.link_checked_at ?? '') <= IN_A_ROW_MS;
  const failures = !problem ? 0 : (inARow ? c.link_failures : 0) + 1;
  // Only what was looked at: not a version approved meanwhile, nor one someone stopped. An edit that is open stays valid
  const noted = await db
    .prepare("UPDATE ad_campaigns SET link_checked_at = ?, link_failures = ?, link_problem = ? WHERE id = ? AND status = 'approved' AND approved_revision = ? AND link_checked_at IS ?")
    .bind(at, failures, problem, c.id, c.approved_revision, c.link_checked_at)
    .run();
  if (!changes(noted)) return 'unknown';
  if (!problem) {
    if (!c.link_checked_at || c.link_failures) await resolveFlags(env as unknown as ChildSafetyEnv, [alertKey(c.id)]);
    return 'works';
  }
  if (failures < FAILURES_TO_STOP && problem !== 'other_domain') return 'failed';

  const audit = await writeAudit(env.REPORTS_DB, { kind: AD_CAMPAIGN_KIND, id: c.id, action: 'ads.campaign-stop', actorId: 'system', details: { reason: REASON, problem } });
  try {
    const stopped = await stopStatement(db, { where: 'ad_campaigns.id = ? AND ad_campaigns.approved_revision = ?', args: [c.id, c.approved_revision] }, { actor: 'system', reason: REASON, at }).run();
    if (!changes(stopped)) {
      await dropAudit(env.REPORTS_DB, audit);
      return 'unknown';
    }
  } catch (error) {
    await dropAudit(env.REPORTS_DB, audit).catch(() => undefined);
    throw error;
  }
  await closeAdRequests(workflowCtx(env as never), [c.id]);
  await flagAdmin(env as unknown as ChildSafetyEnv, {
    key: alertKey(c.id),
    title: 'An ad was stopped: its link does not work',
    message: 'The daily check could not open the page of this ad, or it now leads to another site. The ad no longer shows. Ask the sponsor, correct the link and send the ad for approval again.',
    itemId: c.id,
    itemUrl: `/ads/${c.id}`,
  });
  return 'stopped';
}

export async function watchAdLinks(env: Env, now: number): Promise<{ looked: number; stopped: number }> {
  const db = env.SEARCH_DB as D1Database | undefined;
  // Nobody sees the ads while the switch is off. Unknown: not tonight, as nothing may be stopped on a guess
  if (!db || (await adsOn(env)) !== true) return { looked: 0, stopped: 0 };
  const at = new Date(now).toISOString();
  const { results = [] } = await db
    .prepare(
      `SELECT c.id, c.approved_revision, c.link_failures, c.link_checked_at, r.link_url, r.sponsor_website, r.sponsor_kind
       FROM ad_campaigns c JOIN ad_campaign_revisions r ON r.campaign_id = c.id AND r.revision = c.approved_revision
       WHERE c.status = 'approved' AND c.deleted_at IS NULL AND c.ends_at > ? AND c.starts_at <= ? AND (c.link_checked_at IS NULL OR c.link_checked_at < ?)`,
    )
    .bind(at, at, new Date(now - AGAIN_AFTER_MS).toISOString())
    .all<Live>();
  let stopped = 0;
  for (let i = 0; i < results.length; i += AT_ONCE) {
    const done = await Promise.all(
      results.slice(i, i + AT_ONCE).map((c) =>
        lookAt(env, db, c, at).catch((error) => {
          logger.error('[Ads] The daily look at a link failed', { campaignId: c.id, error: error instanceof Error ? error.message : String(error) });
          return 'unknown' as const;
        }),
      ),
    );
    stopped += done.filter((d) => d === 'stopped').length;
  }
  return { looked: results.length, stopped };
}
