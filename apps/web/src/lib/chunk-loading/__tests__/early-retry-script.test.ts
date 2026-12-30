import { EARLY_SCRIPT_RETRY } from '../early-retry-script';

const SRC = '/_next/static/chunks/1453-a.js?dpl=x';
const tags = (src = SRC) => [...document.scripts].filter((s) => s.getAttribute('src') === src);

function add(src: string, webpack = false) {
  const s = document.createElement('script');
  s.setAttribute('src', src);
  if (webpack) s.setAttribute('data-webpack', '_N_E:chunk-1');
  document.head.appendChild(s);
  return s;
}
const fail = (s: Element) => s.dispatchEvent(new Event('error'));

beforeAll(() => {
  jest.useFakeTimers();
  new Function(EARLY_SCRIPT_RETRY)();
});
afterEach(() => document.head.replaceChildren());

it('takes a failed script tag away at once, asks for it again twice, then leaves it to webpack', () => {
  fail(add(SRC));
  expect(tags()).toHaveLength(0);
  jest.advanceTimersByTime(400);
  expect(tags()).toHaveLength(1);
  fail(tags()[0]);
  jest.advanceTimersByTime(1200);
  expect(tags()).toHaveLength(1);
  fail(tags()[0]);
  jest.runAllTimers();
  expect(tags()).toHaveLength(0);
});

it('does not add a second tag when webpack is already asking for the file', () => {
  const src = '/_next/static/chunks/2.js';
  fail(add(src));
  const own = add(src, true);
  jest.runAllTimers();
  expect(tags(src)).toEqual([own]);
});

it("leaves webpack's own tags and scripts from elsewhere alone", () => {
  const own = add('/_next/static/chunks/3.js', true);
  const other = add('/other.js');
  fail(own);
  fail(other);
  jest.runAllTimers();
  expect([...document.scripts]).toEqual([own, other]);
});

it('does not ask again for a file that webpack got meanwhile, its tag already gone', () => {
  const src = '/_next/static/chunks/4.js';
  fail(add(src));
  const own = add(src, true);
  own.dispatchEvent(new Event('load'));
  own.remove();
  jest.runAllTimers();
  expect(tags(src)).toHaveLength(0);
});
