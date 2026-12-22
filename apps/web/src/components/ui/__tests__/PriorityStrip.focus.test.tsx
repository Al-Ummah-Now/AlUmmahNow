/**
 * @jest-environment jsdom
 */
import React, { useState } from 'react';
import { flushSync } from 'react-dom';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PriorityStrip } from '../PriorityStrip';

const NAMES = ['a', 'b', 'c'];

/** `slow`: the choice becomes current later (a navigation); `flush`: at once, before the menu is gone */
function Strip({ delay }: { delay: number | 'flush' }) {
  const [current, setCurrent] = useState('a');
  return (
    <PriorityStrip
      items={NAMES.map((id) => ({ id, label: id, current: id === current }))}
      testId="strip"
      moreLabel="More"
      menuLabel="More tabs"
      onSelect={(item) => (delay === 'flush' ? flushSync(() => setCurrent(item.id)) : setTimeout(() => setCurrent(item.id), delay))}
      renderItem={(item) => <button type="button" key={item.id} data-testid={`row-${item.id}`}>{item.label}</button>}
    />
  );
}

beforeAll(() => {
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: new Promise(() => undefined) } });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 100 });
  HTMLElement.prototype.getBoundingClientRect = () => ({ width: 40, height: 20, left: 0, right: 40, top: 0, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  HTMLElement.prototype.scrollIntoView = () => undefined;
  HTMLElement.prototype.hasPointerCapture = () => false;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
});

it.each(['flush', 0, 100] as const)('the chosen item keeps the focus when it becomes current after %s', async (delay) => {
  const user = userEvent.setup();
  render(<Strip delay={delay} />);
  await user.click(screen.getByTestId('strip-more'));
  await user.click(await screen.findByTestId('strip-menu-c'));
  await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
  expect(screen.getByTestId('row-c')).toHaveFocus();
});
