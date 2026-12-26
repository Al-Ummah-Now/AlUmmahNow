/**
 * No test gives a page element to node:assert: if that comparison ever fails, the test run takes all the memory there
 * is instead of failing. assertSameElement and assertNoElement (support/elements.ts) are the way to compare them.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { elementAsserts } from './support/element-asserts';
import { assertNoElement, assertSameElement, describeElement } from './support/elements';

const count = (source: string) => elementAsserts('made-up.ts', source).length;

describe('comparing page elements in tests', () => {
  it('no test gives an element to node:assert', () => {
    const files = readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    assert.ok(files.length > 100, 'the tests were found');
    const found = files.flatMap((f) => elementAsserts(f, readFileSync(join(__dirname, f), 'utf8')));
    assert.deepEqual(found, [], 'use assertSameElement or assertNoElement from test/support/elements.ts');
  });

  it('finds an element however it is reached', () => {
    for (const source of [
      'assert.equal(document.activeElement, button);',
      'assert.notEqual(x, document.body);',
      "assert.equal(m.q('save'), null);",
      "assert.strictEqual(page.querySelector<HTMLElement>('a')!, null, 'why');",
      "assert.equal((m.q('save') as HTMLButtonElement), other);",
      'assert.equal(found as HTMLElement | null, null);',
      "assert.equal(row.querySelector('a') ?? null, null);",
      "assert.deepEqual([document.activeElement], [1]);",
      "assert.deepEqual([...page.querySelectorAll('a')], []);",
      "assert.equal(page.querySelectorAll('a')[0], undefined);",
      "assert.equal([...page.querySelectorAll('a')].find((a) => a.id === 'x'), undefined);",
      "const save = m.q('save'); assert.equal(save, null);",
      "const save = m.q('save') as HTMLButtonElement; assert.equal(save.form, form);",
      "const tick = () => document.getElementById('tick'); assert.equal(tick(), null);",
      "function tick() { return document.getElementById('tick'); } assert.equal(tick(), null);",
      "const open = () => { const tick = () => m.q('tick'); return { tick }; }; assert.equal(open().tick(), null);",
      "for (const a of page.querySelectorAll('a')) assert.equal(a, b);",
      'const check = (el: Element | null) => assert.equal(el, null);',
    ]) assert.equal(count(source), 1, source);
  });

  it('leaves text, numbers, answers and yes or no alone', () => {
    for (const source of [
      "assert.equal(m.q('save')!.textContent, 'Save');",
      "assert.equal(m.q('save')?.getAttribute('href') ?? null, null);",
      "assert.equal(document.activeElement === m.q('save'), true);",
      "assert.equal(page.querySelectorAll('a').length, 2);",
      "assert.deepEqual([...page.querySelectorAll('a')].map((a) => a.textContent), ['x']);",
      'assert.deepEqual(request.body, { a: 1 });',
      "const save = m.q('save'); { const save = 'text'; assert.equal(save, 'text'); }",
      "const q = (key: string) => params.get(key); assert.equal(q('a'), null);",
      "assert.ok(m.q('save'));",
      "assertNoElement(m.q('save'));",
    ]) assert.equal(count(source), 0, source);
  });

  it('a comparison that fails names the elements in one line', () => {
    const { document } = new JSDOM('<button id="save" data-testid="page-save">Save</button><a>Back</a>').window;
    const save = document.querySelector('button');
    const link = document.querySelector('a');
    assert.equal(describeElement(save), '<button#save data-testid="page-save">');
    assertSameElement(save, document.getElementById('save'));
    assertNoElement(document.querySelector('p'));
    assert.throws(() => assertSameElement(link, save, 'focus'), { message: 'focus: got <a>, expected <button#save data-testid="page-save">' });
    assert.throws(() => assertSameElement(null, null), { message: 'the expected element is not on the page' });
    assert.throws(() => assertNoElement(link), { message: 'expected no element, got <a>' });
    assert.throws(() => assertNoElement(undefined), { message: 'expected no element, got undefined' });
  });
});
