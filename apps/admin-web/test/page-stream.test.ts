/**
 * A page whose data breaks off part way ("Error in input stream" in Firefox, "network error" in Chrome): a refresh
 * is read again and the page stays; anything else loads again by itself once, then shows the error with its Retry.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { isBrokenStreamError, replayBrokenRefreshes, STREAM_RETRY_WINDOW_MS, takeStreamRetry } from '@al-ummah/shared-types';
import { BoundaryError } from '../src/components/FriendlyError';
import { errorReporter } from '../src/lib/errors/reporter';
import { resetLeaving, watchLeaving } from '../src/lib/errors/leaving';
import { holdReload } from '../src/lib/version-skew/recovery';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

const cut = () => new TypeError('Error in input stream');
const text = (s: string) => new TextEncoder().encode(s);

/** An answer that gives `parts`, then ends, or breaks with `error` */
function stream(parts: string[], error?: unknown, init: ResponseInit = {}) {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      parts.forEach((p) => c.enqueue(text(p)));
      if (!error) c.close();
    },
    // After the parts were read: an errored stream drops what is still queued
    pull(c) {
      if (error) c.error(error);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/x-component' }, ...init });
}

class MemoryStorage {
  values = new Map<string, string>();
  getItem(k: string) {
    return this.values.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.values.set(k, v);
  }
}

describe('which errors are a page stream that broke', () => {
  it('knows each browser\'s words and React\'s, and nothing else', () => {
    for (const m of ['Error in input stream', 'network error', 'Load failed', 'Connection closed.', 'Minified React error #412; visit https://react.dev/errors/412']) assert.equal(isBrokenStreamError(new TypeError(m)), true, m);
    for (const m of ['x is undefined', 'Connection closed by the pool', 'Loading chunk 9 failed.', 'Minified React error #418; visit https://react.dev/errors/418']) assert.equal(isBrokenStreamError(new Error(m)), false, m);
  });
});

describe('the one automatic load', () => {
  it('is given once a minute for a page, across a reload of the document', () => {
    const storage = new MemoryStorage();
    assert.equal(takeStreamRetry(storage, '/tiers', 1_000), true);
    assert.equal(takeStreamRetry(storage, '/tiers', 1_000 + STREAM_RETRY_WINDOW_MS - 1), false);
    assert.equal(takeStreamRetry(storage, '/tiers', 1_000 + STREAM_RETRY_WINDOW_MS), true);
    assert.equal(takeStreamRetry(storage, '/users', 70_000), true, 'another page has its own');
  });
  it('is given once more for the whole document, and neither gives the other a second one', () => {
    const storage = new MemoryStorage();
    assert.deepEqual((['page', 'document', 'page', 'document'] as const).map((load) => takeStreamRetry(storage, '/tiers', 1_000, load)), [true, true, false, false]);
  });
  it('is never given when nothing could stop a loop', () => {
    assert.equal(takeStreamRetry(null, '/tiers'), false);
    assert.equal(takeStreamRetry({ getItem: () => null, setItem: () => { throw new Error('quota'); } }, '/tiers'), false);
    assert.equal(takeStreamRetry({ getItem: () => 'not json', setItem: () => undefined }, '/tiers'), false);
  });
});

describe('a refresh of the page in use', () => {
  const rsc = { headers: { rsc: '1', 'next-router-state-tree': 'x' } };
  function setup(...answers: Array<Response | Error>) {
    const calls: string[] = [];
    const broken: boolean[] = [];
    const storage = new MemoryStorage();
    const fetchImpl = async (input: RequestInfo | URL) => {
      calls.push(String(input));
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const win = { fetch: fetchImpl, location: new URL('https://admin.test/tiers?tab=a') } as unknown as Window & typeof globalThis;
    const off = replayBrokenRefreshes(win, { onBroken: (_e, recovered) => broken.push(recovered), storage });
    return { win, calls, broken, storage, off, fetchImpl };
  }

  it('is asked for again when it breaks, and the page gets the whole answer', async () => {
    const h = setup(stream(['0:half'], cut()), stream(['0:who', 'le']));
    const res = await h.win.fetch(new URL('https://admin.test/tiers?tab=a&_rsc=1x'), rsc);
    assert.equal(await res.text(), '0:whole');
    assert.equal(res.headers.get('content-type'), 'text/x-component');
    assert.deepEqual([h.calls.length, h.broken], [2, [true]]);
    assert.equal(takeStreamRetry(h.storage, '/tiers'), true, 'nothing was used up');
  });

  it('breaks as it did when the second try fails too, asks no third time, and leaves no automatic load', async () => {
    for (const second of [stream(['0:ha'], cut()), new TypeError('Failed to fetch'), new Response('no', { status: 503 })]) {
      const h = setup(stream(['0:half'], cut()), second);
      const res = await h.win.fetch('/tiers?tab=a&_rsc=1x', rsc);
      const reader = res.body!.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), '0:half', 'what had come is still handed on');
      await assert.rejects(reader.read(), /Error in input stream/);
      assert.deepEqual([h.calls.length, h.broken], [2, [false]]);
      assert.equal(takeStreamRetry(h.storage, '/tiers'), false);
    }
  });

  it('is the only thing read ahead: a move to another page, a prefetch, a save and other requests are handed on untouched', async () => {
    const requests: [string, RequestInit][] = [
      ['/users?_rsc=1x', rsc],
      ['/tiers?tab=b&_rsc=1x', rsc],
      ['/tiers?tab=a&_rsc=1x', { headers: { ...rsc.headers, 'next-router-prefetch': '1' } }],
      ['/tiers?tab=a', { method: 'POST', headers: { rsc: '1', 'next-action': 'x' } }],
      ['/tiers?tab=a', {}],
    ];
    for (const [url, init] of requests) {
      const answer = stream(['x'], cut());
      const h = setup(answer);
      assert.equal(await h.win.fetch(url, init), answer, url);
      assert.deepEqual([h.calls.length, h.broken], [1, []]);
    }
  });

  it('uninstalls', () => {
    const h = setup();
    assert.notEqual(h.win.fetch, h.fetchImpl);
    h.off();
    assert.equal(h.win.fetch, h.fetchImpl);
  });
});

