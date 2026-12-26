/** Edit on the Releases tab opens the version entry ready to type, however long the router takes to change the address. */
import { stubModule } from './support/next-navigation-stub';
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { mount, openDom } from './support/dom';

(globalThis as unknown as { React: unknown }).React = React;
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/appConfig'), {});
stubModule(require.resolve('../src/components/app-config/ReleasesPanel'), {
  ReleasesPanel: ({ onEdit }: { onEdit: (row: { app: string; platform: string; channel: 'stable' }) => void }) =>
    React.createElement('button', { 'data-testid': 'edit', onClick: () => onEdit({ app: 'tools', platform: 'windows', channel: 'stable' }) }),
});
const { AppConfigEditor } = require('../src/components/app-config/AppConfigEditor') as typeof import('../src/components/app-config/AppConfigEditor');

let dom: JSDOM;
before(() => {
  dom = openDom();
});
after(() => dom.window.close());

it('the field has the focus once its tab is shown, also when that is later than the press', async () => {
  const m = await mount(React.createElement(AppConfigEditor, { initial: { flags: [], config: [], versions: {} }, history: { flags: [], config: [], versions: [] }, releases: null, canEditVersions: true }));
  const { history } = window;
  const move = history.replaceState.bind(history);
  let arrive = () => {};
  history.replaceState = (...args) => void (arrive = () => move(...args));

  await m.click('edit');
  await React.act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  assert.ok(!m.q('app-config-version'), 'the tab is not there yet');
  await React.act(async () => arrive());
  assert.equal(m.q('app-config-version')?.dataset.target, 'tools/windows');
  // True or false, never the elements: a failed comparison would print all of the page they belong to
  const focused = () => document.activeElement === m.q('app-config-version-minimumVersion');
  assert.ok(focused(), 'ready to type');

  // Once only: going on in another field is not taken back
  m.q('app-config-version-app')?.focus();
  await m.type('app-config-version-storeUrl', 'https://example.org/app');
  assert.ok(!focused());
  await m.unmount();
});
