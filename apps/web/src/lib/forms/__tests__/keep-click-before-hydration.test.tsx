/** A button clicked before React hydrated it is answered once, afterwards. */
import React, { act, useEffect, useLayoutEffect, useState } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot, type Root } from 'react-dom/client';
import { CLICK_RECORDER_SCRIPT, MAX_AGE_MS, WAITING_PROP, scheduleKeepClickBeforeHydration } from '../keep-click-before-hydration';

// The <head> recorder, as the page runs it before hydration
new Function(CLICK_RECORDER_SCRIPT)();

// jsdom has no PointerEvent; a mouse event of that name reaches React just the same
globalThis.PointerEvent ??= MouseEvent as unknown as typeof PointerEvent;

const clicks: string[] = [];
let top = 0;
/** Forgets the page before: the recorder's state lives as long as the document */
const newPage = () => { delete (window as unknown as Record<string, unknown>)[WAITING_PROP]; };
let keep = true;
/** Runs when React has the buttons and the page's first effects have not run yet */
let inTheGap: (() => void) | undefined;

/** As Radix does it: the press opens and closes the menu, a click does nothing */
function PressMenu() {
  const [open, setOpen] = useState(false);
  return <button type="button" data-id="press-menu" aria-haspopup="menu" aria-expanded={open} onPointerDown={(e) => { if (e.button === 0) setOpen((v) => !v); }} />;
}

function Shell() {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { inTheGap?.(); }, []);
  useEffect(() => (keep ? scheduleKeepClickBeforeHydration() : undefined), []);
  // As both shells do: a new page closes the menu, and the first render counts as one
  useEffect(() => setOpen(false), []);
  return (
    <div>
      <header data-keep-clicks="">
        <button type="button" data-id="menu" data-open={open} onClick={() => { clicks.push('menu'); setOpen((v) => !v); }}><svg /></button>
        <button type="button" data-id="bell" onClick={() => clicks.push('bell')} />
        <button type="button" data-id="native" popoverTarget="p" onClick={() => clicks.push('native')} />
      </header>
      <form onSubmit={(e) => e.preventDefault()}><button type="submit" data-id="submit" onClick={() => clicks.push('submit')} /></form>
      <div data-file-picker="f"><button type="button" data-id="picker" onClick={() => clicks.push('picker')} /></div>
      <button data-id="opens" aria-haspopup="menu" onClick={() => clicks.push('opens')} />
      <PressMenu />
      <div data-keep-clicks=""><button type="button" data-id="chip" onClick={() => clicks.push('chip')} /></div>
      <button type="button" data-id="approve" onClick={() => clicks.push('approve')} />
      <button type="button" data-id="switch" role="switch" aria-checked="false" onClick={() => clicks.push('switch')} />
      <button type="button" data-id="off" disabled onClick={() => clicks.push('off')} />
    </div>
  );
}

let root: Root;
const el = (id: string) => document.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
const press = (target: Element) => target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

async function serverPage(before: () => void, slowBy = 0) {
  const container = document.createElement('div');
  container.innerHTML = renderToString(<Shell />);
  document.body.replaceChildren(container);
  before();
  jest.advanceTimersByTime(slowBy);
  await act(async () => {
    root = hydrateRoot(container, <Shell />);
  });
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
}

beforeEach(() => {
  inTheGap = undefined;
  jest.useFakeTimers();
  clicks.length = 0;
  keep = true;
  top = 0;
  newPage();
  // jsdom has no layout: every button is 40 by 40 at `top`
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top, 40, 40));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

it('React alone: the click is lost', async () => {
  keep = false;
  await serverPage(() => press(el('menu')));
  expect(clicks).toEqual([]);
  expect(el('menu').dataset.open).toBe('false');
});

it('a click after React has the button and before the first effects opens the menu, once', async () => {
  inTheGap = () => press(el('menu'));
  await serverPage(() => undefined);
  expect(clicks).toEqual(['menu']);
  expect(el('menu').dataset.open).toBe('true');
});

const fullPress = (target: Element) => {
  target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
  press(target);
};

it('a menu that opens on the press itself opens', async () => {
  await serverPage(() => fullPress(el('press-menu')));
  expect(el('press-menu')).toHaveAttribute('aria-expanded', 'true');
});

it('and stays open when React answered the press already', async () => {
  inTheGap = () => fullPress(el('press-menu'));
  await serverPage(() => undefined);
  expect(el('press-menu')).toHaveAttribute('aria-expanded', 'true');
});

it('in that gap a button that decides something is answered by React, once', async () => {
  inTheGap = () => press(el('approve'));
  await serverPage(() => undefined);
  expect(clicks).toEqual(['approve']);
});

it('opens the menu once, also after two impatient clicks and from the icon inside', async () => {
  await serverPage(() => {
    press(el('menu'));
    press(el('menu').querySelector('svg')!);
  });
  expect(clicks).toEqual(['menu']);
  expect(el('menu').dataset.open).toBe('true');
});

it('only the last thing the person did counts', async () => {
  await serverPage(() => {
    press(el('menu'));
    press(el('bell'));
  });
  expect(clicks).toEqual(['bell']);
});

it('answers a button that opens something, and one in a data-keep-clicks area', async () => {
  for (const id of ['opens', 'chip']) {
    clicks.length = 0;
    newPage();
    await serverPage(() => press(el(id)));
    expect(clicks).toEqual([id]);
    await act(async () => root.unmount());
  }
  await serverPage(() => undefined);
});

it('never makes the click of a button that decides something', async () => {
  for (const id of ['approve', 'switch']) {
    newPage();
    await serverPage(() => press(el(id)));
    expect(clicks).toEqual([]);
    await act(async () => root.unmount());
  }
  await serverPage(() => undefined);
});

it('drops a click the person made too long ago', async () => {
  await serverPage(() => press(el('menu')), MAX_AGE_MS + 1);
  expect(clicks).toEqual([]);
  await act(async () => root.unmount());
  newPage();
  await serverPage(() => press(el('menu')), MAX_AGE_MS - 1000);
  expect(clicks).toEqual(['menu']);
});

it('drops the click when its button has left the screen', async () => {
  await serverPage(() => {
    press(el('menu'));
    top = -400; // scrolled past
  });
  expect(clicks).toEqual([]);
});

it('leaves a button added without React (the player\'s controls) to its own listener', async () => {
  await serverPage(() => undefined);
  const own = document.createElement('button');
  own.type = 'button';
  const answered = jest.fn();
  own.addEventListener('click', answered);
  document.body.append(own);
  press(own);
  expect(answered).toHaveBeenCalledTimes(1);
});

it('a click elsewhere takes it back; popover, submit, photo and disabled buttons are left alone', async () => {
  await serverPage(() => {
    press(el('menu'));
    press(document.body);
  });
  expect(clicks).toEqual([]);
  await act(async () => root.unmount());
  for (const id of ['native', 'submit', 'picker', 'off']) {
    newPage();
    await serverPage(() => press(el(id)));
    expect(clicks).toEqual([]);
    await act(async () => root.unmount());
  }
  await serverPage(() => undefined);
});

it('after hydration a click is answered once, by React', async () => {
  await serverPage(() => undefined);
  await act(async () => {
    press(el('menu'));
    jest.advanceTimersByTime(1000);
  });
  expect(clicks).toEqual(['menu']);
});
