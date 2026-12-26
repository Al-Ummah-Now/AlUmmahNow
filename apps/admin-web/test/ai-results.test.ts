/**
 * The results of the automatic checks in the admin (owner 2026-12-23: "how to know the result of a moderation job"):
 * the AI moderation list and detail in plain words, the state lines of both pages, the sortable columns, and the
 * video page's two separate checks.
 */
import { routerCalls } from './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { AI_ITEM_STATES, type AiQueueItem, type VideoChecks, type VideoMediaCheck, type VideoTextCheck } from '@al-ummah/shared-types';
import { ChecksState } from '../src/app/(protected)/moderation/ai/ChecksState';
import { ResultsTable } from '../src/app/(protected)/moderation/ai/ResultsTable';
import { RowActions, rowActionsOf } from '../src/app/(protected)/moderation/ai/RowActions';
import { SignalView } from '../src/app/(protected)/moderation/ai/[id]/SignalView';
import { ReviewState } from '../src/app/(protected)/moderation/review/ReviewState';
import { MissedPicker } from '../src/app/(protected)/moderation/ai/MissedPicker';
import { VideoChecksView } from '../src/app/(protected)/videos/[id]/VideoChecksView';
import { SortMenu } from '../src/components/list/SortMenu';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import type { AiConfigView, AiSignalDetail, AiUsageView } from '../src/lib/api/types';
import type { ReviewStatsView } from '../src/lib/api/review';
import { sortHref } from '../src/lib/list/sort';
import { aiListQuery, aiSortsOf, outcomeText, sureness } from '../src/lib/moderation/results';
import { smallMoney } from '../src/lib/moderation/money';
import { mount, openDom } from './support/dom';
import { dropBubbles, renderStatic } from './support/render';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