describe('the admin error boundary', () => {
  let dom: JSDOM;
  let reports: { message: string; opts: { shown?: boolean; extra?: Record<string, unknown> } }[];
  const realReport = errorReporter.report;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/tiers', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    // The Navigation API: a page that is being left says so, so no wait is needed to find out
    Object.defineProperty(dom.window, 'navigation', { value: new dom.window.EventTarget(), configurable: true });
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'MutationObserver'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    errorReporter.report = (error, opts) => {
      reports.push({ message: (error as Error).message, opts: opts as never });
      return opts?.ref ?? 'ERR-TEST-0001';
    };
  });
  after(() => {
    errorReporter.report = realReport;
    dom.window.close();
  });
  beforeEach(() => {
    reports = [];
    dom.window.sessionStorage.clear();
    document.body.innerHTML = '';
    resetLeaving();
  });

  const wait = (ms = 20) => React.act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  const q = (id: string) => document.querySelector(`[data-testid="${id}"]`);
  async function mount() {
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    const calls: string[] = [];
    const show = async (error: Error, locale = 'en', props: Record<string, unknown> = {}) => {
      await React.act(async () => root.render(React.createElement(BoundaryError as unknown as React.FC<Record<string, unknown>>, { ...props, error, locale, reset: () => calls.push('reset'), retry: () => calls.push('retry') }) as never));
      await wait();
    };
    return { calls, show, unmount: () => React.act(async () => root.unmount()) };
  }

  it('loads the page again by itself once and says so; a second break shows the error, and Try again asks the server', async () => {
    const m = await mount();
    await m.show(cut());
    assert.deepEqual(m.calls, ['retry']);
    assert.equal(q('page-loading-again')?.textContent, 'The connection dropped. Loading the page again…');
    assertNoElement(q('friendly-error'));
    assert.deepEqual(reports.map((r) => [r.opts.shown, r.opts.extra?.screen]), [[undefined, 'loading-again']], 'still reported');
    // The boundary stays mounted and gets the new load's error
    await m.show(cut());
    assert.deepEqual(m.calls, ['retry'], 'no loop');
    assert.ok(q('friendly-error'));
    assert.equal(reports[1].opts.shown, true);
    await React.act(async () => (q('friendly-error-action') as HTMLElement).click());
    assert.deepEqual(m.calls, ['retry', 'retry'], 'reset would show the same broken data again');
    await m.unmount();
  });

  it('loads the document once from the root boundary although the page used its own load, then shows the error', async () => {
    const page = await mount();
    await page.show(cut());
    await page.unmount();
    for (const calls of [['retry'], []]) {
      const root = await mount();
      await root.show(cut(), 'en', { root: true });
      assert.deepEqual(root.calls, calls);
      assert.equal(!!q('page-loading-again'), calls.length === 1);
      assert.equal(!!q('friendly-error'), calls.length === 0);
      await root.unmount();
    }
  });

  it('is in Arabic too', async () => {
    const m = await mount();
    await m.show(cut(), 'ar');
    assert.match(q('page-loading-again')?.textContent ?? '', /جارٍ تحميل الصفحة/);
    assert.equal(q('page-loading-again')?.getAttribute('dir'), 'rtl');
    await m.unmount();
  });

  it('shows any other error at once, and a broken page at once while an upload runs', async () => {
    const m = await mount();
    await m.show(new TypeError('x is undefined'));
    assert.ok(q('friendly-error'));
    await m.unmount();
    const release = holdReload();
    const n = await mount();
    await n.show(cut());
    assert.ok(q('friendly-error'));
    assert.deepEqual([m.calls, n.calls], [[], []]);
    release();
    await n.unmount();
  });

  it('does nothing while the page is being left', async () => {
    const stop = watchLeaving(window);
    const navigation = (window as unknown as { navigation: EventTarget }).navigation;
    navigation.dispatchEvent(Object.assign(new Event('navigate'), { destination: { sameDocument: false }, downloadRequest: null }) as unknown as globalThis.Event);
    const m = await mount();
    await m.show(cut());
    assert.deepEqual([m.calls, reports, document.body.textContent], [[], [], '']);
    await m.unmount();
    stop();
  });
});
