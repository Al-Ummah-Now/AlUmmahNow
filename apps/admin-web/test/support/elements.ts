/**
 * Compares page elements without handing them to node:assert. When `assert.equal(document.activeElement, button)`
 * fails, node:assert prints and compares both elements, and each one leads to its whole page and to React's tree
 * behind it: the failing test then takes all the memory of the machine instead of saying what is wrong. These compare
 * by identity and name an element only by its tag, id and test id. test/element-asserts.test.ts refuses the other way.
 */
import assert from 'node:assert/strict';

type Maybe = Element | null | undefined;

/** `<button#save data-testid="page-save">`, or `null` and `undefined` as they are */
export function describeElement(el: Maybe): string {
  if (!el) return String(el);
  const id = el.getAttribute('id');
  const testId = el.getAttribute('data-testid');
  return `<${el.tagName.toLowerCase()}${id ? `#${id}` : ''}${testId ? ` data-testid="${testId}"` : ''}>`;
}

const fail = (what: string, message?: string): never => assert.fail(message ? `${message}: ${what}` : what);

/** The very same element, and one that is there: two missing elements are not the same one */
export function assertSameElement(actual: Maybe, expected: Maybe, message?: string): void {
  if (!expected) fail('the expected element is not on the page', message);
  if (actual !== expected) fail(`got ${describeElement(actual)}, expected ${describeElement(expected)}`, message);
}

/** Nothing was found (`null`, as querySelector answers) */
export function assertNoElement(el: Maybe, message?: string): void {
  if (el !== null) fail(`expected no element, got ${describeElement(el)}`, message);
}
