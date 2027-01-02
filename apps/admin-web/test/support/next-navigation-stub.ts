/**
 * Client components call next/navigation's useRouter. Under node:test that
 * module reads the router from Next's own React copy (not this app's), so a
 * render fails with "Invalid hook call". Import this module first: it puts a
 * stand-in for next/navigation in the require cache (tsx runs the tests as
 * CommonJS), whose router records refresh() calls. next/link has the same
 * problem; it renders as a plain anchor here.
 */
import Module from 'node:module';
import * as React from 'react';

export const routerCalls: string[] = [];
export const testRouter = {
  push: (href: string) => void routerCalls.push(`push ${href}`),
  replace: (href: string) => void routerCalls.push(`replace ${href}`),
  refresh: () => void routerCalls.push('refresh'),
  back: () => void routerCalls.push('back'),
  forward: () => void routerCalls.push('forward'),
  prefetch: () => undefined,
};

const require = Module.createRequire(__filename);

export function stubModule(name: string, exports: unknown) {
  const id = require.resolve(name);
  const stub = new Module(id);
  stub.filename = id;
  stub.loaded = true;
  stub.exports = exports;
  require.cache[id] = stub;
}

/** As the App Router does, a history call without its own state changes what useSearchParams returns. */
const listeners = new Set<() => void>();
const patched = new WeakSet<History>();
function subscribe(listener: () => void) {
  const { history } = window;
  if (!patched.has(history)) {
    patched.add(history);
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method].bind(history);
      history[method] = (...args) => {
        original(...args);
        listeners.forEach((notify) => notify());
      };
    }
  }
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const search = () => window.location.search;
/** '/' for a static render, and until a test goes somewhere */
const path = () => window.location.pathname;

stubModule('next/navigation', {
  notFound: require('next/navigation').notFound,
  useRouter: () => testRouter,
  usePathname: () => React.useSyncExternalStore(subscribe, path, () => '/'),
  useSearchParams: () => {
    const value = React.useSyncExternalStore(subscribe, search, () => '');
    return React.useMemo(() => new URLSearchParams(value), [value]);
  },
});

function Link({ href, children, prefetch: _prefetch, ...rest }: { href: string; children?: React.ReactNode; prefetch?: boolean } & Record<string, unknown>) {
  return React.createElement('a', { href, ...rest }, children);
}
stubModule('next/link', { __esModule: true, default: Link, useLinkStatus: () => ({ pending: false }) });
