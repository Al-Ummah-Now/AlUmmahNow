/** A list's move is forgotten when it is over, also when the address is the same as before (components/list/useListMove.ts) */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { useListMove } from '../src/components/list/useListMove';
import { onTopOfMove } from '../src/lib/list/pending-address';

let dom: JSDOM;
before(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/users?tier=gold' });
  for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event'])
    Object.defineProperty(globalThis, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
after(() => dom.window.close());

/** What the pager would ask for now */
const next = () => onTopOfMove('/users?tier=gold&pageSize=50', ['pageSize']);
const BOTH = '/users?tier=gold&banned=yes&pageSize=50';

test('a move counts while the server is asked, and no longer once it is over without a new address', async () => {
  const { createRoot } = await import('react-dom/client');
  let answer!: () => void;
  let move!: ReturnType<typeof useListMove>['move'];
  // The router: a page that waits for the server, in the transition that asked for it
  const Page = ({ asked }: { asked: Promise<void> | null }) => {
    if (asked) React.use(asked);
    return null;
  };
  const Control = () => {
    ({ move } = useListMove());
    return null;
  };
  const App = () => {
    const [asked, ask] = React.useState<Promise<void> | null>(null);
    const [router] = React.useState(() => ({ push: () => ask(new Promise<void>((done) => { answer = done; })) }) as never);
    return React.createElement(AppRouterContext.Provider, { value: router }, React.createElement(Control), React.createElement(React.Suspense, null, React.createElement(Page, { asked })));
  };
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await React.act(async () => root.render(React.createElement(App)));

  await React.act(async () => void move('/users?tier=gold&banned=yes', ['banned']));
  assert.equal(next(), BOTH, 'under way: the next change starts from it');
  await React.act(async () => answer());
  assert.equal(next(), '/users?tier=gold&pageSize=50', 'over, and the address is the old one: it is forgotten');

  // Its control goes while it is under way (an error page takes the list's place)
  await React.act(async () => void move('/users?tier=gold&banned=yes', ['banned']));
  assert.equal(next(), BOTH);
  await React.act(async () => root.unmount());
  assert.equal(next(), '/users?tier=gold&pageSize=50');
});
