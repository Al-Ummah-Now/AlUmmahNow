/** Reports of direct ads (docs/features/ads.md): what a decider sees, and turning the ad off. A report alone never turns one off. */
import { featureGate, type ReportedAdView } from '@al-ummah/shared-types';
import { dropAudit, writeAudit } from '../content/audit';
import { logger } from '../logger';
import { hasPermission } from '../roles';
import type { D1Database } from '../types';
import { adMedia, readAd } from './store';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const searchDb = (env: object) => (env as { SEARCH_DB: D1Database }).SEARCH_DB;

/** Is the `ads` switch on? Null when it can't be read. Ads can be reported only while it is on. */
export const adsOn = (env: object): Promise<boolean | null> =>
  featureGate(env as never, 'ads').then((gate) => gate.on, (error) => {
    logger.warn('[Ads] The switch could not be read', { error: messageOf(error) });
    return null;
  });

/** The reported ad as it is now. Null when there is none, or it can't be read. */
export async function reportedAdView(env: object, id: string, roles: readonly unknown[] | undefined): Promise<ReportedAdView | null> {
  try {
    const ad = await readAd(searchDb(env), id);
    return ad && { media: adMedia(env, ad), name: ad.name, link: ad.link_url, on: ad.enabled === 1, canOpen: hasPermission(roles as readonly string[] | undefined, 'ads:read') };
  } catch (error) {
    logger.warn('[Ads] The reported ad could not be read', { error: messageOf(error) });
    return null;
  }
}

/** Turns the ad off, audited. False when it was off already, null when it is not there any more. */
export async function turnReportedAdOff(env: { REPORTS_DB: unknown }, p: { id: string; notes: string | null; actorId: string; reportIds: readonly string[] }): Promise<boolean | null> {
  const db = searchDb(env);
  const ad = await readAd(db, p.id);
  if (!ad) return null;
  if (ad.enabled !== 1) return false;
  const reports = env.REPORTS_DB as never;
  const audit = await writeAudit(reports, { kind: 'ad-item', id: ad.id, action: 'ads.turn-off', actorId: p.actorId, details: { name: ad.name, ...(p.notes ? { reason: p.notes } : {}), reportIds: p.reportIds } });
  try {
    await db.prepare('UPDATE ads SET enabled = 0, updated_at = ? WHERE id = ?').bind(new Date().toISOString(), ad.id).run();
    return true;
  } catch (error) {
    await dropAudit(reports, audit).catch(() => undefined);
    throw error;
  }
}
