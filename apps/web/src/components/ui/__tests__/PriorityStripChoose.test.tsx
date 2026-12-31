/**
 * The item chosen from "More" takes a slot in the row (#1669), also when the choice arrives in a
 * transition (a navigation) and a resize observer set up for an earlier render fires afterwards:
 * the row comes from the current item on every render, never from a remembered older choice.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { startTransition, useState } from 'react';
import { PriorityStrip } from '../PriorityStrip';

const IDS = ['a', 'b', 'c', 'd', 'e'];

function Strip() {
  const [current, setCurrent] = useState('a');
  const items = IDS.map((id) => ({ id, label: `Item ${id}`, current: id === current }));
  return (
    <>
      <button type="button" data-testid="navigate-e" onClick={() => startTransition(() => setCurrent('e'))}>
        e
      </button>
      <PriorityStrip
        items={items}
        testId="s"
        moreLabel="More"
        menuLabel="More items"
        onSelect={(item) => setCurrent(item.id)}
        renderItem={(item) => (
          <button type="button" key={item.id} data-testid={`row-${item.id}`} aria-pressed={item.current}>
            {item.label}
          </button>
        )}
      />
    </>
  );
}

const rowIds = () => screen.queryAllByTestId(/^row-/).map((el) => el.dataset.testid);
const observerCallbacks: Array<() => void> = [];

beforeAll(() => {
  // Every item and More are 100px wide and the strip 330px: two items beside More
  jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
  );
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 330 });
  (global as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(callback: () => void) {
      observerCallbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  };
});

it('puts the item chosen in a transition in the row, and an older observer firing later keeps it there', async () => {
  render(<Strip />);
  await act(async () => {});
  expect(rowIds()).toEqual(['row-a', 'row-b']);
  const observerBefore = observerCallbacks[observerCallbacks.length - 1];

  fireEvent.click(screen.getByTestId('navigate-e'));
  await act(async () => {});
  expect(rowIds()).toEqual(['row-a', 'row-e']);

  act(() => observerBefore());
  expect(rowIds()).toEqual(['row-a', 'row-e']);
});

it('themes More as a Button only when the row is made of Buttons', async () => {
  const items = IDS.map((id) => ({ id, label: `Item ${id}`, current: id === 'a' }));
  const strip = (moreIsButton?: boolean) => (
    <PriorityStrip items={items} testId="s" moreLabel="More" menuLabel="More items" moreIsButton={moreIsButton} renderItem={(item) => <button type="button" key={item.id}>{item.label}</button>} />
  );
  const { rerender } = render(strip());
  await act(async () => {});
  expect(screen.getByTestId('s-more')).not.toHaveAttribute('data-slot');
  rerender(strip(true));
  expect(screen.getByTestId('s-more')).toHaveAttribute('data-slot', 'button');
});

describe('fonts that come after the page is ready', () => {
  const fonts = new EventTarget();
  let width = 100;
  beforeAll(() => {
    Object.defineProperty(document, 'fonts', { configurable: true, value: Object.assign(fonts, { ready: Promise.resolve() }) });
    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width, height: 20, top: 0, left: 0, right: width, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect);
  });
  afterAll(() => { delete (document as unknown as { fonts?: unknown }).fonts; });
  beforeEach(() => { width = 100; });

  it('are measured too: another theme has wider letters', async () => {
    render(<Strip />);
    await act(async () => {});
    expect(rowIds()).toEqual(['row-a', 'row-b']);
    width = 160;
    await act(async () => { fonts.dispatchEvent(new Event('loadingdone')); });
    expect(rowIds()).toEqual(['row-a']);
  });

  it('wait for an open menu to close', async () => {
    render(<Strip />);
    await act(async () => {});
    fireEvent.keyDown(screen.getByTestId('s-more'), { key: 'Enter' });
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    width = 160;
    await act(async () => { fonts.dispatchEvent(new Event('loadingdone')); });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(rowIds()).toEqual(['row-a', 'row-b']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await act(async () => {});
    expect(rowIds()).toEqual(['row-a']);
  });
});
