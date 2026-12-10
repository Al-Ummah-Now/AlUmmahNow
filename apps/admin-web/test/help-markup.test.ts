/**
 * The card "!" and tooltips keep lists valid (axe `definition-list` and `list`, Local admin suite on
 * #2456/#2458): a <dl> group holds only <dt> and <dd>, a <ul> only <li>. A stat tile that is a <dl>
 * group (HelpCard dl) puts its "!" in a trailing <dd>; a <dt>/<dd> tooltip puts its bubble in a <dd>
 * of its own; an <li> tooltip holds its bubble inside the item.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { HelpCard } from '../src/components/help/HelpCard';
import { Tip } from '../src/components/help/Tip';
import { renderStatic } from './support/render';

(globalThis as unknown as { React: unknown }).React = React;

const h = React.createElement;
const fragment = (html: string) => JSDOM.fragment(html);
const tags = (el: Element) => [...el.children].map((c) => c.tagName.toLowerCase());

describe('help markup inside lists', () => {
  for (const locale of ['en', 'ar'] as const) {
    it(`a <dl> stat tile with its "!" holds only <dt> and <dd> (${locale})`, () => {
      const html = renderStatic(
        h('dl', null,
          h(HelpCard, { as: 'div', dl: true, help: 'costs.spent', className: 'cost-tile p-4' }, h('dt', null, 'Spent'), h('dd', null, '$12.40'), h('dd', null, 'Month to date')),
          h('div', null, h(Tip, { as: 'dt', help: 'costs.parts', detail: 'Workers: $3.00' }, 'Workers'), h('dd', null, '$3.00'))),
        locale,
      );
      const dl = fragment(html).querySelector('dl')!;
      for (const group of [...dl.children]) {
        assert.equal(group.tagName, 'DIV');
        const kids = tags(group);
        assert.ok(kids.every((t) => t === 'dt' || t === 'dd'), `only dt/dd in a group: ${kids.join(',')}`);
        assert.equal(kids[0], 'dt', 'the term comes first');
      }
      const tile = dl.children[0];
      assert.ok(tile.classList.contains('aun-help-card') && tile.classList.contains('aun-help-card-dl'));
      assert.ok(tile.lastElementChild!.querySelector('[data-testid="card-help-button"]'), 'the "!" is in the trailing <dd>');
      assert.equal(tile.querySelector('dt')!.textContent, 'Spent', 'the term keeps its own text');
      assert.equal(dl.children[1].querySelector('dt')!.textContent, 'Workers', 'a <dt> tooltip keeps the term\'s text');
    });
  }

  it('a legend <li> tooltip keeps its bubble inside the item: the <ul> holds only <li>', () => {
    const html = renderStatic(h('ul', null, h(Tip, { as: 'li', help: 'costs.trend', detail: 'Workers: $3.00' }, 'Workers'), h(Tip, { as: 'li', help: 'costs.trend', detail: 'R2: $1.00' }, 'R2')));
    const ul = fragment(html).querySelector('ul')!;
    assert.deepEqual(tags(ul), ['li', 'li']);
    assert.ok(ul.children[0].querySelector('[popover]'), 'the bubble is inside the item');
  });

  it('a card that is not a list group keeps the "!" as its first child', () => {
    const html = renderStatic(h(HelpCard, { help: 'costs.budget', as: 'section' }, h('h2', null, 'Budget')));
    const card = fragment(html).querySelector('section')!;
    assert.equal(card.firstElementChild!.getAttribute('data-testid'), 'card-help');
  });
});
