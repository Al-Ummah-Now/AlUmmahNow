/** What an admin starts or sets for the checks: closing flags on edited texts, how long examples are kept, and the pictures a check looked at. */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { DEFAULT_VIDEO_REVIEW_SETTINGS, type VideoReviewSettings } from '@al-ummah/shared-types';
import { UndoToastProvider } from '../src/components/undo/UndoToast';
import ar from '../src/i18n/messages/ar';
import en from '../src/i18n/messages/en';
import { CloseOutdated, RUNS_MAX } from '../src/app/(protected)/moderation/ai/CloseOutdated';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;
const saved: Array<Partial<VideoReviewSettings>> = [];
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), {
  updateReviewSettings: async (patch: Partial<VideoReviewSettings>) => (saved.push(patch), { ok: true, data: { settings: { ...DEFAULT_VIDEO_REVIEW_SETTINGS, ...patch } } }),
  answerFlags: async () => ({ ok: true, data: { findings: [], answers: {} } }),
  saveMissed: async () => ({ ok: true, data: {} }),
  removeMissed: async () => ({ ok: true, data: {} }),
  markReviewClean: async () => ({ ok: true, data: {} }),
});
const { ReviewSettingsForm } = require('../src/app/(protected)/moderation/review/settings/ReviewSettingsForm') as typeof import('../src/app/(protected)/moderation/review/settings/ReviewSettingsForm');
const { FlagList } = require('../src/app/(protected)/moderation/review/[id]/FlagList') as typeof import('../src/app/(protected)/moderation/review/[id]/FlagList');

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
  saved.length = 0;
  routerCalls.length = 0;
});
afterEach(() => m.unmount());

describe('closing flags on texts that were edited since', () => {
  type Reply = Awaited<ReturnType<React.ComponentProps<typeof CloseOutdated>['close']>>;
  const ok = (found: number, closed: number, more: boolean): Reply => ({ ok: true, data: { found, closed, more } });
  const show = async (replies: (apply: boolean, n: number) => Reply, locale: 'en' | 'ar' = 'en') => {
    const calls: boolean[] = [];
    m = await mount(h(CloseOutdated, { close: async (apply) => (calls.push(apply), replies(apply, calls.length)) }), locale);
    await m.click('ai-outdated-button');
    return calls;
  };

  it('counts first and closes nothing before the answer; Cancel leaves everything', async () => {
    const calls = await show(() => ok(3, 0, false));
    assert.deepEqual(calls, [false]);
    assert.ok(document.body.textContent!.includes('Close 3 flags on edited texts?'));
    await m.click('ai-outdated-cancel');
    assert.deepEqual(calls, [false]);
    assert.equal(text(m, 'ai-outdated-status'), '');
  });

  it('goes on while there are more, then says how many in all and reads the list again', async () => {
    const calls = await show((apply, n) => (!apply ? ok(500, 0, true) : n < 4 ? ok(500, 500, true) : ok(12, 12, false)));
    assert.ok(document.body.textContent!.includes('Close more than 500 flags on edited texts?'));
    await m.click('ai-outdated-confirm');
    assert.deepEqual(calls, [false, true, true, true]);
    assert.equal(text(m, 'ai-outdated-status')!.replace(',', ''), '1012 flags closed.');
    assert.equal(routerCalls.length, 1);
  });

  it('a press has an end, and says that there are more', async () => {
    const calls = await show((apply) => ok(500, apply ? 500 : 0, true));
    await m.click('ai-outdated-confirm');
    assert.equal(calls.length, RUNS_MAX + 1);
    assert.ok(text(m, 'ai-outdated-status')!.endsWith(en.ai.outdated.left));
  });

  it('what was closed before an error still counts', async () => {
    await show((apply, n) => (n < 3 ? ok(500, apply ? 500 : 0, true) : { ok: false, status: 500, error: 'x' }));
    await m.click('ai-outdated-confirm');
    assert.equal(text(m, 'ai-outdated-status'), '500 flags closed.');
    assert.equal(text(m, 'ai-outdated-error'), en.ai.outdated.stopped);
    assert.equal(routerCalls.length, 1);
  });

  it('none, a failed count and an older admin-api each say so', async () => {
    await show(() => ok(0, 0, false), 'ar');
    assert.equal(text(m, 'ai-outdated-status'), ar.ai.outdated.none);
    for (const [status, line] of [[500, en.ai.outdated.failed], [404, en.ai.outdated.notYet]] as const) {
      await m.unmount();
      await show(() => ({ ok: false, status, error: 'x' }));
      assert.equal(text(m, 'ai-outdated-error'), line);
    }
  });
});

