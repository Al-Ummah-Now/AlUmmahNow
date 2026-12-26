/** The backfill card of Category suggestions: a run that was left shows its totals and goes on where it was, in both languages. */
import { stubModule } from './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import type { CategoryBackfillPage, CategoryBackfillRun } from '../src/lib/api/types';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';
import { formatNumber } from '../src/i18n/translate';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

let asked: unknown[] = [];
const page = (over: Partial<CategoryBackfillPage> = {}): CategoryBackfillPage => ({ dryRun: false, scanned: 100, candidates: 40, queued: 30, alreadyHandled: 10, withCategory: 60, nextCursor: 'c2', done: false, ...over });
stubModule('../../src/lib/api/admin', {
  runCategoryBackfill: async (body: unknown) => {
    asked.push(body);
    return { ok: true, data: page({ dryRun: (body as { dryRun: boolean }).dryRun, scanned: 20, queued: 5, nextCursor: null, done: true }) };
  },
  updateCategorizeConfig: async () => ({ ok: true }),
});
const run = (over: Partial<CategoryBackfillPage> = {}): CategoryBackfillRun => ({ page: page(over), totals: { scanned: 200, queued: 70 }, at: '2026-12-26T10:00:00.000Z' });

describe('the backfill card', () => {
  for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
    const open = async (last: CategoryBackfillRun | null) => {
      const { CategoryBackfill } = await import('../src/app/(protected)/category-suggestions/CategorizeControls');
      return mount(React.createElement(CategoryBackfill as unknown as React.FC<object>, { last } as object), locale);
    };
    const totals = (scanned: number, queued: number) => m.categorySuggestions.backfillTotals.replace('{scanned}', formatNumber(scanned, locale)).replace('{queued}', formatNumber(queued, locale));
    const dry = (card: Awaited<ReturnType<typeof open>>) => card.q<HTMLInputElement>('category-backfill-dry')!.checked;

    it(`a run that was left goes on where it was (${locale})`, async () => {
      const dom = openDom();
      asked = [];
      const card = await open(run());
      const text = () => card.q('category-backfill-result')!.textContent!;
      assert.ok(text().includes(totals(200, 70)), text());
      assert.ok(card.q('category-backfill-last')!.textContent!.startsWith(m.categorySuggestions.lastRun.replace('{date}', '')));
      assert.equal(dry(card), true, 'always opens ticked');
      assert.equal(card.q('category-backfill-next')!.textContent, m.categorySuggestions.continueBackfill);
      await card.click('category-backfill-next');
      assert.deepEqual(asked, [{ dryRun: false, cursor: 'c2' }]);
      assert.ok(text().includes(totals(220, 75)), text());
      assertNoElement(card.q('category-backfill-last'));
      assertNoElement(card.q('category-backfill-next'));
      await card.unmount();
      dom.window.close();
    });

    it(`"Next page" keeps the run's own mode and says it; a new run follows only the checkbox (${locale})`, async () => {
      const dom = openDom();
      asked = [];
      let card = await open(run({ dryRun: true }));
      assert.equal(card.q('category-backfill-next')!.textContent, m.categorySuggestions.continueDryRun);
      await card.click('category-backfill-dry');
      assert.equal(card.q('category-backfill-next')!.textContent, m.categorySuggestions.continueDryRun, 'the checkbox changes nothing here');
      await card.click('category-backfill-next');
      assert.equal(dry(card), false);
      await card.unmount();
      card = await open(run());
      await card.click('category-backfill-run');
      await card.click('category-backfill-dry');
      await card.click('category-backfill-run');
      assert.deepEqual(asked, [{ dryRun: true, cursor: 'c2' }, { dryRun: true }, { dryRun: false }]);
      await card.unmount();
      dom.window.close();
    });

    it(`a finished run is shown, and a new one starts as a dry run; without one the card is empty (${locale})`, async () => {
      const dom = openDom();
      let card = await open(run({ nextCursor: null, done: true }));
      assert.ok(card.q('category-backfill-result')!.textContent!.includes(m.categorySuggestions.backfillDone));
      assertNoElement(card.q('category-backfill-next'));
      assert.equal(dry(card), true);
      await card.unmount();
      card = await open(run({ dryRun: true }));
      assert.ok(card.q('category-backfill-last')!.textContent!.startsWith(m.categorySuggestions.lastDryRun.replace('{date}', '')));
      await card.unmount();
      card = await open(null);
      assertNoElement(card.q('category-backfill-result'));
      assert.equal(dry(card), true);
      await card.unmount();
      dom.window.close();
    });
  }
});
