/** Show it again on the report page: a comment that moderation hid, what each answer says, both languages. */
import './support/next-navigation-stub';
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { RestoreComment } from '../src/app/(protected)/moderation/reports/[id]/RestoreComment';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

type Props = Parameters<typeof RestoreComment>[0];
const element = (props: Partial<Props>, locale: 'en' | 'ar' = 'en') =>
  React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'light' }, React.createElement(RestoreComment, { commentId: 'pc_1', hidden: true, restore: async () => ({ ok: true, data: { changed: true, waiting: false } }), ...props } as Props));

describe('showing a hidden comment again', () => {
  for (const [locale, m] of [['en', en], ['ar', ar]] as const) {
    it(`is offered only while moderation hides it (${locale})`, () => {
      const html = renderToStaticMarkup(element({}, locale) as never);
      for (const text of [m.reportRestore.title, m.reportRestore.body, m.reportRestore.show]) assert.ok(html.includes(text), text);
      assert.ok(!renderToStaticMarkup(element({ hidden: false }, locale) as never).includes('report-restore'));
    });
  }

  describe('the button', () => {
    let dom: JSDOM;
    before(() => {
      dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
      const g = globalThis as Record<string, unknown>;
      for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'getComputedStyle']) Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
      g.IS_REACT_ACT_ENVIRONMENT = true;
    });
    after(() => dom.window.close());
    beforeEach(() => void routerCalls.splice(0));

    /** Presses it, then reads the page again as `router.refresh` does: `hiddenAfter` is what the server says then. */
    async function press(answer: unknown, hiddenAfter: boolean) {
      const { createRoot } = await import('react-dom/client');
      const container = document.body.appendChild(document.createElement('div'));
      const root = createRoot(container);
      const calls: unknown[][] = [];
      const restore = (async (...a: unknown[]) => { calls.push(a); return answer; }) as never;
      await React.act(async () => root.render(element({ restore })));
      await React.act(async () => void container.querySelector('[data-testid="report-restore-button"]')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
      await React.act(async () => root.render(element({ restore, hidden: hiddenAfter })));
      const out = { text: container.textContent!, button: !!container.querySelector('[data-testid="report-restore-button"]'), calls };
      await React.act(async () => root.unmount());
      return out;
    }

    it('shows it, and says what happened after the page is read again', async () => {
      for (const [data, said] of [
        [{ changed: true, waiting: false }, en.reportRestore.done],
        [{ changed: true, waiting: true }, en.reportRestore.waiting],
        [{ changed: false, waiting: false }, en.reportRestore.unchanged],
      ] as const) {
        const out = await press({ ok: true, data }, false);
        assert.ok(out.text.includes(said), said);
        assert.deepEqual([out.button, out.calls], [false, [['pc_1']]]);
      }
      assert.deepEqual(routerCalls, ['refresh', 'refresh', 'refresh']);
    });

    it('a refusal is said and can be tried again', async () => {
      for (const [status, code] of [[409, 'item_gone'], [503, 'not_applied'], [403, 'forbidden']] as const) {
        const out = await press({ ok: false, status, code, error: 'x' }, true);
        assert.ok(out.text.includes((en.content.errors as Record<string, string>)[code]!), code);
        assert.equal(out.button, true);
      }
    });
  });
});
