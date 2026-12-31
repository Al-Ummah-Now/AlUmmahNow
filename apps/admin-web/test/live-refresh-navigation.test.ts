import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

const requireNext = createRequire(import.meta.url);
const url = new URL('https://admin.test/moderation');

const href = ({ pathname, search }: URL) => pathname + search;
const types = { ACTION_REFRESH: 'refresh', ACTION_SERVER_PATCH: 'patch' };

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
      ].map((pattern) => take(pattern)).join('\n')
        + `\n${take(/function serverPatchReducer\([\s\S]+?\n}/, read('router-reducer/reducers/server-patch-reducer'))}`;
      const requests: Array<{ refresh: { answered: boolean } | null; fail: () => void; answer: (document: string) => void }> = [];
      const timers = new Map<number, { ms: number; run: () => void }>();
      const loaded: string[] = [];
      const router = { canonicalUrl: href(url), tree: {} };
      const queue: Action[] = [];
      let refreshes = 0;
      let nextTimer = 0;
      const fetchServerResponse = (_url: URL, options: { refresh: { answered: boolean } | null }) =>
        new Promise<string>((resolve, reject) => {
          requests.push({ refresh: options.refresh, fail: () => reject(new TypeError('Load failed')), answer: resolve });
        });
      const dispatchAppRouterAction = (action: Action) => { if (action.type === 'refresh') refreshes += 1; else queue.push(action); };
      const createHrefFromUrl = href;
      const completeHardNavigation = (state: object, target: URL) => { loaded.push(target.href); return state; };
      const refreshReducer = (state: object) => { refreshes += 1; return state; };
      const context = {
        location: { origin: url.origin }, URL,
        setTimeout: (run: () => void, ms: number) => { nextTimer += 1; timers.set(nextTimer, { ms, run }); return nextTimer; },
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
      return { refresh: (before: unknown = 'the page') => start(3, before), navigate: () => start(0), timers, loaded, router, refreshes: () => refreshes,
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

    it('is told when an answer began', () => {
      const source = readFileSync(requireNext.resolve(`next/${dist}/client/components/router-reducer/fetch-server-response.js`), 'utf8');
      assert.match(source, /await createFetch\([^\n]+\n\s+if \(options\.refresh\) options\.refresh\.answered = true;/);
      assert.match(source, /if \(options\.signal\?\.aborted \|\| options\.refresh\) \{[^}]*throw err;/);
    });
  });
}
