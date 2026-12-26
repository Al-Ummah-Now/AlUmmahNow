/** What a flag about written text rests on, on the review page and on AI moderation: the words, their field, a text changed since, and the answers. */
import './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import type { AiQueueItem } from '@al-ummah/shared-types';
import { ResultsTable } from '../src/app/(protected)/moderation/ai/ResultsTable';
import { RowActions } from '../src/app/(protected)/moderation/ai/RowActions';
import { SignalView } from '../src/app/(protected)/moderation/ai/[id]/SignalView';
import { UndoToastProvider } from '../src/components/undo/UndoToast';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import type { AiSignalDetail } from '../src/lib/api/types';
import type { ReviewDetailView, ReviewFindingView } from '../src/lib/api/review';
import { answerOf, inEnglish, madeOnEarlier, quoted, rowText, type AiRow } from '../src/lib/moderation/evidence';
import { madeBefore } from '../src/lib/review-flags';
import { mount, openDom } from './support/dom';
import { dropBubbles, renderStatic } from './support/render';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;
const T = { en: createTranslator('en'), ar: createTranslator('ar') };
const page = (el: React.ReactElement, locale: 'en' | 'ar' = 'en') => JSDOM.fragment(dropBubbles(renderStatic(el, locale)));
const at = (doc: ParentNode, id: string) => doc.querySelector(`[data-testid="${id}"]`);
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

const item = (extra: Partial<AiRow> = {}) =>
  ({
    id: 's1', subjectType: 'video', surface: 'video_metadata', subjectId: 'v1', subjectLabel: 'How to fire a pot safely', subjectLabelClipped: false, link: null, place: null, channel: null, author: { id: 'u1', name: 'Bilal Noor' },
    decision: 'would_flag', category: 'spam', score: 0.93, skipReason: null, reviewStatus: 'pending', state: 'recorded', hiddenBy: null, canHide: false, language: 'en', createdAt: '2026-12-22T09:00:00.000Z', handled: null,
    quote: 'fire a pot', rationale: 'Reads like an instruction.', field: 'title', checkedText: 'How to fire a pot safely', ...extra,
  }) as AiRow;
const handled = (outcome: string, id = 'me') => ({ handled: { outcome, by: { id, name: 'Maryam Adel' }, at: '2026-12-22T10:00:00.000Z' }, reviewStatus: outcome === 'agree' ? 'agreed' : 'disagreed' }) as Partial<AiRow>;
const table = (row: AiRow, locale: 'en' | 'ar' = 'en') =>
  page(React.createElement(ResultsTable, { items: [row], tab: 'action', sort: 'priority', t: T[locale], locale, sortHref: () => '/moderation/ai', actions: () => null }), locale);

describe('the flagged words', () => {
  it('stand in their text; what is left out never cuts a word', () => {
    assert.deepEqual(quoted('one two three', 'two'), { before: 'one ', quote: 'two', after: ' three', cutStart: false, cutEnd: false });
    assert.equal(quoted('one two', 'four'), null);
    const long = quoted(`${'word '.repeat(40)}HERE${' word'.repeat(40)}`, 'HERE', { before: 18, after: 18 })!;
    assert.ok(long.cutStart && long.cutEnd);
    assert.match(long.before, /^(word )+$/);
    assert.match(long.after, /^( word)+$/);
  });

  it('a text that was edited is told from one that was only shortened or typed otherwise', () => {
    assert.equal(madeOnEarlier('Free phones here', 'A walk by the sea'), true);
    assert.equal(madeOnEarlier('Free phones here', 'FREE  phones, here!'), false);
    assert.equal(madeOnEarlier('Free phones here and more after it', 'Free phones here…'), false);
    assert.equal(madeOnEarlier(null, 'x'), false);
  });

  it('are shown where they are not in the part of the text the list has', () => {
    const row = rowText({ subjectLabel: 'A long text that starts', subjectLabelClipped: true, quote: 'the flagged words', checkedText: null });
    assert.deepEqual([row.apart, row.words, row.more], ['the flagged words', null, true]);
  });

  it('the check writes in English only, and an Arabic page says so', () => {
    assert.ok(inEnglish('Reads like an advert.') && !inEnglish('يبدو إعلانًا') && !inEnglish('كلمة spam'));
    assert.ok(text(at(table(item(), 'ar'), 'ai-row-said')).startsWith(ar.review.flags.saidInEnglish));
    assert.ok(text(at(table(item()), 'ai-row-said')).startsWith(en.review.flags.said));
  });
});

