/** The Ads pages (wiki AUN-ADS §5): what the form sends, every refusal in words, the card's preview, the approver's ticks. */
import './support/next-navigation-stub';
import './support/ads-api-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { AD_APPROVAL_CHECKS, AD_APPROVAL_CHECK_LABELS, AD_LANGUAGE_LABELS, AD_PLATFORM_LABELS, AD_SURFACE_LABELS, AD_WEIGHT_LABELS, AdCampaignInputSchema, type AdCampaignView, type AdRevisionView, type WorkflowRequestView } from '@al-ummah/shared-types';
import { AD_POLICY } from '../src/lib/ads/policy';
import { adDaysText, adsErrorKey, adsFieldKey, campaignFormOf, campaignInput, editEndsApproval, newCampaignForm } from '../src/lib/ads/model';
import { AdCardPreview } from '../src/components/ads/AdCardPreview';
import { detailValue } from '../src/components/audit/audit-model';
import { CampaignsTable } from '../src/components/ads/CampaignsTable';
import { RequestActions } from '../src/components/workflows/RequestActions';
import { navAccessFor } from '../src/lib/nav-access-for';
import { visibleItems, visibleSubPages } from '../src/components/shell/nav-model';
import en from '../src/i18n/messages/ads.en';
import ar from '../src/i18n/messages/ads.ar';
import { createTranslator } from '../src/i18n/translate';
import { renderStatic } from './support/render';

(globalThis as unknown as { React: unknown }).React = React;

const latest: AdRevisionView = {
  revision: 2,
  sponsor: { id: 'ads_1', nameEn: 'Dalw Water Trust', nameAr: 'أمانة دلو للمياه', kind: 'sponsor', website: 'https://dalw.example' },
  paidByEn: null,
  paidByAr: null,
  linkUrl: 'https://www.dalw.example/wells',
  imageKey: `/ads/${'a'.repeat(32)}.jpg`,
  imageUrl: 'https://images.example/well.jpg',
  texts: { en: { creativeId: 'adc_1', headline: 'Clean water', body: null, alt: 'A well' }, ar: { creativeId: 'adc_2', headline: 'ماء نظيف', body: 'نص', alt: 'بئر' } },
  surfaces: ['home'],
  platforms: ['web'],
  languages: ['en'],
  firstDay: '2027-01-05',
  lastDay: '2027-02-04',
  startsAt: '2027-01-05T05:00:00.000Z',
  endsAt: '2027-02-05T05:00:00.000Z',
  weight: 2,
  createdBy: 'usr_1',
  createdAt: '2027-01-01T00:00:00.000Z',
};
const campaign = { id: 'adc', sponsorId: 'ads_1', name: 'Winter wells', status: 'draft', state: 'draft', latest, approved: null, approvedRevision: null, requestId: null, stopped: null, deletedAt: null } as unknown as AdCampaignView;

describe('the campaign form', () => {
  it('sends back what the server accepts, unchanged when nothing was edited', () => {
    const sent = AdCampaignInputSchema.parse(campaignInput(campaignFormOf(campaign)));
    assert.deepEqual([sent.linkUrl, sent.imageKey, sent.firstDay, sent.lastDay, sent.weight, sent.paidByEn], [latest.linkUrl, latest.imageKey, '2027-01-05', '2027-02-04', 2, null]);
    assert.deepEqual(sent.texts, { en: { headline: 'Clean water', body: null, alt: 'A well' }, ar: { headline: 'ماء نظيف', body: 'نص', alt: 'بئر' } }, 'the Arabic words stay though only English shows');
  });

  it('names each empty field of a new campaign, and every code has words', () => {
    const result = AdCampaignInputSchema.safeParse(campaignInput(newCampaignForm()));
    assert.equal(result.success, false);
    const paths = result.error!.issues.map((i) => i.path.join('.'));
    for (const path of ['sponsorId', 'name', 'linkUrl', 'imageKey', 'texts.en.headline', 'texts.ar.alt']) assert.ok(paths.includes(path), path);
    assert.ok(!paths.includes('surfaces') && !paths.includes('languages'));
  });

  it('a half-written language that is not chosen is left out', () => {
    const form = campaignFormOf(campaign);
    form.texts.ar.alt = '';
    assert.deepEqual(Object.keys(campaignInput(form).texts), ['en']);
  });
});

