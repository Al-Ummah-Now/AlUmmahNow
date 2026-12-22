/** Secrets never reach the page's markup, and error references stay on one line (#2616) */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import { SecretInput, SecretTextarea } from '../src/components/forms/SecretField';
import { RefText } from '../src/components/RefText';

(globalThis as { React?: unknown }).React = React;

describe('SecretInput and SecretTextarea', () => {
  before(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event'])
      Object.defineProperty(globalThis, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  });

  const type = (el: HTMLInputElement, text: string) =>
    React.act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

  for (const [name, Field] of [['input', SecretInput], ['textarea', SecretTextarea]] as const) {
    it(`${name}: the parent gets what is typed, the markup never does, and the parent can fill or empty it`, async () => {
      const { createRoot } = await import('react-dom/client');
      const holder = document.body.appendChild(document.createElement('div'));
      let set!: (v: string) => void;
      let seen = '';
      function Host() {
        const [value, setValue] = React.useState('');
        set = setValue;
        seen = value;
        return React.createElement(Field as typeof SecretInput, { value, onChange: (e) => setValue(e.target.value) });
      }
      const root = createRoot(holder);
      await React.act(async () => root.render(React.createElement(Host)));
      const el = holder.querySelector(name) as HTMLInputElement;
      await type(el, 'made-up-secret');
      assert.equal(seen, 'made-up-secret');
      assert.equal(el.value, 'made-up-secret');
      assert.doesNotMatch(document.documentElement.outerHTML, /made-up-secret/);
      await React.act(async () => set('from-a-file'));
      assert.equal(el.value, 'from-a-file');
      assert.doesNotMatch(document.documentElement.outerHTML, /from-a-file/);
      await React.act(async () => set(''));
      assert.equal(el.value, '');
      await React.act(async () => root.unmount());
    });
  }

  it('text typed before the page hydrated reaches the parent', async () => {
    const { hydrateRoot } = await import('react-dom/client');
    let seen = '';
    function Host() {
      const [value, setValue] = React.useState('');
      seen = value;
      return React.createElement(SecretInput, { value, onChange: (e) => setValue(e.target.value) });
    }
    const holder = document.body.appendChild(document.createElement('div'));
    const { renderToString } = await import('react-dom/server');
    holder.innerHTML = renderToString(React.createElement(Host));
    holder.querySelector('input')!.value = 'typed-early';
    let root!: { unmount(): void };
    await React.act(async () => {
      root = hydrateRoot(holder, React.createElement(Host));
    });
    assert.equal(seen, 'typed-early');
    assert.equal(holder.querySelector('input')!.value, 'typed-early');
    await React.act(async () => root.unmount());
  });

  it('no admin page has a password field of its own', () => {
    const src = join(import.meta.dirname, '../src');
    const own = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.tsx') && !f.endsWith('SecretField.tsx') && /type=["']password["']/.test(readFileSync(join(src, f), 'utf8')),
    );
    assert.deepEqual(own, []);
  });
});

describe('RefText', () => {
  const html = (children: React.ReactNode) => renderToStaticMarkup(React.createElement(RefText, null, children));
  it('keeps a reference on one line, and leaves other text and elements as they are', () => {
    assert.equal(html('Reference: ERR-WF39-NBGS.'), 'Reference: <bdi dir="ltr" class="whitespace-nowrap">ERR-WF39-NBGS</bdi>.');
    assert.equal(html('Nothing here'), 'Nothing here');
    assert.equal(html(React.createElement('b', null, 'x')), '<b>x</b>');
  });
});
