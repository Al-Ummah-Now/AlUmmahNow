/** A campaign's results and the sponsor's report (docs/features/ads.md §Results): what it says, and what it must not. */
import './support/next-navigation-stub';
import './support/ads-api-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import type { AdCampaignView, AdResults } from '@al-ummah/shared-types';
import { CampaignResults } from '../src/components/ads/CampaignResults';
import { InReport } from '../src/components/ads/UnusualDays';
import { ReportSheet } from '../src/components/ads/ReportSheet';
import { detailValue } from '../src/components/audit/audit-model';
import { createTranslator } from '../src/i18n/translate';
import { adReport, everyDay, openedShare, reportCsv } from '../src/lib/ads/results';
import { dropBubbles, renderStatic } from './support/render';

(globalThis as unknown as { React: unknown }).React = React;

const version = {
  revision: 1,
  sponsor: { id: 'ads_1', nameEn: '=Dalw "Water", Trust', nameAr: 'أمانة دلو للمياه', kind: 'sponsor', website: 'https://dalw.example' },
  paidByEn: null,
  paidByAr: null,
  texts: { en: { headline: 'Clean water' }, ar: { headline: 'ماء نظيف' } },
  startsAt: '2027-01-05T05:00:00.000Z',
  endsAt: '2027-02-05T05:00:00.000Z',
};
const campaign = { id: 'adk_1', name: 'OUR PRIVATE NAME', latest: version, approved: version, stopped: null } as unknown as AdCampaignView;
const results: AdResults = {
  total: { shown: 1390, opened: 24 },
  days: [
    { day: '2027-01-05', shown: 1200, opened: 15, estimated: true, soFar: false },
    { day: '2027-01-07', shown: 190, opened: 9, estimated: false, soFar: true },
  ],
  surfaces: [{ key: 'home', shown: 1390, opened: 24 }],
  languages: [{ key: 'en', shown: 1390, opened: 24 }],
  platforms: [{ key: 'web', shown: 1200, opened: 24 }, { key: 'tv', shown: 190, opened: null }],
  reports: 2,
  unusual: [],
  missing: [],
  today: 'read',
};
const report = (locale: 'en' | 'ar', r = results, file = false, c = campaign) => adReport({ campaign: c, results: r, locale, t: createTranslator(locale), now: new Date('2027-01-07T18:00:00Z'), file });
const text = (html: string) => dropBubbles(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the results page', () => {
  const page = (r: AdResults, locale: 'en' | 'ar' = 'en') => renderStatic(React.createElement(CampaignResults, { results: r, t: createTranslator(locale), locale }), locale);

  it('a day without counts is a gap, and a TV is left out of the share', () => {
    assert.deepEqual(everyDay(results.days).map((d) => [d.day, d.result?.shown ?? null]), [['2027-01-05', 1200], ['2027-01-06', null], ['2027-01-07', 190]]);
    assert.deepEqual(everyDay([]), []);
    assert.equal(openedShare(results), 24 / 1200);
    assert.equal(openedShare({ ...results, platforms: [] }), null);
  });

  it('marks an estimated day and one that is not over', () => {
    const shown = text(page(results));
    for (const part of ['1,390', '2.0%', 'Jan 5*', 'Jan 7 (so far)', '* Estimated', 'The numbers are approximate']) assert.ok(shown.includes(part), part);
    const arabic = text(page(results, 'ar'));
    assert.ok(arabic.includes('١٣٩٠') && arabic.includes('حتى الآن'));
    assert.doesNotMatch(arabic, /[0-9A-Za-z]/);
  });

  it('names each day with unusual counts; the report marks only those compared with other days of the ad', () => {
    const day = (d: string, why: AdResults['unusual'][number]['why'], more = {}) => ({ day: d, platform: 'web' as const, event: 'shown' as const, count: 28_800, why, compared: 140, ...more });
    const admins: AdResults['unusual'] = [day('2027-01-05', 'pages'), day('2027-01-05', 'limit', { platform: 'android', compared: 10_000 }), day('2027-01-07', 'pressed', { event: 'opened', count: 40, compared: 50 })];
    const shown = text(page({ ...results, unusual: [...admins, day('2027-01-05', 'usual', { count: 1300, compared: 400 })] }));
    for (const part of ['Shown: 28,800. Far more than the website’s pages were opened that day: about 140.', 'nothing to compare it with yet: we look at every day over 10,000.', 'Shown: 1,300. Its usual day: about 400.', 'Opened: 40. Opened more than half as often as it was shown that day: 50.']) assert.ok(shown.includes(part), part);
    for (const locale of ['en', 'ar'] as const) assert.doesNotMatch(text(page({ ...results, unusual: admins }, locale)), locale === 'en' ? /usual/i : /معتاد|[0-9A-Za-z]/, 'nothing to compare with, so nothing "usual"');
    assert.ok(!page(results).includes('ad-unusual'));
    const beside = (locale: 'en' | 'ar', unusual: AdResults['unusual']) => text(renderStatic(React.createElement(InReport, { results: { ...results, unusual }, t: createTranslator(locale) }), locale)).trim();
    const notes = (r: ReturnType<typeof report>) => r.tables[0]!.rows.map((row) => row[3]);
    for (const file of [false, true]) {
      assert.deepEqual(report('en', { ...results, unusual: admins }, file), report('en', results, file), 'the sponsor reads nothing of these');
      const of = (locale: 'en' | 'ar') => report(locale, { ...results, unusual: [...admins, day('2027-01-05', 'usual'), day('2027-01-07', 'early')] }, file);
      assert.deepEqual(notes(of('en')), ['estimated, much higher than usual', 'so far, much higher than usual']);
      assert.ok(of('en').notes.includes('Much higher than usual: some of these may not be real views.'));
      assert.ok(notes(of('ar'))[0]!.endsWith('أعلى بكثير من المعتاد') && of('ar').notes.some((n) => /مشاهدات حقيقية/.test(n)));
    }
    assert.equal(beside('en', admins), '');
    assert.match(beside('en', [...admins, day('2027-01-05', 'usual')]), /mark 1 day as much higher than usual/);
    assert.match(beside('ar', [...admins, day('2027-01-05', 'usual'), day('2027-01-07', 'early')]), /يومين/);
    const [en, ar] = [createTranslator('en'), createTranslator('ar')];
    const detail = (key: string, value: unknown, locale: 'en' | 'ar') => detailValue(key, value, locale === 'en' ? en : ar, { locale, action: 'ads.unusual-day' });
    assert.deepEqual([['day', '2027-01-05'], ['platform', 'web'], ['counted', 'opened'], ['count', 28_800], ['why', 'usual']].map(([k, v]) => detail(k as string, v, 'en')), ['Jan 5, 2027', 'Website', 'Opened', '28,800', 'The ad’s usual day']);
    assert.equal(detail('why', 'pages', 'ar'), 'مرات فتح صفحات الموقع');
  });

  it('says when today is missing, and when nothing was counted', () => {
    assert.match(page({ ...results, today: 'unavailable' }), /Today’s numbers can’t be read/);
    const nothing: AdResults = { ...results, total: { shown: 0, opened: 0 }, days: [], surfaces: [], languages: [], platforms: [] };
    for (const r of [{ ...nothing, today: 'unavailable' as const }, { ...nothing, missing: ['2027-01-05'] }]) {
      const shown = text(page(r));
      assert.match(shown, /There are no numbers to show/);
      assert.doesNotMatch(shown, /Nothing was counted|days below/);
      assert.match(shown, /Shown — /, 'never a zero');
      assert.ok(report('en', r).facts.some((f) => f[0] === 'Shown' && f[1] === 'not available'));
      assert.ok(!report('en', r).notes.some((x) => /fewer than/.test(x)));
    }
    assert.match(page({ ...nothing, today: 'unavailable' }), /The counts can’t be read right now/);
    assert.match(text(page({ ...results, missing: ['2027-01-06', '2027-01-08', '2027-01-09', '2027-01-10'] })), /Not in these numbers: Jan 6, Jan 8 – Jan 10\./);
    const none = page({ ...results, total: { shown: 0, opened: 0 }, days: [], surfaces: [], languages: [], platforms: [], today: 'not_set_up' });
    assert.match(none, /There are no numbers to show/);
    assert.match(page({ ...nothing, today: 'read' }), /Nothing was counted yet/, 'only when it was really looked at');
    assert.match(none, /not counted on this copy/);
  });
});

