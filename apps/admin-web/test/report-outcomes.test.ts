/** The report page's outcome texts: what each does to this kind of item, why one is not offered, refusals. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import './support/next-navigation-stub';
import * as React from 'react';
import { renderStatic } from './support/render';
import { REPORT_ENTITY_TYPES, REPORT_OUTCOMES, REPORT_OUTCOMES_BY_TYPE, type Report, type ReportedAdView } from '@al-ummah/shared-types';
import { actionDescription, actionErrorKey, actionLabel, outcomeReasonKey, reportText } from '../src/app/(protected)/moderation/reports/[id]/outcomes';
import { ReportedAd } from '../src/app/(protected)/moderation/reports/[id]/item';
import { ReportActions } from '../src/app/(protected)/moderation/reports/[id]/actions';
import { createTranslator } from '../src/i18n/translate';

(globalThis as unknown as { React: unknown }).React = React;

const tEn = createTranslator('en');
const tAr = createTranslator('ar');

describe('report outcomes', () => {
  it('every type may be dismissed, and every reason has a text in both languages', () => {
    for (const type of REPORT_ENTITY_TYPES) assert.ok(REPORT_OUTCOMES_BY_TYPE[type].includes('dismissed'), type);
    for (const reason of ['not_for_type', 'not_for_post_comment', 'item_gone', 'permission', 'taken_down', 'own_ad', 'own_item'] as const) {
      const key = outcomeReasonKey(reason);
      assert.notEqual(tEn(key), key);
      assert.match(tAr(key), /[\u0600-\u06ff]/);
    }
  });

  it('says what it really does where the general text would not be true', () => {
    for (const type of REPORT_ENTITY_TYPES) for (const action of REPORT_OUTCOMES) {
      const key = actionDescription(type, action);
      if (key) assert.ok(REPORT_OUTCOMES_BY_TYPE[type].includes(action), `${type} ${action}`);
    }
    assert.equal(actionDescription('post', 'deleted'), 'actions.softDeletedDescription');
    assert.equal(actionDescription('video', 'deleted'), null);
    assert.match(tAr('actions.softDeletedDescription'), /٣٠/);
  });

  it('an ad: stopping it and refusing its sponsor are named for what they are, and its reason is in words', () => {
    assert.deepEqual([actionLabel('ad', 'removed'), actionLabel('ad', 'banned'), actionLabel('ad', 'dismissed'), actionLabel('video', 'removed')], ['actions.adStopLabel', 'actions.sponsorRefuseLabel', null, null]);
    const ad = { entity_type: 'ad', description: '[ad bad_link watch]\nIt opens a shop' } as const;
    assert.equal(reportText(ad, 'en'), 'The link is broken or unsafe (Video page)\nIt opens a shop');
    assert.equal(reportText({ ...ad, description: '[ad misleading]' }, 'ar'), 'مضلِّل أو احتيالي');
    assert.equal(reportText({ entity_type: 'video', description: '[ad misleading]' }, 'en'), '[ad misleading]');
    assert.equal(reportText({ entity_type: 'ad', description: null }, 'en'), null);
  });

  it('a refusal is never shown as "already closed"', () => {
    assert.equal(actionErrorKey(409, 'item_gone'), 'actions.reasonItemGone');
    assert.equal(actionErrorKey(409, 'outcome_not_available'), 'actions.reasonNotForType');
    assert.equal(actionErrorKey(409), 'actions.alreadyClosed');
    assert.equal(actionErrorKey(403, 'forbidden'), 'actions.reasonPermission');
    assert.equal(actionErrorKey(503, 'not_applied'), 'actions.failed');
    assert.equal(actionErrorKey(403, 'own_ad'), 'actions.reasonOwnAd');
    assert.equal(actionErrorKey(403, 'own_item'), 'actions.reasonOwnItem');
    assert.equal(actionErrorKey(400, 'note_too_long'), 'actions.noteTooLong');
  });
});

describe('a report of an ad', () => {
  const ad: ReportedAdView = { campaignId: 'adm_1', revision: 1, language: 'ar', sponsor: 'مؤسسة دلو', paidBy: null, headline: 'ماء نظيف', body: null, alt: 'بئر', imageUrl: 'https://images.example/ads/a.jpg', linkUrl: 'https://dalw.example/wells?from=ad', showing: 1, waiting: null, own: false, canOpen: false };
  const report = { description: '[ad misleading watch]' } as Report;
  const page = (over: Partial<ReportedAdView> = {}, locale: 'en' | 'ar' = 'en') => renderStatic(React.createElement(ReportedAd, { ad: { ...ad, ...over }, report, locale, t: createTranslator(locale) }), locale);

  it('shows the reported version: number, language, place, its card and its whole link', () => {
    const html = page();
    for (const part of ['Version 1', 'Arabic', 'Video page', 'ماء نظيف', 'href="https://dalw.example/wells?from=ad"']) assert.ok(html.includes(part), part);
    assert.ok(!html.includes('report-ad-now') && !html.includes('href="/ads/'), 'it shows now, and a moderator has no Ads pages');
    assert.ok(page({ canOpen: true }).includes('href="/ads/adm_1"'));
  });

  it('says when that version is not the one that shows', () => {
    assert.match(page({ showing: 2 }), /about version 1\. Version 2 has replaced it/);
    assert.match(page({ showing: null, waiting: 2 }), /Version 2 waits for approval/);
    assert.match(page({ showing: null }), /The ad is not showing\./);
    assert.match(page({ showing: 2 }, 'ar'), /النسخة ١، وقد حلّت محلها النسخة ٢/);
  });

  it('says what a stop would stop', () => {
    const of = (over: Partial<ReportedAdView>) => actionDescription('ad', 'removed', { ...ad, ...over });
    assert.deepEqual(
      [actionDescription('ad', 'removed', null), of({}), of({ showing: 2 }), of({ showing: null, waiting: 2 }), of({ showing: null })],
      ['actions.adStopDescription', 'actions.adStopDescription', 'actions.adStopOtherDescription', 'actions.adStopWaitingDescription', 'actions.adStopNothingDescription'],
    );
    const actions = (over: Partial<ReportedAdView>, reason: 'own_ad' | null = null) =>
      renderStatic(React.createElement(ReportActions, { reportId: 'r', entityType: 'ad', act: async () => ({ ok: false as const, status: 500, error: '' }), ad: { ...ad, ...over }, outcomes: [{ action: 'removed', available: true, reason: null }, { action: 'dismissed', available: !reason, reason }] }), 'en');
    assert.match(actions({ showing: 2 }), /stops version 2, which has replaced the reported version 1/);
    assert.match(actions({}), /maxLength="500"/i);
    assert.match(actions({ own: true }, 'own_ad'), /Someone else has to dismiss its reports/);
    assert.match(actions({ own: true }), /the history will say that you dismissed the report yourself/);
  });
});
