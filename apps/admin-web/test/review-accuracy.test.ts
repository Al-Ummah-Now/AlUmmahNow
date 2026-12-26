/** How often the check of videos is right, the limit the answers suggest, and the question before it holds videos too early. */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { DEFAULT_VIDEO_REVIEW_SETTINGS, reviewReadiness, type ReviewAccuracyCategory, type ReviewAccuracyView, type ReviewEvidence, type ReviewReadiness, type VideoReviewSettings } from '@al-ummah/shared-types';
import { UndoToastProvider } from '../src/components/undo/UndoToast';
import ar from '../src/i18n/messages/ar';
import en from '../src/i18n/messages/en';
import { readinessOf } from '../src/lib/review-readiness';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;
type Limit = [category: string, limit: number | null, from: number | null];
const limits: Limit[] = [];
const saves: Array<{ patch: Partial<VideoReviewSettings>; confirmed: boolean }> = [];
let refuse: { status: number; code?: string } | null = null;
let missing: ReviewReadiness | null = null;
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), {
  setReviewLimit: async (...call: Limit) => {
    limits.push(call);
    return refuse ? { ok: false, error: 'x', ...refuse } : { ok: true, data: { category: call[0], limit: call[1], previous: call[2] } };
  },
  updateReviewSettings: async (patch: Partial<VideoReviewSettings>, confirmed = false) => {
    saves.push({ patch, confirmed });
    return missing && !confirmed ? { ok: false, status: 409, code: 'not_ready', error: 'x', notReady: missing } : { ok: true, data: { settings: { ...DEFAULT_VIDEO_REVIEW_SETTINGS, ...patch } } };
  },
});
const { ReviewAccuracy } = require('../src/app/(protected)/moderation/review/settings/ReviewAccuracy') as typeof import('../src/app/(protected)/moderation/review/settings/ReviewAccuracy');
const { ReviewSettingsForm } = require('../src/app/(protected)/moderation/review/settings/ReviewSettingsForm') as typeof import('../src/app/(protected)/moderation/review/settings/ReviewSettingsForm');

const h = React.createElement;
type M = Awaited<ReturnType<typeof mount>>;
const text = (m: M, id: string) => m.q(id)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
let dom: JSDOM;
let m: M;
before(() => {
  dom = openDom();
});
after(() => dom.window.close());
beforeEach(() => {
  limits.length = saves.length = routerCalls.length = 0;
  refuse = missing = null;
});
afterEach(() => m.unmount());

const none: ReviewEvidence = { checked: 0, held: 0, heldAnswered: 0, heldWrong: 0, looked: 0, missed: 0, missedSevere: 0, noAnswer: 0 };
const some: ReviewEvidence = { checked: 164, held: 9, heldAnswered: 6, heldWrong: 5, looked: 38, missed: 1, missedSevere: 0, noAnswer: 2 };
const category = (extra: Partial<ReviewAccuracyCategory> = {}): ReviewAccuracyCategory => ({ category: 'spam', right: 3, wrong: 24, bulk: 0, missed: 0, weeks: [], limit: null, advice: 'few', suggestion: null, ...extra });
const suggestion = { current: 0.5, suggested: 0.63, avoided: 17, of: 24, kept: 3, testSet: 0.7 };
const show = async (categories: ReviewAccuracyCategory[], evidence = some, locale: 'en' | 'ar' = 'en', picturesMeasured?: boolean) => {
  const view: ReviewAccuracyView = { version: 'v', min: { answers: 20, videos: 5 }, categories, evidence, readiness: reviewReadiness(evidence, picturesMeasured) };
  m = await mount(h(UndoToastProvider, null, h(ReviewAccuracy, { view })), locale);
};

