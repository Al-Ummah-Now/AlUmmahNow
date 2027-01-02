/**
 * Counting and the daily look at links (wiki AUN-ADS §8, §9, §13): the nightly job run twice gives the same rows, a sampled
 * day is marked, today is "so far", and two bad days in a row stop a campaign.
 */
import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adDayOf, adDaysBack, writeFeatureSwitch, type AdCountEvent, type AdLinkCheck } from '@al-ummah/shared-types';
import { watchAdLinks } from '../src/lib/ads/link-watch';
import { addUpAds, countsSql, totalRows } from '../src/lib/ads/totals';
import { PAGES_PER_SAMPLE, unusualCounts, unusualRules, AD_UNUSUAL_RULES, type CampaignDay } from '../src/lib/ads/unusual';
import { campaignInput, withCampaign } from './ads-support';

type T = Awaited<ReturnType<typeof withCampaign>>;
interface Point { at: string; creative: string; event: AdCountEvent; surface?: string; platform?: string; language?: string; stands?: number; times?: number }

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

/** Analytics Engine, as far as our query asks: a range of time, perhaps some creatives, grouped. */
function engine(points: Point[]) {
  const state = { asked: [] as string[], refuse: null as null | number, pages: {} as Record<string, number> | null, pagesAsked: [] as string[] };
  globalThis.fetch = (async (input: string, init: { body: string }) => {
    assert.equal(new URL(String(input)).hostname, 'api.cloudflare.com');
    // How often pages were opened: samples by the hour
    if (init.body.includes("'LCP'")) {
      state.pagesAsked.push(init.body);
      if (!state.pages) return new Response('no', { status: 500 });
      // Every sample stands for two here: only the sum of their weights is right
      const weighted = init.body.includes('SUM(_sample_interval)');
      return Response.json({ data: Object.entries(state.pages).map(([at, n]) => ({ hour: Math.floor(Date.parse(at) / 3_600_000), n: weighted ? n : n / 2 })) });
    }
    state.asked.push(init.body);
    if (state.refuse) return new Response(JSON.stringify({ errors: [{ code: 10000, message: 'Authentication error' }] }), { status: state.refuse });
    const [from, to] = [...init.body.matchAll(/toDateTime\('([^']+)'\)/g)].map((m) => Date.parse(`${m[1]!.replace(' ', 'T')}Z`));
    const only = /blob1 IN \(([^)]*)\)/.exec(init.body)?.[1];
    const weighted = init.body.includes('SUM(_sample_interval)');
    const groups = new Map<string, Record<string, unknown>>();
    for (const p of points) {
      const at = Date.parse(p.at);
      if (at < from! || at >= to! || (only && !only.includes(p.creative))) continue;
      const row = { creative: p.creative, surface: p.surface ?? 'home', platform: p.platform ?? 'web', language: p.language ?? 'en', event: p.event };
      const group = groups.get(JSON.stringify(row)) ?? { ...row, n: 0, sampled: 1 };
      group.n = Number(group.n) + (p.times ?? 1) * (weighted ? (p.stands ?? 1) : 1);
      group.sampled = Math.max(Number(group.sampled), p.stands ?? 1);
      groups.set(JSON.stringify(row), group);
    }
    return Response.json({ data: [...groups.values()] });
  }) as never;
  return state;
}

/** The `ads` switch, and when it was turned. */
async function turn(t: { search: unknown }, enabled: boolean, now: string) {
  const row = (t.search as any).raw.prepare("SELECT version FROM feature_switches WHERE key = 'ads'").get() as { version: number } | undefined;
  await writeFeatureSwitch({ SEARCH_DB: t.search }, { key: 'ads', enabled, expectedVersion: row?.version ?? 0, actorId: 'sara', currentStored: false, now });
}

