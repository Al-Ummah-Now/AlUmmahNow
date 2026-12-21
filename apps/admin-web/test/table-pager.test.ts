/**
 * The shared table pager (owner 2026-12-20: "page size to tables, default 10, expanding to 100"):
 * sizes 10/25/50/100 with 10 by default, the size in the URL (?pageSize=), remembered per table for
 * this admin on this device, a new size keeping the first row on screen in view, and the range
 * "11–20 of 245" in the locale's digits (Arabic ٠–٩, never grouped).
 */
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  PAGE_SIZES,
  decodeRemembered,
  encodeRemembered,
  hrefWithParams,
  moveChanges,
  offsetAfterResize,
  pageAfterResize,
  pagerModel,
  pagerVisible,
  parsePageSize,
  rememberSize,
  resizeChanges,
  resolvePageSize,
} from '../src/lib/list/page-size';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

describe('page sizes', () => {
  it('offers 10, 25, 50 and 100, 10 by default, 100 at most', () => {
    assert.deepEqual([...PAGE_SIZES], [10, 25, 50, 100]);
    assert.equal(DEFAULT_PAGE_SIZE, 10);
    assert.equal(MAX_PAGE_SIZE, 100);
  });

  it('reads only the offered sizes from the URL', () => {
    assert.equal(parsePageSize('25'), 25);
    assert.equal(parsePageSize(['100', '10']), 100);
    assert.equal(parsePageSize(50), 50);
    for (const bad of ['0', '7', '101', '200', '-10', '1e2x', 'ten', '', undefined, null]) assert.equal(parsePageSize(bad as never), undefined, String(bad));
  });

  it('a new size opens the page that holds the first row on screen', () => {
    // Rows 21–30 at 10 a page: at 25 a page, row 21 is on page 1 (1–25); at 50, page 1 too
    assert.equal(pageAfterResize(3, 10, 25), 1);
    // Rows 51–60 (page 6 at 10): at 25, row 51 is on page 3 (51–75)
    assert.equal(pageAfterResize(6, 10, 25), 3);
    // Rows 76–100 (page 4 at 25): back to 10, row 76 is on page 8 (71–80)
    assert.equal(pageAfterResize(4, 25, 10), 8);
    assert.equal(offsetAfterResize(40, 25), 25);
    assert.equal(offsetAfterResize(0, 100), 0);
    assert.deepEqual(resizeChanges({ kind: 'page', page: 6, total: 245 }, 10, 25), { pageSize: '25', page: '3' });
    assert.deepEqual(resizeChanges({ kind: 'page', page: 2, total: 245 }, 10, 25), { pageSize: '25', page: undefined }, 'page 1 leaves the page out');
    assert.deepEqual(resizeChanges({ kind: 'offset', offset: 60, total: null }, 10, 50), { pageSize: '50', offset: '50' });
    assert.deepEqual(resizeChanges({ kind: 'cursor', cursor: 'c2', nextCursor: 'c3' }, 10, 100), { pageSize: '100' }, 'a cursor list keeps its cursor');
    assert.deepEqual(
      resizeChanges({ kind: 'page', page: 3, total: 90, param: 'itemsPage', sizeParam: 'itemsPageSize' }, 10, 25),
      { itemsPageSize: '25', itemsPage: undefined },
      'a page with two tables moves only its own',
    );
  });

  it('Previous, Next and First keep the size and every filter (the size is in the URL)', () => {
    const search = 'status=failed&kind=video&pageSize=25&page=2';
    assert.equal(hrefWithParams('/errors', search, moveChanges({ kind: 'page', page: 2, total: 245 }, 25, 'next')), '/errors?status=failed&kind=video&pageSize=25&page=3');
    assert.equal(hrefWithParams('/errors', search, moveChanges({ kind: 'page', page: 2, total: 245 }, 25, 'previous')), '/errors?status=failed&kind=video&pageSize=25');
    assert.equal(hrefWithParams('/audit', '?cursor=c1&pageSize=50', moveChanges({ kind: 'cursor', cursor: 'c1', nextCursor: 'c2' }, 50, 'next')), '/audit?cursor=c2&pageSize=50');
    assert.equal(hrefWithParams('/audit', '?cursor=c1&pageSize=50', moveChanges({ kind: 'cursor', cursor: 'c1', nextCursor: 'c2' }, 50, 'first')), '/audit?pageSize=50');
    assert.equal(hrefWithParams('/csam', 'offset=20', moveChanges({ kind: 'offset', offset: 20, total: null, more: true }, 10, 'previous')), '/csam?offset=10');
  });

  it('remembers each table for the admin who chose it, and the URL wins', () => {
    let remembered = rememberSize(null, 'usr_1', 'users', 25);
    remembered = rememberSize(remembered, 'usr_1', 'errors.items', 100);
    const cookie = encodeRemembered(remembered);
    assert.equal(cookie, 'usr_1|users:25,errors.items:100');
    const back = decodeRemembered(cookie);
    assert.deepEqual(back, { user: 'usr_1', sizes: { users: 25, 'errors.items': 100 } });
    assert.equal(resolvePageSize(undefined, back, 'usr_1', 'users'), 25);
    assert.equal(resolvePageSize('50', back, 'usr_1', 'users'), 50, 'the URL first');
    assert.equal(resolvePageSize(undefined, back, 'usr_1', 'channels'), 10, 'a table never set opens on 10');
    assert.equal(resolvePageSize(undefined, back, 'usr_2', 'users'), 10, 'another admin on this device starts on 10');
    assert.deepEqual(rememberSize(back, 'usr_2', 'users', 50), { user: 'usr_2', sizes: { users: 50 } }, "another admin's choice replaces the first one's");
    assert.deepEqual(decodeRemembered('usr_1|users:7,Bad Table:25,ok:100'), { user: 'usr_1', sizes: { ok: 100 } }, 'odd entries are dropped');
    assert.equal(decodeRemembered('no-bar'), null);
  });

  it('says where the page is, and hides itself when one short page has nothing to offer', () => {
    assert.deepEqual(pagerModel({ kind: 'page', page: 2, total: 245 }, 10, 10).range, { from: 11, to: 20 });
    const last = pagerModel({ kind: 'page', page: 25, total: 245 }, 10, 5);
    assert.deepEqual([last.range, last.pages, last.hasNext, last.hasPrevious], [{ from: 241, to: 245 }, 25, false, true]);
    const open = pagerModel({ kind: 'offset', offset: 10, total: null, more: false }, 10, 4);
    assert.deepEqual([open.range, open.total, open.hasNext], [{ from: 11, to: 14 }, null, false]);
    assert.equal(pagerVisible({ kind: 'page', page: 1, total: 4 }, 10, 4), false, 'four rows: no pager');
    assert.equal(pagerVisible({ kind: 'page', page: 1, total: 12 }, 10, 10), true);
    assert.equal(pagerVisible({ kind: 'page', page: 1, total: 4 }, 25, 4), true, 'a size other than 10 stays changeable');
  });
});

