/** A list's views: which get a tab (lib/list/shown-views.ts) and which of them fit the row (PriorityTabs). */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { shownViews } from '../src/lib/list/shown-views';
import { fitItems, widthsForTabs } from '../src/components/PriorityTabs';
import { SavedViews, type SavedViewTab } from '../src/components/list/SavedViews';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { assertNoElement, assertSameElement } from './support/elements';

(globalThis as { React?: unknown }).React = React;

/** Every admin page has the app's router; the strip's links ask for it */
const withRouter = (page: React.ReactNode) => React.createElement(AppRouterContext.Provider, { value: { push: () => {} } as never }, page);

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
  let fontListeners: Set<() => void>;
  let tabWidth = 110;

  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    // Narrow phone strip: 340 px available, each tab starts at 110 px, More button 70 px -> 2 tabs in row, rest in More
    Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.tagName === 'NAV' ? 340 : tabWidth;
      },
    });
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      const testId = this.getAttribute?.('data-testid') ?? '';
      const width = testId.endsWith('-more') ? 70 : this.tagName === 'LI' ? tabWidth : 180;
      return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 40, width, height: 40, toJSON: () => ({}) } as DOMRect;
    };
  });

  beforeEach(() => {
    tabWidth = 110;
    fontListeners = new Set();
    const ready = new Promise<void>((res) => {
      resolveFonts = res;
    });
    Object.defineProperty(dom.window.document, 'fonts', {
      configurable: true,
      value: {
        ready,
        addEventListener(type: string, fn: () => void) {
          if (type === 'loadingdone') fontListeners.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          if (type === 'loadingdone') fontListeners.delete(fn);
        },
      },
    });
  });

  after(() => dom.window.close());

  async function mount(initialViews: SavedViewTab[], initialLocale: 'en' | 'ar' = 'ar') {
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const show = (views: SavedViewTab[], active: string | null = 'all', locale: 'en' | 'ar' = initialLocale) =>
      React.act(async () =>
        root.render(
          withRouter(React.createElement(
            I18nProvider as unknown as React.FC<Record<string, unknown>>,
            { locale, theme: 'light' },
            React.createElement(SavedViews, {
              views,
              active,
              onSelect: () => {},
              label: 'Processing status',
              testId: 'video-status-summary',
            }),
          )),
        ),
      );
    await show(initialViews);
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const rowIds = () => Array.from(container.querySelectorAll<HTMLElement>('[data-testid^="saved-view-"]')).map((el) => el.getAttribute('data-testid'));
    const click = (id: string) => React.act(async () => void q(id)!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    const key = (el: HTMLElement, k: string) =>
      React.act(async () => void el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
    return {
      container,
      q,
      rowIds,
      click,
      key,
      show,
      unmount: async () => {
        await React.act(async () => root.unmount());
        container.remove();
      },
    };
  }

  it('the server page shows every tab before anything is measured; only More is out of sight (#1972)', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const html = renderToStaticMarkup(
      withRouter(React.createElement(
        I18nProvider as unknown as React.FC<Record<string, unknown>>,
        { locale: 'en', theme: 'light' },
        React.createElement(SavedViews, { views: [{ id: 'all', label: 'All', count: 14 }, { id: 'failed', label: 'Failed', count: 3 }], active: 'all', onSelect: () => {}, label: 'Processing status', testId: 'strip' }),
      )),
    );
    const page = new JSDOM(html).window.document;
    assert.equal(page.querySelector('[data-testid="strip"]')!.hasAttribute('data-measuring'), true);
    for (const id of ['all', 'failed']) assertNoElement(page.querySelector(`[data-testid="saved-view-${id}"]`)!.closest('.invisible'), id);
    const more = page.querySelector('[data-testid="strip-more"]')!.closest('.invisible');
    assert.ok(more?.classList.contains('absolute'), 'More takes no room while it is hidden');
  });

  it('marks More and the strip aria-busy while overflowed counts are loading, keeps the open menu open with arrow navigation when an empty view drops out or fonts settle, and runs deferred re-measurement on Escape', async () => {
    const base: SavedViewTab[] = [
      { id: 'all', label: 'All', count: 14 },
      { id: 'processing', label: 'Processing', count: 2 },
      { id: 'failed', label: 'Failed', count: undefined },
      { id: 'reported', label: 'Reported', count: undefined },
      { id: 'private', label: 'Private', count: undefined },
    ];
    const r = await mount(base);
    assert.deepEqual(r.rowIds(), ['saved-view-all', 'saved-view-processing']);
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
    assertSameElement(document.activeElement, r.q('video-status-summary-menu-reported'));

    // Simulate a wider font / loaded-count width (150px: 150 + 150 + 70 > 340 so only 1 tab fits)
    // while the menu is open, as reported resolves to 0 and fonts finish loading.
    tabWidth = 150;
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

    // Menu stayed open, row stayed unchanged (re-measurement deferred), dropped reported, kept failed + private
    assert.equal(r.q('video-status-summary-more')!.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(r.rowIds(), ['saved-view-all', 'saved-view-processing'], 'row stays unchanged while menu is open');
    const menu = r.q('video-status-summary-menu');
    assert.ok(menu, 'menu stayed open after empty view disappeared');
    const items = Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((el) => el.getAttribute('data-testid'));
    assert.deepEqual(items, ['video-status-summary-menu-failed', 'video-status-summary-menu-private']);
    assertSameElement(document.activeElement, r.q('video-status-summary-menu-failed'), 'focus moved to first surviving item');
    // Arrow keys cycle the remaining items cleanly
    await r.key(menu!, 'ArrowDown');
    assertSameElement(document.activeElement, r.q('video-status-summary-menu-private'));
    await r.key(menu!, 'ArrowDown');
    assertSameElement(document.activeElement, r.q('video-status-summary-menu-failed'));
    await r.key(menu!, 'ArrowUp');
    assertSameElement(document.activeElement, r.q('video-status-summary-menu-private'));

    assert.equal(r.q('video-status-summary')!.getAttribute('aria-busy'), null);
    assert.equal(r.q('video-status-summary-more')!.getAttribute('aria-busy'), null);
    assert.equal(r.container.querySelectorAll('[data-testid="video-status-summary"] [aria-busy="true"]').length, 0);

    // Closing with Escape restores focus to More and actually runs the deferred re-measurement
    // (at 150px per tab, saved-view-processing no longer fits in 340px and moves out of the row).
    await r.key(menu!, 'Escape');
    assertNoElement(r.q('video-status-summary-menu'));
    assert.equal(r.q('video-status-summary')!.hasAttribute('data-measuring'), false);
    assert.deepEqual(r.rowIds(), ['saved-view-all'], 'deferred re-measure moved processing out of the row');
    assertSameElement(document.activeElement, r.q('video-status-summary-more'), 'Escape returned focus to More');
    await r.unmount();
  });

  it('closes More and restores focus to the current tab when every overflowed view drops out and the rest fit', async () => {
    const r = await mount([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: undefined },
      { id: 'reported', label: 'Reported', count: undefined },
    ]);
    await r.click('video-status-summary-more');
    assert.ok(r.q('video-status-summary-menu'));
    assert.ok(r.q('video-status-summary-menu')!.contains(document.activeElement));

    await r.show([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 0 },
      { id: 'reported', label: 'Reported', count: 0 },
    ]);
    assertNoElement(r.q('video-status-summary-menu'));
    assertNoElement(r.q('video-status-summary-more'));
    assertSameElement(document.activeElement, r.q('saved-view-all'), 'focus restored to current tab instead of document.body');
    await r.unmount();
  });

  it('closes, re-measures, and restores focus to More when a brand-new unmeasured tab appears while open', async () => {
    const r = await mount([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 2 },
      { id: 'private', label: 'Private', count: 1 },
    ]);
    await r.click('video-status-summary-more');
    assert.ok(r.q('video-status-summary-menu'));
    assert.ok(r.q('video-status-summary-menu')!.contains(document.activeElement));

    // A previously absent view ("reported") becomes non-zero and enters tabs for the first time
    await r.show([
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 2 },
      { id: 'reported', label: 'Reported', count: 3 },
      { id: 'private', label: 'Private', count: 1 },
    ]);
    assertNoElement(r.q('video-status-summary-menu'));
    assert.equal(r.q('video-status-summary')!.hasAttribute('data-measuring'), false);
    assertSameElement(document.activeElement, r.q('video-status-summary-more'), 'focus restored to More instead of document.body');
    // Re-opening More now includes the newly measured tab
    await r.click('video-status-summary-more');
    assert.ok(r.q('video-status-summary-menu-reported'));
    await r.unmount();
  });

  it('re-measures after an en to ar locale switch and lazy webfont loadingdone event, cleaning up listeners on unmount', async () => {
    const views: SavedViewTab[] = [
      { id: 'all', label: 'All', count: 5 },
      { id: 'processing', label: 'Processing', count: 1 },
      { id: 'failed', label: 'Failed', count: 2 },
      { id: 'private', label: 'Private', count: 1 },
    ];
    const r = await mount(views, 'en');
    assert.equal(fontListeners.size, 1);
    await React.act(async () => {
      resolveFonts();
      await Promise.resolve();
    });
    assert.deepEqual(r.rowIds(), ['saved-view-all', 'saved-view-processing']);

    // Switch locale en -> ar while keeping the same tab labels; Arabic webfont loads lazily via loadingdone
    await r.show(views, 'all', 'ar');
    assert.equal(fontListeners.size, 1);
    tabWidth = 150;
    await React.act(async () => {
      for (const fn of [...fontListeners]) fn();
    });
    assert.deepEqual(r.rowIds(), ['saved-view-all'], 'lazy Arabic webfont loadingdone triggered re-measurement');

    await r.unmount();
    assert.equal(fontListeners.size, 0, 'loadingdone listener removed on unmount');
  });
});
