/**
 * Platform settings → Retention (#1432): the card's input check, and the copy that used to say
 * "30 days" now follows the admin's windows through the translator's defaults, en and ar.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator, TRANSLATOR_DEFAULTS } from '../src/i18n/translate';
import { checkRetentionInput, parseHistoryValue, retentionFieldProblems, retentionShortenings } from '../src/app/(protected)/platform-settings/retention-form';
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

  it('checks each field on its own, so both can be marked invalid', () => {
    assert.deepEqual(retentionFieldProblems('6', '91', RANGE), { softDeleteDays: true, errorDays: true });
    assert.deepEqual(retentionFieldProblems('٤٥', 'x', RANGE), { softDeleteDays: false, errorDays: true });
  });

  it('asks before shortening either window below its configured value, with the date the last item kept on the old one runs out', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const configured = { softDeleteDays: 60, errorDays: 30 };
    assert.deepEqual(retentionShortenings({ softDeleteDays: 90, errorDays: 30 }, configured, now), [], 'lengthening applies at once');
    assert.deepEqual(retentionShortenings({ softDeleteDays: 7, errorDays: 14 }, configured, now), [
      { field: 'softDeleteDays', from: 60, to: 7, until: '2027-02-18T00:00:00.000Z' },
      { field: 'errorDays', from: 30, to: 14, until: '2027-01-19T00:00:00.000Z' },
    ]);
    // A field left at its configured value never asks, whatever an earlier shortening still keeps
    assert.deepEqual(retentionShortenings({ softDeleteDays: 7, errorDays: 30 }, { softDeleteDays: 7, errorDays: 30 }, now), []);
    assert.deepEqual(retentionShortenings({ softDeleteDays: 60, errorDays: 14 }, configured, now).map((s) => s.field), ['errorDays']);
  });

  it('reads failed history rows', () => {
    assert.deepEqual(parseHistoryValue('{"softDeleteDays":7,"errorDays":30,"failed":true}'), { softDeleteDays: 7, errorDays: 30, failed: true });
    assert.equal(parseHistoryValue('{"softDeleteDays":7,"errorDays":30}')?.failed, false);
    assert.equal(parseHistoryValue('nonsense'), null);
  });

  it('has the dialog, transition and failure copy in both languages', () => {
    for (const msgs of [en, ar]) {
      const p = msgs.platformSettings as Record<string, string>;
      for (const key of ['retentionConfirmTitle', 'retentionConfirmAction', 'retentionUnavailable', 'retentionStatusCopyFailed', 'retentionStatusCopyRetry']) assert.ok(p[key], key);
      // One body per case: deletions only, error samples only (they are pruned by age, all alike), or both
      for (const key of ['retentionConfirmBody', 'retentionConfirmBodyErrors', 'retentionConfirmBodyBoth']) assert.match(p[key], /\{date\}/, key);
      assert.doesNotMatch(p.retentionConfirmBodyErrors, msgs === en ? /deleted/ : /حُذف/, 'error samples are not deletions');
      for (const key of ['retentionConfirmRestore', 'retentionConfirmErrors']) assert.match(p[key], /\{from, plural,.*\{to, plural,/s, key);
      for (const key of ['retentionTransitionRestore', 'retentionTransitionErrors']) {
        assert.match(p[key], /\{date\}/, key);
        assert.match(p[key], /\{days, plural,/, key);
      }
      assert.match(p.retentionTransitionRestore, /\{changed\}/, 'names when the change was made');
      assert.match(p.retentionHistoryFailed, /\{date\}.*\{from\}.*\{to\}.*\{actor\}/s);
      assert.ok((msgs.auditLog.settings as Record<string, string>).platform_retention);
    }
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
      'creators.tierDeleteBody', 'channels.deleteBody', 'videos.bulkDeleteBody', 'videos.deleteBody',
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

  it('revoked invites stay at a fixed 30 days: Auth deletes them then', () => {
    for (const msgs of [en, ar]) {
      assert.match(msgs.invites.revokeBody, /\{#30\}/);
      assert.doesNotMatch(msgs.invites.revokeBody, /restoreDays/);
      assert.ok(msgs.trash.subtitleInvite);
    }
  });
});
