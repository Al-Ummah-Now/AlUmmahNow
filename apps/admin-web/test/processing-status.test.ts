/**
 * Media pipeline › Processing overhaul (owner 2026-12-01: "Retry processing currently does nothing", "processing
 * page needs an overhaul"): one status in words per video, its one next step, and what Retry answered per video.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ProcessingVideoRow } from '../src/lib/api/types';
import { createTranslator } from '../src/i18n/translate';
import { nextStep, processingState, retryOutcomeText, retryOutcomeTone, retrySummary, waitWords } from '../src/lib/processing-status';

const NOW = Date.parse('2026-12-01T15:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const ARABIC = /[؀-ۿ]/;
const LATIN_WORD = /[A-Za-z]{3,}/;

const row = (over: Partial<ProcessingVideoRow>): ProcessingVideoRow => ({
  id: 'v1',
  availableResolutions: [],
  processingIssue: null,
  processingCheck: null,
  dateCreated: ago(60),
  ...over,
});
const r2 = (status: string, over: Partial<NonNullable<ProcessingVideoRow['r2']>> = {}) => ({ status, progress: null, queuedAt: null, startedAt: null, failedAt: null, ...over });

function state(locale: 'en' | 'ar', r: ProcessingVideoRow) {
  const t = createTranslator(locale);
  return processingState(t, { row: r, now: NOW, duration: (s) => `${Math.round(s / 60)} min`, percent: (p) => `${Math.round(p * 100)}%` });
}

describe('processing status in words', () => {
  it('says what each video is doing', () => {
    assert.equal(state('en', row({ uploadStatus: 'initiated' })).label, 'Waiting for upload');
    assert.equal(state('en', row({ uploadStatus: 'uploading' })).label, 'Uploading');
    assert.equal(state('en', row({ uploadStatus: 'processing', r2: r2('transcoding', { progress: 0.62 }) })).label, 'Transcoding 62%');
    assert.equal(state('en', row({ uploadStatus: 'processing', r2: r2('queued', { queuedAt: ago(12) }) })).label, 'Queued for 12 min');
    assert.equal(state('en', row({ uploadStatus: 'processing', r2: r2('queued', { queuedAt: new Date(NOW - 5_000).toISOString() }) })).label, 'Queued');
    const stalled = state('en', row({ uploadStatus: 'processing', r2: r2('queued', { queuedAt: ago(45) }) }));
    assert.equal(stalled.kind, 'stalled');
    assert.equal(stalled.since, ago(45));
    assert.equal(state('en', row({ uploadStatus: 'failed', r2: r2('failed') })).kind, 'failed');
    assert.equal(state('en', row({ uploadStatus: 'ready', r2: r2('failed') })).label, 'R2 failed, plays from Bunny');
    assert.equal(state('en', row({ uploadStatus: 'ready', r2: null, bunny: { status: 4 } })).label, 'Ready on Bunny only');
    assert.equal(state('en', row({ uploadStatus: 'processing', processingIssue: { kind: 'needs_reupload', at: ago(5) } as ProcessingVideoRow['processingIssue'] })).kind, 'needs_reupload');
  });

  it('says a wait in words to the minute, never as a clock', () => {
    // A no-break space keeps each number with its unit
    const plain = (s: string) => s.replace(/\u00a0/g, ' ');
    assert.equal(plain(waitWords(12 * 60 + 40, 'en')), '12 minutes');
    assert.equal(plain(waitWords(2 * 3600 + 5 * 60 + 9, 'en')), '2 hours 5 minutes');
    assert.equal(plain(waitWords(20, 'en')), '20 seconds');
    assert.doesNotMatch(waitWords(52 * 60, 'ar'), /[0-9:]/);
    assert.match(waitWords(52 * 60, 'ar'), /٥٢\s+دقيقة/u);
  });

  it('reads in Arabic with no English words left', () => {
    for (const r of [
      row({ uploadStatus: 'initiated' }),
      row({ uploadStatus: 'processing', r2: r2('transcoding', { progress: 0.4 }) }),
      row({ uploadStatus: 'processing', r2: r2('queued', { queuedAt: ago(3) }) }),
      row({ uploadStatus: 'failed', r2: r2('failed') }),
    ]) {
      const s = state('ar', r);
      assert.match(s.label, ARABIC);
      assert.doesNotMatch(s.label.replace(/\d+ min|\d+%/g, ''), LATIN_WORD, s.label);
    }
  });
});

describe('the next step of each row', () => {
  const step = (r: ProcessingVideoRow) => nextStep(state('en', r), r, NOW);
  it('follows what Retry would do', () => {
    assert.equal(step(row({ uploadStatus: 'failed', r2: r2('failed'), retryPlan: { path: 'r2', reason: 'r2_failed' } })), 'retry');
    assert.equal(step(row({ uploadStatus: 'processing', bunny: { status: 5 }, retryPlan: { path: 'bunny' } })), 'check_bunny');
    assert.equal(step(row({ uploadStatus: 'processing', r2: r2('transcoding'), retryPlan: { path: 'none', outcome: 'in_progress' } })), 'logs');
    assert.equal(step(row({ uploadStatus: 'processing', retryPlan: { path: 'none', outcome: 'source_changed' } })), 'ask_uploader');
  });
  it('offers Mark failed only once an upload is a day late', () => {
    const plan = { path: 'none', outcome: 'waiting_upload' } as const;
    assert.equal(step(row({ uploadStatus: 'initiated', dateCreated: ago(30), retryPlan: plan })), 'wait');
    assert.equal(step(row({ uploadStatus: 'initiated', dateCreated: ago(25 * 60), retryPlan: plan })), 'mark_failed');
  });
});

describe('what Retry answered', () => {
  it('names each outcome and its tone', () => {
    const t = createTranslator('en');
    assert.match(retryOutcomeText(t, { outcome: 'transcode_queued' }), /Queued again/);
    assert.match(retryOutcomeText(t, { outcome: 'source_changed' }), /Import the original again/);
    assert.equal(retryOutcomeTone('bunny_check'), 'done');
    assert.equal(retryOutcomeTone('ready'), 'explained');
    assert.equal(retryOutcomeTone('error'), 'error');
    for (const outcome of ['transcode_queued', 'bunny_check', 'in_progress', 'waiting_upload', 'needs_upload', 'needs_reupload', 'source_changed', 'ready', 'not_found', 'error'] as const) {
      assert.match(retryOutcomeText(createTranslator('ar'), { outcome }), ARABIC, outcome);
    }
  });

  it('sums up a press without claiming what did not happen', () => {
    const t = createTranslator('en');
    assert.equal(retrySummary(t, [{ outcome: 'transcode_queued' }, { outcome: 'bunny_check' }]), 'Retried 2 videos. Each one shows what was queued on Processing.');
    assert.match(retrySummary(t, [{ outcome: 'transcode_queued' }, { outcome: 'ready' }, { outcome: 'waiting_upload' }]), /^Retried 1 of 3\. 2 could not be retried/);
    const ar = retrySummary(createTranslator('ar'), [{ outcome: 'transcode_queued' }, { outcome: 'ready' }]);
    assert.match(ar, /مرئي واحد/);
    assert.doesNotMatch(ar, /فيديو/);
  });
});
