/**
 * Form checks for the settings moved out of code (#1428 originals retention, #1429 tier upload
 * limits, #1430 community upload sizes): the same ranges api-videos enforces, Arabic digits read.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRetentionInput } from '../src/app/(protected)/media/providers/limit-form';
import { checkCommunityUploadInput } from '../src/app/(protected)/platform-settings/platform-limits-form';
import { tierToForm, validateTierForm } from '../src/lib/creator-tiers';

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
