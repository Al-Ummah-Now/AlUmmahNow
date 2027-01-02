/**
 * Days on which an ad was counted far more often than makes sense (docs/features/ads.md §Unusual days). The limits on
 * counting slow a sender of false counts down and don't stop them, and nothing about senders is kept, so the numbers
 * themselves are looked at: against the ad's usual day, and against how often the website's pages were opened. That comes
 * from the page speed samples (docs/operations/rum.md), which have the kind of page and nothing about the person.
 *
 * A day is told to the admins; its numbers stay as they were counted. What was found is a row of the campaign's history with
 * an id of its own, so a night that runs twice, or looks at the same day again, tells it once.
 */
import { AD_COUNT_EVENTS, AD_PLATFORMS, AD_UNUSUAL_WHY, adDayOf, adDaysBack, adDayStart, type AdCountEvent, type AdPlatform, type AdUnusualCount } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { VITALS_DATASETS } from '../../routers/vitals.router';
import { analyticsQuery } from '../analytics-engine';
import { auditKey, writeAudit } from '../content/audit';
import { logger } from '../logger';
import { flagAdmin, type ChildSafetyEnv } from '../moderation/childSafety';
import type { D1Database } from '../types';
import { AD_CAMPAIGN_KIND } from './campaigns';
import { adDays } from './days';

/** When a day is unusual. Every number of it is here. */
export const AD_UNUSUAL_RULES = Object.freeze({
  /** The days before one that say what is usual, and how many of them there must be */
  usualDays: 14,
  usualDaysMin: 3,
  /** Smaller numbers jump about by themselves */
  fromShown: 300,
  fromOpened: 30,
  timesUsual: 3,
  /** The samples can be sent by anyone too: more visitors excuse this much more and no more, so 9 times the usual day is always told */
  growthMost: 3,
  /** Generous: another video opened without loading a page is an opening for an ad, and not one of these */
  timesPages: 10,
  /** Opened, out of shown */
  openedShare: 0.5,
  /** The first days have no usual one: this many times the most of them (and at least of `fromShown`, `fromOpened`) */
  timesEarly: 10,
  /** With nothing to compare with at all, a day's most: under half of what one sender at the limit of counting can reach */
  limitShown: 10_000,
  limitOpened: 1_000,
  /** A steady high ad: this many `limit` days of the `usualDays` before count as its usual ones. A shorter burst teaches nothing */
  limitDaysUsual: 7,
});
export type AdUnusualRules = { readonly [K in keyof typeof AD_UNUSUAL_RULES]: number };

/** On QA alone `AD_UNUSUAL_QA` (wrangler.qa.jsonc) may change some of them, so that a handful of openings can show that it works. */
export function unusualRules(env: { ENVIRONMENT?: string; AD_UNUSUAL_QA?: string }): AdUnusualRules {
  if (env.ENVIRONMENT !== 'qa' || !env.AD_UNUSUAL_QA) return AD_UNUSUAL_RULES;
  try {
    const own = Object.entries(JSON.parse(env.AD_UNUSUAL_QA) as object).filter(([k, v]) => Object.hasOwn(AD_UNUSUAL_RULES, k) && typeof v === 'number' && v > 0);
    return { ...AD_UNUSUAL_RULES, ...Object.fromEntries(own) };
  } catch {
    logger.error('[Ads] AD_UNUSUAL_QA is not JSON');
    return AD_UNUSUAL_RULES;
  }
}

/** One page opening in 20 is sampled (apps/web lib/rum/vitals.ts RUM_SAMPLE_RATE). */
export const PAGES_PER_SAMPLE = 20;

const ID_PREFIX = 'ad-unusual:';
const ACTION = 'ads.unusual-day';
/** The Errors page has it in Arabic (admin-web needsActionCopy.titles). */
export const AD_UNUSUAL_TITLE = 'An ad has very high counts';

export interface CampaignDay {
  day: string;
  platform: AdPlatform;
  shown: number;
  opened: number;
}