describe('TablePager as rendered', () => {
  let dom: JSDOM;
  const posts: { table: string; pageSize: number }[] = [];
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.fetch = async (_url: string, init: { body: string }) => {
      posts.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    };
  });
  after(() => dom.window.close());
  beforeEach(() => {
    routerCalls.length = 0;
    posts.length = 0;
  });

  async function mount(locale: 'en' | 'ar', props: Record<string, unknown>) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { TablePager } = await import('../src/components/list/TablePager');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () =>
      root.render(
        React.createElement(
          I18nProvider as unknown as React.FC<Record<string, unknown>>,
          { locale, theme: 'dark' },
          React.createElement(TablePager as unknown as React.FC<Record<string, unknown>>, { table: 'users', testId: 'pager', ...props }),
        ),
      ),
    );
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    return { container, q, unmount: () => React.act(async () => root.unmount()) };
  }

  it('reads "11–20 of 245" with Previous, the page and Next, and the size control (en)', async () => {
    const r = await mount('en', { position: { kind: 'page', page: 2, total: 245 }, pageSize: 10, shown: 10 });
    assert.equal(r.q('pager-range')!.textContent, '11–20 of 245');
    assert.equal(r.q('page-indicator')!.textContent, 'Page 2 of 25');
    assert.equal(r.q('pager-prev')!.getAttribute('href'), '/');
    assert.equal(r.q('pager-next')!.getAttribute('href'), '/?page=3');
    assert.ok(r.container.textContent!.includes(en.list.pager.rowsPerPage));
    await r.unmount();
  });

  it('writes Arabic digits, never grouped, in Arabic', async () => {
    const r = await mount('ar', { position: { kind: 'page', page: 2, total: 12345 }, pageSize: 10, shown: 10 });
    assert.equal(r.q('pager-range')!.textContent, '١١–٢٠ من ١٢٣٤٥');
    assert.equal(r.q('page-indicator')!.textContent, 'الصفحة ٢ من ١٢٣٥');
    assert.doesNotMatch(r.container.textContent!, /[0-9]|٬/, 'no ASCII digits, no grouping mark');
    assert.ok(r.container.textContent!.includes(ar.list.pager.rowsPerPage));
    await r.unmount();
  });

  it('a new size goes to the URL, keeps the first row in view and is remembered for the table', async () => {
    const r = await mount('en', { position: { kind: 'page', page: 6, total: 245 }, pageSize: 10, shown: 10 });
    const combo = r.q('pager-size')!;
    await React.act(async () => void combo.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    const option = [...r.container.ownerDocument.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === '25');
    assert.ok(option, 'the list offers 25');
    await React.act(async () => void option!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    assert.deepEqual(routerCalls, ['push /?pageSize=25&page=3']);
    assert.deepEqual(posts, [{ table: 'users', pageSize: 25 }]);
    await r.unmount();
  });

  it('a list that keeps its own state gets the changes instead of a navigation', async () => {
    const seen: Record<string, string | undefined>[] = [];
    const r = await mount('en', { position: { kind: 'offset', offset: 10, total: null, more: true }, pageSize: 10, shown: 10, onNavigate: (c: Record<string, string | undefined>) => seen.push(c) });
    assert.equal(r.q('pager-range')!.textContent, '11–20');
    await React.act(async () => void r.q('pager-next')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    assert.deepEqual(seen, [{ offset: '20' }]);
    assert.deepEqual(routerCalls, []);
    await r.unmount();
  });
});