describe('a row and a detail page on AI moderation', () => {
  it('mark the words in "only record" too, and say which field they are in', () => {
    const doc = table(item());
    assert.equal(text(at(doc, 'ai-row-text')), 'How to fire a pot safely');
    assert.equal(at(doc, 'ai-row-quote')!.tagName, 'MARK');
    assert.equal(text(at(doc, 'ai-row-quote')), 'fire a pot');
    assert.equal(text(at(doc, 'ai-row-field')), en.review.flags.field.title);
    assertNoElement(at(doc, 'ai-row-earlier'));
    assertNoElement(at(doc, 'ai-row-read-all'));
  });

  it('a flag from before an edit shows the text it was made on, and says so', () => {
    const doc = table(item({ subjectLabel: 'A morning in the workshop' }));
    assert.equal(text(at(doc, 'ai-row-text')), 'How to fire a pot safely');
    assert.equal(text(at(doc, 'ai-row-earlier')), en.review.flags.earlierText);
  });

  it('an older admin-api sends none of it: the row is as it was', () => {
    const { quote: _q, rationale: _r, field: _f, checkedText: _c, subjectLabelClipped: _s, ...old } = item();
    const doc = table(old as AiRow);
    assert.equal(text(at(doc, 'ai-row-text')), 'How to fire a pot safely');
    for (const id of ['ai-row-quote', 'ai-row-field', 'ai-row-earlier', 'ai-row-said', 'ai-row-read-all']) assertNoElement(at(doc, id), id);
  });

  const detail = (row: AiRow | null, now: string | null): AiSignalDetail =>
    ({
      signal: { id: 's1', subject_type: 'video', subject_id: 'v1', surface: 'video_metadata', author_id: null, categories: {}, top_category: 'spam', top_score: 0.93, decision: 'would_flag', review_status: 'pending', translation: null, created_at: '2026-12-22T09:00:00.000Z' },
      actions: [], content: { available: now !== null, text: now, hidden: false, hiddenByModeration: false, canHide: false }, item: row,
    }) as unknown as AiSignalDetail;
  const view = (d: AiSignalDetail) => page(React.createElement(SignalView, { detail: d, t: T.en, locale: 'en' } as React.ComponentProps<typeof SignalView>));

  it('the detail page marks them in the whole text, and shows both texts after an edit', () => {
    const same = view(detail(item(), 'How to fire a pot safely'));
    assert.equal(text(at(same, 'ai-original')!.querySelector('mark')), 'fire a pot');
    assertNoElement(at(same, 'ai-made-on'));
    const edited = view(detail(item(), 'A morning in the workshop'));
    assert.equal(text(at(edited, 'ai-made-on')!.querySelector('mark')), 'fire a pot');
    assert.equal(text(at(edited, 'ai-original')), 'A morning in the workshop');
    assert.ok(at(edited, 'ai-signal-earlier'));
    assert.equal(text(at(view(detail(item(), null)), 'ai-made-on')), 'How to fire a pot safely');
  });
});

describe('a finding about the title, description or tags on the review page', () => {
  const subject = { id: 'v1', title: 'A morning in the workshop', description: 'Clay and stories', tags: ['clay'], currentStatus: null } as ReviewDetailView['subject'];
  const finding = (extra: Partial<ReviewFindingView>) => ({ source: 'metadata', text: null, quote: null, ...extra }) as ReviewFindingView;
  it('is made on an earlier text when its field says something else now', () => {
    assert.equal(madeBefore(finding({ field: 'title', text: 'How to fire a pot safely', quote: 'fire a pot' }), subject), true);
    assert.equal(madeBefore(finding({ field: 'title', text: 'A morning in the workshop', quote: 'morning' }), subject), false);
    assert.equal(madeBefore(finding({ quote: 'fire a pot' }), subject), true);
    assert.equal(madeBefore(finding({ quote: 'stories' }), subject), false);
    assert.equal(madeBefore(finding({ source: 'transcript', quote: 'fire a pot' }), subject), false);
    assert.equal(madeBefore(finding({ text: 'only its text, no words' }), subject), false, 'not known, so not said');
  });
});

describe('Right and Wrong on a row', () => {
  let dom: JSDOM;
  before(() => void (dom = openDom()));
  after(() => dom.window.close());
  type Call = [string | null, boolean | undefined];
  const show = async (row: AiRow, calls: Call[], stays: string | null = null) => {
    const actions = React.createElement(RowActions, {
      item: row, viewerId: 'me',
      review: async (_id, verdict, restore) => (calls.push([verdict, restore]), { ok: true, data: { stays: verdict ? null : stays } }),
      setHidden: async () => ({ ok: true }), markMissed: async () => ({ ok: true }),
    });
    return mount(React.createElement(UndoToastProvider as unknown as React.FC<Record<string, unknown>>, {}, actions));
  };
  const pressed = (m: Awaited<ReturnType<typeof show>>) => ['ai-row-agree', 'ai-row-disagree'].map((id) => m.q(id)!.getAttribute('aria-pressed'));

  it('say what was answered, who by, and only where a person answered', () => {
    assert.equal(answerOf(item(), 'me'), null);
    assert.deepEqual([answerOf(item(handled('agree')), 'me')!.answer, answerOf(item(handled('agree')), 'me')!.answered_by_me], ['right', true]);
    assert.equal(answerOf(item(handled('disagree', 'x')), 'me')!.answered_by_me, false);
    assert.equal(answerOf(item({ ...handled('agree'), state: 'not_checked' }), 'me'), null);
  });

  it('an answer has an Undo, which takes it back', async () => {
    const calls: Call[] = [];
    const m = await show(item(), calls);
    assert.deepEqual(pressed(m), ['false', 'false']);
    await m.click('ai-row-disagree');
    await m.click('undo-toast-undo');
    assert.deepEqual(calls, [['disagree', undefined], [null, undefined]]);
    assert.ok(m.q('undo-toast')!.textContent!.includes(en.review.answer.allWrongUndone));
    await m.unmount();
  });

  it('a given answer is changed or taken back, and what stays changed is said', async () => {
    const calls: Call[] = [];
    const m = await show(item({ ...handled('disagree'), state: 'restored' }), calls, 'shown');
    assert.deepEqual(pressed(m), ['false', 'true']);
    await m.click('ai-row-disagree');
    assert.deepEqual(calls, [[null, undefined]]);
    assert.ok(m.q('undo-toast')!.textContent!.includes(en.ai.stays.shown));
    await m.click('undo-toast-undo');
    assert.deepEqual(calls[1], ['disagree', undefined], 'Undo gives the answer again');
    await m.unmount();
  });

  it('an older admin-api takes no change: an answered row asks nothing', async () => {
    const { quote: _quote, ...old } = item({ ...handled('agree'), state: 'left_up' });
    const m = await show(old as AiQueueItem as AiRow, []);
    assertNoElement(m.q('ai-row-agree'));
    await m.unmount();
  });
});
