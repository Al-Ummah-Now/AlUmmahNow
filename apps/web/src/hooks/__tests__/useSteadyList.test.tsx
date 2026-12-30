import { act, fireEvent, render, screen } from '@testing-library/react';
import { useSteadyList } from '../useSteadyList';
import { STEADY_QUIET_MS } from '../useSteady';

/** One column of cells of 300 px, then `under` px of something else, then what is late. Scrolled by `scrolled` */
const CELL = 300;
let scrolled = 0;
let under = 0;

function List({ ids, scope }: { ids?: string[]; scope?: string }) {
  const { grid, after, tail, places, late } = useSteadyList(ids?.map((id) => ({ id })), { scope });
  return (
    <>
      <div ref={grid} data-testid="grid">{places.map((p) => <i key={p.id} data-cell>{p.item ? p.id : `(${p.id} ${p.space})`}</i>)}</div>
      <div ref={after} data-testid="after" />
      <div ref={tail} data-testid="late">{late.map((item) => item.id).join(' ')}</div>
    </>
  );
}
const grid = () => [...screen.getByTestId('grid').children].map((c) => c.textContent).join(' ');
const late = () => screen.getByTestId('late').textContent;
const quiet = () => act(() => { fireEvent.scroll(window); jest.advanceTimersByTime(STEADY_QUIET_MS); });

beforeEach(() => {
  jest.useFakeTimers();
  scrolled = 0;
  under = 0;
  window.innerHeight = 700;
  window.scrollBy = jest.fn() as never;
  jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
    const cells = document.querySelectorAll('[data-cell]').length;
    const place = this.dataset.cell !== undefined ? [[...this.parentElement!.children].indexOf(this) * CELL, CELL]
      : this.dataset.testid === 'after' ? [cells * CELL, under] : [cells * CELL + under, this.textContent ? CELL : 0];
    const top = place[0]! - scrolled;
    return { top, bottom: top + place[1]!, height: place[1], left: 0 } as DOMRect;
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('puts a new one after those on the page, and leaves the place of one that is gone', () => {
  const { rerender } = render(<List ids={['a', 'b']} />);
  rerender(<List ids={['c', 'a', 'b']} />);
  expect(grid()).toBe('a b c');
  rerender(<List ids={['c', 'b']} />);
  expect(grid()).toBe(`(a ${CELL}) b c`);
  // It is back: in its own place
  rerender(<List ids={['a', 'c', 'b']} />);
  expect(grid()).toBe('a b c');
});

it('a new one waits while what stands under the list is in view', () => {
  under = 400;
  const { rerender } = render(<List ids={['a']} />);
  rerender(<List ids={['b', 'a']} />);
  expect([grid(), late()]).toEqual(['a', 'b']);
  quiet();
  expect([grid(), late()]).toEqual(['a', 'b']);
  // Room under the list: out of view
  window.innerHeight = 100;
  quiet();
  expect([grid(), late()]).toEqual(['a b', '']);
});

it('closes a place once it is above the view, and scrolls by as much', () => {
  const { rerender } = render(<List ids={['a', 'b', 'c', 'd']} />);
  rerender(<List ids={['b', 'c', 'd']} />);
  quiet();
  expect(grid()).toBe(`(a ${CELL}) b c d`);
  scrolled = 350;
  Object.defineProperty(window, 'scrollY', { value: 350, configurable: true });
  quiet();
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  expect(grid()).toBe('b c d');
  expect(window.scrollBy).toHaveBeenCalledWith({ top: -CELL, behavior: 'instant' });
});

it('the first of an empty list takes its place at once; another scope draws the list again', () => {
  under = 400;
  const { rerender } = render(<List />);
  rerender(<List ids={[]} />);
  rerender(<List ids={['a', 'b']} />);
  expect([grid(), late()]).toEqual(['a', 'b']);
  rerender(<List ids={['b', 'a']} scope="other" />);
  expect([grid(), late()]).toEqual(['b a', '']);
});
