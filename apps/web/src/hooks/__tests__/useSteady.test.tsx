/** A row that comes or goes by itself never moves what the person looks at (hooks/useSteady.ts). */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { STEADY_QUIET_MS, useSteady } from '../useSteady';

const ROW = 340;
/** Where the row's place is on the page, and how far the page is scrolled */
let resized: (() => void)[] = [];
let place = 200;
let scrolled = 0;
let visibility: DocumentVisibilityState = 'visible';
const rowDrawn = () => !document.querySelector<HTMLElement>('[data-testid="slot"]')?.hidden;
const box = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;

function Page({ row, free, scope }: { row: string; free?: boolean; scope?: string }) {
  const { slot, shown, space, waits, tail } = useSteady(row, { present: row !== '', free, scope });
  return (
    <main>
      <div ref={slot} data-testid="slot" hidden={shown === '' && !space} style={{ minHeight: space }}>{shown}</div>
      <p data-testid="next">videos</p>
      {waits && <div ref={tail} data-testid="tail">{row}</div>}
    </main>
  );
}

const slot = () => screen.getByTestId('slot').textContent;
const next = () => screen.getByTestId('next').getBoundingClientRect().top;
const quiet = () => act(() => { jest.advanceTimersByTime(STEADY_QUIET_MS + 1); });
const scrollTo = (top: number) => act(() => { scrolled = top; window.dispatchEvent(new Event('scroll')); });
const touch = (type: string, fingers: number) => act(() => { window.dispatchEvent(Object.assign(new Event(type), { touches: { length: fingers } })); });

beforeEach(() => {
  resized = [];
  global.ResizeObserver = class { constructor(done: () => void) { resized.push(done); } observe() { resized.at(-1)!(); } unobserve() {} disconnect() {} } as never;
  jest.useFakeTimers();
  place = 200;
  scrolled = 0;
  visibility = 'visible';
  jest.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrolled });
  window.scrollBy = jest.fn((to: ScrollToOptions) => { scrolled += to.top ?? 0; }) as never;
  jest.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return ((this as HTMLElement).hidden ? [] : [box(0, 1)]) as never;
  });
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = (this as HTMLElement).dataset.testid;
    const top = place - scrolled;
    if (id === 'slot') return box(rowDrawn() ? top : 0, rowDrawn() ? ROW : 0);
    if (id === 'next') return box(top + (rowDrawn() ? ROW : 0), 3000);
    return box(top + 5000, 100);
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it.each([['comes', '', 'live'], ['goes', 'live', '']])('a row that %s waits while its place is in view, and nothing moves', (_, before, after) => {
  const { rerender } = render(<Page row={before} />);
  const at = next();
  rerender(<Page row={after} />);
  quiet();
  // What comes waits; what goes is gone at once, all but its space
  expect(slot()).toBe('');
  expect(next()).toBe(at);
});

it.each([['comes', '', 'live'], ['goes', 'live', '']])('a row that %s is drawn once it is scrolled past, and what is in view stays where it is', (_, before, after) => {
  const { rerender } = render(<Page row={before} />);
  rerender(<Page row={after} />);
  scrollTo(900);
  const at = next();
  // Not while the page still moves, nor under a finger
  const drawn = rowDrawn();
  touch('touchstart', 1);
  quiet();
  expect(rowDrawn()).toBe(drawn);
  touch('touchend', 0);
  quiet();
  expect(rowDrawn()).toBe(!drawn);
  expect(slot()).toBe(after);
  expect(next()).toBe(at);
  expect(document.documentElement.style.getPropertyValue('overflow-anchor')).toBe('none');
  act(() => { jest.advanceTimersByTime(100); });
  expect(document.documentElement.style.getPropertyValue('overflow-anchor')).toBe('');
});

it('is drawn at once below the view, and without scrolling', () => {
  place = 5000;
  const { rerender } = render(<Page row="" />);
  rerender(<Page row="live" />);
  expect(slot()).toBe('live');
  expect(window.scrollBy).not.toHaveBeenCalled();
});

it('is drawn when nobody looks', () => {
  const { rerender } = render(<Page row="" />);
  rerender(<Page row="live" />);
  expect(slot()).toBe('');
  visibility = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(slot()).toBe('live');
});

it('a row that stays shows its news at once; another viewer’s row, and one with nothing under it yet, too', () => {
  const { rerender } = render(<Page row="one" scope="a" />);
  rerender(<Page row="two" scope="a" />);
  expect(slot()).toBe('two');
  rerender(<Page row="" scope="b" />);
  expect(slot()).toBe('');
  rerender(<Page row="" scope="b" free />);
  // Together with the rest of the page
  rerender(<Page row="live" scope="b" />);
  expect(slot()).toBe('live');
});

it('stands at the end of the page meanwhile, and stays there while that is in view', () => {
  const { rerender } = render(<Page row="" />);
  rerender(<Page row="live" />);
  expect(screen.getByTestId('tail')).toBeTruthy();
  scrollTo(4900);
  quiet();
  expect(slot()).toBe('');
  scrollTo(1500);
  quiet();
  expect(slot()).toBe('live');
  expect(screen.queryByTestId('tail')).toBeNull();
});
