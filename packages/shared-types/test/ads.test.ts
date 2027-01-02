/**
 * Direct ads (wiki AUN-ADS, docs/features/ads.md): the public answer and how it is read, the pick, the counting
 * message, the dates, and what an admin may enter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as a from '../src/ads.ts';
import * as r from '../src/ads-report.ts';
import * as i from '../src/ads-input.ts';

const ID = (n: number) => `adc_${String(n).padStart(32, '0')}`;
const ad = (over: Record<string, unknown> = {}) => ({
  id: ID(1),
  sponsor: { name: 'dalw.example', kind: 'sponsor' },
  paidBy: null,
  headline: 'dalw.example',
  body: null,
  image: { url: 'https://media.example/ads/1.jpg', alt: 'dalw.example' },
  link: { url: 'https://www.dalw.example/wells', domain: 'dalw.example' },
  weight: 1,
  startsAt: '2027-01-05T05:00:00.000Z',
  endsAt: '2027-02-05T05:00:00.000Z',
  ...over,
});
const answer = (...ads: unknown[]) => ({ success: true, version: 1, ads });
const IN = Date.parse('2027-01-10T00:00:00Z');

test('every label is there in both languages, and Arabic has no Latin letters or digits', () => {
  for (const labels of [a.AD_SURFACE_LABELS, a.AD_PRIORITY_LABELS, r.AD_REPORT_REASON_LABELS]) {
    for (const [key, label] of Object.entries(labels)) {
      assert.ok(label.en.trim() && label.ar.trim(), key);
      assert.ok(!/[A-Za-z0-9]/.test(label.ar), `${key}: ${label.ar}`);
      assert.ok(!/['"]/.test(label.en), `${key}: straight quote`);
    }
  }
});

test('an answer is read whole, and anything unexpected means fewer ads', () => {
  assert.equal(a.readAds(answer(ad())).length, 1);
  assert.equal(a.readAds(answer(ad({ video: 'https://media.example/ads/1.mp4' })))[0]?.video, 'https://media.example/ads/1.mp4');
  for (const raw of [null, 'x', {}, { success: false, version: 1, ads: [ad()] }, { success: true, version: 2, ads: [ad()] }, { success: true, version: 1, ads: {} }]) assert.deepEqual(a.readAds(raw), []);
  assert.equal(a.readAds(answer(...Array.from({ length: 15 }, (_, n) => ad({ id: ID(n) })))).length, a.ADS_MAX);
  assert.deepEqual(a.readAds(a.NO_ADS), []);
});

test('an ad with a field this build does not know is left out, and the others stay', () => {
  const bad = [
    ad({ countries: ['GB'] }),
    ad({ sponsor: { name: 'X', kind: 'sponsor', verified: true } }),
    ad({ sponsor: { name: '', kind: 'sponsor' } }),
    ad({ sponsor: { name: 'X', kind: 'network' } }),
    ad({ image: { url: 'https://media.example/1.webp', alt: '' } }),
    ad({ video: null }),
    ad({ video: 'http://media.example/ads/1.mp4' }),
    ad({ headline: ' ' }),
    ad({ weight: 4 }),
    ad({ endsAt: 'soon' }),
    ad({ link: { url: 'http://dalw.example/', domain: 'dalw.example' } }),
    ad({ link: { url: 'javascript:alert(1)', domain: 'dalw.example' } }),
    // It says one address and opens another
    ad({ link: { url: 'https://other.example/', domain: 'dalw.example' } }),
  ];
  for (const one of bad) assert.deepEqual(a.readAds(answer(one, ad({ id: ID(2) }))).map((x) => x.id), [ID(2)], JSON.stringify(one));
});

test('the highest priority shows, equal ones take turns, and a lower one only when no higher one can', () => {
  const ads = a.readAds(answer(ad(), ad({ id: ID(2), weight: 3 }), ad({ id: ID(3), weight: 3 }), ad({ id: ID(4), weight: 3, endsAt: '2027-01-08T05:00:00.000Z' })));
  const pick = (random: number, hidden: number[] = [], now = IN) => a.pickAd(ads, { hidden: new Set(hidden.map(ID)), now, random: () => random })?.id ?? null;
  assert.equal(pick(0), ID(2));
  assert.equal(pick(0.49), ID(2));
  assert.equal(pick(0.5), ID(3));
  assert.equal(pick(0.999), ID(3));
  assert.equal(pick(0, [2]), ID(3));
  assert.equal(pick(0, [2, 3]), ID(1));
  assert.equal(pick(0, [1, 2, 3]), null);
  assert.equal(a.pickAd([], { hidden: new Set(), now: IN }), null);
});

test('an ad is picked from its first moment until its last', () => {
  const at = (now: string) => a.pickAd(a.readAds(answer(ad())), { hidden: new Set(), now: Date.parse(now) })?.id ?? null;
  assert.equal(at('2027-01-05T04:59:59.999Z'), null);
  assert.equal(at('2027-01-05T05:00:00Z'), ID(1));
  assert.equal(at('2027-02-05T04:59:59.999Z'), ID(1));
  assert.equal(at('2027-02-05T05:00:00Z'), null);
});

test('a counting message holds its five fields and nothing else', () => {
  const message = { creative: ID(1), surface: 'home', platform: 'web', language: 'en', event: 'shown' };
  assert.deepEqual(a.readAdCount(message), message);
  assert.deepEqual(Object.keys(message).sort(), [...a.AD_COUNT_FIELDS].sort());
  for (const extra of ['userId', 'videoId', 'plan', 'country', 'device', 'referrer']) assert.equal(a.readAdCount({ ...message, [extra]: 'x' }), null, extra);
  for (const field of a.AD_COUNT_FIELDS) {
    assert.equal(a.readAdCount({ ...message, [field]: undefined }), null, field);
    assert.equal(a.readAdCount({ ...message, [field]: 'x' }), null, field);
  }
  assert.equal(a.readAdCount([message]), null);
  assert.ok(JSON.stringify({ ...message, event: 'opened', platform: 'desktop' }).length < a.AD_COUNT_MAX_BYTES);
});

test('days are US Eastern and stored in UTC, also when the clocks change', () => {
  assert.deepEqual(a.adWindow('2027-01-05', '2027-02-04'), { startsAt: '2027-01-05T05:00:00.000Z', endsAt: '2027-02-05T05:00:00.000Z' });
  // Clocks go forward on 2027-03-14 and back on 2027-11-07
  assert.deepEqual(a.adWindow('2027-03-14', '2027-03-14'), { startsAt: '2027-03-14T05:00:00.000Z', endsAt: '2027-03-15T04:00:00.000Z' });
  assert.deepEqual(a.adWindow('2027-11-07', '2027-11-07'), { startsAt: '2027-11-07T04:00:00.000Z', endsAt: '2027-11-08T05:00:00.000Z' });
  for (const [first, last] of [['2027-01-05', '2027-01-04'], ['2027-02-30', '2027-03-01'], ['5 Jan', '2027-01-06'], ['2027-01-05', '']]) assert.equal(a.adWindow(first!, last!), null);
  for (const [first, last] of [['2027-01-05', null], [null, '2027-02-04'], [null, null], ['2027-01-05', '2027-02-04'], ['2027-03-10', '2027-03-14'], ['2027-11-07', '2027-11-30'], ['2027-12-31', '2028-01-01']]) {
    const w = a.adWindow(first ?? null, last ?? null)!;
    assert.deepEqual(a.adWindowDays(w.startsAt, w.endsAt), { firstDay: first, lastDay: last });
  }
});

test('a link is a plain https address of a public site', () => {
  for (const ok of ['https://dalw.example/wells', 'https://www.dalw.example/', 'https://give.dalw.example/a?from=alummahnow', 'https://dalw.example:443/', 'https://google.com/store/apps/details?id=com.dalw.wells']) assert.equal(i.adLinkProblem(ok), null, ok);
  const wrong: [string, i.AdLinkProblem][] = [
    ['dalw.example', 'invalid'],
    [' https://dalw.example', 'invalid'],
    ['http://dalw.example', 'not_https'],
    ['javascript:alert(1)', 'not_https'],
    ['data:text/html,x', 'not_https'],
    ['https://user:pw@dalw.example', 'has_login'],
    ['https://dalw.example@evil.example', 'has_login'],
    ['https://dalw.example:8443', 'has_port'],
    ['https://127.0.0.1/', 'not_a_domain'],
    ['https://2130706433/', 'not_a_domain'],
    ['https://0x7f.1/', 'not_a_domain'],
    ['https://[::1]/', 'not_a_domain'],
    ['https://localhost/', 'not_a_domain'],
    ['https://printer.local/', 'not_a_domain'],
    ['https://dalw.example./', 'not_a_domain'],
    ['https://bit.ly/x', 'shortener'],
    ['https://dalw.example/app.apk', 'download'],
  ];
  for (const [url, problem] of wrong) assert.equal(i.adLinkProblem(url), problem, url);
});

test('in a store an ad may open the page of one app, and nothing else there or that looks like it', () => {
  const ok = [
    'https://play.google.com/store/apps/details?id=com.dalw.wells',
    'https://play.google.com/store/apps/details?id=com.dalw.wells&hl=ar&gl=SA',
    'https://apps.apple.com/app/id123456789',
    'https://apps.apple.com/sa/app/id123456789',
    'https://apps.apple.com/sa/app/%D8%AF%D9%84%D9%88/id123456789?l=ar',
    'https://apps.microsoft.com/detail/9WZDNCRFHVN5?hl=en-US&gl=US',
  ];
  for (const url of ok) assert.equal(i.adLinkProblem(url), null, url);
  const store = [
    'https://play.google.com/',
    'https://play.google.com/store/search?q=dalw&c=apps',
    'https://play.google.com/store/apps/developer?id=Dalw',
    'https://play.google.com/store/apps/dev?id=123456789',
    'https://play.google.com/store/apps/collection/topselling_free?id=com.dalw.wells',
    'https://play.google.com/store/books/details?id=com.dalw.wells',
    'https://play.google.com/store/apps/details/../developer?id=com.dalw.wells',
    'https://play.google.com/store/apps/details',
    'https://play.google.com/store/apps/details?id=dalw',
    'https://play.google.com/store/apps/details?id=com.dalw.wells&id=com.other.app',
    'https://play.google.com/store/apps/details?id=com.dalw.wells&referrer=x',
    'https://play.google.com/store/apps/details?id=com.dalw.wells&url=https://evil.example',
    'https://play.google.com/store/apps/details?id=com.dalw.wells#x',
    'https://play.google.com/store/apps/details/?id=com.dalw.wells',
    'https://apps.apple.com/us/developer/dalw/id123456789',
    'https://apps.apple.com/us/app-bundle/dalw/id123456789',
    'https://apps.apple.com/us/charts/iphone',
    'https://apps.apple.com/us/iphone/search?term=dalw',
    'https://apps.apple.com/us/app/dalw/id123456789/reviews',
    'https://apps.apple.com/us/app/dalw/x/id123456789',
    'https://apps.apple.com/us/app/dalw',
    'https://itunes.apple.com/us/app/dalw/id123456789',
    'https://apps.microsoft.com/search?query=dalw',
    'https://apps.microsoft.com/search/publisher?name=Dalw',
    'https://apps.microsoft.com/detail/dalw',
  ];
  const lookalikes = [
    'https://play.google.com.evil.example/store/apps/details?id=com.dalw.wells',
    'https://play-google.com/store/apps/details?id=com.dalw.wells',
    'https://www.play.google.com/store/apps/details?id=com.dalw.wells',
    'https://apps.apple.com.evil.example/app/id123456789',
    'https://appsapple.com/app/id123456789',
    'https://apps-microsoft.com/detail/9wzdncrfhvn5',
  ];
  for (const url of [...store, ...lookalikes]) assert.equal(i.adLinkProblem(url), 'store', url);
  assert.equal(i.adLinkProblem('http://play.google.com/store/apps/details?id=com.dalw.wells'), 'not_https');
  assert.equal(i.adStoreApp(new URL('https://apps.microsoft.com/detail/9WZDNCRFHVN5')), i.adStoreApp(new URL('https://apps.microsoft.com/detail/9wzdncrfhvn5')));
  assert.equal(i.adStoreApp(new URL('http://play.google.com/store/apps/details?id=com.dalw.wells')), null);
});

const input = (over: Record<string, unknown> = {}) => ({ id: ID(1), link: 'https://dalw.example/wells', surfaces: ['watch', 'home', 'home'], firstDay: '2027-01-05', lastDay: '2027-02-04', priority: 'normal', ...over });
const issues = (over: Record<string, unknown>) => {
  const r = i.AdInputSchema.safeParse(input(over));
  return r.success ? [] : r.error.issues.map((x) => `${x.path.join('.')}:${x.message}`);
};

test('an ad is its link, position, schedule and priority, and nothing more', () => {
  assert.deepEqual(i.AdInputSchema.parse(input()).surfaces, ['home', 'watch']);
  assert.match(i.newAdId(), a.AD_ID);
  for (const days of [{ firstDay: null }, { lastDay: null }, { firstDay: null, lastDay: null }]) assert.deepEqual(issues(days), []);
  assert.deepEqual(issues({ lastDay: '2027-01-01' }), ['lastDay:dates_invalid']);
  assert.deepEqual(issues({ link: '' }), ['link:required']);
  assert.deepEqual(issues({ link: 'http://dalw.example' }), ['link:not_https']);
  assert.deepEqual(issues({ surfaces: [] }), ['surfaces:required']);
  for (const over of [{ priority: 'urgent' }, { surfaces: ['search'] }, { id: 'x' }, { name: 'Dalw' }]) assert.equal(issues(over).length, 1, JSON.stringify(over));
});

test('the text of a report keeps what was chosen, where the ad was and the note', () => {
  for (const reason of r.AD_REPORT_REASONS) for (const surface of [...a.AD_SURFACES, null]) for (const note of ['', 'one\ntwo', '[ad other] not a tag']) {
    assert.deepEqual(r.readAdReport(r.adReportText({ reason, surface, note })), { reason, surface, note });
  }
  for (const other of [null, '', 'a note', '[ad nothing] x', '[violence]\nx', 'x\n[ad other]']) assert.equal(r.readAdReport(other), null);
});
