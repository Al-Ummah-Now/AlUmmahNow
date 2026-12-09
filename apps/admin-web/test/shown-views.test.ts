/** A list's views: which get a tab (lib/list/shown-views.ts) and which of them fit the row (PriorityTabs). */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { shownViews } from '../src/lib/list/shown-views';
import { fitItems, widthsForTabs } from '../src/components/PriorityTabs';
import { SavedViews, type SavedViewTab } from '../src/components/list/SavedViews';
import { I18nProvider } from '../src/i18n/I18nProvider';

(globalThis as { React?: unknown }).React = React;

const ids = (views: { id: string; count?: number | null }[], current = '') => shownViews(views, (v) => v.id === current).map((v) => v.id);

describe('shownViews', () => {
  it('leaves out a view known to be empty, never the first or the current one', () => {
    const views = [{ id: 'all', count: 0 }, { id: 'processing', count: 0 }, { id: 'failed', count: 3 }, { id: 'reported', count: 0 }];
    assert.deepEqual(ids(views), ['all', 'failed']);
    assert.deepEqual(ids(views, 'reported'), ['all', 'failed', 'reported']);
  });

  it('keeps a view whose count is loading, not readable or not counted', () => {
    assert.deepEqual(ids([{ id: 'all' }, { id: 'a', count: undefined }, { id: 'b', count: null }, { id: 'c' }]), ['all', 'a', 'b', 'c']);
  });
});

describe('fitItems', () => {
  it('keeps the current tab in the row, and decides nothing on widths it does not have', () => {
    // 5 tabs of 100, gap 0, More 50, room for 300: two lead tabs and the current one
    assert.deepEqual(fitItems([100, 100, 100, 100, 100], 0, 300, 50, 4), [0, 4]);
    assert.deepEqual(fitItems([100, 100, 100], 0, 400, 50, 2), [0, 1, 2]);
    // A tab added before it was measured: nothing is laid out from a missing width (no NaN, no empty row later)
    assert.deepEqual(fitItems([100, Number.NaN, 100], 0, 400, 50, 1), []);
    assert.deepEqual(fitItems([100, 100], 0, 400, 50, 3), []);
  });
});

describe('widthsForTabs', () => {
  it('keeps measured widths for surviving tabs when an empty view drops out, and rejects unmeasured new tabs', () => {
    const byId = { all: 70, processing: 120, failed: 110, reported: 115, private: 80 };
    assert.deepEqual(
      widthsForTabs(byId, [{ id: 'all' }, { id: 'processing' }, { id: 'failed' }, { id: 'private' }]),
      [70, 120, 110, 80],
    );
    assert.equal(widthsForTabs(byId, [{ id: 'all' }, { id: 'brand-new' }]), null);
  });
});

