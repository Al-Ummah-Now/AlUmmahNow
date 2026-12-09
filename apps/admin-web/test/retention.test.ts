/**
 * Platform settings → Retention (#1432): the card's input check, and the copy that used to say
 * "30 days" now follows the admin's windows through the translator's defaults, en and ar.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator, TRANSLATOR_DEFAULTS } from '../src/i18n/translate';
import { checkRetentionInput } from '../src/app/(protected)/platform-settings/retention-form';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

const RANGE = { min: 7, max: 90 };

describe('retention card input', () => {
  it('takes whole days within the range, in either digit set', () => {
    assert.deepEqual(checkRetentionInput('45', '14', RANGE), { ok: true, value: { softDeleteDays: 45, errorDays: 14 } });
    assert.deepEqual(checkRetentionInput('٤٥', ' ٧ ', RANGE), { ok: true, value: { softDeleteDays: 45, errorDays: 7 } });
  });

  it('names the first field out of range', () => {
    assert.deepEqual(checkRetentionInput('6', '30', RANGE), { ok: false, field: 'softDeleteDays' });
    assert.deepEqual(checkRetentionInput('30', '91', RANGE), { ok: false, field: 'errorDays' });
    assert.deepEqual(checkRetentionInput('30.5', '30', RANGE), { ok: false, field: 'softDeleteDays' });
    assert.deepEqual(checkRetentionInput('', '30', RANGE), { ok: false, field: 'softDeleteDays' });
  });
});

describe('restore and error windows in the copy', () => {
  it('defaults to 30 days, as before', () => {
    assert.deepEqual({ ...TRANSLATOR_DEFAULTS }, { restoreDays: 30, errorDays: 30 });
    assert.equal(createTranslator('en')('deleted.movedToBin'), 'Deleted. It can be restored from Recently deleted for 30 days.');
    assert.equal(createTranslator('ar')('deleted.movedToBin'), 'حُذف. يمكن استعادته من المحذوفات مؤخرًا خلال ٣٠ يومًا.');
  });

  it("follows the admin's values, with the right Arabic plural", () => {
    const t = createTranslator('en', { restoreDays: 7, errorDays: 14 });
    assert.equal(t('trash.empty'), 'Nothing has been deleted in the last 7 days.');
    assert.match(t('errorsPage.noSamples'), /kept 14 days/);
    const tAr = createTranslator('ar', { restoreDays: 7, errorDays: 60 });
    assert.match(tAr('deleted.movedToBin'), /خلال ٧ أيام\./);
    assert.match(tAr('errorsPage.noSamples'), /٦٠ يومًا/);
    // A value a caller passes still wins
    assert.match(t('trash.empty', { restoreDays: 45 }), /45 days/);
  });

  it('no soft-delete or error-retention string hard-codes 30 days any more', () => {
    const keys = [
      'actions.softDeletedDescription', 'scholarSites.confirmRevokeBody', 'contact.deleteConfirm', 'themeBuilder.confirmDelete',
      'creators.tierDeleteBody', 'channels.deleteBody', 'videos.bulkDeleteBody', 'videos.deleteBody', 'invites.revokeBody',
      'users.deleteDataBody', 'statusPage.deleteBody', 'statusPage.deleted', 'statusPage.deletedEmpty', 'statusPage.subs.deleteBody',
      'deleted.subtitle', 'deleted.empty', 'deleted.softNote', 'deleted.movedToBin', 'trash.subtitle', 'trash.empty',
      'errorsPage.refNotFound', 'errorsPage.noSamples',
    ];
    for (const msgs of [en, ar]) {
      for (const key of keys) {
        const text = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], msgs) as string;
        assert.equal(typeof text, 'string', key);
        assert.doesNotMatch(text, /\{#30\}|الثلاثين/, key);
        assert.match(text, /\{(restoreDays|errorDays)/, key);
      }
    }
  });
});
