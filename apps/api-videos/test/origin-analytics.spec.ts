import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { viewOrigin } from '../src/endpoints/video/videoView';
import { MIN_AUDIENCE_GROUP, buildTraffic, foldSmallGroups } from '../src/lib/analytics';

describe('view origin and the traffic breakdown', () => {
  it('a view carries surface, device, country and the page utm_source only', () => {
    const req = new Request('https://videos.api.alummahnow.net/api/videos/v1/view', {
      headers: { 'x-aun-client': 'aun-android/2.1.0 (Android 15)', referer: 'https://alummahnow.net/en/video/v1?utm_source=Telegram&t=30', 'cf-ipcountry': 'EG' },
    });
    assert.deepEqual(viewOrigin(req, false, {}), { originSurface: 'android', originDevice: 'phone', originCountry: 'EG', originCampaign: 'telegram' });
    const embed = new Request('https://videos.api.alummahnow.net/api/videos/v1/view', { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' } });
    assert.deepEqual(viewOrigin(embed, true, {}), { originSurface: 'embed', originDevice: 'desktop' });
  });

  it('sums surfaces, devices, countries and campaigns over the range', () => {
    const t = buildTraffic(
      [
        { days: { '2026-11-18': { views: 30, watchTime: 0, surfaces: { web: 20, ios: 10 }, devices: { phone: 30 }, countries: { EG: 20, other: 10 }, languages: { ar: 9, en: 21 }, campaigns: { telegram: 1 } } } },
        { days: { '2026-11-19': { views: 1, watchTime: 0, surfaces: { web: 1 }, languages: { ar: 1 } }, '2026-10-01': { views: 9, watchTime: 0, surfaces: { web: 9 } } } },
      ] as never,
      { from: new Date('2026-11-18T00:00:00Z'), to: new Date('2026-11-19T23:59:59Z') },
    );
    assert.deepEqual(t.surfaces, { web: 21, ios: 10 });
    assert.deepEqual(t.devices, { phone: 30 });
    assert.deepEqual(t.countries, { EG: 20, other: 10 });
    assert.deepEqual(t.languages, { en: 21, ar: 10 }, 'the threshold applies to the sum over the range');
    assert.deepEqual(t.campaigns, { telegram: 1 });
  });
});

describe('foldSmallGroups', () => {
  const MIN = MIN_AUDIENCE_GROUP;
  const sum = (counts: Record<string, number>) => Object.values(counts).reduce((n, v) => n + v, 0);

  it('keeps groups at the minimum and folds the ones below it', () => {
    assert.deepEqual(foldSmallGroups({ EG: 40, SA: MIN, GB: MIN - 1, US: 6 }), { EG: 40, SA: MIN, other: MIN + 5 });
  });

  it('a small group left alone takes the next smallest with it', () => {
    assert.deepEqual(foldSmallGroups({ EG: 40, SA: 25, PS: 1 }), { EG: 40, other: 26 });
    assert.deepEqual(foldSmallGroups({ en: 90, ar: 1 }), { other: 91 });
  });

  it('several small groups that are still few together do the same', () => {
    assert.deepEqual(foldSmallGroups({ EG: 40, SA: 25, PS: 2, GB: 3 }), { EG: 40, other: 30 });
  });

  it('counts the stored overflow as part of other', () => {
    assert.deepEqual(foldSmallGroups({ EG: 40, SA: 25, other: 2 }), { EG: 40, other: 27 });
    assert.deepEqual(foldSmallGroups({ EG: 40, PS: 1, other: 30 }), { EG: 40, other: 31 });
  });

  it('shows one row when every group is small, and nothing for nothing', () => {
    assert.deepEqual(foldSmallGroups({ EG: 1 }), { other: 1 });
    assert.deepEqual(foldSmallGroups({}), {});
  });

  it('for every mix: no small group by name, no small other beside named groups, and the same sum', () => {
    const values = [0, 1, 5, MIN - 1, MIN, 23, 200];
    for (const a of values) for (const b of values) for (const c of values) for (const other of values) {
      const input = { AA: a, BB: b, CC: c, other };
      const out = foldSmallGroups(input);
      const named = Object.entries(out).filter(([key]) => key !== 'other');
      assert.equal(sum(out), sum(input), JSON.stringify(input));
      assert.ok(named.every(([, views]) => views >= MIN), JSON.stringify(input));
      if (named.length && out.other !== undefined) assert.ok(out.other >= MIN, JSON.stringify(input));
    }
  });
});
