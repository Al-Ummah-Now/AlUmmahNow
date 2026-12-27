/**
 * Concurrent transcodes range (Video providers → Cloudflare R2 settings): the fields' rules (1 ≤ min ≤ max ≤ ceiling, whole numbers, Eastern Arabic (Hindi)
 * numerals, no-op saves), en/ar copy for every key it and Delivery's live figure use, and the roles
 * (moderators see Delivery's live figures, admins change the setting).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkLongVideosInput, checkRangeInput, R2_SETTINGS_ID } from '../src/app/(protected)/media/providers/limit-form';
import { splitLines } from '../src/app/(protected)/media/troubleshoot-view';
import { createTranslator } from '../src/i18n/translate';
import { canManageMedia, canReadMedia } from '../src/lib/roles';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

describe('the concurrent transcodes range fields', () => {
  const cur = { min: 4, max: 4 };
  it('takes whole numbers with 1 ≤ min ≤ max ≤ ceiling', () => {
    assert.deepEqual(checkRangeInput('2', '6', 10, cur), { ok: true, value: { min: 2, max: 6 } });
    assert.deepEqual(checkRangeInput(' 1 ', '10', 10, cur), { ok: true, value: { min: 1, max: 10 } });
    assert.deepEqual(checkRangeInput('5', '5', 10, cur), { ok: true, value: { min: 5, max: 5 } });
  });
  it('names the field that is out of range', () => {
    for (const bad of ['0', '11', '2.5', '-1', '+3', 'four', '', '1e1']) assert.deepEqual(checkRangeInput(bad, '4', 10, cur), { ok: false, error: 'min_range', field: 'min' }, bad);
    for (const bad of ['0', '11', 'x']) assert.deepEqual(checkRangeInput('2', bad, 10, cur), { ok: false, error: 'max_range', field: 'max' }, bad);
  });
  it('refuses a minimum above the maximum', () => {
    assert.deepEqual(checkRangeInput('6', '3', 10, cur), { ok: false, error: 'min_above_max', field: 'min' });
  });
  it('reads Eastern Arabic (Hindi) and Persian digits', () => {
    assert.deepEqual(checkRangeInput('٢', '۸', 10, cur), { ok: true, value: { min: 2, max: 8 } });
  });
  it('says so when the range is already the setting', () => {
    assert.deepEqual(checkRangeInput('4', '4', 10, cur), { ok: false, error: 'unchanged', field: null });
  });
  it('has no upper bound of its own when the ceiling is unknown (the API still checks)', () => {
    assert.deepEqual(checkRangeInput('2', '12', null, cur), { ok: true, value: { min: 2, max: 12 } });
  });
});

describe('the link from Delivery', () => {
  it('the anchor lives in a plain module: a value exported from a client component reaches server pages as a function', () => {
    assert.equal(R2_SETTINGS_ID, 'r2-settings');
    const client = readFileSync(new URL('../src/app/(protected)/media/providers/R2Settings.tsx', import.meta.url), 'utf8');
    assert.ok(client.startsWith("'use client'"));
    assert.equal(/^export const /m.test(client), false, 'no plain values exported from the client component');
    const overview = readFileSync(new URL('../src/app/(protected)/media/page.tsx', import.meta.url), 'utf8');
    assert.match(overview, /from '\.\/providers\/limit-form'/);
  });
});

describe('who sees it', () => {
  it('moderators read, admins change', () => {
    assert.equal(canReadMedia('Moderator'), true);
    assert.equal(canManageMedia('Moderator'), false);
    assert.equal(canReadMedia('Admin'), true);
    assert.equal(canManageMedia('Admin'), true);
    assert.equal(canReadMedia('viewer'), false);
  });
});

describe('copy', () => {
  const keys = ['liveSummary', 'liveRange', 'liveCeiling', 'liveLimitLink', 'limitTitle', 'limitIntro', 'limitBilling', 'limitMinLabel', 'limitMaxLabel', 'limitHelp', 'limitCost', 'limitSave', 'limitSaving', 'limitSaved', 'limitUndone', 'limitEnforced', 'limitDefault', 'limitUpdated', 'limitErrorMin', 'limitErrorMax', 'limitErrorMinAboveMax', 'limitErrorSave', 'limitUnchanged', 'limitUnavailable', 'readOnlyNote', 'liveStart', 'liveStartCold', 'liveStartWarm', 'liveStartNone'] as const;
  it('every key in en and ar, with the same placeholders', () => {
    const md = (m: unknown) => (m as { mediaDelivery: Record<string, string> }).mediaDelivery;
    for (const k of keys) {
      const e = md(en)[k];
      const a = md(ar)[k];
      assert.ok(e && a, k);
      const holes = (s: string) => [...s.matchAll(/\{(\w+)(?:\}|, plural,)/g)].map((m) => m[1]).sort();
      assert.deepEqual(holes(a), holes(e), k);
    }
    const mp = (m: unknown) => (m as { mediaProviders: Record<string, string> }).mediaProviders;
    for (const k of ['r2SettingsTitle', 'r2SettingsIntro']) assert.ok(mp(en)[k] && mp(ar)[k], k);
  });
});

describe('the long videos fields', () => {
  const current = { enabled: true, maxMachines: 8 };
  it('take 2 to 32 machines, typed in either digits', () => {
    assert.deepEqual(checkLongVideosInput(true, '4', current), { ok: true, value: { enabled: true, maxMachines: 4 } });
    assert.deepEqual(checkLongVideosInput(false, '٨', current), { ok: true, value: { enabled: false, maxMachines: 8 } });
    for (const bad of ['', '1', '33', '2.5', 'x']) assert.deepEqual(checkLongVideosInput(true, bad, current), { ok: false, error: 'machines_range' }, bad);
    assert.deepEqual(checkLongVideosInput(true, '8', current), { ok: false, error: 'unchanged' });
  });
});

describe('a long video on several machines in the job list', () => {
  const split = { done: 21, total: 48, machines: 4, secondsLeft: 2_460 };
  it('says the time left in words, never as a clock time', () => {
    assert.deepEqual(splitLines(split, createTranslator('en'), 'en'), ['Parts done: 21 of 48', '4 machines', 'Encoding ends in about 41 min']);
    assert.deepEqual(splitLines(split, createTranslator('ar'), 'ar'), ['الأجزاء المكتملة: ٢١ من ٤٨', 'الأجهزة: ٤', 'ينتهي الترميز خلال نحو ٤١ د']);
  });
  it('rounds to the minute, keeps seconds under a minute, and leaves an unknown time out', () => {
    const last = (secondsLeft: number | null) => splitLines({ ...split, secondsLeft }, createTranslator('en'), 'en').slice(2);
    assert.deepEqual(last(3_925), ['Encoding ends in about 1 hr 5 min']);
    assert.deepEqual(last(89), ['Encoding ends in about 1 min']);
    assert.deepEqual(last(40), ['Encoding ends in about 40 sec']);
    assert.deepEqual(last(null), []);
  });
  it('gives the split its own line, with a mark between its facts', () => {
    const src = readFileSync(new URL('../src/app/(protected)/media/TranscodeTroubleshooting.tsx', import.meta.url), 'utf8');
    assert.match(src, /<p [^>]*data-testid="troubleshoot-job-split">\{splitLines\(job\.split, t, locale\)\.join\(t\('common\.sep'\)\)\}<\/p>/);
  });
});