describe('the report for the sponsor', () => {
  it('says "about" for what was shown and opened, and once how we count', () => {
    const numbers = (locale: 'en' | 'ar', file = false, r = results) => report(locale, r, file).facts.filter((_, i) => i > 1 && i < 5);
    assert.deepEqual(numbers('en'), [['Shown', 'about 1,390'], ['Opened', 'about 24'], ['Reports from people', '2']]);
    assert.deepEqual(numbers('en', true), [['Shown (about)', '1390'], ['Opened (about)', '24'], ['Reports from people', '2']], 'a spreadsheet can add them up');
    assert.match(numbers('ar')[0]![1], /^نحو /);
    for (const [total, shown, opened] of [[{ shown: 0, opened: 0 }, '0', 'fewer than 10'], [{ shown: 5, opened: null }, 'about 5', 'not measured']] as const) {
      const [a, b] = numbers('en', false, { ...results, total });
      assert.deepEqual([a![1], b![1]], [shown, opened]);
    }
    for (const locale of ['en', 'ar'] as const) assert.equal(report(locale).notes.filter((n) => /approximate|تقريبية/.test(n)).length, 1);
  });

  it('has the numbers and what they mean, without our name for the campaign', () => {
    for (const locale of ['en', 'ar'] as const) {
      const html = renderStatic(React.createElement(ReportSheet, { report: report(locale), locale, from: 'x' }), locale);
      assert.match(html, locale === 'ar' ? /dir="rtl"/ : /dir="ltr"/);
      assert.ok(html.includes(version.texts[locale].headline));
      assert.ok(!html.includes(campaign.name) && !reportCsv(report(locale, results, true)).includes(campaign.name));
    }
    assert.deepEqual(report('en').facts.map((f) => f[0]), ['Sponsor', 'Dates', 'Shown', 'Opened', 'Reports from people', 'Made on']);
    assert.doesNotMatch(text(renderStatic(React.createElement(ReportSheet, { report: report('ar'), locale: 'ar', from: 'س' }), 'ar')), /[0-9A-Za-z]/);
  });

  it('fewer than 10 openings are not a number, and a TV is not measured', () => {
    const rows = Object.fromEntries(report('en').tables.map((x) => [x.key, x.rows]));
    assert.deepEqual(rows.days, [['Jan 5', '1,200', '15', 'estimated'], ['Jan 7', '190', 'fewer than 10', 'so far']]);
    assert.deepEqual(rows.platforms!.map((r) => r[2]), ['24', 'not measured']);
    const exact: AdResults = { ...results, total: { shown: 1200, opened: 10 }, days: [{ day: '2027-01-05', shown: 1200, opened: 10, estimated: false, soFar: false }], surfaces: [], languages: [], platforms: [] };
    assert.deepEqual(report('en', exact).tables[0], { key: 'days', title: 'By day', head: ['Day', 'Shown (about)', 'Opened (about)'], rows: [['Jan 5', '1,200', '10']] });
    assert.ok(report('en').notes.length === report('en', exact).notes.length + 4, 'only the notes that apply');
  });

  it('names each missing day and says when today is missing, in the sheet and the file', () => {
    const r: AdResults = { ...results, missing: ['2027-01-06', '2027-01-08', '2027-01-09'], today: 'unavailable' };
    assert.deepEqual(report('en', r).facts.find((f) => f[0] === 'Days not included'), ['Days not included', 'Jan 6, Jan 8 – Jan 9']);
    assert.ok(reportCsv(report('en', r, true)).includes('Days not included,"2027-01-06, 2027-01-08 – 2027-01-09"'));
    for (const locale of ['en', 'ar'] as const) {
      const added = report(locale, r).notes.filter((n) => !report(locale).notes.includes(n));
      assert.equal(added.length, 2);
      assert.match(added.join(' '), locale === 'en' ? /are not zero.*Today’s numbers could not be read/ : /ليست صفرًا.*أعداد اليوم/);
    }
  });

  it('a file never starts a formula, however it is hidden', () => {
    const line = (value: string) => reportCsv({ title: 'x', headline: value, facts: [], tables: [], notes: [] }).split('\r\n')[0]!;
    for (const bad of ['=1', '+1', '-1', '@a', '\t=1', '\tx', ' =1', '\u00a0=1', '＝1', '＋1', '－1', '＠a', '\u200e=1', '\u200f+1', '\u202b=1', '\u2068=1', '\ufeff=1']) assert.match(line(bad), /^\uFEFFx,"?'/u, JSON.stringify(bad));
    for (const good of ['a=1', 'Clean water', '5', 'ماء']) assert.equal(line(good), `\uFEFFx,${good}`);
  });

  it('nor inside a cell, where Excel cuts at ";" when that is the list separator', () => {
    const line = (value: string) => reportCsv({ title: 'x', headline: value, facts: [], tables: [], notes: [] }).split('\r\nx,')[0]!.replace(/^\uFEFFx,/u, '').replace(/\r\n\r\n$/, '');
    assert.equal(line("Dalw;=cmd|'/C calc'!A0"), `"Dalw;'=cmd|'/C calc'!A0"`);
    for (const sep of [';', '\t', '\n', '\r']) {
      for (const f of ['=', '+', '-', '@', '＝', '＋', '－', '＠', ' =', '\u200e=', '"=', ' "\u202b@']) {
        const out = line(`a${sep}${f}1`);
        assert.ok(out.startsWith(`"a${sep}'`), JSON.stringify([sep, f, out]));
      }
    }
    assert.equal(line('a;;=1'), `"a;;'=1"`);
    assert.equal(line('Wells; 12 villages'), '"Wells; 12 villages"');
    assert.equal(line('a-b=c'), 'a-b=c');
  });

  it('the day it was stopped is on it, and the reason is not', () => {
    const facts = report('en', results, false, { ...campaign, stopped: { at: '2027-01-07T02:00:00Z', by: 'usr_1', reason: 'secret' } } as AdCampaignView).facts;
    assert.deepEqual(facts.find((f) => f[0] === 'Stopped on'), ['Stopped on', 'January 6, 2027']);
    assert.ok(!JSON.stringify(facts).includes('secret'));
  });

  it('as a file: plain digits and dates, and a name is never a formula', () => {
    const csv = reportCsv(report('ar', results, true));
    assert.ok(csv.startsWith('\uFEFF') && csv.endsWith('\r\n'));
    assert.ok(csv.includes('\r\n2027-01-05,1200,15,تقديري\r\n') && csv.includes('أقل من ١٠'));
    assert.ok(reportCsv(report('en', results, true)).includes(`Sponsor,"'=Dalw ""Water"", Trust"\r\n`));
  });
});

it('a link that stopped an ad is in words in its history', () => {
  for (const [locale, reason, problem] of [['en', /link/i, 'The page does not open.'], ['ar', /رابط/, 'الصفحة لا تفتح.']] as const) {
    const show = (key: string, value: string) => detailValue(key, value, createTranslator(locale), { action: 'ads.campaign-stop', locale });
    assert.match(show('reason', 'link_failed'), reason);
    assert.equal(show('problem', 'unreachable'), problem);
  }
});
