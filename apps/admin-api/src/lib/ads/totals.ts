/**
 * The counts of our ads (wiki AUN-ADS §8; docs/features/ads.md §Results). api-videos writes one Analytics Engine point for
 * each message; each night the finished days are added up into `ad_daily_totals`, which stays when the points go after
 * three months. The last three days are written anew each time, and days that missed nights left out are caught up with
 * (days.ts), so a night that was missed, or ran twice, changes nothing.
 *
 * `_sample_interval` is how many points a kept one stands for. Above 1 the day is an estimate and is marked so.
 */
import { AD_COUNT_EVENTS, AD_CREATIVE_ID, AD_LANGUAGES, AD_PLATFORMS, AD_SURFACES, adDayOf, adDaysBack, adDayStart, isAdLanguage, isAdPlatform, isAdSurface, type AdCounts, type AdDayResult, type AdLanguage, type AdPlatform, type AdResults, type AdSurface } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { AnalyticsEngineError, analyticsCredentials, analyticsQuery, flagAnalyticsFailure, resolveAnalyticsFailure } from '../analytics-engine';
import { logger } from '../logger';
import type { D1Database } from '../types';
import { ADDED_UP, adDays, dayAfter, markDay } from './days';
import { flagUnusualDays, unusualDays } from './unusual';

/** The datasets of api-videos' AD_EVENTS binding. Elsewhere nothing is counted. */
const DATASETS: Readonly<Record<string, string>> = { production: 'al_ummah_now_ads', stage: 'al_ummah_now_ads_stage', qa: 'al_ummah_now_ads_qa' };
const DAYS_REWRITTEN = 3;
/** Older days that were never added up, in one night: the oldest first, as the points go after three months */
const CAUGHT_UP_A_NIGHT = 10;
const POINTS_KEPT_DAYS = 88;
/** Days that can't be read, in one night, before the rest is left for the next */
const FAILED_A_NIGHT = 10;
/** The other days would fail as well, and throttling gets worse by asking on */
const STOPS_THE_NIGHT: readonly unknown[] = ['auth', 'no_token', 'rate_limited'];
/** Days looked at for unusual counts each night */
const DAYS_COMPARED = 14;
/** An answer with less than this share of what an ad had is logged: it is likelier to be a part than the truth */
const LARGE_DROP = 0.8;
const DAY_MS = 86_400_000;

export interface TotalRow {
  creative: string;
  surface: AdSurface;
  platform: AdPlatform;
  language: AdLanguage;
  shown: number;
  opened: number;
  estimated: boolean;
}

const sqlTime = (at: Date) => `toDateTime('${at.toISOString().slice(0, 19).replace('T', ' ')}')`;

/** One US Eastern day. Every part is from our own lists and ids of a fixed shape, never free text. */
export function countsSql(dataset: string, day: string, creatives?: readonly string[]): string {
  const start = adDayStart(day);
  if (!start) throw new Error(`Not a day: ${day}`);
  const end = adDayStart(adDayOf(start.getTime() + 1.5 * DAY_MS))!;
  const where = [`timestamp >= ${sqlTime(start)}`, `timestamp < ${sqlTime(end)}`];
  if (creatives) where.push(`blob1 IN (${creatives.filter((id) => AD_CREATIVE_ID.test(id)).map((id) => `'${id}'`).join(', ')})`);
  return `SELECT blob1 AS creative, blob2 AS surface, blob3 AS platform, blob4 AS language, blob5 AS event, SUM(_sample_interval) AS n, MAX(_sample_interval) AS sampled FROM ${dataset} WHERE ${where.join(' AND ')} GROUP BY creative, surface, platform, language, event`;
}

/** The query's rows, one for each creative, place, platform and language. What is not ours is left out. */
export function totalRows(data: readonly Record<string, unknown>[]): TotalRow[] {
  const rows = new Map<string, TotalRow>();
  for (const { creative, surface, platform, language, event, n, sampled } of data) {
    const count = Math.round(Number(n));
    if (typeof creative !== 'string' || !AD_CREATIVE_ID.test(creative) || !isAdSurface(surface) || !isAdPlatform(platform) || !isAdLanguage(language)) continue;
    if (!(AD_COUNT_EVENTS as readonly unknown[]).includes(event) || !(count > 0)) continue;
    const key = [creative, surface, platform, language].join('|');
    const row = rows.get(key) ?? { creative, surface, platform, language, shown: 0, opened: 0, estimated: false };
    row[event as 'shown' | 'opened'] += count;
    row.estimated ||= Number(sampled) > 1;
    rows.set(key, row);
  }
  return [...rows.values()];
}

