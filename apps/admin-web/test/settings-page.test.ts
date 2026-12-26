/**
 * The one Save of a settings page (components/settings/SettingsPage.tsx): it saves every changed section in page order
 * and stops at the first that fails; unsaved edits survive a tab change (AreaDrafts); one item's form is a dialog.
 */
import { testRouter } from './support/next-navigation-stub';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { mount, openDom } from './support/dom';
import { saveEndsPageProblems } from './support/save-ends-page';
import { AreaDrafts, FormDialog, SettingsForm, SettingsPage, useDraft, useSettingsRefresh } from '../src/components/settings';
import { saveInTurn } from '../src/components/settings/SettingsPage';
import { assertNoElement } from './support/elements';

const h = React.createElement as (type: unknown, props?: unknown, ...children: React.ReactNode[]) => React.ReactElement;

describe('a settings page', () => {
  let dom: JSDOM;
  before(() => void (dom = openDom()));
  after(() => dom.window.close());

  const saved: string[] = [];
  function Section({ id, result = true }: { id: string; result?: boolean | null }) {
    const [value, setValue] = useDraft(id, 'value', '');
    const save = async () => (saved.push(`${id}=${value}`), result && setValue(''), result);
    return h(SettingsForm, { id, dirty: value !== '', busy: false, canSave: true, onSave: save }, h('input', { 'data-testid': id, value, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setValue(e.target.value) }));
  }
  const page = (props: unknown, ...sections: React.ReactNode[]) => h(SettingsPage, props, ...sections);

  it('has one Save, last, off until something changed', async () => {
    const m = await mount(page({}, h(Section, { id: 'a', key: 'a' }), h(Section, { id: 'b', key: 'b' })));
    assert.equal(m.container.querySelectorAll('button[type="submit"], [data-testid="page-save"]').length, 1);
    assert.equal(m.container.querySelectorAll('[data-save-bar]').length, 1);
    assert.deepEqual(saveEndsPageProblems(m.container), []);
    assert.equal(m.q<HTMLButtonElement>('page-save')!.disabled, true);
    await m.type('b', 'x');
    assert.equal(m.q<HTMLButtonElement>('page-save')!.disabled, false);
    await m.unmount();
  });

  it('saves only the changed sections, in page order', async () => {
    saved.length = 0;
    const m = await mount(page({}, ...['a', 'b', 'c'].map((id) => h(Section, { id, key: id }))));
    await m.type('c', '3');
    await m.type('a', '1');
    await m.click('page-save');
    assert.deepEqual(saved, ['a=1', 'c=3']);
    assert.match(m.q('page-saved')?.textContent ?? '', /\S/);
    await m.unmount();
  });

  it('says saved when the saved values come back with a refresh, until the next change', async () => {
    let refresh = () => {};
    let answer = () => {};
    function Refreshed() {
      const [value, setValue] = React.useState('');
      const [stored, setStored] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const save = async () => {
        setBusy(true);
        await new Promise<void>((resolve) => (answer = resolve));
        setBusy(false);
        refresh = () => setStored(value);
        return true;
      };
      return h(SettingsForm, { id: 'r', dirty: value !== stored, busy, canSave: true, onSave: save }, h('input', { 'data-testid': 'r', value, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setValue(e.target.value) }));
    }
    const m = await mount(page({}, h(Refreshed)));
    await m.type('r', '1');
    await m.click('page-save');
    // The section and the page settle in one render, as in a browser
    await React.act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve));
    });
    await React.act(async () => refresh());
    assert.match(m.q('page-saved')?.textContent ?? '', /\S/);
    await m.type('r', '2');
    assert.equal(m.q('page-saved')?.textContent ?? '', '');
    await m.unmount();
  });

  it('keeps Save busy until the saved values are back, so a change to the old value is still saved', async () => {
    const stored: string[] = [];
    let land = () => {};
    const plain = testRouter.refresh;
    // The page as the server renders it: a refresh shows the old values until the new ones arrive
    function Server() {
      const [view, setView] = React.useState<{ value: string; wait?: Promise<void> }>({ value: 'old' });
      testRouter.refresh = () => {
        setView({ value: stored.at(-1)!, wait: new Promise<void>((resolve) => (land = resolve)) });
        return undefined;
      };
      if (view.wait) React.use(view.wait);
      return page({}, h(Field, { view: view.value }));
    }
    function Field({ view }: { view: string }) {
      const refresh = useSettingsRefresh();
      const [value, setValue] = React.useState(view);
      const save = async () => (stored.push(value), refresh(), true);
      return h(SettingsForm, { id: 'f', dirty: value !== view, onSave: save }, h('input', { 'data-testid': 'f', value, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setValue(e.target.value) }));
    }
    const m = await mount(h(React.Suspense, { fallback: null }, h(Server)));
    try {
      await m.type('f', 'new');
      await m.click('page-save');
      await m.type('f', 'old');
      const button = m.q<HTMLButtonElement>('page-save')!;
      assert.equal(button.disabled, true);
      assert.equal(button.textContent, 'Saving…');
      await React.act(async () => land());
      assert.equal(m.q<HTMLButtonElement>('page-save')!.disabled, false);
      await m.click('page-save');
      assert.deepEqual(stored, ['new', 'old']);
      await React.act(async () => land());
    } finally {
      testRouter.refresh = plain;
      await m.unmount();
    }
  });

  it('stops at the first section that is not saved, and does not say saved', async () => {
    saved.length = 0;
    const m = await mount(page({}, h(Section, { id: 'a', key: 'a', result: false }), h(Section, { id: 'b', key: 'b' })));
    await m.type('a', '1');
    await m.type('b', '2');
    await m.click('page-save');
    assert.deepEqual(saved, ['a=1']);
    assert.equal(m.q('page-saved')?.textContent ?? '', '');
    assert.equal(m.q<HTMLInputElement>('b')!.value, '2', 'the rest keeps what was typed');
    await m.unmount();
  });

  it('shows no Save to who cannot save', async () => {
    const m = await mount(page({ canSave: false }, h(Section, { id: 'a' })));
    assertNoElement(m.q('page-save'));
    await m.unmount();
  });

  it('keeps unsaved edits across a tab change, and drops them once saved', async () => {
    const at = (tab: string) => h(AreaDrafts, { name: 'area' }, page({ key: tab, tab }, h(Section, { id: tab })));
    const m = await mount(at('a'));
    await m.type('a', 'kept');
    await m.render(at('b'));
    assertNoElement(m.q('a'));
    await m.render(at('a'));
    assert.equal(m.q<HTMLInputElement>('a')!.value, 'kept');
    await m.click('page-save');
    await m.render(at('b'));
    await m.render(at('a'));
    assert.equal(m.q<HTMLInputElement>('a')!.value, '');
    await m.unmount();
  });

  it('a form for one item opens in a dialog from its button, fresh each time', async () => {
    const m = await mount(h(FormDialog, { label: 'Add', title: 'Add one', testId: 'add', children: (close: () => void) => h('div', {}, h('input', { 'data-testid': 'name', defaultValue: '' }), h('button', { type: 'button', onClick: close, 'data-testid': 'done' })) }));
    assertNoElement(m.q('add-dialog'));
    await m.click('add-open');
    assert.equal(m.q<HTMLDialogElement>('add-dialog')!.open, true);
    await m.type('name', 'x');
    await m.click('done');
    assertNoElement(m.q('add-dialog'));
    await m.click('add-open');
    assert.equal(m.q<HTMLInputElement>('name')!.value, '');
    await m.click('add-close');
    assertNoElement(m.q('add-dialog'));
    await m.unmount();
  });
});

describe('saveInTurn', () => {
  const section = (id: string, result: boolean | null) => ({ id, save: async () => result });
  it('reports what was saved, what failed, and a section that asks first', async () => {
    const [a, b, c] = [section('a', true), section('b', false), section('c', true)];
    assert.deepEqual(await saveInTurn([a, b, c]), { saved: [a], failed: b, asking: false });
    const ask = section('ask', null);
    assert.deepEqual(await saveInTurn([a, ask, c]), { saved: [a], failed: null, asking: true });
    assert.deepEqual(await saveInTurn([a, c]), { saved: [a, c], failed: null, asking: false });
  });
});