const fewest = (rules: AdUnusualRules): Readonly<Record<AdCountEvent, number>> => ({ shown: rules.fromShown, opened: rules.fromOpened });

const median = (list: readonly number[]): number => {
  const sorted = [...list].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
};

const placeOf = (c: { day: string; platform: AdPlatform; event: AdCountEvent }) => `${c.day}:${c.platform}:${c.event}`;

/**
 * What is unusual about one campaign's `day`. `samples`: of Home and video pages by day; null when they can't be read. `odd`:
 * the days already found without other days to go by (`placeOf`), which must not become what is usual. `waits`: days before it
 * are still to be added up, so it is not judged by having too few.
 */
export function unusualCounts(rows: readonly CampaignDay[], day: string, samples: ReadonlyMap<string, number> | null, rules: AdUnusualRules = AD_UNUSUAL_RULES, odd: ReadonlyMap<string, AdUnusualCount['why']> = new Map(), waits = false): AdUnusualCount[] {
  const atLeast = fewest(rules);
  const most = { shown: rules.limitShown, opened: rules.limitOpened };
  const before = new Set(adDaysBack(day, rules.usualDays + 1).slice(1));
  // No sample at all is more likely a fault of the samples than a day without visitors
  const now = samples?.get(day) || null;
  return rows
    .filter((r) => r.day === day)
    .flatMap((r) =>
      AD_COUNT_EVENTS.flatMap((event): AdUnusualCount[] => {
        const count = r[event];
        // Nobody can count what is opened on a TV
        if (count < atLeast[event] || (event === 'opened' && r.platform === 'tv')) return [];
        const found = (why: AdUnusualCount['why'], compared: number) => [{ day, platform: r.platform, event, count, why, compared: Math.round(compared) }];
        if (event === 'opened' && count > r.shown * rules.openedShare) return found('pressed', r.shown);

        const all = rows.filter((x) => x.platform === r.platform && before.has(x.day));
        const why = (x: CampaignDay) => odd.get(placeOf({ ...x, event }));
        const plain = all.filter((x) => !why(x));
        const steady = plain.length < rules.usualDaysMin && all.filter((x) => why(x) === 'limit').length >= rules.limitDaysUsual;
        const earlier = steady ? all.filter((x) => !why(x) || why(x) === 'limit') : plain;
        if (earlier.length >= rules.usualDaysMin) {
          const usual = median(earlier.map((x) => x[event]));
          // More visitors than usual explain more counts. Few samples say little, so only what they surely show is taken
          const sampled = earlier.flatMap((x) => samples?.get(x.day) || []);
          const then = sampled.length ? median(sampled) : null;
          const growth = now && then ? Math.min(rules.growthMost, Math.max(1, (now - 2 * Math.sqrt(now)) / (then + Math.sqrt(then) + 1))) : 1;
          if (count > rules.timesUsual * growth * Math.max(usual, 1)) return found('usual', usual);
        } else if (earlier.length && !waits) {
          const highest = Math.max(...earlier.map((x) => x[event]));
          if (count > rules.timesEarly * Math.max(highest, atLeast[event])) return found('early', highest);
        }
        const pages = event === 'shown' && r.platform === 'web' && now;
        if (pages && count > rules.timesPages * PAGES_PER_SAMPLE * (pages + 2 * Math.sqrt(pages) + 4)) return found('pages', pages * PAGES_PER_SAMPLE);
        // Samples lift the limit, and only so far: they can be false as well
        const limit = most[event] * (pages ? rules.growthMost : 1);
        return earlier.length < rules.usualDaysMin && !waits && count > limit ? found('limit', limit) : [];
      }),
    );
}

/** Loads of Home and of video pages that sent a sample, by the hour: US Eastern days are made of whole hours. */
export const pagesSql = (dataset: string, env: string, from: string, to: string): string =>
  `SELECT intDiv(toUnixTimestamp(timestamp), 3600) AS hour, SUM(_sample_interval) AS n FROM ${dataset} WHERE blob1 = 'LCP' AND blob2 IN ('home', 'watch') AND blob5 = '${env}' AND timestamp >= toDateTime('${from}') AND timestamp < toDateTime('${to}') GROUP BY hour LIMIT 3000`;

