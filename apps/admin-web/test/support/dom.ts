/**
 * Components in a real (jsdom) page, for what a static render cannot show: a form that opens in a dialog from its
 * button (owner 2026-12-20: a page ends at its Save, so one item's form is a dialog).
 */
import { JSDOM } from 'jsdom';
import * as React from 'react';

const GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLFormElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLDetailsElement', 'MutationObserver', 'getComputedStyle', 'FormData'];

/** jsdom has <dialog> without its methods */
export function dialogMethods(dom: JSDOM) {
  const dialog = dom.window.HTMLDialogElement.prototype as unknown as { showModal(): void; close(): void; open: boolean; dispatchEvent(e: Event): void };
  dialog.showModal = function () { this.open = true; };
  dialog.close = function () {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new dom.window.Event('close') as unknown as Event);
  };
}

export function openDom(): JSDOM {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
  const g = globalThis as Record<string, unknown>;
  for (const k of GLOBALS) Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.React = React;
  dialogMethods(dom);
  dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
  return dom;
}

export async function mount(element: React.ReactElement, locale: 'en' | 'ar' = 'en') {
  const { createRoot } = await import('react-dom/client');
  const { I18nProvider } = await import('../../src/i18n/I18nProvider');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const render = (child: React.ReactElement) => React.act(async () => root.render(React.createElement(Provider, { locale, theme: 'light' }, child)));
  await render(element);
  const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
  return {
    container,
    render,
    q,
    click: (id: string) => React.act(async () => q(id)!.click()),
    type: (id: string, text: string) =>
      React.act(async () => {
        const input = q<HTMLInputElement>(id)!;
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, text);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      }),
    submit: (form: Element | null) => React.act(async () => (form as HTMLFormElement).requestSubmit()),
    unmount: () =>
      React.act(async () => {
        root.unmount();
        container.remove();
      }),
  };
}

/** The page's HTML with these dialogs open, each by its button's test id */
export async function htmlWithOpen(element: React.ReactElement, buttons: string[], locale: 'en' | 'ar' = 'en'): Promise<string> {
  const dom = openDom();
  const m = await mount(element, locale);
  for (const id of buttons) await m.click(id);
  const html = document.body.innerHTML;
  await m.unmount();
  dom.window.close();
  return html;
}