type Totals = Pick<TotalRow, 'shown' | 'opened' | 'estimated'>;
const addUp = (rows: readonly Totals[]) => ({ count: rows.reduce((n, r) => n + r.shown + r.opened, 0), estimated: rows.some((r) => r.estimated) });

/** Should what was read now take the place of what an ad has for that day? Counts only grow, so an exact number that got smaller lost some. */
function better(before: readonly Totals[], now: readonly Totals[]): { take: boolean; drop: boolean } {
  if (!before.length) return { take: true, drop: false };
  const [a, b] = [addUp(before), addUp(now)];
  const drop = b.count < a.count * LARGE_DROP;
  // Exact beats estimated, whichever is larger
  if (a.estimated !== b.estimated) return { take: a.estimated, drop };
  return { take: a.estimated ? !drop : b.count >= a.count, drop };
}

/** Writes a day anew and marks it as added up, in one batch. Each ad keeps what it had when that is the better number. */
export async function storeDay(db: D1Database, day: string, rows: readonly TotalRow[]): Promise<void> {
  const { results = [] } = await db
    .prepare('SELECT creative_id AS creative, surface, platform, language, shown, opened, estimated FROM ad_daily_totals WHERE day = ? AND creative_id <> ?')
    .bind(day, ADDED_UP)
    .all<Omit<TotalRow, 'estimated'> & { estimated: number }>();
  const stored: TotalRow[] = results.map((r) => ({ ...r, estimated: r.estimated === 1 }));
  const taken = [...new Set(rows.map((r) => r.creative))].filter((creative) => better(stored.filter((r) => r.creative === creative), rows.filter((r) => r.creative === creative)).take);
  for (const creative of new Set(stored.map((r) => r.creative))) {
    const [before, now] = [stored, rows].map((list) => list.filter((r) => r.creative === creative)) as [TotalRow[], TotalRow[]];
    if (better(before, now).drop) logger.warn('[Ads] A day now reads much lower than it was', { day, creative, before: addUp(before), now: addUp(now), taken: taken.includes(creative) });
  }
  const json = JSON.stringify(taken);
  await db.batch([
    db.prepare('DELETE FROM ad_daily_totals WHERE day = ? AND creative_id IN (SELECT value FROM json_each(?))').bind(day, json),
    db
      .prepare(
        `INSERT INTO ad_daily_totals (day, creative_id, surface, platform, language, shown, opened, estimated)
         SELECT ?, value ->> 'creative', value ->> 'surface', value ->> 'platform', value ->> 'language', value ->> 'shown', value ->> 'opened', value ->> 'estimated'
         FROM json_each(?) WHERE EXISTS (SELECT 1 FROM ad_creatives c WHERE c.id = value ->> 'creative')`,
      )
      .bind(day, JSON.stringify(rows.filter((r) => taken.includes(r.creative)).map((r) => ({ ...r, estimated: r.estimated ? 1 : 0 })))),
    markDay(db, day),
  ]);
}

interface Source {
  dataset: string;
  account: string;
  token: string;
}

/** Null where nothing is counted. Throws when the token can't be read: that is a fault, and must not look like the other. */
async function sourceOf(env: AdminBindings): Promise<Source | null> {
  const dataset = DATASETS[env.ENVIRONMENT ?? ''];
  if (!dataset) return null;
  const credentials = await analyticsCredentials(env);
  if (!credentials) throw new AnalyticsEngineError('no_token', 0, 'The token or the account id is empty.');
  return { dataset, ...credentials };
}

const readDay = async (s: Source, day: string, creatives?: readonly string[], fetchImpl?: typeof fetch): Promise<TotalRow[]> =>
  totalRows(await analyticsQuery(s.account, s.token, countsSql(s.dataset, day, creatives), { panel: 'ads', strict: true, fetchImpl }));

