/**
 * Revoked scholar sites (wiki AUN-SCHOLAR-SITES §4.4, #1214), as a step of the hourly restorable purge
 * (lib/retention-purge.ts): 90 days offline (the hosts redirect to the channel), then the trash with its hosts
 * released, then deleted when the restore window has passed. api-videos decides and does each step on the site's
 * own data (POST /internal/sites/:channelId/lifecycle); this side finds the due sites, removes their own domains
 * at Cloudflare, and drops the add-on's rows once the site is gone.
 *
 * The due sites come from the `site.enabled = false` overrides revoked at least 90 days ago
 * (idx_entitlement_overrides_key), never from a list of every site.
 */
import { SITE_OFFLINE_DAYS, type SiteLifecycleOutcome, type SiteSettings } from '@al-ummah/shared-types';
import { callSites } from '../../routers/sites.router';
import { writeAudit } from '../content/audit';
import { logger } from '../logger';
import { removeDomain, type DomainsEnv } from './domains';
import type { Fetch } from './saas';

const ACTOR = 'system:site-lifecycle';
/** Sites one run looks at; the oldest come first, so the rest follow next hour. */
export const LIFECYCLE_LIMIT = 200;

/** Removes a revoked site's own domains: at Cloudflare, in its settings and from the checks. */
export async function releaseOwnDomains(env: DomainsEnv, site: SiteSettings, actor: string, fetchImpl?: Fetch): Promise<void> {
  for (const domain of site.domains ?? []) await removeDomain(env, site.channelId, domain, actor, fetchImpl);
}

export async function advanceRevokedSites(env: DomainsEnv, now = new Date(), fetchImpl?: Fetch): Promise<{ purged: number; failed: number; error?: string }> {
  const db = env.REPORTS_DB;
  const { results = [] } = await db
    .prepare("SELECT subject_id FROM entitlement_overrides WHERE key = 'site.enabled' AND subject_type = 'channel' AND created_at <= ? AND value_json = 'false' ORDER BY created_at LIMIT ?")
    .bind(new Date(now.getTime() - SITE_OFFLINE_DAYS * 86_400_000).toISOString(), LIFECYCLE_LIMIT)
    .all<{ subject_id: string }>();
  let purged = 0;
  let failed = 0;
  let firstError: string | undefined;
  for (const { subject_id: channelId } of results) {
    try {
      const { outcome, site } = await callSites<{ outcome: SiteLifecycleOutcome; site: SiteSettings | null }>(env, 'POST', `/${channelId}/lifecycle`, ACTOR, {});
      if (outcome === 'trashed') await writeAudit(db as never, { kind: 'site', id: channelId, action: 'site-trash', actorId: ACTOR, details: { slug: site?.slug } }, now.toISOString());
      // Also after a run that could not reach Cloudflare: the domains stay listed until they are removed
      if (site?.status === 'revoked' && site.trashedAt) await releaseOwnDomains(env, site, ACTOR, fetchImpl);
      if (outcome === 'purged' || outcome === 'gone') {
        // `gone`: deleted by a run that stopped before this. Only the revoked rows: a new grant's stay
        await db.prepare("DELETE FROM entitlement_overrides WHERE subject_type = 'channel' AND subject_id = ? AND key LIKE 'site.%' AND reason = 'addon:revoked'").bind(channelId).run();
        await writeAudit(db as never, { kind: 'site', id: channelId, action: 'site-purge', actorId: ACTOR, details: {} }, now.toISOString());
        purged += 1;
      }
      if (outcome !== 'none') logger.info('[Sites] Revoked site moved on', { channelId, outcome });
    } catch (error) {
      failed += 1;
      const text = error instanceof Error ? error.message : String(error);
      firstError ??= `${channelId}: ${text}`;
      logger.error('[Sites] Revoked site not moved on; tried again next hour', { channelId, error: text });
    }
  }
  return { purged, failed, ...(firstError ? { error: firstError } : {}) };
}