describe('whether the check is ready to hold videos', () => {
  const need = (key: string) => document.querySelector(`[data-testid="review-need"][data-key="${key}"]`)!;

  it('what is met and what is missing, a share as a percentage', async () => {
    await show([]);
    assert.equal(m.q('review-ready')!.getAttribute('data-ready'), 'false');
    assert.ok(need('checked').textContent!.endsWith('164 (at least 100)'));
    assert.equal(need('checked').getAttribute('data-ok'), 'true');
    assert.ok(need('held_answered').textContent!.endsWith('6 of 9'));
    // Just over its limit does not read as the limit
    assert.ok(need('wrongly_held_share').textContent!.endsWith('3% (at most 2%)'), need('wrongly_held_share').textContent!);
    assert.equal(need('wrongly_held_share').getAttribute('data-ok'), 'false');
    assert.ok(need('missed_share').textContent!.endsWith('2.6% (at most 5%)'));
    assert.ok(need('missed_severe').textContent!.endsWith('0 (none allowed)'));
  });

  it('a new version has nothing to measure yet, which is not 0%', async () => {
    await show([], none, 'ar');
    for (const key of ['held_answered', 'wrongly_held_share', 'missed_severe', 'missed_share', 'no_answer_share']) {
      assert.ok(need(key).textContent!.endsWith(ar.review.ready.nothingYet), key);
      assert.equal(need(key).getAttribute('data-ok'), 'false');
    }
    assert.equal(text(m, 'review-accuracy-empty'), ar.review.accuracy.empty);
  });

  it('nothing held leaves nothing to settle', async () => {
    await show([], { ...some, checked: 300, held: 0, heldAnswered: 0, heldWrong: 0, looked: 60 }, 'en', true);
    assert.ok(need('held_answered').textContent!.endsWith(en.review.ready.noneHeld));
    assert.equal(m.q('review-ready')!.getAttribute('data-ready'), 'true');
  });

  it('is not ready before the picture check was measured, which reads as yes or no', async () => {
    const enough = { ...some, checked: 300, held: 0, heldAnswered: 0, heldWrong: 0, looked: 60 };
    for (const [locale, words] of [['en', en], ['ar', ar]] as const) {
      const { pictures_measured: label } = words.review.ready.need;
      await show([], enough, locale, false);
      assert.equal(m.q('review-ready')!.getAttribute('data-ready'), 'false');
      assert.equal(need('pictures_measured').getAttribute('data-ok'), 'false');
      assert.ok(need('pictures_measured').textContent!.endsWith(`${label}${words.review.ready.noIs}`), locale);
      await m.unmount();
      await show([], enough, locale, true);
      assert.equal(need('pictures_measured').getAttribute('data-ok'), 'true');
      assert.ok(need('pictures_measured').textContent!.endsWith(`${label}${words.review.ready.yesIs}`), locale);
      if (locale === 'en') await m.unmount();
    }
  });
});

