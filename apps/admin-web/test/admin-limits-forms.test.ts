/**
 * Form checks for the settings moved out of code (#1428 originals retention, #1429 tier upload
 * limits, #1430 community upload sizes): the same ranges api-videos enforces, Arabic digits read.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRetentionInput } from '../src/app/(protected)/media/providers/limit-form';
import { checkCommunityUploadInput, rateLimitHistoryDiff, wholeInRange } from '../src/app/(protected)/platform-settings/platform-limits-form';
import { DEFAULT_CREATOR_TIER, EDGE_RATE_LIMIT_CEILINGS, type CreatorTier } from '@al-ummah/shared-types';
import { tierEffect, tierToForm, validateTierForm } from '../src/lib/creator-tiers';
import { auditSummary } from '../src/components/creators/CreatorTiersView';
import { JOB_KIND_LABEL } from '../src/lib/admin-jobs';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

describe('originals retention input', () => {
  const current = { retentionDays: 30, maxDays: 90 };
  it('accepts days within 7..90 with the cap at or above retention', () => {
    assert.deepEqual(checkRetentionInput('14', '60', current), { ok: true, value: { retentionDays: 14, maxDays: 60 } });
    assert.deepEqual(checkRetentionInput('١٤', '٦٠', current), { ok: true, value: { retentionDays: 14, maxDays: 60 } });
  });
  it('names the field that is wrong, and says when nothing changed', () => {
    assert.equal((checkRetentionInput('6', '60', current) as { error: string }).error, 'retention_range');
    assert.equal((checkRetentionInput('14', '91', current) as { error: string }).error, 'max_range');
    assert.equal((checkRetentionInput('40', '30', current) as { error: string }).error, 'max_below_retention');
    assert.equal((checkRetentionInput('30', '90', current) as { error: string }).error, 'unchanged');
  });
});

describe('community upload sizes input', () => {
  const range = { min: 1, max: 25 };
  it('accepts whole MB within the range, Arabic digits too', () => {
    assert.deepEqual(checkCommunityUploadInput('8', '20', range), { ok: true, value: { imageMb: 8, gifMb: 20 } });
    assert.deepEqual(checkCommunityUploadInput(' ٨ ', '٢٠', range), { ok: true, value: { imageMb: 8, gifMb: 20 } });
  });
  it('refuses empty, fractional and out-of-range values, naming the field', () => {
    assert.deepEqual(checkCommunityUploadInput('', '5', range), { ok: false, field: 'imageMb' });
    assert.deepEqual(checkCommunityUploadInput('2.5', '5', range), { ok: false, field: 'imageMb' });
    assert.deepEqual(checkCommunityUploadInput('5', '26', range), { ok: false, field: 'gifMb' });
    assert.deepEqual(checkCommunityUploadInput('0', '5', range), { ok: false, field: 'imageMb' });
  });
});

describe('collaborators on a video input', () => {
  it('takes a whole number in the range, Arabic digits too, and nothing else', () => {
    const range = { min: 1, max: 20 };
    assert.deepEqual(['1', ' ٢٠ ', '0', '21', '2.5', '', 'ten'].map((text) => wholeInRange(text, range)), [1, 20, null, null, null, null, null]);
  });
});

describe('tier upload limits in the tier editor', () => {
  const base = { ...tierToForm(), name: 'Small', nameAr: 'صغير', description: 'Small tier', descriptionAr: 'مستوى صغير' };
  it('a new tier starts with no size or length limit and a full batch of 15', () => {
    assert.deepEqual([base.maxFileMb, base.maxDurationMinutes, base.maxBatchFiles], [null, null, 15]);
    assert.deepEqual(validateTierForm(base), {});
  });
  it('checks each limit against the shared bounds', () => {
    assert.equal(validateTierForm({ ...base, maxFileMb: 99 }).maxFileMb?.key, 'creators.errorRange');
    assert.equal(validateTierForm({ ...base, maxDurationMinutes: 0 }).maxDurationMinutes?.key, 'creators.errorRange');
    assert.equal(validateTierForm({ ...base, maxBatchFiles: 16 }).maxBatchFiles?.key, 'creators.errorRange');
    assert.deepEqual(validateTierForm({ ...base, maxFileMb: 2048, maxDurationMinutes: 120, maxBatchFiles: 5 }), {});
  });
  it('the editor shows all three fields with help', () => {
    const editor = readFileSync(new URL('../src/components/creators/TierEditor.tsx', import.meta.url), 'utf8');
    for (const field of ['maxFileMb', 'maxDurationMinutes', 'maxBatchFiles']) assert.match(editor, new RegExp(field));
  });
});

describe('upload limits copy (#2436 review)', () => {
  const tEn = createTranslator('en');
  const tAr = createTranslator('ar');
  const tier = (minutes: number): CreatorTier => ({ ...DEFAULT_CREATOR_TIER, maxDurationMinutes: minutes, updatedAt: null, updatedBy: null } as CreatorTier);

  it('the longest video reads as a plural in both languages, Arabic digits in Arabic', () => {
    assert.match(tierEffect(tier(1), tEn, 'en'), /Longest video: 1 minute\./);
    assert.match(tierEffect(tier(90), tEn, 'en'), /Longest video: 90 minutes\./);
    assert.match(tierEffect(tier(1), tAr, 'ar'), /أطول مرئي: دقيقة واحدة\./);
    assert.match(tierEffect(tier(2), tAr, 'ar'), /أطول مرئي: دقيقتان\./);
    assert.match(tierEffect(tier(3), tAr, 'ar'), /أطول مرئي: ٣ دقائق\./);
    assert.match(tierEffect(tier(11), tAr, 'ar'), /أطول مرئي: ١١ دقيقة\./);
    assert.match(tierEffect(tier(100), tAr, 'ar'), /أطول مرئي: ١٠٠ دقيقة\./);
  });

  it('a tier edit names the upload limit fields it changed', () => {
    const entry = { id: 'a1', action: 'update', details: { id: 'small', maxFileMb: 500, maxDurationMinutes: 60, maxBatchFiles: 5 }, previous: { maxFileMb: null, maxDurationMinutes: null, maxBatchFiles: 15 } };
    assert.equal(auditSummary(entry as never, tEn, null, 'en'), `edited: ${tEn('creators.tierMaxFileMb')}, ${tEn('creators.tierMaxDuration')}, ${tEn('creators.tierMaxBatchFiles')}`);
    const arText = auditSummary(entry as never, tAr, null, 'ar');
    assert.doesNotMatch(arText, /maxFileMb|maxDurationMinutes|maxBatchFiles|—/);
    assert.match(arText, /ميغابايت/);
  });

  it('a failed change in the limits history has its own en and ar line with the same placeholders', () => {
    const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    const failedEn = en.platformSettings.historyEntryFailed;
    const failedAr = ar.platformSettings.historyEntryFailed;
    assert.notEqual(failedEn, en.platformSettings.historyEntry);
    assert.deepEqual(holes(failedEn), holes(en.platformSettings.historyEntry));
    assert.deepEqual(holes(failedAr), holes(failedEn));
    assert.match(failedAr, /[\u0600-\u06FF]/);
  });

  it('the originals sweep job has a label in both languages', () => {
    const key = JOB_KIND_LABEL['media.sweep-originals'];
    assert.ok(key);
    assert.notEqual(tEn(key), key);
    assert.match(tAr(key), /[\u0600-\u06FF]/);
  });

  it('one Arabic spelling: ميغابايت, غيغابايت, المشرفون العامّون', () => {
    const text = JSON.stringify(ar);
    assert.doesNotMatch(text, /ميجابايت|جيجابايت|المشرفون العامون/);
  });
});

describe('rate limit history rows (#2436 S2)', () => {
  const ceilings = EDGE_RATE_LIMIT_CEILINGS as Record<string, number>;
  it('a row written with every binding: only what changed, ceiling included', () => {
    const before = { ...ceilings, COMMENT_LIMITER: 5 };
    const after = { ...ceilings };
    assert.deepEqual(rateLimitHistoryDiff(before, after), { names: ['COMMENT_LIMITER'], before: { COMMENT_LIMITER: 5 }, after: { COMMENT_LIMITER: ceilings.COMMENT_LIMITER } });
  });
  it('an older row that kept only the overrides: a missing binding is at its ceiling (never "— → —")', () => {
    const before = { ...ceilings, COMMENT_LIMITER: 5, SEARCH_LIMITER: 60 };
    const diff = rateLimitHistoryDiff(before, { SEARCH_LIMITER: 60, failed: true });
    assert.deepEqual(diff.names, ['COMMENT_LIMITER']);
    assert.equal(diff.after.COMMENT_LIMITER, ceilings.COMMENT_LIMITER);
    assert.deepEqual(rateLimitHistoryDiff({ ...ceilings }, { COMMENT_LIMITER: 5 }).names, ['COMMENT_LIMITER']);
  });
  it('ignores keys that are not bindings (undo, failed)', () => {
    assert.deepEqual(rateLimitHistoryDiff({ ...ceilings }, { ...ceilings, COMMENT_LIMITER: 5, undo: true }).names, ['COMMENT_LIMITER']);
  });
});