async function live() {
  const t = await withCampaign();
  const asked = await t.amal('POST', `/ads/campaigns/${t.campaign.id}/propose`, { revision: 1, reason: 'Ready' });
  const request = (await t.bilal('GET', `/workflows/requests/${asked.result.request.id}`)).result;
  const done = await t.bilal('POST', `/workflows/requests/${asked.result.request.id}/approve`, { checks: request.approvalChecks.map((c: { key: string }) => c.key) });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  // It showed from January 1, 2027
  const dates = (starts: string, ends: string) =>
    t.search.raw.exec(`DROP TRIGGER IF EXISTS ad_campaign_revisions_no_update; UPDATE ad_campaign_revisions SET starts_at = '${starts}', ends_at = '${ends}', created_at = '${starts}'; UPDATE ad_campaigns SET starts_at = '${starts}', ends_at = '${ends}'`);
  dates('2027-01-01T05:00:00.000Z', '2099-12-31T05:00:00.000Z');
  await turn(t, true, '2027-01-01T05:00:00.000Z');
  // The days before those a test is about are added up
  const addedUpTo = (day: string, from = '2027-01-01') => t.search.raw.exec(`WITH RECURSIVE d(day) AS (SELECT '${from}' UNION ALL SELECT date(day, '+1 day') FROM d WHERE day < '${day}') INSERT OR IGNORE INTO ad_daily_totals (day, creative_id, surface, platform, language) SELECT day, '', '', '', '' FROM d`);
  addedUpTo('2027-01-06');
  const errors: any[] = [];
  Object.assign(t.env, { CF_ANALYTICS_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', ERRORS_QUEUE: { send: async (m: unknown) => void errors.push(m) } });
  const en = t.campaign.latest.texts.en.creativeId as string;
  const ar = t.campaign.latest.texts.ar.creativeId as string;
  const rows = () => t.search.raw.prepare("SELECT day, creative_id, surface, language, shown, opened, estimated FROM ad_daily_totals WHERE creative_id <> '' ORDER BY day, language, surface").all().map((r: any) => ({ ...r }));
  const marked = () => t.search.raw.prepare("SELECT day FROM ad_daily_totals WHERE creative_id = '' ORDER BY day").all().map((r: any) => r.day as string);
  return { ...t, en, ar, rows, errors, dates, addedUpTo, marked };
}

/** 1 in the morning US Eastern, January 10 */
const NIGHT = Date.parse('2027-01-10T06:00:00.000Z');
const DAY_MS = 86_400_000;

describe('ads: the nightly totals', () => {
  it('adds up US Eastern days, and running twice changes nothing', async () => {
    const t = await live();
    const ae = engine([
      { at: '2027-01-09T04:59:59Z', creative: t.en, event: 'shown' },
      { at: '2027-01-09T05:00:00Z', creative: t.en, event: 'shown', times: 20 },
      { at: '2027-01-10T04:59:59Z', creative: t.en, event: 'opened', times: 3 },
      { at: '2027-01-09T12:00:00Z', creative: t.ar, event: 'shown', language: 'ar', surface: 'watch', times: 7 },
      { at: '2027-01-10T05:30:00Z', creative: t.en, event: 'shown', times: 99 },
      { at: '2027-01-06T12:00:00Z', creative: t.en, event: 'shown', times: 99 },
    ]);
    const expected = [
      { day: '2027-01-08', creative_id: t.en, surface: 'home', language: 'en', shown: 1, opened: 0, estimated: 0 },
      { day: '2027-01-09', creative_id: t.ar, surface: 'watch', language: 'ar', shown: 7, opened: 0, estimated: 0 },
      { day: '2027-01-09', creative_id: t.en, surface: 'home', language: 'en', shown: 20, opened: 3, estimated: 0 },
    ];
    assert.deepEqual(await addUpAds(t.env as never, NIGHT), { days: 3 });
    assert.deepEqual(t.rows(), expected);
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows(), expected);
    assert.equal(ae.asked.length, 6);
    assert.ok(ae.asked.every((sql) => sql.includes('al_ummah_now_ads_qa')));
  });

  it('a day is as long as it is when the clocks change', () => {
    const bounds = (day: string) => [...countsSql('d', day).matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(bounds('2027-03-14'), ['2027-03-14 05:00:00', '2027-03-15 04:00:00']);
    assert.deepEqual(bounds('2027-11-07'), ['2027-11-07 04:00:00', '2027-11-08 05:00:00']);
  });

  it('marks a sampled day, and writes it exactly when it later reads exactly', async () => {
    const t = await live();
    const point: Point = { at: '2027-01-09T12:00:00Z', creative: t.en, event: 'shown', times: 50, stands: 10 };
    engine([point]);
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows().map((r: any) => [r.shown, r.estimated]), [[500, 1]]);
    engine([{ ...point, times: 503, stands: 1 }]);
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows().map((r: any) => [r.shown, r.estimated]), [[503, 0]]);
  });

  it('a refused or empty answer leaves the rows, and the admins hear of a refusal', async () => {
    const t = await live();
    engine([{ at: '2027-01-09T12:00:00Z', creative: t.en, event: 'shown', times: 5 }]);
    await addUpAds(t.env as never, NIGHT);
    const before = t.rows();
    engine([]);
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows(), before);
    t.errors.length = 0;
    engine([]).refuse = 403;
    assert.deepEqual(await addUpAds(t.env as never, NIGHT), { days: 0 });
    assert.deepEqual(t.rows(), before);
    assert.match(JSON.stringify(t.errors), /analytics-engine:ads.*|Account Analytics/);
  });

  it('asks nothing while no ad showed in those days, or where nothing is counted', async () => {
    const t = await live();
    const ae = engine([]);
    t.dates('2027-01-01T05:00:00.000Z', '2027-01-07T05:00:00.000Z');
    await addUpAds(t.env as never, NIGHT);
    t.dates('2027-01-07T05:00:00.000Z', '2027-01-08T05:00:00.000Z');
    await addUpAds({ ...t.env, ENVIRONMENT: 'development' } as never, NIGHT);
    assert.equal(ae.asked.length, 0);
    await addUpAds(t.env as never, NIGHT);
    assert.equal(ae.asked.length, 3);
  });

  it('leaves out what is not one of our ads or values', async () => {
    const t = await live();
    const good = { creative: t.en, surface: 'home', platform: 'web', language: 'en', event: 'shown', n: '4', sampled: 1 };
    assert.equal(totalRows([good]).length, 1);
    for (const bad of [{ creative: "x' OR 1=1" }, { surface: 'shorts' }, { platform: 'fridge' }, { language: 'fr' }, { event: 'seen' }, { n: 0 }, { n: 'x' }]) assert.deepEqual(totalRows([{ ...good, ...bad }]), []);
    engine([{ at: '2027-01-09T12:00:00Z', creative: `adc_${'f'.repeat(32)}`, event: 'shown' }]);
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows(), [], 'another brand\'s ad');
  });

  const quiet = async (t: Awaited<ReturnType<typeof live>>, now: number) => {
    const ae = engine([]);
    const out = await addUpAds(t.env as never, now);
    return [out.days, ae.asked.length];
  };

  it('with the switch off: the last three days it was on, then nothing at all', async () => {
    const t = await live();
    await turn(t, false, '2027-01-08T12:00:00.000Z');
    assert.deepEqual(await quiet(t, NIGHT), [3, 3]);
    assert.deepEqual(await quiet(t, NIGHT + DAY_MS), [3, 3]);
    assert.deepEqual(await quiet(t, NIGHT + 2 * DAY_MS), [0, 0]);
    const rows = t.marked();
    assert.deepEqual(await quiet(t, NIGHT + 20 * DAY_MS), [0, 0]);
    assert.deepEqual(t.marked(), rows, 'and nothing is written');
    const never = await withCampaign();
    assert.deepEqual(await quiet(never as never, NIGHT), [0, 0]);
  });

  it('a version that starts later does not lose the last days of the one before it', async () => {
    const t = await live();
    const { updatedAt } = (await t.amal('GET', `/ads/campaigns/${t.campaign.id}`)).result.campaign;
    await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { firstDay: '2099-03-01' }), updatedAt });
    t.search.raw.exec("UPDATE ad_campaigns SET approved_revision = 2, approved_at = '2027-01-09T20:00:00.000Z', starts_at = '2099-03-01T05:00:00.000Z'");
    engine([{ at: '2027-01-09T12:00:00Z', creative: t.en, event: 'shown', times: 40 }]);
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows().map((r: any) => [r.day, r.shown]), [['2027-01-09', 40]]);
    // After the new one was approved the old one could not be seen
    assert.deepEqual(await quiet(t, NIGHT + 3 * DAY_MS), [0, 0]);
  });

  it('catches up with missed nights, ten days a night and the oldest first, and then has nothing left', async () => {
    const t = await live();
    const later = Date.parse('2027-01-25T06:00:00Z');
    const ae = engine([{ at: '2027-01-08T12:00:00Z', creative: t.en, event: 'shown', times: 8 }, { at: '2027-01-20T12:00:00Z', creative: t.en, event: 'shown', times: 20 }]);
    assert.deepEqual(await addUpAds(t.env as never, later), { days: 13 });
    assert.deepEqual(t.marked().slice(6), [...Array.from({ length: 10 }, (_, i) => `2027-01-${String(7 + i).padStart(2, '0')}`), '2027-01-22', '2027-01-23', '2027-01-24']);
    assert.deepEqual(await addUpAds(t.env as never, later), { days: 8 });
    assert.deepEqual(t.rows().map((r: any) => [r.day, r.shown]), [['2027-01-08', 8], ['2027-01-20', 20]]);
    ae.asked.length = 0;
    await addUpAds(t.env as never, later);
    assert.equal(ae.asked.length, 3);
    // Older than what Analytics Engine keeps: not asked for
    const old = await live();
    assert.equal((await quiet(old, Date.parse('2027-06-01T06:00:00Z')))[0], 13);
    assert.equal(old.marked()[6], '2027-03-05');
  });

  it('a day without an ad is done without asking', async () => {
    const t = await live();
    t.dates('2027-01-01T05:00:00.000Z', '2027-01-07T05:00:00.000Z');
    assert.deepEqual(await quiet(t, NIGHT), [0, 0]);
    assert.deepEqual(t.marked().slice(-3), ['2027-01-07', '2027-01-08', '2027-01-09']);
  });

  it('a night that fails half way keeps the days it did, and the next one does the rest', async () => {
    const t = await live();
    const ae = engine([{ at: '2027-01-08T12:00:00Z', creative: t.en, event: 'shown', times: 8 }]);
    const ask = globalThis.fetch;
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => (ae.asked.length >= 1 ? new Response('no', { status: 500 }) : ask(...a))) as never;
    assert.deepEqual(await addUpAds(t.env as never, NIGHT), { days: 1 });
    assert.ok(!t.marked().includes('2027-01-08'));
    globalThis.fetch = ask;
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual(t.rows().map((r: any) => r.shown), [8]);
  });

  it('one day that always fails keeps no other out; a refused token or throttling ends the night', async () => {
    const t = await live();
    const ae = engine([{ at: '2027-01-08T12:00:00Z', creative: t.en, event: 'shown', times: 8 }]);
    const ask = globalThis.fetch;
    const later = Date.parse('2027-01-16T06:00:00Z');
    const fail = (status: number) => void (globalThis.fetch = (async (...a: Parameters<typeof fetch>) => (String(a[1]!.body).includes("timestamp >= toDateTime('2027-01-07 05:00:00')") ? new Response('no', { status }) : ask(...a))) as never);
    for (const status of [401, 429]) {
      fail(status);
      assert.deepEqual(await addUpAds(t.env as never, later), { days: 3 }, `${status}: the last three days, and no more`);
    }
    t.errors.length = 0;
    fail(500);
    assert.deepEqual(await addUpAds(t.env as never, later), { days: 8 });
    assert.ok(!t.marked().includes('2027-01-07') && t.marked().includes('2027-01-12'));
    assert.ok(t.rows().some((r: any) => r.day === '2027-01-08' && r.shown === 8));
    assert.equal(t.errors.filter((e) => e.events?.length).length, 1, 'told once');
    assert.equal(closed(t), 0, 'and it stays open');
    // Everything fails: it stops after ten
    const all = await live();
    let asked = 0;
    globalThis.fetch = (async () => (asked++, new Response('no', { status: 500 }))) as never;
    assert.deepEqual(await addUpAds(all.env as never, Date.parse('2027-02-20T06:00:00Z')), { days: 0 });
    assert.equal(asked, 10);
    void ae;
  });

  it('an answer without rows of its own is a failure and never "no counts"', async () => {
    for (const body of [{ success: false, errors: [] }, { success: false, data: [] }, { meta: [] }, {}]) {
      const t = await live();
      globalThis.fetch = (async () => Response.json(body)) as never;
      assert.deepEqual(await addUpAds(t.env as never, NIGHT), { days: 0 }, JSON.stringify(body));
      assert.ok(!t.marked().includes('2027-01-09'));
      assert.match(JSON.stringify(t.errors), /bad_response/);
    }
  });

  /** Messages that close the Errors item about reading */
  const closed = (t: Awaited<ReturnType<typeof live>>) => t.errors.filter((e) => e.resolved?.includes('analytics-engine:ads')).length;

  it('a fault that passed is closed by a night with nothing to do, and by a live read', async () => {
    const t = await live();
    engine([]).refuse = 500;
    await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`);
    assert.equal(closed(t), 0);
    engine([]);
    t.addedUpTo(adDaysBack(adDayOf(Date.now()), 2)[1]!);
    await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`);
    assert.equal(closed(t), 1);
    await turn(t, false, '2027-01-02T12:00:00.000Z');
    t.errors.length = 0;
    assert.deepEqual(await quiet(t, NIGHT + 20 * DAY_MS), [0, 0]);
    assert.equal(closed(t), 1);
  });

  it('a token that can not be read is told on the Errors page, and the day stays to be done', async () => {
    const t = await live();
    Object.assign(t.env, { CF_ANALYTICS_TOKEN: { get: async () => { throw new Error('no such secret'); } } });
    assert.deepEqual(await quiet(t, NIGHT), [0, 0]);
    assert.match(JSON.stringify(t.errors), /analytics-engine:ads/);
    assert.match(JSON.stringify(t.errors), /could not read CF_ANALYTICS_TOKEN/);
    assert.ok(!t.marked().includes('2027-01-09'));
    const { results } = (await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`)).result;
    assert.equal(results.today, 'unavailable', 'not "nothing is counted here"');
  });

  it('a day never gets worse: exact stays exact, and an answer that lost an ad or a part loses nothing', async () => {
    const t = await live();
    const day = '2027-01-09T12:00:00Z';
    const night = async (...points: Point[]) => {
      engine(points);
      await addUpAds(t.env as never, NIGHT);
      return t.rows().map((r: any) => [r.language, r.shown, r.estimated]);
    };
    const en = (times: number, stands = 1): Point => ({ at: day, creative: t.en, event: 'shown', times, stands });
    const ar = (times: number): Point => ({ at: day, creative: t.ar, event: 'shown', language: 'ar', times });
    assert.deepEqual(await night(en(503), ar(400)), [['ar', 400, 0], ['en', 503, 0]]);
    assert.deepEqual(await night(en(48, 10), ar(400)), [['ar', 400, 0], ['en', 503, 0]], 'an estimate never replaces an exact number');
    assert.deepEqual(await night(en(1)), [['ar', 400, 0], ['en', 503, 0]]);
    assert.deepEqual(await night(en(510), ar(401)), [['ar', 401, 0], ['en', 510, 0]], 'late counts are taken');
    t.search.raw.exec('UPDATE ad_daily_totals SET estimated = 1');
    assert.deepEqual(await night(en(3, 100), ar(401)), [['ar', 401, 0], ['en', 510, 1]], 'nor does a much lower estimate');
    assert.deepEqual(await night(en(48, 10), ar(401)), [['ar', 401, 0], ['en', 480, 1]]);
    const logged: string[] = [];
    const catchLog = (...args: unknown[]) => void logged.push(JSON.stringify(args));
    const spies = (['warn', 'log', 'error'] as const).map((m) => mock.method(console, m, catchLog));
    assert.deepEqual(await night(en(90), ar(401)), [['ar', 401, 0], ['en', 90, 0]], 'an exact number is the truth');
    spies.forEach((spy) => spy.mock.restore());
    assert.ok(logged.some((line) => line.includes('much lower than it was')), 'a large drop is never silent');
  });
});

describe('ads: unusual days', () => {
  const DAY = '2027-01-09';
  const days = (shown: number[], opened: number[] = [], platform: CampaignDay['platform'] = 'web'): CampaignDay[] =>
    shown.map((n, i) => ({ day: `2027-01-${String(9 - shown.length + 1 + i).padStart(2, '0')}`, platform, shown: n, opened: opened[i] ?? 0 }));
  const same = (n: number, last = n) => new Map(['05', '06', '07', '08', '09'].map((d) => [`2027-01-${d}`, d === '09' ? last : n]));
  const brief = (rows: CampaignDay[], samples: Map<string, number> | null) => unusualCounts(rows, DAY, samples).map((c) => [c.platform, c.event, c.count, c.why, c.compared]);

  it('a day far above the usual one, unless as many more pages were opened', () => {
    assert.deepEqual(brief(days([400, 380, 420, 1300]), null), [['web', 'shown', 1300, 'usual', 400]]);
    assert.deepEqual(brief(days([400, 380, 420, 1300]), same(100)), [['web', 'shown', 1300, 'usual', 400]]);
    assert.deepEqual(brief(days([400, 380, 420, 1300]), same(100, 300)), [], 'three times the visitors');
    assert.deepEqual(brief(days([400, 380, 420, 3700]), same(100, 90_000)), [['web', 'shown', 3700, 'usual', 400]], 'false samples can\'t hide false counts');
    assert.deepEqual(brief(days([400, 380, 420, 1300]), same(1, 3)), [['web', 'shown', 1300, 'usual', 400]], 'three samples show no crowd');
    assert.deepEqual(brief(days([400, 380, 420, 1200]), null), []);
    assert.deepEqual(brief(days([400, 400, 1300]), null), [], 'two days are not what is usual');
    assert.deepEqual(brief(days([10, 10, 10, 299]), null), [], 'small numbers jump about');
    assert.deepEqual(brief(days([5000, 400, 380, 420, 1300]), null), [['web', 'shown', 1300, 'usual', 410]], 'one odd day before does not hide it');
  });

  it('from the first day on: far more than the pages that were opened, on the website only', () => {
    const one = 28_800;
    assert.deepEqual(brief(days([one]), same(5)), [['web', 'shown', one, 'pages', 100]]);
    assert.deepEqual(brief(days([9_000]), same(50, 0)), [], 'no sample is not "nobody came"');
    assert.deepEqual(brief(days([9_000]), new Map()), []);
    assert.deepEqual(brief(days([one]), same(200)), []);
    assert.deepEqual(brief(days([30_001]), same(90_000)), [['web', 'shown', 30_001, 'limit', 30_000]], 'samples can be false too, and lift the limit only so far');
    for (const samples of [null, same(0), new Map<string, number>()]) assert.deepEqual(brief(days([one]), samples), [['web', 'shown', one, 'limit', 10_000]]);
    assert.deepEqual(brief(days([one], [], 'android'), same(5)), [['android', 'shown', one, 'limit', 10_000]], 'apps open no page of the website');
    assert.deepEqual(brief(days([10_000], [], 'android'), null), []);
    assert.deepEqual(brief(days([5_000], [1_001], 'ios'), null), [['ios', 'opened', 1_001, 'limit', 1_000]]);
  });

  it('a jump in the first days, before there is a usual one', () => {
    assert.deepEqual(brief(days([400, 500, 5_100], [], 'android'), null), [['android', 'shown', 5_100, 'early', 500]]);
    assert.deepEqual(unusualCounts(days([400, 500, 5_100], [], 'android'), DAY, null, AD_UNUSUAL_RULES, new Map(), true), [], 'not while days before it are still to be added up');
    assert.deepEqual(brief(days([20, 2_900], [], 'android'), null), [], 'the first day may have been its last hour');
  });

  it('pressed more often than half of the times it was shown; never on a TV', () => {
    assert.deepEqual(brief(days([50], [40]), null), [['web', 'opened', 40, 'pressed', 50]]);
    assert.deepEqual(brief(days([90], [40]), null), []);
    assert.deepEqual(brief(days([50], [29]), null), []);
    assert.deepEqual(brief(days([50], [40], 'tv'), null), []);
    assert.deepEqual(brief(days([900, 900, 900, 900], [10, 12, 11, 60]), same(50)), [['web', 'opened', 60, 'usual', 11]]);
  });

  it('only QA may use other numbers, and its own find a day of a handful of openings', async () => {
    const AD_UNUSUAL_QA = JSON.parse(/"AD_UNUSUAL_QA": ("(?:[^"\\]|\\.)*")/.exec(readFileSync(new URL('../wrangler.qa.jsonc', import.meta.url), 'utf8'))![1]!) as string;
    assert.doesNotMatch(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'), /AD_UNUSUAL/);
    for (const ENVIRONMENT of ['production', 'stage', undefined]) assert.equal(unusualRules({ ENVIRONMENT, AD_UNUSUAL_QA }), AD_UNUSUAL_RULES);
    for (const bad of ['{', 'null', '{"fromShown":"1","timesPages":0,"other":5}']) assert.deepEqual(unusualRules({ ENVIRONMENT: 'qa', AD_UNUSUAL_QA: bad }), AD_UNUSUAL_RULES);
    const t = await live();
    Object.assign(t.env, { AD_UNUSUAL_QA });
    engine([shownOn(t.en, '2027-01-09', 10)]).pages = { '2027-01-09T15:00:00Z': 4 };
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual((await found(t)).map((r) => [r.details.count, r.details.why, r.details.compared]), [[10, 'pages', 80]]);
  });

  it('one sample stands for as many page openings as the website takes it for', () => {
    const web = readFileSync(new URL('../../web/src/lib/rum/vitals.ts', import.meta.url), 'utf8');
    assert.equal(1 / Number(/RUM_SAMPLE_RATE = ([\d.]+)/.exec(web)![1]), PAGES_PER_SAMPLE);
  });

  const shownOn = (creative: string, day: string, times: number): Point => ({ at: `${day}T15:00:00Z`, creative, event: 'shown', times });
  const told = (t: Awaited<ReturnType<typeof live>>) => t.errors.filter((e) => JSON.stringify(e).includes('ad-unusual:')).length;
  const found = async (t: Awaited<ReturnType<typeof live>>) => (await t.audit()).filter((a) => a.action === 'ads.unusual-day');

  it('tells it once: the night again, two at once, and the nights after that look at the same day', async () => {
    const t = await live();
    const points = [shownOn(t.en, '2027-01-09', 20_000), shownOn(t.ar, '2027-01-09', 8_800)];
    const ae = engine(points);
    // Seven samples that day; the hour before belongs to the day before, the hour after to the next
    ae.pages = { '2027-01-09T04:00:00Z': 50, '2027-01-09T05:00:00Z': 3, '2027-01-10T04:00:00Z': 4, '2027-01-10T05:00:00Z': 50 };
    await Promise.all([addUpAds(t.env as never, NIGHT), addUpAds(t.env as never, NIGHT)]);
    await addUpAds(t.env as never, NIGHT);
    // Counts that came late make the same day higher, and it is not another finding
    points.push(shownOn(t.en, '2027-01-09', 500));
    await addUpAds(t.env as never, NIGHT + 86_400_000);
    assert.ok(told(t) <= 2, 'two at once may both tell it, to the same item');
    assert.equal(new Set(t.errors.flatMap((e) => JSON.stringify(e).match(/ad-unusual:[a-z0-9_]+/g) ?? [])).size, 1);
    const rows = await found(t);
    assert.deepEqual(rows.map((r) => [r.actor, r.details]), [['system', { day: '2027-01-09', platform: 'web', counted: 'shown', count: 28_800, why: 'pages', compared: 140 }]]);
    assert.match(JSON.stringify(t.errors), new RegExp(`/ads/${t.campaign.id}/results`));
    assert.ok(ae.pagesAsked.every((sql) => sql.includes('al_ummah_now_rum_qa') && sql.includes("blob5 = 'qa'")));
    assert.match(ae.pagesAsked[0]!, /toDateTime\('2026-12-18 05:00:00'\) AND timestamp < toDateTime\('2027-01-10 05:00:00'\)/);
    engine([]);
    const { results } = (await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`)).result;
    assert.deepEqual(results.unusual, [{ day: '2027-01-09', platform: 'web', event: 'shown', count: 28_800, why: 'pages', compared: 140 }]);
    assert.equal(results.total.shown, 29_300, 'its numbers stay as they were counted');
  });

  it('a night that comes two days late tells each day, in one alert', async () => {
    const t = await live();
    engine(['2027-01-07', '2027-01-08', '2027-01-09'].map((d) => shownOn(t.en, d, 20_000)));
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual((await found(t)).map((r) => r.details.day).sort(), ['2027-01-07', '2027-01-08', '2027-01-09']);
    assert.equal(told(t), 1);
  });

  it('a day that was caught up with is compared, also when the next one could not be read, and for two weeks after', async () => {
    const t = await live();
    const ae = engine([shownOn(t.en, '2027-01-07', 20_000)]);
    const ask = globalThis.fetch;
    const later = NIGHT + 6 * DAY_MS;
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => (ae.asked.length >= 4 ? new Response('no', { status: 500 }) : ask(...a))) as never;
    assert.deepEqual(await addUpAds(t.env as never, later), { days: 4 });
    assert.deepEqual((await found(t)).map((r) => r.details.day), ['2027-01-07']);
    globalThis.fetch = ask;
    // As if the comparison of that night had failed
    await (t.env.REPORTS_DB as any).prepare("DELETE FROM site_settings_log WHERE id LIKE 'ad-unusual:%'").run();
    await addUpAds(t.env as never, later);
    await addUpAds(t.env as never, later + DAY_MS);
    assert.deepEqual((await found(t)).map((r) => r.details.day), ['2027-01-07']);
  });

  it('a steady popular ad gets a usual day after a week; a shorter burst teaches nothing', async () => {
    const run = async (platform: string, shown: (i: number) => number, nights: number, pages = 0) => {
      const t = await live();
      const points: Point[] = [];
      const ae = engine(points);
      for (let i = 0; i < nights; i++) {
        const day = new Date(Date.parse('2027-01-07T00:00:00Z') + i * DAY_MS).toISOString().slice(0, 10);
        points.push({ ...shownOn(t.en, day, shown(i)), platform });
        if (pages) ae.pages![`${day}T15:00:00Z`] = pages;
        await addUpAds(t.env as never, Date.parse(`${day}T06:00:00Z`) + DAY_MS);
      }
      return (await found(t)).map((r) => `${r.details.day.slice(8)} ${r.details.why}`).sort();
    };
    const week = ['07', '08', '09', '10', '11', '12', '13'].map((d) => `${d} limit`);
    assert.deepEqual(await run('android', (i) => 15_000 + (i % 3) * 400, 20), week);
    assert.deepEqual(await run('web', (i) => 35_000 + (i % 3) * 400, 20, 2_000), week, 'and on the website, with 40,000 openings');
    // Six days of false counts, then the real ones: a later burst is compared with the real ones
    assert.deepEqual(await run('android', (i) => (i < 6 ? 28_800 : i === 11 ? 5_000 : 400), 12), [...week.slice(0, 6), '18 usual']);
    // A usual day that was learned still finds what is far above it
    assert.deepEqual(await run('android', (i) => (i === 8 ? 60_000 : 15_000), 9), [...week, '15 usual']);
  });

  it('a day is not judged by having too few before it while those are still to be added up, for ten nights at most', async () => {
    const t = await live();
    const points = Array.from({ length: 24 }, (_, i) => ({ ...shownOn(t.en, `2027-01-${String(7 + i).padStart(2, '0')}`, 15_000), platform: 'android' }));
    engine(points);
    const ask = globalThis.fetch;
    const night = (day: string) => addUpAds(t.env as never, Date.parse(`${day}T06:00:00Z`));
    const whys = async () => (await found(t)).map((r) => `${r.details.day.slice(8)} ${r.details.why}`).sort();
    // An outage of two weeks, then ten older days a night
    const only = (fails: (sql: string) => boolean) => void (globalThis.fetch = (async (...a: Parameters<typeof fetch>) => (fails(String(a[1]!.body)) ? new Response('no', { status: 500 }) : ask(...a))) as never);
    await night('2027-01-23');
    assert.deepEqual(await whys(), ['07', '08', '09', '10', '11', '12', '13'].map((d) => `${d} limit`), 'the newest three days wait');
    await night('2027-01-24');
    assert.deepEqual(await whys(), ['07', '08', '09', '10', '11', '12', '13'].map((d) => `${d} limit`), 'and are then what is usual');
    // A day that never can be read holds the days after it up for ten nights and no longer
    const held = await live();
    points.length = 0;
    points.push({ ...shownOn(held.en, '2027-01-08', 15_000), platform: 'android' });
    only((sql) => sql.includes("toDateTime('2027-01-07 05:00:00')") && !sql.includes('LCP'));
    await addUpAds(held.env as never, Date.parse('2027-01-09T06:00:00Z'));
    await addUpAds(held.env as never, Date.parse('2027-01-18T06:00:00Z'));
    assert.equal((await found(held)).length, 0);
    await addUpAds(held.env as never, Date.parse('2027-01-19T06:00:00Z'));
    assert.deepEqual((await found(held)).map((r) => [r.details.day, r.details.why]), [['2027-01-08', 'limit']]);
  });

  it('a rise that goes on is told once and each day of it is named; a new one is told again', async () => {
    const t = await live();
    const points = ['2027-01-04', '2027-01-05', '2027-01-06'].map((d) => shownOn(t.en, d, 400));
    engine(points);
    await addUpAds(t.env as never, NIGHT - 3 * DAY_MS);
    for (const d of ['07', '08', '09', '10', '11', '12']) points.push(shownOn(t.en, `2027-01-${d}`, 2_000));
    for (const night of [-2, -1, 0, 1, 2]) await addUpAds(t.env as never, NIGHT + night * DAY_MS);
    assert.deepEqual((await found(t)).map((r) => r.details.day), ['2027-01-07', '2027-01-08', '2027-01-09'], 'after that it is what is usual');
    assert.equal(told(t), 1);
    points.push(shownOn(t.en, '2027-01-18', 60_000));
    t.addedUpTo('2027-01-17', '2027-01-13');
    await addUpAds(t.env as never, NIGHT + 9 * DAY_MS);
    assert.equal(told(t), 2);
  });

  it('false counts in an app from its first day on are found each day, and never become its usual day', async () => {
    const t = await live();
    const points: Point[] = [];
    engine(points);
    for (const d of ['07', '08', '09', '10', '11', '12']) {
      points.push({ ...shownOn(t.en, `2027-01-${d}`, 28_800), platform: 'android' });
      await addUpAds(t.env as never, Date.parse(`2027-01-${d}T06:00:00Z`) + DAY_MS);
    }
    assert.deepEqual((await found(t)).map((r) => [r.details.day.slice(8), r.details.why]), ['07', '08', '09', '10', '11', '12'].map((d) => [d, 'limit']));
    assert.equal(told(t), 1);
  });

  it('a night that stops after the alert tells it again: a day never looks told when it was not', async () => {
    const t = await live();
    engine([shownOn(t.en, '2027-01-09', 20_000)]);
    const reports = t.env.REPORTS_DB;
    let down = true;
    t.env.REPORTS_DB = { ...reports, prepare: (sql: string) => { if (down && /INSERT INTO site_settings_log/.test(sql)) throw new Error('stopped'); return reports.prepare(sql); }, batch: reports.batch?.bind(reports) } as never;
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual([told(t), (await found(t)).length], [1, 0]);
    down = false;
    await addUpAds(t.env as never, NIGHT + DAY_MS);
    assert.deepEqual([told(t), (await found(t)).length], [2, 1]);
  });

  it('an alert that did not go out is tried again the next night, and never costs the totals', async () => {
    const t = await live();
    engine([shownOn(t.en, '2027-01-09', 20_000)]);
    const { ERRORS_QUEUE } = t.env as any;
    let down = true;
    Object.assign(t.env, { ERRORS_QUEUE: { send: async (m: unknown) => { if (down) throw new Error('down'); return ERRORS_QUEUE.send(m); } } });
    assert.deepEqual(await addUpAds(t.env as never, NIGHT), { days: 3 });
    assert.equal(t.rows().length, 1);
    assert.deepEqual([told(t), (await found(t)).length], [0, 0], 'nothing says it was told');
    down = false;
    await addUpAds(t.env as never, NIGHT + 86_400_000);
    assert.equal(told(t), 1);
  });

  it('asks for page openings only when a day is big enough, and compares with the usual day without them', async () => {
    const t = await live();
    const points = ['2027-01-04', '2027-01-05', '2027-01-06'].map((d) => shownOn(t.en, d, 100));
    const ae = engine(points);
    ae.pages = null;
    await addUpAds(t.env as never, Date.parse('2027-01-07T06:00:00Z'));
    assert.equal(ae.pagesAsked.length, 0);
    points.push(shownOn(t.en, '2027-01-09', 2_000));
    await addUpAds(t.env as never, NIGHT);
    assert.deepEqual((await found(t)).map((r) => [r.details.why, r.details.compared]), [['usual', 100]]);
  });
});

