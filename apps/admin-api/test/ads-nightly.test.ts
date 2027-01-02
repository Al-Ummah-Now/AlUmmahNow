/** Counting, and the daily look at links (docs/features/ads.md §Counting, §Links). */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches, writeFeatureSwitch } from '@al-ummah/shared-types';
import { watchAdLinks } from '../src/lib/ads/link-watch';
import { adCounts, addUpAds } from '../src/lib/ads/totals';
import { ID, withAd } from './ads-support';

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

interface Point { at: string; id?: string; event?: 'shown' | 'opened'; stands?: number }
/** Analytics Engine, as far as our query asks: a range of time, grouped. */
function engine(points: Point[]) {
  const state = { asked: 0, refuse: 0 };
  globalThis.fetch = (async (input: string, init: { body: string }) => {
    assert.equal(new URL(String(input)).hostname, 'api.cloudflare.com');
    state.asked += 1;
    if (state.refuse) return new Response(JSON.stringify({ errors: [{ code: 10000, message: 'Authentication error' }] }), { status: state.refuse });
    assert.ok(init.body.includes('SUM(_sample_interval)') && init.body.includes('FROM al_ummah_now_ads_qa '));
    const [from, to = Infinity] = [...init.body.matchAll(/toDateTime\('([^']+)'\)/g)].map((m) => Date.parse(`${m[1]!.replace(' ', 'T')}Z`));
    const groups = new Map<string, { id: string; event: string; n: number }>();
    for (const { at, id = ID, event = 'shown', stands = 1 } of points) {
      if (Date.parse(at) < from! || Date.parse(at) >= to) continue;
      const group = groups.get(id + event) ?? { id, event, n: 0 };
      group.n += stands;
      groups.set(id + event, group);
    }
    return Response.json({ data: [...groups.values()] });
  }) as never;
  return state;
}

async function live() {
  const t = await withAd({ firstDay: null, lastDay: null });
  const errors: any[] = [];
  Object.assign(t.env, { CF_ANALYTICS_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', ERRORS_QUEUE: { send: async (m: unknown) => void errors.push(m) } });
  const rows = () => t.search.raw.prepare('SELECT ad_id, day, shown, opened FROM ad_daily_totals ORDER BY day').all().map((r: any) => Object.values(r));
  return { ...t, env: t.env as any, errors, rows };
}
/** 1 in the morning US Eastern, January 10 */
const NIGHT = Date.parse('2027-01-10T06:00:00.000Z');
const HOUR = 3_600_000;

describe('ads: counts', () => {
  it('adds up US Eastern days, each sample for what it stands for; twice changes nothing and a missed night is made good', async () => {
    const t = await live();
    engine([
      { at: '2027-01-09T04:59:59Z' },
      { at: '2027-01-09T05:00:00Z', stands: 10 },
      { at: '2027-01-10T04:59:59Z', event: 'opened' },
      { at: '2027-01-10T05:30:00Z' },
      { at: '2027-01-09T12:00:00Z', id: `adc_${'f'.repeat(32)}` },
      { at: '2027-01-09T12:00:00Z', id: 'x' },
    ]);
    const days = [[ID, '2027-01-08', 1, 0], [ID, '2027-01-09', 10, 1]];
    for (let i = 0; i < 2; i += 1) {
      assert.deepEqual(await addUpAds(t.env, NIGHT), { days: 7 });
      assert.deepEqual(t.rows(), days);
    }
    // The points are gone: what was added up stays
    engine([]);
    await addUpAds(t.env, NIGHT);
    assert.deepEqual(t.rows(), days);
  });

  it('the list adds yesterday and today, read live, to the days before', async () => {
    const t = await live();
    t.search.raw.exec(`INSERT INTO ad_daily_totals VALUES ('${ID}', '2027-01-08', 100, 5), ('${ID}', '2027-01-09', 7, 1)`);
    const ae = engine([{ at: '2027-01-09T12:00:00Z', stands: 9 }, { at: '2027-01-10T05:30:00Z' }]);
    assert.deepEqual((await adCounts(t.env, NIGHT)).get(ID), { shown: 110, opened: 5 });
    // Not to be read: what is stored
    ae.refuse = 403;
    assert.deepEqual((await adCounts(t.env, NIGHT)).get(ID), { shown: 107, opened: 6 });
  });

  it('says on the Errors page when the counts can not be read; asks nothing without ads or a dataset', async () => {
    const t = await live();
    const ae = engine([]);
    ae.refuse = 403;
    assert.deepEqual(await addUpAds(t.env, NIGHT), { days: 0 });
    assert.ok(t.errors.length > 0);
    ae.asked = 0;
    t.env.ENVIRONMENT = 'development';
    assert.deepEqual(await addUpAds(t.env, NIGHT), { days: 0 });
    t.env.ENVIRONMENT = 'qa';
    await t.amal('DELETE', `/ads/${ID}`);
    ae.asked = 0;
    assert.deepEqual(await addUpAds(t.env, NIGHT), { days: 0 });
    assert.equal(ae.asked, 0);
  });
});

describe('ads: the daily look at links', () => {
  async function watched() {
    const t = await live();
    const now = Date.now();
    await writeFeatureSwitch(t.env, { key: 'ads', enabled: true, expectedVersion: 0, actorId: 'sara', currentStored: false });
    forgetFeatureSwitches();
    t.search.raw.exec("UPDATE ads SET starts_at = '2026-01-01T05:00:00.000Z'");
    const isOn = async () => (await t.amal('GET', '/ads')).result.ads[0].on as boolean;
    const fail = (problem: string | null) => void (t.videos.link = (problem ? { ok: false, problem } : { ok: true, name: 'dalw.example' }) as never);
    return { ...t, isOn, fail, look: (hours: number) => watchAdLinks(t.env, now + hours * HOUR) };
  }

  it('two bad days in a row turn the ad off, audited, and said once on the Errors page', async () => {
    const t = await watched();
    t.fail('not_found');
    assert.deepEqual(await t.look(24), { looked: 1, turnedOff: 0 });
    assert.deepEqual(await t.look(25), { looked: 0, turnedOff: 0 }, 'one day is not counted twice');
    assert.equal(await t.isOn(), true);
    assert.deepEqual(await t.look(48), { looked: 1, turnedOff: 1 });
    assert.equal(await t.isOn(), false);
    const last = (await t.audit()).at(-1)!;
    assert.deepEqual([last.action, last.actor, last.details], ['ads.turn-off', 'system', { name: 'dalw.example', problem: 'not_found' }]);
    const keys = () => t.errors.flatMap((m) => m.events ?? []).map((e: any) => e.action.key as string).filter((k) => k.startsWith('ad-link:'));
    assert.deepEqual(keys(), [`ad-link:${ID}`]);
    assert.deepEqual(await t.look(72), { looked: 0, turnedOff: 0 });
    // The page works again: turning it on closes the item
    t.fail(null);
    await t.amal('POST', `/ads/${ID}/on`, { on: true });
    assert.ok(t.errors.flatMap((m) => m.resolved ?? []).includes(`ad-link:${ID}`));
  });

  it('a good day between, missed nights, and a name server that fails never add up to two', async () => {
    const t = await watched();
    const days: [number, string | null][] = [[24, 'not_found'], [48, null], [72, 'not_found'], [144, 'not_found'], [168, 'dns_failed']];
    for (const [hours, problem] of days) {
      t.fail(problem);
      assert.equal((await t.look(hours)).turnedOff, 0, String(hours));
    }
    assert.equal(await t.isOn(), true);
  });

  it('an ad that was saved while its link was followed stays on', async () => {
    const t = await watched();
    t.fail('not_found');
    await t.look(24);
    t.videos.meanwhile = () => t.search.raw.exec("UPDATE ads SET link_failures = 0, link_checked_at = '2030-01-01T00:00:00.000Z'");
    assert.equal((await t.look(48)).turnedOff, 0);
    assert.equal(await t.isOn(), true);
  });

  it('looks at nothing while the switch is off', async () => {
    const t = await watched();
    await writeFeatureSwitch(t.env, { key: 'ads', enabled: false, expectedVersion: 1, actorId: 'sara', currentStored: true });
    forgetFeatureSwitches();
    assert.deepEqual(await t.look(24), { looked: 0, turnedOff: 0 });
  });
});
