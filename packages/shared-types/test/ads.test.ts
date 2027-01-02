/**
 * Our own ads (wiki AUN-ADS, docs/features/ads.md): the public answer and how it is read, the pick, the counting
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
  sponsor: { name: 'Dalw Water Trust', kind: 'sponsor' },
  paidBy: null,
  headline: 'Clean water for 12 villages this winter',
  body: null,
  image: { url: 'https://media.example/ads/1.webp', alt: 'A stone well' },
  link: { url: 'https://www.dalw.example/wells', domain: 'dalw.example' },
  weight: 1,
  startsAt: '2027-01-05T05:00:00.000Z',
  endsAt: '2027-02-05T05:00:00.000Z',
  ...over,
});
const answer = (...ads: unknown[]) => ({ success: true, version: 1, ads });
const IN = Date.parse('2027-01-10T00:00:00Z');

test('every label is there in both languages, and Arabic has no Latin letters or digits', () => {
  for (const labels of [a.AD_SURFACE_LABELS, a.AD_PLATFORM_LABELS, a.AD_LANGUAGE_LABELS, a.AD_WEIGHT_LABELS, a.AD_CAMPAIGN_STATE_LABELS, a.AD_APPROVAL_CHECK_LABELS, r.AD_REPORT_REASON_LABELS]) {
    for (const [key, label] of Object.entries(labels)) {
      assert.ok(label.en.trim() && label.ar.trim(), key);
      assert.ok(!/[A-Za-z0-9]/.test(label.ar), `${key}: ${label.ar}`);
      assert.ok(!/['"]/.test(label.en), `${key}: straight quote`);
    }
  }
});

test('an answer is read whole, and anything unexpected means fewer ads', () => {
  assert.equal(a.readAds(answer(ad())).length, 1);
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
    ad({ headline: ' ' }),
    ad({ weight: 4 }),
    ad({ endsAt: 'soon' }),
    ad({ link: { url: 'http://dalw.example/', domain: 'dalw.example' } }),
    ad({ link: { url: 'javascript:alert(1)', domain: 'dalw.example' } }),
    // The card would say one address and open another
    ad({ link: { url: 'https://other.example/', domain: 'dalw.example' } }),
  ];
  for (const one of bad) assert.deepEqual(a.readAds(answer(one, ad({ id: ID(2) }))).map((x) => x.id), [ID(2)], JSON.stringify(one));
});

test('the pick goes by weight and leaves out what is hidden or outside its dates', () => {
  const ads = a.readAds(answer(ad(), ad({ id: ID(2), weight: 3 })));
  const pick = (random: number, over: Partial<Parameters<typeof a.pickAd>[1]> = {}) => a.pickAd(ads, { hidden: new Set(), now: IN, random: () => random, ...over })?.id ?? null;
  assert.equal(pick(0), ID(1));
  assert.equal(pick(0.24), ID(1));
  assert.equal(pick(0.25), ID(2));
  assert.equal(pick(0.999), ID(2));
  assert.equal(pick(0, { hidden: new Set([ID(1)]) }), ID(2));
  assert.equal(pick(0, { hidden: new Set([ID(1), ID(2)]) }), null);
  assert.equal(pick(0, { now: Date.parse('2027-01-05T04:59:59.999Z') }), null);
  assert.equal(pick(0, { now: Date.parse('2027-01-05T05:00:00Z') }), ID(1));
  assert.equal(pick(0, { now: Date.parse('2027-02-05T05:00:00Z') }), null);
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
  for (const [first, last] of [['2027-01-05', '2027-02-04'], ['2027-03-10', '2027-03-14'], ['2027-11-07', '2027-11-30'], ['2027-12-31', '2028-01-01']]) {
    const w = a.adWindow(first!, last!)!;
    assert.deepEqual(a.adWindowDays(w.startsAt, w.endsAt), { firstDay: first, lastDay: last });
  }
});

test('what a campaign is doing follows its dates only while it is approved', () => {
  const w = a.adWindow('2027-01-05', '2027-01-06')!;
  const at = (iso: string, status: a.AdCampaignStatus = 'approved') => a.adCampaignState({ status, ...w }, Date.parse(iso));
  assert.equal(at('2027-01-05T04:59:59Z'), 'scheduled');
  assert.equal(at('2027-01-05T05:00:00Z'), 'showing');
  assert.equal(at('2027-01-07T04:59:59Z'), 'showing');
  assert.equal(at('2027-01-07T05:00:00Z'), 'ended');
  for (const status of ['draft', 'stopped'] as const) assert.equal(at('2027-01-06T00:00:00Z', status), status);
  assert.equal(a.adCampaignState({ status: 'draft', ...w, waiting: true }, IN), 'pending');
  assert.equal(a.adCampaignState({ status: 'stopped', ...w, waiting: true }, IN), 'stopped');
  assert.equal(a.adCampaignState({ status: 'approved', startsAt: null, endsAt: null }, IN), 'ended');
});

const SPONSOR = { website: 'https://www.dalw.example', kind: 'sponsor' as const };

test('a link stays on the sponsor’s own domain and is a plain https address', () => {
  for (const ok of ['https://dalw.example/wells', 'https://www.dalw.example/', 'https://give.dalw.example/a?from=alummahnow', 'https://dalw.example:443/']) assert.equal(i.adLinkProblem(ok, SPONSOR), null, ok);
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
    ['https://play.google.com/store/apps/details?id=net.example', 'store'],
    ['https://notdalw.example/', 'other_domain'],
    ['https://dalw.example.evil.example/', 'other_domain'],
  ];
  for (const [url, problem] of wrong) assert.equal(i.adLinkProblem(url, SPONSOR), problem, url);
});

test('only our own ads open a store page, and only of our own apps', () => {
  const apps = { androidPackages: ['net.alummahnow.viewer'], appleIds: ['123456789'] };
  const own = { website: 'https://alummahnow.net', kind: 'own' as const };
  const play = (id: string) => `https://play.google.com/store/apps/details?id=${id}`;
  assert.equal(i.adLinkProblem(play('net.alummahnow.viewer'), own, apps), null);
  assert.equal(i.adLinkProblem(play('com.other'), own, apps), 'store');
  assert.equal(i.adLinkProblem(play('net.alummahnow.viewer'), own), 'store');
  assert.equal(i.adLinkProblem(play('net.alummahnow.viewer'), { ...SPONSOR }, apps), 'store');
  assert.equal(i.adLinkProblem('https://apps.apple.com/us/app/x/id123456789', own, apps), null);
  assert.equal(i.adLinkProblem('https://apps.apple.com/us/app/x/id1234567890', own, apps), 'store');
  assert.equal(i.adLinkProblem('https://alummahnow.net/apps', own, apps), null);
});

const campaign = (over: Record<string, unknown> = {}) => ({
  sponsorId: 'ads_1',
  name: 'Winter wells',
  linkUrl: 'https://dalw.example/wells',
  imageKey: `/ads/${'a1'.repeat(16)}.jpg`,
  texts: { en: { headline: 'Clean water', body: '', alt: 'A stone well' }, ar: { headline: 'ماء نظيف', alt: 'بئر من حجر' } },
  surfaces: ['watch', 'home', 'home'],
  platforms: ['web'],
  languages: ['ar', 'en'],
  firstDay: '2027-01-05',
  lastDay: '2027-02-04',
  weight: 1,
  ...over,
});
const issues = (over: Record<string, unknown>) => {
  const r = i.AdCampaignInputSchema.safeParse(campaign(over));
  return r.success ? [] : r.error.issues.map((x) => `${x.path.join('.')}:${x.message}`);
};

test('a campaign is cleaned: empty lines are none, and each choice is there once', () => {
  const r = i.AdCampaignInputSchema.parse(campaign({ paidByEn: '  ' }));
  assert.equal(r.texts.en?.body, null);
  assert.equal(r.paidByEn, null);
  assert.deepEqual(r.surfaces, ['home', 'watch']);
  assert.deepEqual(r.languages, ['en', 'ar']);
});

test('a campaign is refused without its texts, with long ones, wrong dates or half of who paid', () => {
  assert.deepEqual(issues({ texts: { en: campaign().texts.en } }), ['texts.ar:texts_missing']);
  assert.deepEqual(issues({ languages: ['en'], texts: { en: campaign().texts.en } }), []);
  assert.deepEqual(issues({ lastDay: '2027-01-01' }), ['lastDay:dates_invalid']);
  assert.deepEqual(issues({ paidByEn: 'Dalw Group' }), ['paidByAr:paid_by_missing']);
  const text = (en: Record<string, unknown>) => issues({ texts: { ...campaign().texts, en: { ...campaign().texts.en, ...en } } }).length;
  assert.equal(text({ headline: 'x'.repeat(60), body: 'x'.repeat(120) }), 0);
  assert.equal(text({ headline: 'x'.repeat(61) }), 1);
  assert.equal(text({ body: 'x'.repeat(121) }), 1);
  assert.equal(text({ alt: ' ' }), 1);
  assert.equal(text({ headline: 'two\nlines' }), 1);
  assert.equal(text({ headline: 'turned \u202E around' }), 1);
  // These wait for their store's answer
  for (const platform of ['desktop', 'tv']) assert.equal(issues({ platforms: [platform] }).length, 1, platform);
  assert.equal(issues({ price: 100 }).length, 1);
});

test('a sponsor has both names and a real website', () => {
  const sponsor = { nameEn: 'Dalw Water Trust', nameAr: 'وقف دلو للماء', website: 'https://dalw.example', kind: 'sponsor' };
  assert.ok(i.AdSponsorInputSchema.safeParse(sponsor).success);
  for (const over of [{ nameAr: '' }, { website: 'https://bit.ly/x' }, { website: 'https://10.0.0.1' }, { kind: 'network' }, { contact: 'x' }]) assert.ok(!i.AdSponsorInputSchema.safeParse({ ...sponsor, ...over }).success, JSON.stringify(over));
});

test('the text of a report keeps what was chosen, where the ad was and the note', () => {
  for (const reason of r.AD_REPORT_REASONS) for (const surface of [...a.AD_SURFACES, null]) for (const note of ['', 'one\ntwo', '[ad other] not a tag']) {
    assert.deepEqual(r.readAdReport(r.adReportText({ reason, surface, note })), { reason, surface, note });
    assert.deepEqual(r.readAdReport(r.adReportText({ reason, surface, note, again: true })), { reason, surface, note, again: true });
  }
  for (const other of [null, '', 'a note', '[ad nothing] x', '[violence]\nx', 'x\n[ad other]']) assert.equal(r.readAdReport(other), null);
  assert.equal(r.adReasonText('after_report', 'ar'), 'بعد بلاغ');
  assert.equal(r.adReasonText('The page changed', 'ar'), 'The page changed');
});