describe('ads: the results of a campaign', () => {
  it('by day, place, language and platform over all its versions, today marked as not over', async () => {
    const t = await live();
    const at = Date.now();
    // Late in the US Eastern day both are still one day apart
    const put = (day: string, creative: string, surface: string, platform: string, language: string, shown: number, opened: number, estimated = 0) =>
      t.search.raw.prepare('INSERT INTO ad_daily_totals (day, creative_id, surface, platform, language, shown, opened, estimated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(day, creative, surface, platform, language, shown, opened, estimated);
    const eastern = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(ms);
    const [today, yesterday, older] = [eastern(at), eastern(at - 86_400_000), eastern(at - 2 * 86_400_000)];
    put(older!, t.en, 'home', 'web', 'en', 100, 4, 1);
    put(yesterday!, t.ar, 'watch', 'web', 'ar', 50, 2);
    put(yesterday!, t.en, 'home', 'tv', 'en', 30, 0);
    await t.env.REPORTS_DB.prepare("INSERT INTO reports (id, entity_type, entity_id, reason, status, reporter_id, created_at, updated_at) VALUES ('r1', 'ad', ?, 'other', 'dismissed', 'guest', 'x', 'x')").bind(t.ar).run();
    engine([{ at: new Date(at).toISOString(), creative: t.en, event: 'shown', times: 6 }, { at: new Date(at).toISOString(), creative: t.en, event: 'opened' }]);
    const { results } = (await t.as('mona', ['admin'])('GET', `/ads/campaigns/${t.campaign.id}/results`)).result;
    assert.deepEqual(results.total, { shown: 186, opened: 7 });
    assert.deepEqual(results.days, [
      { day: older, shown: 100, opened: 4, estimated: true, soFar: false },
      { day: yesterday, shown: 80, opened: 2, estimated: false, soFar: false },
      { day: today, shown: 6, opened: 1, estimated: false, soFar: true },
    ]);
    assert.deepEqual(results.surfaces, [{ key: 'home', shown: 136, opened: 5 }, { key: 'watch', shown: 50, opened: 2 }]);
    assert.deepEqual(results.languages.map((l: any) => [l.key, l.shown]), [['en', 136], ['ar', 50]]);
    assert.deepEqual(results.platforms, [{ key: 'web', shown: 156, opened: 7 }, { key: 'tv', shown: 30, opened: null }], 'a TV is never a zero');
    assert.deepEqual([results.reports, results.today], [1, 'read']);
    const list = (await t.amal('GET', '/ads/campaigns')).result;
    assert.deepEqual(list.totals, { [t.campaign.id]: { shown: 180, opened: 6 } });
  });

  it('reads live only this campaign, and yesterday too until its night has run', async () => {
    const t = await live();
    const now = Date.now();
    const [today, yesterday] = adDaysBack(adDayOf(now), 2) as [string, string];
    t.dates('2027-01-01T05:00:00.000Z', '2099-12-31T05:00:00.000Z');
    t.addedUpTo(adDaysBack(adDayOf(now), 3)[2]!);
    t.search.raw.exec(`DELETE FROM ad_daily_totals WHERE day >= '${yesterday}'`);
    const other = `adc_${'e'.repeat(32)}`;
    const ae = engine([
      { at: new Date(now).toISOString(), creative: t.en, event: 'shown', times: 6 },
      { at: new Date(now).toISOString(), creative: other, event: 'shown', times: 500 },
      { at: `${yesterday}T17:00:00Z`, creative: t.ar, event: 'shown', language: 'ar', times: 30 },
      { at: `${yesterday}T17:00:00Z`, creative: other, event: 'shown', times: 700 },
    ]);
    const read = async () => (await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`)).result.results;
    const first = await read();
    assert.deepEqual(first.days.map((d: any) => [d.day, d.shown, d.soFar]), [[yesterday, 30, true], [today, 6, true]]);
    assert.deepEqual([first.total.shown, first.missing], [36, []]);
    assert.equal(ae.asked.length, 2);
    ae.refuse = 500;
    const refused = await read();
    assert.deepEqual([refused.today, refused.days, refused.missing], ['unavailable', [], [yesterday]], 'yesterday is not "here" either');
    ae.refuse = null;
    await addUpAds(t.env as never, now);
    ae.asked.length = 0;
    const after = await read();
    assert.deepEqual([after.days[0].soFar, after.total.shown, ae.asked.length], [false, 36, 1]);
  });

  it('names each finished day that is in none of the numbers, and no day without the ad', async () => {
    const t = await live();
    const day = (back: number) => adDaysBack(adDayOf(Date.now()), back + 1)[back]!;
    const start = (d: string) => `${d}T05:00:00.000Z`;
    t.search.raw.exec("DELETE FROM ad_daily_totals; DELETE FROM feature_switch_changes; DELETE FROM feature_switches");
    await turn(t, true, start(day(12)));
    await turn(t, false, start(day(9)));
    await turn(t, true, start(day(6)));
    t.dates(start(day(11)), '2099-12-31T05:00:00.000Z');
    t.addedUpTo(day(5), day(5));
    engine([]);
    const { results } = (await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`)).result;
    assert.deepEqual(results.missing, [day(11), day(10), day(6), day(4), day(3), day(2)], 'not before it began, not while the switch was off, not what is added up or read now');
  });

  it('the days before stay when today can\'t be read, and it says so', async () => {
    const t = await live();
    t.search.raw.prepare("INSERT INTO ad_daily_totals (day, creative_id, surface, platform, language, shown, opened) VALUES ('2027-01-02', ?, 'home', 'web', 'en', 9, 1)").run(t.en);
    engine([]).refuse = 401;
    const read = async () => (await t.amal('GET', `/ads/campaigns/${t.campaign.id}/results`)).result.results;
    assert.deepEqual([(await read()).total, (await read()).today], [{ shown: 9, opened: 1 }, 'unavailable']);
    Object.assign(t.env, { ENVIRONMENT: 'development' });
    assert.equal((await read()).today, 'not_set_up');
    assert.equal((await t.as('mona', ['moderator'])('GET', `/ads/campaigns/${t.campaign.id}/results`)).status, 403);
  });
});

