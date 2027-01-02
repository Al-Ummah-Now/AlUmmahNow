import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

const requireNext = createRequire(import.meta.url);
const url = new URL('https://admin.test/moderation');

const href = ({ pathname, search }: URL) => pathname + search;
const types = { ACTION_REFRESH: 'refresh', ACTION_SERVER_PATCH: 'patch' };

// eslint-disable-next-line no-restricted-syntax -- what gives up a refresh on its way
const LEAVING = ['beforeunload', 'pagehide'];

interface Action { type: string }
interface Rsc { status?: string; value?: unknown }
interface Task { status: number; node: { data: { rsc: unknown; refreshedFrom?: { rsc: unknown } } }; children: null }
interface Refresh { done: Promise<void>; content: Rsc; fail: () => void; breakOff: () => void; answer: (document?: string) => void }

// Our change to Next's refresh (patches/next@16.4.6.patch): one whose request fails gives the page back and is made
// again later, and never loads the page. Both builds, because Next can bundle either one.
// In a browser: e2e/53-refresh-and-leaving.spec.ts
for (const dist of ['dist', 'dist/esm']) {
  describe(`Next refresh whose request fails (${dist})`, () => {
    function setUp() {
      const read = (file: string) => readFileSync(requireNext.resolve(`next/${dist}/client/components/${file}.js`), 'utf8');
      const source = read('render-tree');
      const take = (pattern: RegExp, from = source) => {
        const part = from.match(pattern)?.[0];
        assert.ok(part, `Next moved ${pattern}`);
        return part;
      };
      const code = [
        /const FIRST_REFRESH_WAIT[\s\S]+?async function finishNavigationTask\([\s\S]+?\n}/,
        /function waitForRequestsToFinish\([\s\S]+?\n}/,
        /async function fetchMissingDynamicData\([\s\S]+?\n}/,
        /const DEFERRED = [^\n]+/,
        /function isDeferredRsc\([\s\S]+?\n}/,
        /function createDeferredRsc\([\s\S]+?\n}/,
        /function dispatchRetryDueToTreeMismatch\([\s\S]+?\n}/,
      ].map((pattern) => take(pattern)).join('\n').replaceAll(/^export /gm, '')
        + `\n${take(/function serverPatchReducer\([\s\S]+?\n}/, read('router-reducer/reducers/server-patch-reducer'))}`
        + '\nconst _rendertree = { isLeavingPage, refreshLater };';
      const requests: Array<{ refresh: { answered: boolean } | null; fail: () => void; answer: (document: string) => void }> = [];
      const timers = new Map<number, { ms: number; run: () => void }>();
      const loaded: string[] = [];
      const router = { canonicalUrl: href(url), tree: {} };
      const queue: Action[] = [];
      let refreshes = 0;
      let nextTimer = 0;
      let clock = 0;
      const soon: Array<() => void> = []; // timers without a wait
      const leaving = new Map<string, Set<(event: object) => void>>([...LEAVING, 'pageshow'].map((type) => [type, new Set()]));
      const fetchServerResponse = (_url: URL, options: { refresh: { answered: boolean } | null; signal?: AbortSignal }) =>
        new Promise<string>((resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          requests.push({ refresh: options.refresh, fail: () => reject(new TypeError('Load failed')), answer: resolve });
        });
      const dispatchAppRouterAction = (action: Action) => { if (action.type === 'refresh') refreshes += 1; else queue.push(action); };
      const createHrefFromUrl = href;
      const completeHardNavigation = (state: object, target: URL) => { loaded.push(target.href); return state; };
      const refreshReducer = (state: object) => { refreshes += 1; return state; };
      const context = {
        location: { origin: url.origin }, URL, AbortController,
        window: {
          addEventListener: (type: string, listener: (event: object) => void) => { leaving.get(type)!.add(listener); },
          removeEventListener: (type: string, listener: (event: object) => void) => { leaving.get(type)!.delete(listener); },
        },
        performance: { now: () => clock },
        setTimeout: (run: () => void, ms?: number) => { if (ms === undefined) { soon.push(run); return 0; } nextTimer += 1; timers.set(nextTimer, { ms, run }); return nextTimer; },
        clearTimeout: (id: number) => { timers.delete(id); },
        fetchServerResponse, _fetchserverresponse: { fetchServerResponse },
        dispatchAppRouterAction, _useactionqueue: { dispatchAppRouterAction },
        createHrefFromUrl, _createhreffromurl: { createHrefFromUrl },
        completeHardNavigation, refreshReducer, _approuterstate: { completeHardNavigation }, _refreshreducer: { refreshReducer },
        ...types, _routerreducertypes: types,
        // Only what follows a success or a full load, seen from outside
        abortRemainingPendingTasks: () => 0,
        previousNavigationDidMismatch: false,
        invalidateRouteCacheEntries: () => {}, _cache: { invalidateRouteCacheEntries: () => {} },
        getLastCommittedTree: () => null, _committedstate: { getLastCommittedTree: () => null },
      };
      const { finish, request, deferred, patch, retry } = runInNewContext(
        `${code}\n({ finish: finishNavigationTask, request: fetchMissingDynamicData, deferred: createDeferredRsc, patch: serverPatchReducer, retry: dispatchRetryDueToTreeMismatch })`, context,
      ) as {
        patch: (state: object, action: Action) => object;
        retry: (...args: unknown[]) => void;
        finish: (navigation: object, nextUrl: null, primary: Promise<unknown>, others: null, entry: null, type: string) => Promise<void>;
        request: (...args: unknown[]) => Promise<unknown>;
        deferred: () => Rsc;
      };
      const always = [...leaving.values()].reduce((n, set) => n + set.size, 0);
      const start = (policy: number, before?: unknown): Refresh => {
        const content = deferred();
        const task = (rsc: unknown): Task => ({ status: 0, node: { data: { rsc, ...(before === undefined ? {} : { refreshedFrom: { rsc: before } }) } }, children: null });
        const navigation = { tree: task(content), head: task(deferred()), isRefresh: policy === 3, refreshOf: policy === 3 ? href(url) : undefined };
        const primary = request(navigation.tree, navigation.head, null, url, null, policy, null, null, null, undefined);
        const asked = requests.at(-1)!;
        return {
          done: finish(navigation, null, primary, null, null, 'replace'), content,
          fail: asked.fail,
          breakOff: () => { asked.refresh!.answered = true; asked.fail(); },
          answer: (document = 'https://admin.test/login') => asked.answer(document),
        };
      };
      return {
        /** `question`: how long the browser asked "leave this page?", which holds every timer */
        leave: (type: string, question = 0) => {
          for (const listener of [...leaving.get(type)!]) listener({});
          clock += question;
          for (const run of soon.splice(0)) run();
        },
        show: (persisted: boolean) => { for (const listener of [...leaving.get('pageshow')!]) listener({ persisted }); },
        wait: (ms: number) => { clock += ms; },
        /** Those of a refresh on its way */
        listeners: () => [...leaving.values()].reduce((n, set) => n + set.size, 0) - always,
        /** A refresh of a part that showed nothing before */
        refreshOfNew: () => start(3),
        refresh: (before: unknown = 'the page') => start(3, before), navigate: () => start(0), timers, loaded, router, refreshes: () => refreshes,
        /** The router takes up what was dispatched: after a link on its way, if there is one */
        runQueue: () => { for (const action of queue.splice(0)) assert.equal(patch(router, action), router); },
        /** A second mismatch in a row: Next loads the page */
        mismatch: () => retry(true, url, null, null, { tree: { node: {} }, head: { node: {} }, refreshOf: href(url) }, null, 'replace', 3),
      };
    }

    it('gives the page back at once and is made again after growing waits', async () => {
      const { refresh, timers, loaded, refreshes } = setUp();
      let n = 0;
      for (const ms of [1000, 2000, 4000, 8000, 10_000, 10_000]) {
        const { done, content, fail } = refresh();
        fail();
        await done;
        assert.equal(content.value, 'the page');
        assert.deepEqual([...timers.values()].map((t) => t.ms), [ms], 'one timer');
        const [[id, timer]] = timers;
        timers.delete(id);
        timer.run();
        n += 1;
        assert.equal(refreshes(), n);
      }
      assert.deepEqual(loaded, []);
    });

    it('gives back what an earlier refresh brings that is still on its way', async () => {
      const { refresh, timers } = setUp();
      const first = refresh('the page');
      const second = refresh(first.content);
      second.fail();
      await second.done;
      assert.equal(second.content.status, 'pending');
      first.fail();
      await first.done;
      assert.equal(await second.content, 'the page');
      assert.equal(timers.size, 1);
    });

    for (const type of LEAVING) {
      it(`is given up when the browser leaves the page (${type}), whatever its answer brings`, async () => {
        const { refresh, leave, listeners, loaded, timers, runQueue } = setUp();
        for (let n = 0; n < 4; n += 1) {
          const { done, content, answer } = refresh();
          assert.equal(listeners(), 2);
          leave(type);
          answer(); // too late
          await done;
          runQueue();
          assert.equal(content.value, 'the page', 'a page that stays after all waits for nothing');
          assert.equal(listeners(), 0);
          assert.equal(timers.size, 1, 'and is refreshed later');
        }
        assert.deepEqual(loaded, []);
      });
    }

    it('never loads the page being left, also with nothing to give back', async () => {
      const { refreshOfNew, leave, loaded, timers, runQueue } = setUp();
      const { done } = refreshOfNew();
      leave(LEAVING[0]!);
      await done;
      runQueue();
      assert.deepEqual(loaded, []);
      assert.equal(timers.size, 1);
    });

    describe('while the browser is leaving', () => {
      /** Answered with another page */
      const refreshOnce = async ({ refresh, runQueue }: ReturnType<typeof setUp>) => {
        const { done, content, answer } = refresh();
        answer();
        await done;
        runQueue();
        assert.equal(content.value, 'the page', 'nothing waits meanwhile');
      };

      it('loads no page, and is made again later', async () => {
        const next = setUp();
        next.leave(LEAVING[0]!);
        for (let n = 0; n < 3; n += 1) {
          await refreshOnce(next);
          assert.deepEqual(next.loaded, []);
          assert.equal(next.timers.size, 1);
        }
      });

      it('loads the page once it has stayed for 30 seconds', async () => {
        const next = setUp();
        next.leave(LEAVING[0]!);
        next.wait(29_999);
        await refreshOnce(next);
        assert.deepEqual(next.loaded, []);
        next.wait(1);
        await refreshOnce(next);
        assert.deepEqual(next.loaded, ['https://admin.test/login']);
      });

      it('counts them from the answer to "leave this page?"', async () => {
        const next = setUp();
        next.leave(LEAVING[0]!, 60_000);
        await refreshOnce(next);
        assert.deepEqual(next.loaded, []);
      });

      it('loads the page when the browser shows it again from memory', async () => {
        const next = setUp();
        next.leave(LEAVING[0]!);
        next.show(false);
        await refreshOnce(next);
        assert.deepEqual(next.loaded, []);
        next.show(true);
        await refreshOnce(next);
        assert.deepEqual(next.loaded, ['https://admin.test/login']);
      });

      it('does not hold back a link the person presses', async () => {
        const { leave, navigate, loaded, timers, runQueue } = setUp();
        leave(LEAVING[0]!);
        const { done, fail } = navigate();
        fail();
        await done;
        runQueue();
        assert.deepEqual(loaded, [url.href]);
        assert.equal(timers.size, 0);
      });

      it('holds back the page Next loads after a second mismatch as well', () => {
        const { leave, mismatch, loaded, runQueue, timers } = setUp();
        leave(LEAVING[0]!);
        mismatch();
        runQueue();
        assert.deepEqual(loaded, []);
        assert.equal(timers.size, 1);
      });
    });

    it('goes where the server says while its page is shown', async () => {
      const { refresh, loaded, runQueue } = setUp();
      const { done, content, answer } = refresh();
      answer();
      await done;
      runQueue();
      assert.deepEqual(loaded, ['https://admin.test/login']);
      assert.equal(content.value, 'the page', 'nothing waits meanwhile');
    });

    it('goes nowhere once the person has moved on, also by a link that was still on its way', async () => {
      const { refresh, loaded, router, runQueue, timers, refreshes } = setUp();
      const { done, content, answer } = refresh();
      answer();
      await done;
      router.canonicalUrl = '/videos'; // the link goes first, then what the refresh asked for
      runQueue();
      assert.deepEqual(loaded, []);
      assert.equal(content.value, 'the page');
      assert.equal(timers.size + refreshes(), 0);
    });

    it('refreshes the page moved to when the one left did not match twice', () => {
      const { mismatch, loaded, router, runQueue, refreshes } = setUp();
      mismatch();
      router.canonicalUrl = '/videos';
      runQueue();
      assert.deepEqual(loaded, []);
      assert.equal(refreshes(), 1);
    });

    it('loads the page after three answers in a row that broke off', async () => {
      const { refresh, loaded, runQueue } = setUp();
      for (const pages of [0, 0, 1]) {
        const { done, breakOff } = refresh();
        breakOff();
        await done;
        runQueue();
        assert.equal(loaded.length, pages);
      }
    });

    it('leaves a navigation as Next has it: a failed one loads the page asked for', async () => {
      const { navigate, loaded, timers, router, runQueue } = setUp();
      const { done, fail } = navigate();
      fail();
      await done;
      router.canonicalUrl = '/videos';
      runQueue();
      assert.deepEqual(loaded, [url.href]);
      assert.equal(timers.size, 0);
    });

    it('takes only a whole answer', async () => {
      const source = readFileSync(requireNext.resolve(`next/${dist}/client/components/router-reducer/fetch-server-response.js`), 'utf8');
      assert.equal(source.match(/refresh \? readWhole\(response, refresh\) : response/g)?.length, 2, 'the request, and the one after a redirect');
      assert.match(source, /if \(options\.signal\?\.aborted \|\| options\.refresh\) \{[^}]*throw err;/);
      const code = source.match(/async function readWhole\([\s\S]+?\n}/)?.[0];
      assert.ok(code, 'Next moved createFetch');
      const readWhole = runInNewContext(`(${code})`, { Response }) as (response: Response, refresh: { answered: boolean }) => Promise<Response>;
      const answer = (parts: string[], end: (c: ReadableStreamDefaultController) => void, type = 'text/x-component') => {
        const body = new ReadableStream({
          start(c) { for (const part of parts) c.enqueue(new TextEncoder().encode(part)); end(c); },
        });
        return Object.defineProperty(new Response(body, { headers: { 'content-type': type } }), 'url', { value: url.href });
      };

      const refresh = { answered: false };
      const whole = await readWhole(answer(['0:"a', 'b"'], (c) => c.close()), refresh);
      assert.deepEqual([await whole.text(), whole.url, whole.redirected, whole.headers.get('content-type')], ['0:"ab"', url.href, false, 'text/x-component']);
      assert.equal(refresh.answered, true);

      const broken = { answered: false };
      await assert.rejects(readWhole(answer(['0:"a'], (c) => c.error(new TypeError('Load failed'))), broken), /Load failed/);
      assert.equal(broken.answered, true);

      const page = answer(['<h1>'], () => {}, 'text/html');
      assert.equal(await readWhole(page, { answered: false }), page, 'another page is not waited for');
    });
  });
}