const sqlTime = (at: Date) => at.toISOString().slice(0, 19).replace('T', ' ');

async function readSamples(env: AdminBindings, source: { account: string; token: string }, first: string, now: number, fetchImpl?: typeof fetch): Promise<Map<string, number> | null> {
  const name = env.ENVIRONMENT ?? '';
  if (!Object.hasOwn(VITALS_DATASETS, name)) return null;
  const sql = pagesSql(VITALS_DATASETS[name as keyof typeof VITALS_DATASETS], name, sqlTime(adDayStart(first)!), sqlTime(adDayStart(adDayOf(now))!));
  try {
    const samples = new Map<string, number>();
    for (const row of await analyticsQuery(source.account, source.token, sql, { panel: 'ads', strict: true, fetchImpl })) {
      const [hour, n] = [Number(row.hour), Number(row.n)];
      if (!(hour > 0) || !(n > 0)) continue;
      const day = adDayOf(hour * 3_600_000);
      samples.set(day, (samples.get(day) ?? 0) + n);
    }
    return samples;
  } catch (error) {
    // The usual day is still compared
    logger.warn('[Ads] How often pages were opened could not be read', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

const idOf = (campaignId: string, c: AdUnusualCount) => `${ID_PREFIX}${campaignId}:${placeOf(c)}`;
/** A rise goes on while the day before, or one of the two before that, was found too. */
const SAME_RISE_DAYS = 3;
/** Found without other days to go by: such a day stays out of what is usual, or false counts from the first day on would be (`limitDaysUsual`). */
const NOT_USUAL: readonly AdUnusualCount['why'][] = ['pages', 'pressed', 'limit'];

/**
 * Tells the admins, then writes what is new into the campaign's history. In this order: a night that stops in between tells it
 * again, to the same item, and never leaves a day that looks told and was not. A rise that goes on adds its days to the
 * history and the results, and is not told again. True when something was told.
 */
async function tell(env: AdminBindings, campaignId: string, found: readonly AdUnusualCount[], known: readonly AdUnusualCount[]): Promise<boolean> {
  const before = new Set(known.map(placeOf));
  const fresh = found.filter((c) => !before.has(placeOf(c)));
  if (!fresh.length) return false;
  const all = new Set([...before, ...fresh.map(placeOf)]);
  const isNew = fresh.some((c) => !adDaysBack(c.day, SAME_RISE_DAYS + 1).slice(1).some((day) => all.has(placeOf({ ...c, day }))));
  if (isNew) {
    await flagAdmin(env as unknown as ChildSafetyEnv, {
      key: `${ID_PREFIX}${campaignId}`,
      title: AD_UNUSUAL_TITLE,
      message: 'One or more days of this ad have far more counts than can be explained: see its results for what each was compared with. The numbers are kept as they were counted, and the report for the sponsor marks only days far above other days of the ad.',
      itemId: campaignId,
      itemUrl: `/ads/${campaignId}/results`,
    });
  }
  for (const c of fresh) {
    const { day, platform, event: counted, count, why, compared } = c;
    await writeAudit(env.REPORTS_DB, { kind: AD_CAMPAIGN_KIND, id: campaignId, action: ACTION, actorId: 'system', details: { day, platform, counted, count, why, compared } }, undefined, idOf(campaignId, c)).catch((error) => {
      // The same night running beside this one wrote it
      if (!/UNIQUE|PRIMARY KEY/i.test(String(error))) throw error;
    });
  }
  return isNew;
}

/** Nights a day waits for the days before it to be caught up with: then it is judged by what there is. All 88 days take nine. */
const WAITS_NIGHTS = 10;

/** After the totals of `days` (finished ones) were written. `waiting`: days that are still to be added up. Never fails the night. */
export async function flagUnusualDays(env: AdminBindings, source: { account: string; token: string }, days: readonly string[], now: number, fetchImpl?: typeof fetch, waiting: readonly string[] = []): Promise<number> {
  const rules = unusualRules(env);
  const atLeast = fewest(rules);
  const ordered = [...days].sort();
  const first = adDaysBack(ordered[0]!, rules.usualDays + 1).at(-1)!;
  const { results = [] } = await (env.SEARCH_DB as D1Database)
    .prepare(
      `SELECT k.id AS campaign, t.day, t.platform, SUM(t.shown) AS shown, SUM(t.opened) AS opened
       FROM ad_daily_totals t JOIN ad_creatives c ON c.id = t.creative_id JOIN ad_campaigns k ON k.id = c.campaign_id
       WHERE t.day >= ? AND t.day <= ? AND k.deleted_at IS NULL GROUP BY k.id, t.day, t.platform`,
    )
    .bind(first, ordered.at(-1)!)
    .all<CampaignDay & { campaign: string }>();
  // Most days of most ads are too small to look at: then nothing more is asked
  if (!results.some((r) => days.includes(r.day) && AD_COUNT_EVENTS.some((e) => r[e] >= atLeast[e]))) return 0;
  const samples = await readSamples(env, source, first, now, fetchImpl);
  const young = new Set(adDaysBack(adDayOf(now), WAITS_NIGHTS + 1).slice(1));
  let told = 0;
  for (const campaign of new Set(results.map((r) => r.campaign))) {
    const rows = results.filter((r) => r.campaign === campaign);
    try {
      const known = await unusualDays(env.REPORTS_DB as never, campaign);
      const odd = new Map(known.filter((c) => NOT_USUAL.includes(c.why)).map((c) => [placeOf(c), c.why]));
      const ran = waiting.length ? (await adDays(env.SEARCH_DB as D1Database, campaign)).ran : () => false;
      const out = waiting.filter(ran);
      const found: AdUnusualCount[] = [];
      for (const day of ordered) {
        for (const c of unusualCounts(rows, day, samples, rules, odd, young.has(day) && out.some((d) => d < day && d >= adDaysBack(day, rules.usualDays + 1).at(-1)!))) {
          found.push(c);
          if (NOT_USUAL.includes(c.why)) odd.set(placeOf(c), c.why);
        }
      }
      if (await tell(env, campaign, found, known)) told++;
    } catch (error) {
      logger.error('[Ads] An unusual day could not be told', { campaignId: campaign, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return told;
}

/** What was found about a campaign's days, oldest first. */
export async function unusualDays(db: D1Database, campaignId: string): Promise<AdUnusualCount[]> {
  const { results = [] } = await db
    .prepare('SELECT new_value FROM site_settings_log WHERE key = ? AND id >= ? AND id < ?')
    .bind(auditKey(AD_CAMPAIGN_KIND, campaignId), ID_PREFIX, 'ad-unusual;')
    .all<{ new_value: string }>();
  return results
    .flatMap(({ new_value }): AdUnusualCount[] => {
      const d = (JSON.parse(new_value) as { details?: Record<string, unknown> }).details;
      if (!d || typeof d.day !== 'string' || !(AD_PLATFORMS as readonly unknown[]).includes(d.platform) || !(AD_COUNT_EVENTS as readonly unknown[]).includes(d.counted) || !(AD_UNUSUAL_WHY as readonly unknown[]).includes(d.why)) return [];
      return [{ day: d.day, platform: d.platform as AdPlatform, event: d.counted as AdCountEvent, count: Number(d.count) || 0, why: d.why as AdUnusualCount['why'], compared: Number(d.compared) || 0 }];
    })
    .sort((a, b) => a.day.localeCompare(b.day) || AD_PLATFORMS.indexOf(a.platform) - AD_PLATFORMS.indexOf(b.platform) || AD_COUNT_EVENTS.indexOf(a.event) - AD_COUNT_EVENTS.indexOf(b.event));
}
