/**
 * How often the AI is right, on the AI moderation settings (docs/specs/AI-MODERATION.md §6): the numbers in plain words,
 * the suggested limits, and that Apply only fills in the form that the page's one Save stores.
 */
import { stubModule } from './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import type { AiFeedbackCategory, AiFeedbackCounts, AiFeedbackView } from '@al-ummah/shared-types';
import { AnswerHint } from '../src/app/(protected)/moderation/ai/AnswerHint';
import { FeedbackCard } from '../src/app/(protected)/moderation/ai/settings/FeedbackCard';
import type { Policies } from '../src/app/(protected)/moderation/ai/settings/policy-groups';
import { createTranslator } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { mount, openDom } from './support/dom';
import { dropBubbles, renderStatic } from './support/render';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;
const sent: { policies?: unknown }[] = [];
stubModule('@/lib/api/admin', { updateAiConfig: async (patch: { policies?: unknown }) => (sent.push(patch), { ok: true, data: {} }) });

type Locale = 'en' | 'ar';
const LOCALES = [['en', en], ['ar', ar]] as const;
const words = (el: Element | null) => (el?.textContent ?? '').replace(/[\u061c\u2066-\u2069\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim();
const counts = (right: number, wrong: number, missed = 0): AiFeedbackCounts => ({ answers: right + wrong, right, wrong, missed });
const category = (name: string, total: AiFeedbackCounts, extra: Partial<AiFeedbackCategory> = {}): AiFeedbackCategory =>
  ({ category: name, total, languages: { ar: counts(0, 0), en: total, other: counts(0, 0) }, advice: 'few', suggestion: null, ...extra }) as AiFeedbackCategory;
const suggestion = { current: 0.7, suggested: 0.78, avoided: 6, of: 8, kept: 12 };
const view = (...categories: AiFeedbackCategory[]): AiFeedbackView => ({ minAnswers: 20, categories });
const card = (v: AiFeedbackView, props: Partial<React.ComponentProps<typeof FeedbackCard>> = {}) => React.createElement(FeedbackCard, { view: v, policies: {}, readOnly: false, onApply: () => undefined, ...props });
const page = (el: React.ReactElement, locale: Locale) => JSDOM.fragment(dropBubbles(renderStatic(el, locale)));
const at = (doc: DocumentFragment | Element, id: string) => doc.querySelector(`[data-testid="${id}"]`);

describe('how often the AI is right', () => {
  it('in plain words, by language, with what people marked as missed', () => {
    const v = view(category('harassment', counts(18, 2, 3), { languages: { ar: counts(8, 2, 3), en: counts(10, 0), other: counts(0, 0) }, advice: 'nothing_to_gain' }));
    const doc = page(card(v), 'en');
    assert.equal(words(at(doc, 'ai-feedback-right')), 'Right 18 of 20 times');
    assert.equal(words(at(doc, 'ai-feedback-ar')), 'Arabic: 8 of 10');
    assert.equal(words(at(doc, 'ai-feedback-en')), 'English: 10 of 10');
    assertNoElement(at(doc, 'ai-feedback-other'));
    assert.equal(words(at(doc, 'ai-feedback-missed')), 'Missed, as marked by people: 3');
    const arabic = page(card(v), 'ar');
    assert.equal(words(at(arabic, 'ai-feedback-right')), 'أصاب ١٨ من أصل ٢٠ مرة');
    assert.equal(words(at(arabic, 'ai-feedback-ar')), 'العربية: ٨ من ١٠');
  });

  for (const [locale, m] of LOCALES) {
    it(`says that it shows false alarms and not what was missed, and leads to the list (${locale})`, () => {
      const doc = page(card(view()), locale);
      assert.ok(words(at(doc, 'ai-feedback')).includes(m.ai.feedback.intro.replace('{all}', m.ai.tabs.all)));
      assert.ok(doc.querySelector('a[href="/moderation/ai?tab=all"]'));
      assert.equal(words(at(doc, 'ai-feedback-empty')), m.ai.feedback.empty);
    });

    it(`every category says why it has no suggestion (${locale})`, () => {
      const advice = (c: AiFeedbackCategory) => words(at(page(card(view(c)), locale), 'ai-feedback-advice'));
      assert.equal(advice(category('S4', counts(30, 2), { advice: 'child_safety' })), m.ai.feedback.child_safety);
      assert.equal(advice(category('spam', counts(0, 25), { advice: 'never_right' })), m.ai.feedback.never_right);
      assert.equal(advice(category('spam', counts(20, 5), { advice: 'nothing_to_gain' })), m.ai.feedback.nothing_to_gain);
      assert.equal(advice(category('S10', counts(5, 25), { advice: 'yes_no' })), m.ai.feedback.oftenWrong);
      assert.equal(advice(category('S10', counts(25, 5), { advice: 'yes_no' })), '');
      assert.equal(words(at(page(card(view(category('S10', counts(1, 1), { advice: 'yes_no' }))), locale), 'ai-feedback-yes-no')), m.ai.feedback.yesNo);
      const few = advice(category('spam', counts(5, 4)));
      assert.ok(few.includes(locale === 'en' ? '11 more answers' : '١١ إجابة أخرى'), few);
    });

    it(`none of the code's words, and Eastern digits in Arabic (${locale})`, () => {
      const text = words(at(page(card(view(category('harassment', counts(12, 8, 1), { advice: 'suggested', suggestion }), category('spam', counts(3, 1)))), locale), 'ai-feedback'));
      assert.doesNotMatch(text, /would_|shadow|signal|neuron|threshold|enforce|precision|recall/i);
      if (locale === 'ar') assert.doesNotMatch(text, /[A-Za-z0-9]/);
    });
  }

  it('the suggestion shows the limit now, the new one and what it would have changed', () => {
    const v = view(category('harassment', counts(12, 8), { advice: 'suggested', suggestion }));
    const text = words(at(page(card(v), 'en'), 'ai-suggestion'));
    assert.ok(text.includes('Suggested limit: 0.78 (now 0.70)') && text.includes('6 of 8 false alarms would not have been flagged, and no correct one would have been lost.'), text);
    const arabic = words(at(page(card(v), 'ar'), 'ai-suggestion'));
    assert.ok(arabic.includes('٠٫٧٨') && arabic.includes('٦ من أصل ٨ إنذارات خاطئة'), arabic);
  });

  it('who may not change the settings sees it without a button', () => {
    const doc = page(card(view(category('harassment', counts(12, 8), { advice: 'suggested', suggestion })), { readOnly: true }), 'en');
    assert.ok(at(doc, 'ai-suggestion') && !at(doc, 'ai-suggestion-apply'));
  });

  describe('Apply', () => {
    let dom: JSDOM;
    before(() => void (dom = openDom()));
    after(() => dom.window.close());

    it('fills in the form, once, and says that it is not saved yet', async () => {
      const applied: [string, number][] = [];
      function Form() {
        const [policies, setPolicies] = React.useState<Policies>({});
        return card(view(category('harassment', counts(12, 8), { advice: 'suggested', suggestion })), {
          policies,
          onApply: (c, threshold) => {
            applied.push([c, threshold]);
            setPolicies({ [c]: { threshold } });
          },
        });
      }
      const m = await mount(React.createElement(Form));
      assertNoElement(m.q('ai-suggestion-applied'));
      await m.click('ai-suggestion-apply');
      assert.deepEqual(applied, [['harassment', 0.78]]);
      assert.equal(m.q('ai-suggestion-applied')!.textContent, en.ai.feedback.applied);
      assertNoElement(m.q('ai-suggestion-apply'));
      await m.unmount();
    });

    it('on the real form nothing is sent until its one Save, which sends that limit', async () => {
      const { SettingsForm } = await import('../src/app/(protected)/moderation/ai/settings/SettingsForm');
      const initial = { enabled: true, dailyNeuronCap: 50000, liveChatShare: 0.5, extensionsEnabled: true, policies: {}, canEdit: true };
      const v = view(category('harassment', counts(12, 8), { advice: 'suggested', suggestion }));
      const m = await mount(React.createElement(SettingsForm, { initial: initial as never, feedback: v }));
      await m.click('ai-suggestion-apply');
      assert.ok(m.q('ai-suggestion-applied') && m.q('ai-config-unsaved'));
      assert.equal(sent.length, 0);
      await m.click('ai-config-save');
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0]!.policies, { harassment: { threshold: 0.78 } });
      assert.ok(m.q('ai-config-saved') && !m.q('ai-config-unsaved'));
      await m.unmount();
    });
  });
});

describe('what an answer does, under the two buttons', () => {
  for (const [locale, m] of LOCALES) {
    it(`links to the suggested limits; child safety has neither them nor "not asked again" (${locale})`, () => {
      const hint = (c: string | null) => page(React.createElement(AnswerHint, { category: c, t: createTranslator(locale) }), locale);
      const usual = hint('spam');
      assert.equal(words(at(usual, 'ai-answer-hint')), m.ai.answerHint.replace('{limits}', m.ai.answerHintLimits));
      assert.match(usual.querySelector('a')!.getAttribute('href')!, /^\/moderation\/ai\/settings\?focus=ai-moderation-feedback#ai-moderation-feedback$/);
      assert.equal(words(at(hint('S4'), 'ai-answer-hint')), m.ai.answerHintChild);
      assertNoElement(hint('S4').querySelector('a'));
    });
  }
});