describe('ads: the daily look at links', () => {
  const DAY = 86_400_000;
  const look = (t: T, day: number, answer: AdLinkCheck) => {
    t.videos.link = answer;
    return watchAdLinks(t.env as never, NIGHT + day * DAY);
  };
  const row = (t: T) => ({ ...(t.search.raw.prepare('SELECT status, stopped_by, stop_reason, link_failures, link_problem, updated_at FROM ad_campaigns').get() as any) });
  const works: AdLinkCheck = { ok: true, seen: true, finalUrl: 'https://dalw.example/wells' };
  const broken: AdLinkCheck = { ok: false, problem: 'unreachable', status: 500 };

  it('two bad days in a row stop it, with a reason, an alert and its history', async () => {
    const t = await live();
    const { updated_at } = row(t);
    await look(t, 0, broken);
    assert.deepEqual([row(t).status, row(t).link_failures, row(t).link_problem], ['approved', 1, 'unreachable']);
    assert.equal(row(t).updated_at, updated_at, 'an edit that is open stays valid');
    assert.deepEqual(await look(t, 0, broken), { looked: 0, stopped: 0 }, 'the same night again is not a second day');
    assert.deepEqual(t.errors, []);
    assert.deepEqual(await look(t, 1, broken), { looked: 1, stopped: 1 });
    assert.deepEqual([row(t).status, row(t).stopped_by, row(t).stop_reason], ['stopped', 'system', 'link_failed']);
    assert.match(JSON.stringify(t.errors), new RegExp(`ad-link:${t.campaign.id}`));
    const last = (await t.audit()).at(-1)!;
    assert.deepEqual([last.action, last.actor, last.details], ['ads.campaign-stop', 'system', { reason: 'link_failed', problem: 'unreachable' }]);
    assert.deepEqual(await look(t, 2, broken), { looked: 0, stopped: 0 });
  });

  it('a good day between, a name that could not be looked up, or our own failure is not a second one', async () => {
    const t = await live();
    await look(t, 0, broken);
    await look(t, 1, works);
    assert.deepEqual([row(t).link_failures, row(t).link_problem], [0, null]);
    await look(t, 2, broken);
    await look(t, 3, { ok: false, problem: 'dns_failed', status: null });
    assert.deepEqual([row(t).status, row(t).link_failures], ['approved', 1]);
    t.videos.meanwhile = () => { throw new Error('down'); };
    await look(t, 4, broken);
    assert.deepEqual([row(t).status, row(t).link_failures], ['approved', 1]);
  });

  it('a link that now leads to another site stops it at once, and closes what waits', async () => {
    const t = await live();
    const { updatedAt } = (await t.amal('GET', `/ads/campaigns/${t.campaign.id}`)).result.campaign;
    await t.amal('PUT', `/ads/campaigns/${t.campaign.id}`, { ...campaignInput(t.sponsor.id, { weight: 2 }), updatedAt });
    assert.equal((await t.amal('POST', `/ads/campaigns/${t.campaign.id}/propose`, { revision: 2, reason: 'Ready' })).status, 202);
    assert.deepEqual(await look(t, 0, { ok: false, problem: 'other_domain', status: 200 }), { looked: 1, stopped: 1 });
    const c = (await t.amal('GET', `/ads/campaigns/${t.campaign.id}`)).result.campaign;
    assert.deepEqual([c.state, c.requestId], ['stopped', null]);
  });

  it('looks once a day: an hour later is not another bad day, and a bad day of long ago is not the day before', async () => {
    const t = await live();
    await look(t, 0, broken);
    assert.deepEqual(await look(t, 1 / 24, broken), { looked: 0, stopped: 0 });
    assert.equal(row(t).link_failures, 1);
    assert.deepEqual(await look(t, 9, broken), { looked: 1, stopped: 0 });
    assert.equal(row(t).link_failures, 1);
  });

  it('looks at nothing, stops nothing and tells nothing while the switch is off', async () => {
    const t = await live();
    await look(t, 0, broken);
    await turn(t, false, '2027-01-10T12:00:00.000Z');
    t.videos.asked.length = 0;
    assert.deepEqual(await look(t, 1, { ok: false, problem: 'other_domain', status: 200 }), { looked: 0, stopped: 0 });
    assert.deepEqual([t.videos.asked, row(t).status, t.errors], [[], 'approved', []]);
  });

  it('a campaign someone stops meanwhile keeps their reason', async () => {
    const t = await live();
    await look(t, 0, broken);
    t.videos.meanwhile = () => t.search.raw.exec("UPDATE ad_campaigns SET status = 'stopped', stopped_at = 'x', stopped_by = 'bilal', stop_reason = 'asked'");
    assert.deepEqual(await look(t, 1, broken), { looked: 1, stopped: 0 });
    assert.deepEqual([row(t).stopped_by, row(t).stop_reason, row(t).link_failures], ['bilal', 'asked', 1]);
  });
});
