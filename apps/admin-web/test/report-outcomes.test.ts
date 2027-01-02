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
    for (const reason of ['not_for_type', 'not_for_post_comment', 'item_gone', 'permission', 'taken_down'] as const) {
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

  it('an ad is turned off, and its reason is in words', () => {
    assert.deepEqual([actionLabel('ad', 'removed'), actionLabel('ad', 'dismissed'), actionLabel('video', 'removed')], ['actions.adOffLabel', null, null]);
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
  });
});

describe('a report of an ad', () => {
  const ad: ReportedAdView = { media: { image: 'https://images.example/ads/a.jpg', video: null }, name: 'dalw.example', link: 'https://dalw.example/wells?from=ad', on: true, canOpen: false };
  const page = (over: Partial<ReportedAdView> = {}, locale: 'en' | 'ar' = 'en') => renderStatic(React.createElement(ReportedAd, { ad: { ...ad, ...over }, report: { description: '[ad misleading watch]' } as Report, locale, t: createTranslator(locale) }), locale);

  it('shows its card, where it was seen and its whole link', () => {
    const html = page();
    for (const part of ['dalw.example', 'Video page', 'https://images.example/ads/a.jpg', 'href="https://dalw.example/wells?from=ad"']) assert.ok(html.includes(part), part);
    assert.ok(!html.includes('report-ad-off') && !html.includes('href="/ads"'), 'it is on, and a moderator has no Ads page');
    assert.ok(page({ canOpen: true }).includes('href="/ads"'));
    assert.match(page({ on: false }), /The ad is off\./);
  });

  it('can be turned off or dismissed', () => {
    const html = renderStatic(React.createElement(ReportActions, { reportId: 'r', entityType: 'ad', act: async () => ({ ok: false as const, status: 500, error: '' }), outcomes: [{ action: 'removed', available: true, reason: null }, { action: 'dismissed', available: true, reason: null }] }), 'en');
    assert.match(html, /Turn the ad off/);
  });
});
