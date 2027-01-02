/**
 * The daily look at the links of the ads that show (docs/features/ads.md §Links). One that fails two days in a row turns its
 * ad off and is said on the Errors page: nobody from outside can cause that, unlike a report. `dns_failed`, and our own
 * checker not answering, say nothing about the page and never count.
 */
import type { AdLinkCheck } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { dropAudit, writeAudit } from '../content/audit';
import { callVideos, type VideosClientEnv } from '../content/videosClient';
import { logger } from '../logger';
import { flagAdmin, resolveFlags, type ChildSafetyEnv } from '../moderation/childSafety';
import type { D1Database } from '../types';
import { adsOn } from './reports';
import { changesOf, type AdRow } from './store';

const FAILURES_TO_TURN_OFF = 2;
/** Looked at once a day: a job that runs twice, or again after a failure, must not count one bad day as two */
const AGAIN_AFTER_MS = 20 * 3_600_000;
/** An older bad day is not the day before: the switch was off, or nights were missed */
const IN_A_ROW_MS = 48 * 3_600_000;
const AT_ONCE = 5;
const alertKey = (id: string) => `ad-link:${id}`;

type Env = AdminBindings & VideosClientEnv;
type Live = Pick<AdRow, 'id' | 'name' | 'link_url' | 'link_failures' | 'link_checked_at'>;

/** An admin saved the ad, turned it on or deleted it: what the Errors page says about its link is over. Never throws. */
export const linkIsFine = (env: object, id: string): Promise<void> =>
  resolveFlags(env as ChildSafetyEnv, [alertKey(id)]).catch((error) => logger.warn('[Ads] The Errors page item of a link stayed open', { id, error: String(error) }));

async function lookAt(env: Env, db: D1Database, ad: Live, at: string): Promise<'works' | 'failed' | 'off' | 'unknown'> {
  const check = await callVideos<AdLinkCheck>(env, '/ads/link-check', { method: 'POST', json: { link: ad.link_url } });
  const problem = check.ok === false ? check.problem : null;
  if (problem === 'dns_failed') return 'unknown';
  const inARow = Date.parse(at) - Date.parse(ad.link_checked_at ?? '') <= IN_A_ROW_MS;
  const failures = !problem ? 0 : (inARow ? ad.link_failures : 0) + 1;
  // Only what was looked at: not an ad that was saved or turned off meanwhile
  const noted = await db
    .prepare('UPDATE ads SET link_checked_at = ?, link_failures = ? WHERE id = ? AND enabled = 1 AND link_url = ? AND link_checked_at IS ?')
    .bind(at, failures, ad.id, ad.link_url, ad.link_checked_at)
    .run();
  if (!changesOf(noted)) return 'unknown';
  if (!problem) return 'works';
  if (failures < FAILURES_TO_TURN_OFF) return 'failed';

  const audit = await writeAudit(env.REPORTS_DB, { kind: 'ad-item', id: ad.id, action: 'ads.turn-off', actorId: 'system', details: { name: ad.name, problem } });
  try {
    const done = await db.prepare('UPDATE ads SET enabled = 0, updated_at = ? WHERE id = ? AND link_checked_at = ?').bind(at, ad.id, at).run();
    if (!changesOf(done)) {
      await dropAudit(env.REPORTS_DB, audit);
      return 'unknown';
    }
  } catch (error) {
    await dropAudit(env.REPORTS_DB, audit).catch(() => undefined);
    throw error;
  }
  await flagAdmin(env as unknown as ChildSafetyEnv, {
    key: alertKey(ad.id),
    title: 'An ad was turned off: its link does not work',
    message: `${ad.link_url} did not open two days in a row, or leads to another site now. Correct the link, or turn the ad on again when the page works.`,
    itemId: ad.id,
    itemUrl: '/ads',
  });
  return 'off';
}

export async function watchAdLinks(env: Env, now: number): Promise<{ looked: number; turnedOff: number }> {
  const db = env.SEARCH_DB as D1Database | undefined;
  // Nobody sees the ads while the switch is off. Unknown: not tonight, as nothing may be turned off on a guess
  if (!db || (await adsOn(env)) !== true) return { looked: 0, turnedOff: 0 };
  const at = new Date(now).toISOString();
  const { results = [] } = await db
    .prepare(
      `SELECT id, name, link_url, link_failures, link_checked_at FROM ads
       WHERE enabled = 1 AND (starts_at IS NULL OR starts_at <= ?1) AND (ends_at IS NULL OR ends_at > ?1) AND (link_checked_at IS NULL OR link_checked_at < ?2)`,
    )
    .bind(at, new Date(now - AGAIN_AFTER_MS).toISOString())
    .all<Live>();
  let turnedOff = 0;
  for (let i = 0; i < results.length; i += AT_ONCE) {
    const done = await Promise.all(
      results.slice(i, i + AT_ONCE).map((ad) =>
        lookAt(env, db, ad, at).catch((error) => {
          logger.error('[Ads] The daily look at a link failed', { id: ad.id, error: error instanceof Error ? error.message : String(error) });
          return 'unknown' as const;
        }),
      ),
    );
    turnedOff += done.filter((d) => d === 'off').length;
  }
  return { looked: results.length, turnedOff };
}