describe('words', () => {
  it('a refusal the page does not know still says something', () => {
    assert.equal(adsErrorKey({ code: 'stop_first' }), 'ads.errors.stop_first');
    assert.equal(adsErrorKey({ code: 'brand_new_code' }), 'ads.errors.failed');
    assert.equal(adsErrorKey({}), 'ads.errors.failed');
    assert.equal(adsFieldKey('shortener'), 'ads.problems.shortener');
    assert.equal(adsFieldKey('too_small'), 'ads.problems.required');
  });

  it('every code of admin-api’s ads router has a message in both languages', () => {
    const router = readFileSync(new URL('../../admin-api/src/routers/ads.router.ts', import.meta.url), 'utf8');
    const codes = new Set([...router.matchAll(/new HttpError\(4\d\d, '([a-z_]+)'/g)].map((m) => m[1]!));
    // Passed on from the approvals, from looking up a video or a channel, and from the picture's upload
    for (const code of ['nobody_can_approve', 'change_pending', 'invalid_target', 'target_not_found', 'invalid_image', 'image_size', 'image_service_unavailable', 'invalid_file_type']) codes.add(code);
    assert.ok(codes.size > 10);
    for (const code of codes) {
      assert.equal(adsErrorKey({ code }), `ads.errors.${code}`);
      assert.ok(en.errors[code as keyof typeof en.errors] && ar.errors[code as keyof typeof ar.errors], code);
    }
  });

  it('warns only an admin who could still approve the ad before they change it', () => {
    const ad = (createdBy: string, wroteLatest = createdBy) => ({ createdBy, latest: { ...latest, createdBy: wroteLatest } });
    assert.equal(editEndsApproval(ad('amal'), 'bilal'), true);
    assert.equal(editEndsApproval(ad('amal'), 'amal'), false);
    assert.equal(editEndsApproval(ad('amal', 'bilal'), 'bilal'), false, 'already wrote a part of it');
    assert.equal(editEndsApproval(ad('amal', 'bilal'), 'dina'), true);
    assert.equal(editEndsApproval(ad('amal'), undefined), false);
  });

  it('the days read as they were chosen, the last one included', () => {
    assert.match(adDaysText(latest, 'en'), /Jan 5.*Feb 4, 2027/);
    assert.match(adDaysText(latest, 'ar'), /٥.*٤.*٢٠٢٧/);
    assert.doesNotMatch(adDaysText(latest, 'ar'), /[0-9]/);
  });

  it('the address problem names https in both languages', () => {
    for (const words of [en, ar]) for (const text of [words.problems.not_https, words.sponsors.websiteHelp]) assert.ok(text.includes('https://'), text);
  });

  it('What we refuse is whole in both languages', () => {
    assert.deepEqual(AD_POLICY.map((p) => p.items.length), [15, 4, 5, 4, 2]);
    for (const item of AD_POLICY.flatMap((p) => p.items)) {
      assert.match(item.ar, /[\u0600-\u06FF]/);
      assert.doesNotMatch(item.ar, /[A-Za-z0-9]/);
    }
  });
});

describe('the history in words', () => {
  const say = (key: string, value: unknown, locale: 'en' | 'ar' = 'en') => detailValue(key, value, createTranslator(locale), { locale, action: 'ads.campaign-edit' });
  it('codes, lists and days read as the form shows them', () => {
    const cases: [string, unknown, string, string][] = [
      ['surfaces', ['home', 'watch'], ['home', 'watch'].map((s) => AD_SURFACE_LABELS[s as 'home'].en).join(', '), ['home', 'watch'].map((s) => AD_SURFACE_LABELS[s as 'home'].ar).join('، ')],
      ['platforms', ['web'], AD_PLATFORM_LABELS.web.en, AD_PLATFORM_LABELS.web.ar],
      ['languages', ['ar'], AD_LANGUAGE_LABELS.ar.en, AD_LANGUAGE_LABELS.ar.ar],
      ['weight', 2, AD_WEIGHT_LABELS[2].en, AD_WEIGHT_LABELS[2].ar],
      ['sponsorKind', 'own', 'Our own', 'لنا'],
      ['firstDay', '2027-01-05', 'Jan 5, 2027', '٥ يناير ٢٠٢٧'],
      ['paidByEn', null, '—', '—'],
      ['imageKey', `/ads/${'a1'.repeat(16)}.jpg`, 'a1a1a1', 'a1a1a1'],
      ['headlineEn', 'web', 'web', 'web'],
    ];
    for (const [key, value, inEnglish, inArabic] of cases) assert.deepEqual([say(key, value), say(key, value, 'ar').replace(/[\u200e\u200f]/g, '')], [inEnglish, inArabic], key);
  });
  it('other pages’ details are as they were', () => {
    assert.equal(detailValue('weight', 2, createTranslator('en'), { locale: 'en', action: 'providers.edit' }), '2');
  });
});

describe('as rendered', () => {
  it('the preview speaks the ad’s language, whatever the admin’s is', () => {
    const ad = { language: 'ar' as const, sponsor: 'أمانة دلو للمياه', headline: 'ماء نظيف', body: null, alt: 'بئر', imageUrl: 'https://images.example/well.jpg', linkUrl: latest.linkUrl };
    const html = renderStatic(React.createElement(AdCardPreview, { ad }), 'en');
    assert.match(html, /lang="ar" dir="rtl"/);
    assert.ok(html.includes('إعلان'));
    assert.match(html, /فتح .?dalw\.example/, 'the domain without www');
    const empty = renderStatic(React.createElement(AdCardPreview, { ad: { ...ad, language: 'en', linkUrl: 'https://', imageUrl: '' } }), 'en');
    assert.ok(empty.includes('No picture yet') && !empty.includes('Open '));
  });

  it('each campaign offers its next step, and a reader none', () => {
    const rows = (c: Partial<AdCampaignView>, canManage = true) => renderStatic(React.createElement(CampaignsTable, { campaigns: [{ ...campaign, ...c }], totals: { adc: { shown: 51150, opened: 641 } }, canManage }), 'en');
    assert.match(rows({}), /data-testid="ad-edit"/);
    assert.match(rows({ state: 'pending', requestId: 'wfr_1' }), /href="\/approvals\/wfr_1"/);
    assert.match(rows({ state: 'showing', status: 'approved' }), /data-testid="ad-stop"/);
    assert.match(rows({ deletedAt: '2027-01-01T00:00:00Z' }), /data-testid="ad-restore"/);
    assert.doesNotMatch(rows({}, false), /ad-edit|ad-stop/);
    assert.match(rows({}), /href="\/ads\/adc\/results"[^>]*>51,150</);
    assert.doesNotMatch(rows({ id: 'other' }), /\/results/, 'nothing counted yet');
  });

  it('a newer version than the one people see is named in the list', () => {
    const row = (c: Partial<AdCampaignView>, locale: 'en' | 'ar' = 'en') => renderStatic(React.createElement(CampaignsTable, { campaigns: [{ ...campaign, state: 'showing', status: 'approved', approvedRevision: 1, ...c } as AdCampaignView], totals: {}, canManage: true }), locale);
    const older = { ...latest, revision: 1 };
    assert.ok(row({ approved: older }).includes('The new version is not sent yet'));
    assert.ok(row({ approved: older, requestId: 'wfr_1' }).includes('A new version waits for approval'));
    assert.ok(row({ approved: older, requestId: 'wfr_1' }, 'ar').includes(ar.campaign.version.waiting));
    assert.doesNotMatch(row({ approved: null, approvedRevision: 2 }), /ad-new-version/);
  });

  it('a tab’s address is closed to whoever can’t see the page', () => {
    for (const role of ['moderator', 'content_reviewer']) assert.deepEqual(visibleSubPages('/ads', navAccessFor(role)), []);
    assert.equal(visibleSubPages('/ads', navAccessFor('admin')).length, 5);
  });

  it('only admins and super admins see the page', () => {
    const sees = (role: string) => visibleItems(navAccessFor(role)).some((i) => i.href === '/ads');
    assert.deepEqual(['super_admin', 'admin', 'moderator', 'content_reviewer'].map(sees), [true, true, false, false]);
  });
});

describe('approving an ad', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    const dialog = dom.window.HTMLDialogElement.prototype;
    dialog.showModal = function showModal() { this.open = true; };
    dialog.close = function close() { this.open = false; };
  });
  after(() => dom.window.close());

  it('Approve waits for every tick and sends them', async () => {
    const { createRoot } = await import('react-dom/client');
    const { withI18n } = await import('./support/render');
    const sent: unknown[][] = [];
    const answer = async (...args: unknown[]) => {
      sent.push(args);
      return { ok: true as const, data: {} as WorkflowRequestView };
    };
    const approvalChecks = AD_APPROVAL_CHECKS.map((key) => ({ key, label: AD_APPROVAL_CHECK_LABELS[key] }));
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    const props = { id: 'wfr_1', version: 3, title: 'Ad', status: 'pending' as const, can: { approve: true, reject: true, withdraw: false }, canRetry: false, approvalChecks, actions: { approve: answer, reject: answer, withdraw: answer, retry: answer, comment: answer } };
    await React.act(async () => root.render(withI18n(React.createElement(RequestActions, props), 'en')));
    const q = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
    for (const key of AD_APPROVAL_CHECKS) {
      assert.equal(q('approval-approve').disabled, true, `still waiting for ${key}`);
      await React.act(async () => q(`approval-check-${key}`).click());
    }
    assert.equal(q('approval-approve').disabled, false);
    await React.act(async () => q('approval-approve').click());
    await React.act(async () => q('approval-approve-confirm').click());
    assert.deepEqual(sent, [['wfr_1', 3, '', [...AD_APPROVAL_CHECKS]]]);
    await React.act(async () => root.unmount());
  });
});

it('the card’s two words match the website’s', () => {
  assert.equal(createTranslator('en')('ads.card.label'), 'Ad');
  assert.equal(createTranslator('ar')('ads.card.label'), 'إعلان');
});

it('every window opens in the middle or at an edge it names: the style reset takes the browser’s own centring away', () => {
  const dir = new URL('../src/', import.meta.url);
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
  const lost = files.filter((f) => [...readFileSync(new URL(f, dir), 'utf8').matchAll(/<dialog\s[\s\S]*?className=(?:"([^"]*)"|\{([^}]*)\})/g)].some((m) => !/\b(?:m|ms|me|mx)-auto\b|\bfixed\b/.test(m[1] ?? m[2]!)));
  assert.deepEqual(lost, []);
  // `w-full` with a greatest width of its own loses the browser's margin on a phone
  const wide = files.filter((f) => /<dialog\s[^>]*?className="[^"]*\bw-full max-w-(?!full)/.test(readFileSync(new URL(f, dir), 'utf8').replaceAll('=>', '')));
  assert.deepEqual(wide, []);
});
