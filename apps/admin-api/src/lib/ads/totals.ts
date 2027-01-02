/**
 * How often each ad was shown and opened (docs/features/ads.md §Counting). api-videos writes one Analytics Engine point for
 * each message; each night the finished days of the last week are added up into `ad_daily_totals`, which stays when the
 * points go after three months. A day only ever grows there, so a night that was missed, or ran twice, changes nothing.
 */
import { AD_COUNT_EVENTS, AD_ID, adDayOf, adDaysBack, adDayStart } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { AnalyticsEngineError, analyticsCredentials, analyticsQuery, flagAnalyticsFailure, resolveAnalyticsFailure } from '../analytics-engine';
import { logger } from '../logger';
import type { D1Database } from '../types';

/** The datasets of api-videos' AD_EVENTS binding. Elsewhere nothing is counted. */
const DATASETS: Readonly<Record<string, string>> = { production: 'al_ummah_now_ads', stage: 'al_ummah_now_ads_stage', qa: 'al_ummah_now_ads_qa' };
const DAYS_ADDED = 7;
/** An admin waits for the page */
const LIVE_TIMEOUT_MS = 4000;

export interface AdCount {
  id: string;
  shown: number;
  opened: number;
}

const sqlTime = (at: Date) => `toDateTime('${at.toISOString().slice(0, 19).replace('T', ' ')}')`;

/** From the start of a US Eastern day, to the start of another or until now. A kept point stands for `_sample_interval` of them. */
function countsSql(dataset: string, from: string, to?: string): string {
  const until = to ? ` AND timestamp < ${sqlTime(adDayStart(to)!)}` : '';
  return `SELECT blob1 AS id, blob5 AS event, SUM(_sample_interval) AS n FROM ${dataset} WHERE timestamp >= ${sqlTime(adDayStart(from)!)}${until} GROUP BY id, event`;
}

function countsOf(data: readonly Record<string, unknown>[]): AdCount[] {
  const counts = new Map<string, AdCount>();
  for (const { id, event, n } of data) {
    if (typeof id !== 'string' || !AD_ID.test(id) || !(AD_COUNT_EVENTS as readonly unknown[]).includes(event)) continue;
    const ad = counts.get(id) ?? { id, shown: 0, opened: 0 };
    ad[event as 'shown' | 'opened'] += Math.round(Number(n)) || 0;
    counts.set(id, ad);
  }
  return [...counts.values()];
}

/** Null where nothing is counted. Throws when the token can't be read: that is a fault, and must not look like the other. */
async function reader(env: AdminBindings, fetchImpl?: typeof fetch): Promise<null | ((from: string, to?: string) => Promise<AdCount[]>)> {
  const dataset = DATASETS[env.ENVIRONMENT ?? ''];
  if (!dataset) return null;
  const credentials = await analyticsCredentials(env);
  if (!credentials) throw new AnalyticsEngineError('no_token', 0, 'The token or the account id is empty.');
  return async (from, to) => countsOf(await analyticsQuery(credentials.account, credentials.token, countsSql(dataset, from, to), { panel: 'ads', strict: true, fetchImpl }));
}

async function failed(env: AdminBindings, error: unknown): Promise<void> {
  logger.error('[Ads] The counts could not be read', { error: error instanceof Error ? error.message : String(error) });
  if (error instanceof AnalyticsEngineError) await flagAnalyticsFailure(env, 'ads', error);
}

/** The nightly job, after midnight US Eastern. */
export async function addUpAds(env: AdminBindings, now: number, fetchImpl?: typeof fetch): Promise<{ days: number }> {
  const db = env.SEARCH_DB as D1Database | undefined;
  if (!db || !(await db.prepare('SELECT 1 AS x FROM ads LIMIT 1').first())) return { days: 0 };
  const [today, ...finished] = adDaysBack(adDayOf(now), DAYS_ADDED + 1) as [string, ...string[]];
  let days = 0;
  try {
    const read = await reader(env, fetchImpl);
    if (!read) return { days: 0 };
    for (const [i, day] of finished.entries()) {
      const counts = await read(day, finished[i - 1] ?? today);
      await db
        .prepare(
          `INSERT INTO ad_daily_totals (ad_id, day, shown, opened)
           SELECT value ->> 'id', ?1, value ->> 'shown', value ->> 'opened' FROM json_each(?2) WHERE EXISTS (SELECT 1 FROM ads WHERE id = value ->> 'id')
           ON CONFLICT (ad_id, day) DO UPDATE SET shown = max(shown, excluded.shown), opened = max(opened, excluded.opened)`,
        )
        .bind(day, JSON.stringify(counts))
        .run();
      days++;
    }
    await resolveAnalyticsFailure(env, 'ads');
  } catch (error) {
    await failed(env, error);
  }
  return { days };
}

/** Shown and opened of every ad until now: the stored days, and yesterday and today read live. When those can't be read, what is stored. */
export async function adCounts(env: AdminBindings, now: number, fetchImpl?: typeof fetch): Promise<Map<string, { shown: number; opened: number }>> {
  const db = env.SEARCH_DB as D1Database;
  const [, yesterday] = adDaysBack(adDayOf(now), 2) as [string, string];
  const live = async (): Promise<AdCount[] | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = await reader(env, fetchImpl);
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No answer in ${LIVE_TIMEOUT_MS} ms`)), LIVE_TIMEOUT_MS); });
      return read && (await Promise.race([read(yesterday), late]));
    } catch (error) {
      await failed(env, error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const [fresh, { results: stored = [] }] = await Promise.all([
    live(),
    db.prepare('SELECT ad_id AS id, day >= ? AS recent, SUM(shown) AS shown, SUM(opened) AS opened FROM ad_daily_totals GROUP BY ad_id, recent').bind(yesterday).all<AdCount & { recent: number }>(),
  ]);
  const counts = new Map<string, { shown: number; opened: number }>();
  for (const { id, shown, opened } of [...stored.filter((r) => !fresh || !r.recent), ...(fresh ?? [])]) {
    const sum = counts.get(id) ?? { shown: 0, opened: 0 };
    counts.set(id, { shown: sum.shown + shown, opened: sum.opened + opened });
  }
  return counts;
}