type Locale = 'en' | 'ar';
const T = { en: createTranslator('en'), ar: createTranslator('ar') };
const LOCALES = [['en', en], ['ar', ar]] as const;
/** What a person reads: the markup without its tooltips */
const page = (el: React.ReactElement, locale: Locale = 'en') => JSDOM.fragment(dropBubbles(renderStatic(el, locale)));
const words = (el: Element | null) => (el?.textContent ?? '').replace(/[\u061c\u2066-\u2069\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim();
const at = (doc: DocumentFragment | Element, id: string) => doc.querySelector(`[data-testid="${id}"]`);

const item = (id: string, extra: Partial<AiQueueItem> = {}): AiQueueItem => ({
  id,
  subjectType: 'comment',
  surface: 'video_comment',
  subjectLabel: 'Click here to win a free phone',
  link: { kind: 'comment', id: `c-${id}`, parentId: 'v1' },
  place: { kind: 'video', id: 'v1', name: 'Morning walk by the sea', link: { kind: 'video', id: 'v1' } },
  author: { id: 'u1', name: 'Bilal Noor' },
  decision: 'flag',
  category: 'spam',
  score: 0.93,
  skipReason: null,
  reviewStatus: 'pending',
  state: 'waiting',
  hiddenBy: null,
  canHide: true,
  language: 'en',
  createdAt: '2026-12-22T09:00:00.000Z',
  handled: null,
  ...extra,
} as AiQueueItem);

const table = (items: AiQueueItem[], locale: Locale = 'en', props: Partial<React.ComponentProps<typeof ResultsTable>> = {}) =>
  page(
    React.createElement(ResultsTable, {
      items, tab: 'action', sort: 'priority', t: T[locale], locale,
      sortHref: (s: string) => sortHref('/moderation/ai', 'type=video_comment&pageSize=50&page=3', s, 'priority'),
      actions: (i: AiQueueItem) => React.createElement('button', { 'data-for': i.id }),
      ...props,
    }),
    locale
  );
const rowOf = (doc: DocumentFragment, id: string) => doc.querySelector(`[data-signal-id="${id}"]`)!;

describe('the AI moderation list: which list an address asks for', () => {
  it('opens on what needs a person, the most urgent first; other tabs newest first', () => {
    assert.deepEqual(aiListQuery({}), { tab: 'action', sort: 'priority', page: 1, filters: {} });
    assert.equal(aiListQuery({ tab: 'history' }).sort, 'newest');
    assert.equal(aiListQuery({ tab: 'all', sort: 'confidence_desc', page: '4' }).sort, 'confidence_desc');
    // Urgency is an order only where something waits
    assert.ok(aiSortsOf('action').includes('priority') && !aiSortsOf('all').includes('priority'));
    assert.equal(aiListQuery({ tab: 'all', sort: 'priority' }).sort, 'newest');
  });

  it('an address from before the tabs still opens the list it meant', () => {
    assert.deepEqual(aiListQuery({ review_status: 'pending', surface: 'live_chat' }), { tab: 'action', sort: 'priority', page: 1, filters: { type: 'live_chat' } });
    assert.equal(aiListQuery({ review_status: 'agreed' }).tab, 'history');
    assert.deepEqual([aiListQuery({ decision: 'would_hide' }).tab, aiListQuery({ decision: 'would_hide' }).filters], ['all', { result: 'recorded' }]);
  });

  it('what is not a filter, a sort or a tab is left out', () => {
    assert.deepEqual(aiListQuery({ tab: 'x', sort: 'x', type: 'x', category: 'x', result: 'x' }), { tab: 'action', sort: 'priority', page: 1, filters: {} });
  });

  it('another order keeps the filters and the page size, and starts at the first page', () => {
    const params = new URL(sortHref('/moderation/ai', 'tab=all&type=live_chat&pageSize=50&page=3', 'reason_asc', 'newest'), 'http://x').searchParams;
    assert.deepEqual(Object.fromEntries(params), { tab: 'all', type: 'live_chat', pageSize: '50', sort: 'reason_asc' });
    assert.ok(!new URL(sortHref('/moderation/review', 'tab=history&cursor=abc&sort=oldest', 'newest', 'newest'), 'http://x').searchParams.has('cursor'));
    assert.ok(!sortHref('/moderation/ai', 'sort=oldest', 'priority', 'priority').includes('sort='));
  });
});

describe('the AI moderation list: a row in plain words', () => {
  for (const [locale, m] of LOCALES) {
    it(`text, author, where, why, how sure, what happened (${locale})`, () => {
      const row = rowOf(table([item('a')], locale), 'a');
      assert.equal(words(at(row, 'ai-row-text')), 'Click here to win a free phone');
      assert.equal(at(row, 'ai-row-text')!.querySelector('[dir="auto"]') !== null, true);
      assert.equal(words(at(row, 'ai-row-author')), 'Bilal Noor');
      assert.ok(words(at(row, 'ai-row-where')).includes(m.aiSurface.video_comment));
      assert.ok(at(row, 'ai-row-place')!.getAttribute('href')!.includes('/videos/v1'));
      assert.equal(words(at(row, 'ai-row-reason')), m.aiReason.spam);
      assert.equal(words(at(row, 'ai-row-sure')), `${m.ai.columns.sure} ${m.ai.sure.very} ${locale === 'ar' ? '٩٣٪' : '93%'}`);
      assert.equal(words(at(row, 'ai-row-outcome')), m.ai.outcome.waiting);
      assert.ok(at(row, 'ai-row-view'));
    });

    it(`a video's title says that only the title and description were read, with the video (${locale})`, () => {
      const row = rowOf(table([item('t', { surface: 'video_metadata', subjectType: 'video', state: 'passed', category: null, reviewStatus: 'n/a', canHide: false } as Partial<AiQueueItem>)], locale), 't');
      assert.ok(words(at(row, 'ai-row-where')).includes(m.ai.titleOnly));
      assert.equal(words(at(row, 'ai-row-place')), 'Morning walk by the sea');
      assert.equal(words(at(row, 'ai-row-reason')), m.ai.reasonPassed);
      assert.equal(at(row, 'ai-row-sure'), null);
    });

    it(`no state speaks in the words of the code (${locale})`, () => {
      const items = AI_ITEM_STATES.map((state) => item(state, { state, skipReason: state === 'not_checked' ? 'error' : null, hiddenBy: state === 'hidden' ? 'ai' : null }));
      const text = words(at(table(items, locale), 'ai-table'));
      assert.doesNotMatch(text, /would_|shadow|signal|neuron|not_checked|left_up|S\d/i);
      assert.doesNotMatch(text, /0[.,٫]9/);
      if (locale === 'ar') assert.doesNotMatch(text.replace(/Click here to win a free phone|Bilal Noor|Morning walk by the sea/g, ''), /[A-Za-z0-9]/);
    });
  }

  it('says what happened, and who looked at it', () => {
    const outcome = (extra: Partial<AiQueueItem>) => outcomeText(T.en, item('x', extra));
    assert.equal(outcome({ state: 'hidden', hiddenBy: 'ai' }), 'Hidden by the AI, waiting for you');
    assert.equal(outcome({ state: 'hidden', hiddenBy: 'ai', reviewStatus: 'agreed' }), 'Hidden by the AI');
    assert.equal(outcome({ state: 'hidden', hiddenBy: 'person' }), 'Hidden');
    assert.equal(outcome({ state: 'recorded' }), 'Left up: only recording');
    assert.equal(outcome({ state: 'not_checked', skipReason: 'error' }), `Not checked: ${en.aiSkip.error}`);
    const handled = { by: { id: 'm1', name: 'Maryam Adel' }, at: '2026-12-22T10:00:00.000Z' };
    const doc = table([
      item('yes', { state: 'left_up', reviewStatus: 'agreed', handled: { ...handled, outcome: 'agree' } } as Partial<AiQueueItem>),
      item('seen', { state: 'not_checked', reviewStatus: 'agreed', handled: { ...handled, outcome: 'agree' } } as Partial<AiQueueItem>),
    ]);
    assert.equal(words(at(rowOf(doc, 'yes'), 'ai-row-handled')), 'Maryam Adel said the AI is right');
    assert.equal(words(at(rowOf(doc, 'seen'), 'ai-row-handled')), 'Looked at by Maryam Adel');
  });

  it('how sure, in four steps', () => {
    assert.deepEqual([0.95, 0.9, 0.8, 0.6, 0.2].map(sureness), ['ai.sure.very', 'ai.sure.very', 'ai.sure.fairly', 'ai.sure.little', 'ai.sure.unsure']);
  });

  it('text, author and place that are gone say so', () => {
    const row = rowOf(table([item('gone', { subjectLabel: null, author: null, place: { kind: 'video', id: 'v9', name: null, link: { kind: 'video', id: 'v9' } } } as Partial<AiQueueItem>)]), 'gone');
    assert.equal(words(at(row, 'ai-row-text')), en.ai.noText);
    assert.equal(words(at(row, 'ai-row-author')), en.ai.unknownPerson);
    assert.ok(words(at(row, 'ai-row-where')).includes(en.ai.unknownPlace));
  });

  it('stacks on a phone: every cell says which column it is, except the text and the buttons', () => {
    const row = rowOf(table([item('a')]), 'a');
    const cells = [...row.querySelectorAll('td')];
    assert.equal(cells.length, 4);
    assert.equal(cells.filter((c) => c.hasAttribute('data-label')).length, 2);
    // The second line of a cell names itself there
    for (const [id, name] of [['ai-row-where', en.ai.columns.where], ['ai-row-sure', en.ai.columns.sure], ['ai-row-date', en.ai.columns.date]] as const) {
      const label = at(row, id)!.firstElementChild!;
      assert.equal(words(label), name);
      assert.ok(label.classList.contains('md:hidden'), id);
    }
  });
});

describe('the AI moderation list: sorting by a column', () => {
  const sorted = (sort: 'priority' | 'confidence_desc' | 'confidence_asc') => at(table([item('a')], 'en', { sort }), 'ai-sort-sure')!;
  const order = (sort: Parameters<typeof sorted>[0]) => sorted(sort).closest('th')!.getAttribute('aria-sort');

  it('the header says how the list is sorted, and a press goes the other way', () => {
    assert.equal(order('priority'), 'none');
    assert.equal(order('confidence_desc'), 'descending');
    assert.equal(order('confidence_asc'), 'ascending');
    const link = (sort: 'priority' | 'confidence_desc' | 'confidence_asc') => new URL(sorted(sort).querySelector('a')!.getAttribute('href')!, 'http://x').searchParams;
    // First press: the most sure first; then the other way round. Filters and page size stay, the page does not
    assert.equal(link('priority').get('sort'), 'confidence_desc');
    assert.equal(link('confidence_desc').get('sort'), 'confidence_asc');
    assert.deepEqual([link('priority').get('type'), link('priority').get('pageSize'), link('priority').get('page')], ['video_comment', '50', null]);
  });

  it('each of the five things in the columns can be sorted, and the link names the order it gives', () => {
    for (const [locale, m] of LOCALES) {
      const doc = table([item('a')], locale);
      const headers = [...doc.querySelectorAll('[aria-sort] [data-testid]')];
      assert.deepEqual(headers.map((h) => h.getAttribute('data-testid')), ['ai-sort-where', 'ai-sort-reason', 'ai-sort-sure', 'ai-sort-outcome', 'ai-sort-date']);
      assert.ok(at(doc, 'ai-sort-sure')!.querySelector('a')!.getAttribute('aria-label')!.includes(m.ai.sorts.confidence_desc));
    }
  });

  it('a phone gets the orders as a menu, and any order but the first a way back', () => {
    const menu = (value: string) => page(React.createElement(SortMenu, { value, standard: 'priority', options: aiSortsOf('action').map((s) => ({ value: s, label: en.ai.sorts[s] })) }));
    assert.equal(menu('priority').querySelectorAll('[role="option"]').length, aiSortsOf('action').length);
    assertNoElement(at(menu('priority'), 'sort-back'));
    assert.ok(words(at(menu('newest'), 'sort-back')).includes(en.ai.sorts.priority));
  });
});

describe('the AI moderation list: what can be done on a row', () => {
  it('a verdict while it waits, hide or restore where that works, on what passed only that the AI missed something', () => {
    assert.deepEqual(rowActionsOf(item('a')), ['agree', 'disagree', 'hide']);
    assert.deepEqual(rowActionsOf(item('a', { canHide: false })), ['agree', 'disagree']);
    assert.deepEqual(rowActionsOf(item('a', { state: 'hidden', hiddenBy: 'ai' })), ['agree', 'disagree', 'restore']);
    assert.deepEqual(rowActionsOf(item('a', { state: 'hidden', reviewStatus: 'agreed' })), ['restore']);
    assert.deepEqual(rowActionsOf(item('a', { state: 'restored', reviewStatus: 'disagreed' })), ['hide']);
    assert.deepEqual(rowActionsOf(item('a', { state: 'not_checked', canHide: false })), ['seen']);
    assert.deepEqual(rowActionsOf(item('a', { state: 'passed', reviewStatus: 'n/a' })), ['missed']);
    assert.deepEqual(rowActionsOf(item('a', { state: 'passed', reviewStatus: 'n/a', missedCategory: 'spam' })), []);
  });

  describe('pressing them', () => {
    let dom: JSDOM;
    before(() => void (dom = openDom()));
    after(() => dom.window.close());
    type Call = [string, string, unknown];
    const actions = (calls: Call[], extra: Partial<AiQueueItem>, ok = true) =>
      React.createElement(RowActions, {
        item: item('s1', extra),
        review: async (id: string, verdict: string | null, restore?: boolean) => (calls.push(['review', id, restore ? `${verdict}+restore` : verdict]), { ok, status: ok ? 200 : 500 }),
        markMissed: async (id: string, category: string) => (calls.push(['missed', id, category]), { ok, status: ok ? 200 : 500 }),
        setHidden: async (id: string, hidden: boolean) => (calls.push(['hidden', id, hidden]), { ok, status: ok ? 200 : 500 }),
      });

    it('restore shows the hidden item again in one press, and the list is read again', async () => {
      const calls: Call[] = [];
      routerCalls.splice(0);
      const m = await mount(actions(calls, { state: 'hidden', hiddenBy: 'ai' }));
      await m.click('ai-row-restore');
      assert.deepEqual(calls, [['hidden', 's1', false]]);
      assert.ok(m.container.querySelector('[role="status"]')!.textContent!.includes(en.ai.row.done));
      assert.ok(routerCalls.includes('refresh'));
      await m.unmount();
    });

    it('hide, disagree and "I looked at it" make their own call', async () => {
      const calls: Call[] = [];
      const m = await mount(actions(calls, {}));
      await m.click('ai-row-hide');
      await m.click('ai-row-disagree');
      await m.unmount();
      const seen = await mount(actions(calls, { state: 'not_checked', canHide: false }));
      await seen.click('ai-row-seen');
      await seen.unmount();
      assert.deepEqual(calls, [['hidden', 's1', true], ['review', 's1', 'disagree'], ['review', 's1', 'agree']]);
    });

    it('"The AI is wrong" about something the AI hid asks whether to show it again, in the same step', async () => {
      const hidden = { state: 'hidden', hiddenBy: 'ai' } as const;
      for (const [button, expected] of [['ai-row-wrong-restore', 'disagree+restore'], ['ai-row-wrong-keep', 'disagree']] as const) {
        const calls: Call[] = [];
        const m = await mount(actions(calls, hidden));
        await m.click('ai-row-disagree');
        assert.deepEqual(calls, [], 'nothing is recorded before the answer is complete');
        assert.ok(m.q('ai-row-wrong')!.textContent!.includes(en.ai.wrongHidden));
        await m.click(button);
        assert.deepEqual(calls, [['review', 's1', expected]]);
        await m.unmount();
      }
      // Cancel records nothing; what a person hid is no hide of the AI's to undo
      const calls: Call[] = [];
      const m = await mount(actions(calls, hidden));
      await m.click('ai-row-disagree');
      await m.click('ai-row-wrong-cancel');
      assert.ok(m.q('ai-row-disagree') && !calls.length);
      await m.unmount();
      const person = await mount(actions(calls, { state: 'hidden', hiddenBy: 'person' }));
      await person.click('ai-row-disagree');
      assert.deepEqual(calls, [['review', 's1', 'disagree']]);
      await person.unmount();
    });

    it('when it cannot be shown again it says that nothing was saved', async () => {
      const m = await mount(actions([], { state: 'hidden', hiddenBy: 'ai' }, false));
      await m.click('ai-row-disagree');
      await m.click('ai-row-wrong-restore');
      assert.equal(m.container.querySelector('[role="alert"]')!.textContent, en.ai.restoreFailed);
      assert.ok(m.q('ai-row-wrong'));
      await m.unmount();
    });

    it('a passed text: what the AI missed, by reason, without child safety', async () => {
      const calls: Call[] = [];
      const m = await mount(actions(calls, { state: 'passed', reviewStatus: 'n/a' }));
      await m.click('ai-row-missed');
      const values = [...m.container.querySelectorAll('[role="option"]')].map((o) => o.getAttribute('data-value'));
      assert.ok(values.includes('spam') && !values.includes('S4'), values.join());
      assert.ok(m.q<HTMLButtonElement>('ai-missed-confirm')!.disabled, 'no reason, no answer');
      assert.ok(m.q('ai-missed-picker')!.textContent!.includes(en.ai.missed.childSafety));
      await React.act(async () => m.container.querySelector<HTMLElement>('[role="option"][data-value="harassment"]')!.click());
      await m.click('ai-missed-confirm');
      assert.deepEqual(calls, [['missed', 's1', 'harassment']]);
      await m.unmount();
    });

    it('a failure says so, reads nothing again and can be tried again', async () => {
      routerCalls.splice(0);
      const m = await mount(actions([], { state: 'hidden', hiddenBy: 'ai' }, false));
      await m.click('ai-row-restore');
      assert.ok(m.container.querySelector('[role="alert"]')!.textContent!.includes(en.ai.actionFailed));
      assert.ok(!m.q<HTMLButtonElement>('ai-row-restore')!.disabled && !routerCalls.length);
      await m.unmount();
    });

    it('the buttons name their item and are tall enough on a phone', async () => {
      const m = await mount(actions([], {}), 'ar');
      const agree = m.q('ai-row-agree')!;
      assert.ok(agree.getAttribute('aria-label')!.includes('Click here to win a free phone'));
      assert.match(agree.className, /max-md:min-h-11/);
      assert.match(agree.className, /max-md:grow/);
      await m.unmount();
    });
  });
});

const config = (extra: Partial<AiConfigView> = {}): AiConfigView => ({ enabled: true, dailyNeuronCap: 10000, extensionsEnabled: false, policies: {}, updatedAt: null, updatedBy: null, ...extra });
const hides: AiConfigView['policies'] = { spam: { enabled: true, threshold: 0.9, mode: 'enforce', action: 'hide' } };

describe('the state of the text checks', () => {
  const usage = { days: 1, since: '', rows: [], today: { day: '2026-12-23', neurons: 1200, usd: 0.004 }, dailyNeuronCap: 10000 } as AiUsageView;
  const summary = { days: 7, checked: 120, passed: 112, found: 8, notChecked: 3, lastCheckedAt: '2026-12-23T08:00:00.000Z' };
  const state = (props: Partial<React.ComponentProps<typeof ChecksState>>, locale: Locale = 'en') =>
    page(React.createElement(ChecksState, { config: config(), usage, summary, media: 'off', t: T[locale], locale, ...props }), locale);

  for (const [locale, m] of LOCALES) {
    it(`off, only recording, or acting, in one line (${locale})`, () => {
      const line = (c: AiConfigView | null) => words(at(state({ config: c }, locale), 'ai-state-line'));
      assert.equal(line(config({ enabled: false })), m.ai.state.off);
      assert.equal(line(config()), m.ai.state.recording);
      assert.equal(line(null), m.ai.state.unknown);
      const acting = line(config({ extensionsEnabled: true, policies: hides }));
      assert.ok(acting.toLowerCase().includes(m.aiCategory.spam.toLowerCase()), acting);
      assert.ok(acting.endsWith(m.ai.state.someRecorded));
    });

    it(`says it reads text only, and how the check of pictures and sound stands (${locale})`, () => {
      const doc = state({}, locale);
      assert.equal(words(at(doc, 'ai-scope')), m.ai.scope);
      const expected = (key: keyof typeof m.ai.media) => m.ai.media[key].replace('{link}', m.review.title);
      assert.equal(words(at(doc, 'ai-media')), expected('off'));
      assert.equal(words(at(state({ media: 'shadow' }, locale), 'ai-media')), expected('recording'));
      assert.equal(words(at(state({ media: 'enforce' }, locale), 'ai-media')), expected('acting'));
      assert.equal(words(at(state({ media: null }, locale), 'ai-media')), expected('unknown'));
      assert.equal(at(doc, 'ai-media-link')!.getAttribute('href'), '/moderation/review');
    });
  }

  it('the use of the day is one small line, without the unit the provider bills in', () => {
    const line = words(at(state({}), 'ai-usage'));
    assert.ok(line.includes('12%') && line.includes('less than $0.01'), line);
    assert.doesNotMatch(words(at(state({}), 'ai-state')), /neuron/i);
  });

  it('says how much was checked, or that nothing was', () => {
    assert.ok(words(at(state({}), 'ai-summary')).startsWith('Last 7 days: 120 checked, 112 passed, 8 marked, 3 not checked.'));
    const none = words(at(state({ summary: { ...summary, checked: 0, passed: 0, found: 0, notChecked: 0, lastCheckedAt: null } }), 'ai-summary'));
    assert.equal(none, 'Nothing was checked in the last 7 days.');
  });
});

describe('one checked item: the answer first', () => {
  const detail = (extra: Partial<AiSignalDetail['signal']> = {}, row: Partial<AiQueueItem> = {}): AiSignalDetail => ({
    signal: {
      id: 'sig-1', subject_type: 'comment', subject_id: 'c-1', parent_id: 'v1', surface: 'video_comment', author_id: 'u1', channel_id: null, language: 'en',
      categories: { spam: 0.93, harassment: 0.12 }, top_category: 'spam', top_score: 0.93, models: '@cf/meta/llama-guard-3-8b', prompt_version: 'p7', decision: 'flag', skip_reason: null, priority: 1,
      review_status: 'pending', reviewer_id: null, reviewer_decision: null, reviewed_at: null, translation: null, created_at: '2026-12-22T09:00:00.000Z', ...extra,
    } as AiSignalDetail['signal'],
    actions: [
      { id: 'a1', signal_id: 'sig-1', action: 'flag', actor_type: 'ai', actor_id: null, reason: null, created_at: '2026-12-22T09:00:00.000Z' },
      { id: 'a2', signal_id: 'sig-1', action: 'agree', actor_type: 'user', actor_id: '7b1f2c3d-0000-4000-8000-000000000001', reason: null, created_at: '2026-12-22T10:00:00.000Z' },
    ] as unknown as AiSignalDetail['actions'],
    content: { available: true, text: 'Click here to win a free phone', canHide: true, hidden: false } as AiSignalDetail['content'],
    item: item('sig-1', row),
  });
  const view = (d: AiSignalDetail, locale: Locale = 'en') => page(React.createElement(SignalView, { detail: d, t: T[locale], locale } as React.ComponentProps<typeof SignalView>), locale);

  for (const [locale, m] of LOCALES) {
    it(`why and what happened lead; models, ids and scores are closed at the end (${locale})`, () => {
      const doc = view(detail(), locale);
      assert.equal(words(doc.querySelector('h1')), m.aiReason.spam);
      assert.equal(words(at(doc, 'ai-signal-outcome')), m.ai.outcome.waiting);
      const technical = at(doc, 'ai-technical')!;
      assert.equal(technical.tagName, 'DETAILS');
      assert.ok(!technical.hasAttribute('open'));
      assert.ok(technical.textContent!.includes('llama-guard') && technical.textContent!.includes('c-1'));
      technical.remove();
      assert.doesNotMatch(words(doc.firstElementChild), /llama-guard|p7|0[.٫]93|comment:c-1/);
    });
  }

  it('the record of what was done never shows a cut id', () => {
    const rows = [...view(detail()).querySelectorAll('[data-testid="ai-audit-row"]')];
    assert.ok(words(rows[0]!).includes(en.ai.actorAi));
    // The name comes from the names lookup; until then the whole id is in the name's details, never a piece of it
    assert.ok(rows[1]!.querySelector('a[href="/users/7b1f2c3d-0000-4000-8000-000000000001"]'));
    assert.doesNotMatch(words(rows[1]!), /7b1f2c3d(?!-0000-4000-8000-000000000001)/);
  });

  it('a title says that the picture and sound are another check', () => {
    assert.ok(at(view(detail({ surface: 'video_metadata' }, { surface: 'video_metadata' })), 'ai-title-only')!.querySelector('a[href="/moderation/review"]'));
    assertNoElement(at(view(detail()), 'ai-title-only'));
  });

  it('what passed and what was not checked say so, without a score', () => {
    const passed = view(detail({ decision: 'none' }, { state: 'passed' }));
    assert.equal(words(passed.querySelector('h1')), en.ai.detail.passed);
    assertNoElement(at(passed, 'ai-signal-sure'));
    assert.equal(words(view(detail({ decision: 'skipped', skip_reason: 'error' }, { state: 'not_checked', skipReason: 'error' })).querySelector('h1')), en.ai.detail.not_checked);
  });

  it('a text that passed because a person had called it fine says so, and leads to that answer', () => {
    for (const [locale, m] of LOCALES) {
      const doc = view(detail({ decision: 'none', answered_by_signal: 'sig-0' }, { state: 'passed', answeredBefore: true }), locale);
      assert.equal(words(doc.querySelector('h1')), m.ai.answeredBefore);
      assert.equal(at(doc, 'ai-answered-link')!.getAttribute('href'), '/moderation/ai/sig-0');
      assert.equal(words(at(rowOf(table([item('a', { state: 'passed', answeredBefore: true })], locale), 'a'), 'ai-row-reason')), m.ai.answeredBefore);
    }
  });

  it('its list of reasons opens over the page: the table cuts off what reaches out of it', () => {
    // The raw markup: dropBubbles takes every popover for a tooltip
    const doc = JSDOM.fragment(renderStatic(React.createElement(MissedPicker, { busy: false, onSave: () => undefined }), 'en'));
    assert.equal(at(doc, 'ai-missed-category-list')!.getAttribute('popover'), 'manual');
  });

  it('who said what the AI missed, by its name', () => {
    const missed = { state: 'passed', reviewStatus: 'n/a', missedCategory: 'harassment', handled: { outcome: 'missed', by: { id: 'u2', name: 'Maryam' }, at: '2026-12-22T10:00:00.000Z' } } as Partial<AiQueueItem>;
    assert.equal(words(at(rowOf(table([item('a', missed)]), 'a'), 'ai-row-handled')), 'Maryam said the AI missed this: Harassment');
    assert.equal(words(at(rowOf(table([item('a', missed)], 'ar'), 'a'), 'ai-row-handled')), 'رأي Maryam: فات الذكاء الاصطناعي هذا (تحرش وإساءة)');
  });

  it('an admin-api from before the names still shows the item', () => {
    const { item: _item, ...old } = detail();
    assert.equal(words(at(view(old), 'ai-signal-outcome')), en.aiDecision.flag);
  });
});

describe('the state of Videos in review', () => {
  const today = { day: '2026-12-23', resetsAt: '2026-12-24T00:00:00.000Z', checked: 0, videos: 0, passed: 0, held: 0, failed: 0, lastCheckedAt: '2026-12-22T09:00:00.000Z' };
  const stats = (extra: Partial<ReviewStatsView> = {}): ReviewStatsView => ({
    open: { in_review: 2, appealed: 1 }, oldestWaitingSince: null, queueMinutes: null, todayCostUsd: 0, shadow14d: { checked: 0, wouldHold: 0, nsfw: 0 }, today, mode: 'enforce', allowedHere: true, textChecks: 'off', ...extra,
  });
  const state = (s: ReviewStatsView, locale: Locale = 'en', opensAi = true) => page(React.createElement(ReviewState, { stats: s, opensAi, t: T[locale], locale }), locale);
  const busy = { ...today, checked: 9, videos: 8, passed: 6, held: 2, failed: 1 };

  for (const [locale, m] of LOCALES) {
    it(`on, only recording or off, with the settings (${locale})`, () => {
      for (const mode of ['off', 'shadow', 'enforce_nsfw', 'enforce'] as const) {
        const doc = state(stats({ mode }), locale);
        assert.equal(words(at(doc, 'review-state-line')), m.review.state[mode]);
        assert.equal(at(doc, 'review-settings-link')!.getAttribute('href'), '/moderation/review/settings');
      }
      assert.equal(words(at(state(stats({ mode: 'off', allowedHere: false }), locale), 'review-state-line')), m.review.state.offHere);
    });

    it(`the usual wait is in hours and minutes (${locale})`, () => {
      const text = words(at(state(stats({ queueMinutes: 567 }), locale), 'review-stats')).replace(/\u00a0/g, ' ');
      assert.ok(text.includes(locale === 'en' ? 'Usual wait: 9 hours 27 minutes' : 'الانتظار المعتاد: ٩ ساعات و٢٧ دقيقة'), text);
    });

    it(`nothing checked today says so, and shows no cost (${locale})`, () => {
      const doc = state(stats(), locale);
      assert.equal(words(at(doc, 'review-today')), m.review.todayNone);
      assertNoElement(at(doc, 'review-cost'));
      assert.doesNotMatch(words(at(doc, 'review-state')), /[$]|٠٫/);
    });

    it(`a small cost is never nothing (${locale})`, () => {
      const cost = words(at(state(stats({ today: busy, todayCostUsd: 0.0004 }), locale), 'review-cost'));
      assert.ok(cost.includes(T[locale]('review.costUnderCent').replace(/[\u061c\u2066-\u2069\u200e\u200f]/g, '')), cost);
      assert.doesNotMatch(cost, locale === 'en' ? /\$0(\.00)?(?!\.01)\b(?!\.)/ : /٠٫٠٠/);
    });
  }

  it('off: titles are still checked elsewhere, only while they are', () => {
    assert.ok(at(state(stats({ mode: 'off', textChecks: 'recording' })), 'review-text-still')!.querySelector('a[href="/moderation/ai"]'));
    assertNoElement(at(state(stats({ mode: 'off', textChecks: 'off' })), 'review-text-still'));
    assertNoElement(at(state(stats({ mode: 'enforce', textChecks: 'acting' })), 'review-text-still'));
    // Who cannot open that page gets no link to it
    assertNoElement(at(state(stats({ mode: 'off', textChecks: 'recording' }), 'en', false), 'review-text-still')!.querySelector('a'));
  });

  it('the day in numbers, when it starts again and when the last check ran', () => {
    const doc = state(stats({ today: busy, todayCostUsd: 1.5 }));
    const line = words(at(doc, 'review-today'));
    for (const part of ['Today: 8 videos checked', '1 picture or audio track too', '6 passed', '2 held', '1 could not finish', 'Cost of automatic checks today: $1.50']) assert.ok(line.includes(part), line);
    assert.ok(at(doc, 'review-resets')!.querySelector('time') && at(doc, 'review-last-check')!.querySelector('time'));
    assert.ok(words(at(state(stats({ mode: 'shadow', today: busy })), 'review-today')).includes('2 with something found'));
    assert.equal(words(at(state(stats({ today: { ...today, lastCheckedAt: null } })), 'review-last-check')), en.review.neverChecked);
  });

  it('an admin-api from before these numbers shows what it has', () => {
    const { today: _t, mode: _m, allowedHere: _a, textChecks: _x, ...old } = stats();
    const doc = state(old);
    assertNoElement(at(doc, 'review-state-line'));
    assert.ok(words(at(doc, 'review-stats')).includes('3 waiting for you'));
  });

  it('money: whole amounts as they are, nothing as nothing', () => {
    assert.equal(smallMoney(T.en, 'en', 0.009), 'less than $0.01');
    assert.equal(smallMoney(T.en, 'en', 0.01), '$0.01');
    assert.equal(smallMoney(T.en, 'en', 0), '$0.00');
  });
});

describe("a video's two checks", () => {
  const nobody = { by_name: null, by_name_en: null, by_name_ar: null };
  const text = (extra: Partial<VideoTextCheck> = {}): VideoTextCheck => ({ ...nobody, state: 'passed', why: null, at: '2026-12-22T09:00:00.000Z', category: null, waiting: false, handled: null, signalId: 'sig-1', ...extra });
  const media = (extra: Partial<VideoMediaCheck> = {}): VideoMediaCheck => ({ ...nobody, state: 'not_checked', why: 'off', at: null, holdCause: null, categories: [], reasonCode: null, reviewId: null, ...extra });
  const card = (checks: VideoChecks | null, locale: Locale = 'en') => page(React.createElement(VideoChecksView, { checks, t: T[locale], locale }), locale);

  for (const [locale, m] of LOCALES) {
    it(`a title that passed never speaks for the picture and sound (${locale})`, () => {
      const doc = card({ text: text(), media: media() }, locale);
      assert.ok(words(at(doc, 'video-check-text')).startsWith(`${m.videoChecks.text}:${m.videoChecks.textState.passed}`));
      const line = words(at(doc, 'video-check-media'));
      assert.ok(line.startsWith(`${m.videoChecks.media}:${m.videoChecks.mediaState.not_checked}`) && line.includes(m.videoChecks.why.off), line);
      assertNoElement(at(doc, 'video-check-media-link'));
      assert.ok(words(at(doc, 'video-checks')).includes(m.videoChecks.hint));
    });

    it(`every state has its words (${locale})`, () => {
      for (const state of Object.keys(m.videoChecks.mediaState) as VideoMediaCheck['state'][])
        assert.equal(words(at(card({ text: text(), media: media({ state, why: null }) }, locale), 'video-check-media-state')), m.videoChecks.mediaState[state]);
    });
  }

  it('held: why, what was found, and the review', () => {
    const doc = card({ text: text(), media: media({ state: 'held', why: null, at: '2026-12-22T09:00:00.000Z', holdCause: 'risk', categories: ['harassment'], reviewId: 'rev-1' }) });
    const line = words(at(doc, 'video-check-media'));
    for (const part of [en.review.holdCause.risk, en.videoChecks.waiting]) assert.ok(line.includes(part), line);
    assert.equal(at(doc, 'video-check-media-link')!.getAttribute('href'), '/moderation/review/rev-1');
  });

  it('decided: by whom, in the reader’s language, and the reason', () => {
    const rejected = media({ state: 'rejected', why: null, at: '2026-12-22T09:00:00.000Z', reasonCode: 'harassment', by_name: 'Maryam', by_name_ar: 'مريم', reviewId: 'rev-1' });
    assert.ok(words(at(card({ text: text(), media: rejected }), 'video-check-media')).includes('By Maryam'));
    assert.ok(words(at(card({ text: text(), media: rejected }, 'ar'), 'video-check-media')).includes('مريم'));
  });

  it('with a senior reviewer: nothing else is said, and there is no link', () => {
    const doc = card({ text: text(), media: media({ state: 'senior', why: null }) });
    assert.equal(words(at(doc, 'video-check-media')), `${en.videoChecks.media}:${en.videoChecks.mediaState.senior}`);
  });

  for (const [locale, m] of LOCALES) {
    it(`a title a person marked: what the AI missed and who said so, never "looks like" (${locale})`, () => {
      const doc = card({ text: text({ state: 'flagged', category: 'spam', handled: 'missed', by_name: 'Maryam' }), media: media() }, locale);
      const line = words(at(doc, 'video-check-text'));
      assert.equal(words(at(doc, 'video-check-text-state')), m.videoChecks.textState.flagged);
      assert.ok(line.includes(m.ai.handled.missed.replace('{name}', 'Maryam').replace('{reason}', m.aiCategory.spam)), line);
      assert.ok(!line.includes(m.aiReason.spam) && !line.includes('{'), line);
    });
  }

  it('a flagged title: the reason, that it waits, and the item', () => {
    const doc = card({ text: text({ state: 'flagged', category: 'spam', waiting: true }), media: media() });
    const line = words(at(doc, 'video-check-text'));
    assert.ok(line.includes(en.aiReason.spam) && line.includes(en.videoChecks.waiting), line);
    assert.equal(at(doc, 'video-check-text-link')!.getAttribute('href'), '/moderation/ai/sig-1');
  });

  it('when they cannot be read the card says so', () => {
    assert.ok(at(card(null), 'video-checks-failed'));
  });
});