describe('the limit that the answers suggest', () => {
  it('is used from the press on, with the one that was shown, and Undo swaps them', async () => {
    await show([category({ advice: 'suggested', suggestion, limit: 0.55 })]);
    assert.equal(text(m, 'review-accuracy-right'), 'Right 3 of 27 times');
    assert.ok(text(m, 'review-suggestion')!.includes('0.63'));
    await m.click('review-limit-accept');
    assert.deepEqual(limits, [['spam', 0.63, 0.55]]);
    assert.equal(routerCalls.length, 1);
    await m.click('undo-toast-undo');
    assert.deepEqual(limits[1], ['spam', 0.55, 0.63]);
  });

  it('can be taken back', async () => {
    await show([category({ advice: 'nothing_to_gain', limit: 0.63 })]);
    assert.ok(text(m, 'review-limit-now')!.includes('0.63'));
    await m.click('review-limit-take-back');
    assert.deepEqual(limits, [['spam', null, 0.63]]);
  });

  it('a refusal says why and reads the page again; without an answer it only says to try again', async () => {
    for (const [answer, line, again] of [
      [{ status: 409, code: 'changed' }, en.review.accuracy.changed, 1],
      [{ status: 409, code: 'not_suggested' }, en.review.accuracy.not_suggested, 1],
      [{ status: 503 }, en.review.accuracy.failed, 0],
    ] as const) {
      refuse = answer;
      routerCalls.length = 0;
      await show([category({ advice: 'suggested', suggestion })]);
      await m.click('review-limit-accept');
      assert.equal(text(m, 'review-limit-failed'), line);
      assertNoElement(m.q('undo-toast-undo'));
      assert.equal(routerCalls.length, again);
      await m.unmount();
    }
    await show([]);
  });

  it('without a suggestion there is no button, and every reason is said in words', async () => {
    for (const locale of ['en', 'ar'] as const) {
      for (const advice of ['few', 'never_right', 'not_tested', 'nothing_to_gain', 'child_safety'] as const) {
        await show([category({ advice })], some, locale);
        assertNoElement(m.q('review-limit-accept'));
        const line = text(m, 'review-accuracy-advice')!;
        assert.ok(line && !line.includes(advice) && !line.includes('{'), `${locale} ${advice}: ${line}`);
        await m.unmount();
      }
    }
    await show([]);
  });
});

describe('holding videos before the check is ready', () => {
  const submit = () => React.act(async () => void m.q('review-settings')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  const form = async () => {
    missing = reviewReadiness(some);
    m = await mount(h(ReviewSettingsForm, { initial: { ...DEFAULT_VIDEO_REVIEW_SETTINGS, mode: 'enforce' }, canEdit: true }));
    await submit();
  };

  it('asks with what is not met; Cancel sends nothing more', async () => {
    await form();
    const list = text(m, 'review-not-ready-bullets')!;
    assert.ok(list.includes(en.review.ready.need.held_answered) && list.includes(en.review.ready.need.looked));
    assert.ok(list.includes(`${en.review.ready.need.pictures_measured}: ${en.review.ready.noIs}`));
    assert.ok(!list.includes(en.review.ready.need.missed_share), 'one that is met is not listed');
    await m.click('review-not-ready-cancel');
    assert.equal(saves.length, 1);
    assertNoElement(m.q('review-not-ready-dialog'));
  });

  it('with only the picture check missing, it lists that alone and blames no answers', async () => {
    missing = reviewReadiness({ ...some, checked: 300, held: 0, heldAnswered: 0, heldWrong: 0, looked: 60 }, false);
    m = await mount(h(ReviewSettingsForm, { initial: { ...DEFAULT_VIDEO_REVIEW_SETTINGS, mode: 'enforce' }, canEdit: true }));
    await submit();
    assert.equal(document.querySelectorAll('[data-testid="review-not-ready-bullets"] li').length, 1);
    assert.equal(text(m, 'review-not-ready-bullets'), `${en.review.ready.need.pictures_measured}: ${en.review.ready.noIs}`);
    const dialog = text(m, 'review-not-ready-dialog')!;
    assert.ok(dialog.includes(en.review.ready.askBody));
    assert.doesNotMatch(dialog, /answers/i);
  });

  it('going on sends the same again, as confirmed', async () => {
    await form();
    await m.click('review-not-ready-confirm');
    assert.deepEqual(saves.map((s) => s.confirmed), [false, true]);
    assert.deepEqual(saves[1]!.patch, saves[0]!.patch);
    assertNoElement(m.q('review-not-ready-dialog'));
  });

  it('the answer of admin-api is read, and one without the list is not taken for one', () => {
    const readiness = reviewReadiness(some);
    assert.deepEqual(readinessOf({ success: false, code: 'not_ready', readiness }), readiness);
    assert.equal(readinessOf({ success: false, code: 'not_ready' }), undefined);
    assert.equal(readinessOf({ readiness: { ready: false } }), undefined);
    assert.equal(readinessOf(undefined), undefined);
  });
});