describe('how long the words of answered flags are kept', () => {
  const show = async (extra: Partial<VideoReviewSettings> = {}, canEdit = true) => {
    m = await mount(h(ReviewSettingsForm, { initial: { ...DEFAULT_VIDEO_REVIEW_SETTINGS, ...extra }, canEdit }));
  };
  const save = () => React.act(async () => void m.q('review-settings')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));

  it('nobody has chosen: kept as long as the item is on the site, and taking that off starts at 30 days', async () => {
    await show();
    assert.equal(m.q<HTMLInputElement>('review-examples-keep')!.checked, true);
    assert.equal(m.q<HTMLInputElement>('review-example-days')!.disabled, true);
    await save();
    assert.equal(saved[0]!.exampleRetentionDays, null);
    await m.click('review-examples-keep');
    await save();
    assert.equal(saved[1]!.exampleRetentionDays, 30);
  });

  it('the days are shown and sent as they are', async () => {
    await show({ exampleRetentionDays: 45 });
    assert.equal(m.q<HTMLInputElement>('review-example-days')!.value, '45');
    await save();
    assert.equal(saved[0]!.exampleRetentionDays, 45);
  });

  it('as long as the item is on the site is no number, and the days come back when it is taken off', async () => {
    await show({ exampleRetentionDays: 45 });
    await m.click('review-examples-keep');
    assert.equal(m.q<HTMLInputElement>('review-example-days')!.disabled, true);
    await save();
    assert.equal(saved[0]!.exampleRetentionDays, null);
    await m.click('review-examples-keep');
    await save();
    assert.equal(saved[1]!.exampleRetentionDays, 45);
  });

  it('an older admin-api: neither shown nor sent', async () => {
    await show({ exampleRetentionDays: undefined as never });
    assertNoElement(m.q('review-examples'));
    await save();
    assert.equal('exampleRetentionDays' in saved[0]!, false);
  });
});

describe('the pictures a check looked at', () => {
  const show = async (review: object, locale: 'en' | 'ar' = 'en') => {
    const detail = { review: { id: 'r1', status: 'shadow', route: 'approve', hold_cause: null, checked_at: '2026-12-20T10:00:00.000Z', ...review }, findings: [], history: [], subject: null, manifestKey: null, answers: { right: 0, wrong: 0, open: 0 }, missed: [], clean: null } as never;
    const list = h(FlagList, { detail, decisive: new Set<string>(), poster: null, pictureHosts: [], revealed: new Set<string>(), onReveal: () => {}, childSafetyHref: null, all: false, onShowAll: () => {} });
    m = await mount(h(UndoToastProvider as unknown as React.FC<Record<string, unknown>>, {}, list), locale);
    return text(m, 'review-frames');
  };

  it('how many, and why some were skipped', async () => {
    assert.equal(await show({ frames_checked: 180, frames_skipped: 0 }), '180 pictures of the video were checked.');
    await m.unmount();
    assert.ok((await show({ frames_checked: 180, frames_skipped: 12 }))!.startsWith('180 pictures checked, 12 skipped. A skipped picture is blank'));
    await m.unmount();
    assert.ok((await show({ frames_checked: 180, frames_skipped: 12 }, 'ar'))!.startsWith('فُحصت ١٨٠ صورة، وعدد الصور المتروكة: ١٢.'));
  });

  it('nothing where they were not counted, or where only words were checked', async () => {
    assert.equal(await show({}), null);
    await m.unmount();
    assert.equal(await show({ frames_checked: 0, frames_skipped: 0 }), null);
  });
});