async function failed(env: AdminBindings, error: unknown): Promise<void> {
  const failure = error instanceof AnalyticsEngineError ? error : null;
  logger.error('[Ads] The counts could not be read', { reason: failure?.reason, error: error instanceof Error ? error.message : String(error) });
  if (failure) await flagAnalyticsFailure(env, 'ads', failure);
}

/** The nightly job, after midnight US Eastern. Asks Analytics Engine nothing when no ad could be seen on a day that is left. */
export async function addUpAds(env: AdminBindings, now: number, fetchImpl?: typeof fetch): Promise<{ days: number }> {
  const db = env.SEARCH_DB as D1Database | undefined;
  if (!db || !DATASETS[env.ENVIRONMENT ?? '']) return { days: 0 };
  const ads = await adDays(db);
  if (!ads.first) return { days: 0 };
  const finished = adDaysBack(adDayOf(now), POINTS_KEPT_DAYS + 1).slice(1).filter((day) => day >= ads.first!);
  const last = finished.slice(0, DAYS_REWRITTEN);
  // An open page still counts a few minutes after its ad ended, so the last days go together
  const recent = last.some(ads.ran) ? last : [];
  const left = finished.filter((day) => !ads.addedUp.has(day) && !recent.includes(day));
  // Nothing to ask about a day without an ad: it is done
  const quiet = left.filter((day) => ads.on(day) && !ads.ran(day));
  if (quiet.length) await db.batch(quiet.map((day) => markDay(db, day)));
  const late = left.filter(ads.ran).reverse();
  if (!recent.length && !late.length) {
    await resolveAnalyticsFailure(env, 'ads');
    return { days: 0 };
  }
  if (late.length) logger.warn('[Ads] Days that were not added up in their own night', { days: late });
  const done: string[] = [];
  const errors: unknown[] = [];
  let source: Source | null = null;
  try {
    source = await sourceOf(env);
  } catch (error) {
    errors.push(error);
  }
  let caughtUp = 0;
  for (const day of source ? [...recent, ...late] : []) {
    const isLate = !recent.includes(day);
    if (isLate && caughtUp === CAUGHT_UP_A_NIGHT) break;
    try {
      await storeDay(db, day, await readDay(source!, day, undefined, fetchImpl));
      done.push(day);
      if (isLate) caughtUp++;
    } catch (error) {
      // One day that always fails must not keep the others out
      errors.push(error);
      logger.warn('[Ads] A day could not be added up', { day });
      if (errors.length === FAILED_A_NIGHT || (error instanceof AnalyticsEngineError && STOPS_THE_NIGHT.includes(error.reason))) break;
    }
  }
  if (errors.length) await failed(env, errors.find((e) => e instanceof AnalyticsEngineError) ?? errors[0]);
  else await resolveAnalyticsFailure(env, 'ads');
  // What is in is compared, also when another day failed. The last two weeks are looked at every night, so a comparison that went
  // wrong is made again; an older day that was caught up with is compared in this night only
  const compared = [...new Set([...done, ...finished.slice(0, DAYS_COMPARED)])];
  const waiting = [...recent, ...late].filter((day) => !done.includes(day) && !ads.addedUp.has(day));
  if (source && done.length) await flagUnusualDays(env, source, compared, now, fetchImpl, waiting).catch((error) => logger.error('[Ads] The days were not compared', { error: error instanceof Error ? error.message : String(error) }));
  return { days: done.length };
}

interface StoredRow {
  day: string;
  surface: AdSurface;
  platform: AdPlatform;
  language: AdLanguage;
  shown: number;
  opened: number;
  estimated: number;
}

/** Opened on a TV can't be counted, so a TV alone has none and never a zero. */
const sum = (rows: readonly { shown: number; opened: number; platform: AdPlatform }[]): AdCounts => ({
  shown: rows.reduce((n, r) => n + r.shown, 0),
  opened: rows.length && rows.every((r) => r.platform === 'tv') ? null : rows.reduce((n, r) => n + (r.platform === 'tv' ? 0 : r.opened), 0),
});

function grouped<K extends string>(rows: readonly (StoredRow & { soFar: boolean })[], of: 'surface' | 'platform' | 'language', order: readonly K[]): (AdCounts & { key: K })[] {
  return order.flatMap((key) => {
    const own = rows.filter((r) => r[of] === (key as string));
    return own.length ? [{ key, ...sum(own) }] : [];
  });
}

