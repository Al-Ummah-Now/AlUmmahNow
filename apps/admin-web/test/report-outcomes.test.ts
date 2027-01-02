/** The report page's outcome texts: what each does to this kind of item, why one is not offered, refusals. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REPORT_ENTITY_TYPES, REPORT_OUTCOMES, REPORT_OUTCOMES_BY_TYPE } from '@al-ummah/shared-types';
import { actionDescription, actionErrorKey, actionLabel, outcomeReasonKey, reportText } from '../src/app/(protected)/moderation/reports/[id]/outcomes';
import { createTranslator } from '../src/i18n/translate';

const tEn = createTranslator('en');
const tAr = createTranslator('ar');

describe('report outcomes', () => {
  it('every type may be dismissed, and every reason has a text in both languages', () => {
    for (const type of REPORT_ENTITY_TYPES) assert.ok(REPORT_OUTCOMES_BY_TYPE[type].includes('dismissed'), type);
    for (const reason of ['not_for_type', 'not_for_post_comment', 'item_gone', 'permission'] as const) {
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
  });
});