describe('SavedViews / PriorityTabs mobile More menu', () => {
  let dom: JSDOM;
  let resolveFonts!: () => void;

  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    const ready = new Promise<void>((res) => {
      resolveFonts = res;
    });
    Object.defineProperty(dom.window.document, 'fonts', { value: { ready }, configurable: true });
    // Narrow phone strip: 340 px available, each tab 110 px, More button 70 px -> 2 tabs in row, rest in More
    Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.tagName === 'NAV' ? 340 : 110;
      },
    });
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      const testId = this.getAttribute?.('data-testid') ?? '';
      const width = testId.endsWith('-more') ? 70 : this.tagName === 'LI' ? 110 : 180;
      return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 40, width, height: 40, toJSON: () => ({}) } as DOMRect;
    };
  });

  after(() => dom.window.close());

  async function mount(initialViews: SavedViewTab[]) {
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const show = (views: SavedViewTab[], active: string | null = 'all') =>
      React.act(async () =>
        root.render(
          React.createElement(
            I18nProvider as unknown as React.FC<Record<string, unknown>>,
            { locale: 'ar', theme: 'light' },
            React.createElement(SavedViews, {
              views,
              active,
              onSelect: () => {},
              label: 'Processing status',
              testId: 'video-status-summary',
            }),
          ),
        ),
      );
    await show(initialViews);
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const click = (id: string) => React.act(async () => void q(id)!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    return {
      container,
      q,
      click,
      show,
      unmount: async () => {
        await React.act(async () => root.unmount());
        container.remove();
      },
    };
  }

  it('marks More and the strip aria-busy while overflowed counts are loading, and keeps the open menu open when an empty view drops out or fonts settle', async () => {
    const base: SavedViewTab[] = [
      { id: 'all', label: 'All', count: 14 },
      { id: 'processing', label: 'Processing', count: 2 },
      { id: 'failed', label: 'Failed', count: undefined },
      { id: 'reported', label: 'Reported', count: undefined },
      { id: 'private', label: 'Private', count: undefined },
    ];
    const r = await mount(base);
    // Visible row tabs (all, processing) are loaded, yet overflowed views are still loading:
    // both the nav and the More button report aria-busy="true".
    assert.equal(r.q('video-status-summary')!.getAttribute('aria-busy'), 'true');
    assert.equal(r.q('video-status-summary-more')!.getAttribute('aria-busy'), 'true');
    assert.ok(r.container.querySelectorAll('[data-testid="video-status-summary"] [aria-busy="true"]').length > 0);

    // Open More while failed/reported/private are still in flight
    await r.click('video-status-summary-more');
    assert.equal(r.q('video-status-summary-more')!.getAttribute('aria-expanded'), 'true');
    assert.ok(r.q('video-status-summary-menu'));
    // Focus the reported item to verify focus stays inside the menu when reported disappears
    r.q('video-status-summary-menu-reported')!.focus();
    assert.equal(document.activeElement, r.q('video-status-summary-menu-reported'));

    // reported resolves to 0 (dropped by shownViews) and fonts finish loading while the menu is open
    await React.act(async () => {
      resolveFonts();
      await Promise.resolve();
    });
    await r.show([
      { id: 'all', label: 'All', count: 14 },
      { id: 'processing', label: 'Processing', count: 2 },
      { id: 'failed', label: 'Failed', count: 2 },
      { id: 'reported', label: 'Reported', count: 0 },
      { id: 'private', label: 'Private', count: 1 },
    ]);

    // Menu stayed open, dropped reported, kept failed + private, kept focus inside menu, and cleared aria-busy
    assert.equal(r.q('video-status-summary-more')!.getAttribute('aria-expanded'), 'true');
    const menu = r.q('video-status-summary-menu');
    assert.ok(menu, 'menu stayed open after empty view disappeared');
    const items = Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((el) => el.getAttribute('data-testid'));
    assert.deepEqual(items, ['video-status-summary-menu-failed', 'video-status-summary-menu-private']);
    assert.ok(menu!.contains(document.activeElement), 'focus remained inside the open menu');
    assert.equal(r.q('video-status-summary')!.getAttribute('aria-busy'), null);
    assert.equal(r.q('video-status-summary-more')!.getAttribute('aria-busy'), null);
    assert.equal(r.container.querySelectorAll('[data-testid="video-status-summary"] [aria-busy="true"]').length, 0);

    // Closing the menu runs the deferred re-measurement cleanly
    await React.act(async () => {
      menu!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    assert.equal(r.q('video-status-summary-menu'), null);
    assert.equal(r.q('video-status-summary')!.hasAttribute('data-measuring'), false);
    await r.unmount();
  });

  it('closes More when every overflowed view drops out and the remaining tabs all fit the row', async () => {
    const r = await mount([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: undefined },
      { id: 'reported', label: 'Reported', count: undefined },
    ]);
    await r.click('video-status-summary-more');
    assert.ok(r.q('video-status-summary-menu'));

    await r.show([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 0 },
      { id: 'reported', label: 'Reported', count: 0 },
    ]);
    assert.equal(r.q('video-status-summary-menu'), null);
    assert.equal(r.q('video-status-summary-more'), null);
    await r.unmount();
  });

  it('closes and re-measures when a brand-new unmeasured tab appears while open', async () => {
    const r = await mount([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 2 },
      { id: 'private', label: 'Private', count: 1 },
    ]);
    await r.click('video-status-summary-more');
    assert.ok(r.q('video-status-summary-menu'));

    // A previously absent view ("reported") becomes non-zero and enters tabs for the first time
    await r.show([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 2 },
      { id: 'reported', label: 'Reported', count: 3 },
      { id: 'private', label: 'Private', count: 1 },
    ]);
    assert.equal(r.q('video-status-summary-menu'), null);
    assert.equal(r.q('video-status-summary')!.hasAttribute('data-measuring'), false);
    // Re-opening More now includes the newly measured tab
    await r.click('video-status-summary-more');
    assert.ok(r.q('video-status-summary-menu-reported'));
    await r.unmount();
  });
});