/** What the campaign's ads did, over all its versions, with today read live. */
export async function campaignResults(env: AdminBindings, campaignId: string, now: number, fetchImpl?: typeof fetch): Promise<AdResults> {
  const db = env.SEARCH_DB as D1Database;
  const [{ results: stored = [] }, { results: creatives = [] }, ads] = await Promise.all([
    db
      .prepare(
        `SELECT t.day, t.surface, t.platform, t.language, SUM(t.shown) AS shown, SUM(t.opened) AS opened, MAX(t.estimated) AS estimated
         FROM ad_creatives c JOIN ad_daily_totals t ON t.creative_id = c.id WHERE c.campaign_id = ? GROUP BY t.day, t.surface, t.platform, t.language`,
      )
      .bind(campaignId)
      .all<StoredRow>(),
    db.prepare('SELECT id FROM ad_creatives WHERE campaign_id = ?').bind(campaignId).all<{ id: string }>(),
    adDays(db, campaignId),
  ]);
  const ids = creatives.map((c) => c.id);
  const reports = env.REPORTS_DB
    .prepare("SELECT COUNT(*) AS n FROM reports WHERE entity_type = 'ad' AND entity_id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .first<{ n: number }>();
  const unusual = unusualDays(env.REPORTS_DB as never, campaignId);

  // Yesterday too until the night's job has added it up
  const [today, yesterday] = adDaysBack(adDayOf(now), 2) as [string, string];
  const live = ads.addedUp.has(yesterday) ? [today] : [today, yesterday];
  const counted = Boolean(DATASETS[env.ENVIRONMENT ?? '']);
  let state: AdResults['today'] = counted ? 'read' : 'not_set_up';
  let rows = stored.map((r) => ({ ...r, soFar: false }));
  if (counted && ids.length) {
    try {
      const source = (await sourceOf(env))!;
      const read = await Promise.all(live.map((day) => readDay(source, day, ids, fetchImpl)));
      rows = [...rows.filter((r) => !live.includes(r.day)), ...read.flatMap((list, i) => list.map((r) => ({ ...r, day: live[i]!, estimated: r.estimated ? 1 : 0, soFar: true })))];
    } catch (error) {
      state = 'unavailable';
      await failed(env, error);
    }
  }
  // Finished days the ad ran on that are in nowhere: not added up, and not read just now
  const missing: string[] = [];
  for (let day = counted && ads.first ? ads.first : today; day < today; day = dayAfter(day)) {
    if (!ads.addedUp.has(day) && !(state === 'read' && live.includes(day)) && ads.ran(day)) missing.push(day);
  }
  // A fault that passed is closed, unless a night's days are still out
  if (state === 'read' && ids.length && !missing.length) await resolveAnalyticsFailure(env, 'ads');
  const days: AdDayResult[] = [...new Set(rows.map((r) => r.day))].sort().map((day) => {
    const own = rows.filter((r) => r.day === day);
    return { day, ...sum(own), estimated: own.some((r) => r.estimated === 1), soFar: own.some((r) => r.soFar) };
  });
  return {
    total: sum(rows),
    days,
    surfaces: grouped(rows, 'surface', AD_SURFACES),
    platforms: grouped(rows, 'platform', AD_PLATFORMS),
    languages: grouped(rows, 'language', AD_LANGUAGES),
    reports: Number((await reports)?.n) || 0,
    unusual: await unusual,
    missing,
    today: state,
  };
}

/** Shown and opened of each campaign, for the list: what the nights have added up. */
export async function storedTotals(db: D1Database, campaignIds: readonly string[]): Promise<Record<string, { shown: number; opened: number }>> {
  if (!campaignIds.length) return {};
  const { results = [] } = await db
    .prepare('SELECT c.campaign_id AS id, SUM(t.shown) AS shown, SUM(t.opened) AS opened FROM json_each(?) w JOIN ad_creatives c ON c.campaign_id = w.value JOIN ad_daily_totals t ON t.creative_id = c.id GROUP BY c.campaign_id')
    .bind(JSON.stringify(campaignIds))
    .all<{ id: string; shown: number; opened: number }>();
  return Object.fromEntries(results.map(({ id, ...n }) => [id, n]));
}
