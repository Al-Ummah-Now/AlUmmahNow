/** The Translations page edits each entry of a list on its own row, and a save sends the whole list back as a list. */
import { stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { AR_TRANSLATIONS, EN_TRANSLATIONS, translationKindProblems } from '@al-ummah/shared-types';
import { mount, openDom } from './support/dom';
import { flattenSection } from '../src/lib/translation-update';

const section = (id: string, heading: string, text: string) => ({ id, feature: 'clips', heading, blocks: [{ type: 'p', text }, { type: 'table', head: ['A', 'B'], rows: [['x', 'y', 'clips']] }] });
const loaded = () => ({
  communityGuidelines: { title: 'Rules', sections: { respect: { points: ['One', 'Two (edited)', 'Three, with a comma'] }, reporting: { points: [] } } },
  help: { topics: { start: { sections: [section('a', 'First', 'Text a'), section('b', 'Second', 'Text b')] } } },
});
let stored: ReturnType<typeof loaded> | null;
let saves: unknown[] = [];
stubModule('../../src/lib/api/i18n', {
  getTranslations: async () => (stored ? { translations: structuredClone(stored) } : null),
  getI18nMetadata: async () => ({}),
  updateTranslations: async (...args: unknown[]) => {
    saves.push(structuredClone(args));
    return { success: true };
  },
});

stubModule('../../src/lib/api/guidelinesSections', {
  getGuidelinesSections: async () => ({ ok: true, data: { hidden: [], canEdit: true } }),
});

let dom: JSDOM;
let page: Awaited<ReturnType<typeof mount>> | null = null;
let client: QueryClient | null = null;
before(() => {
  dom = openDom();
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
});
after(() => dom.window.close());
beforeEach(() => {
  stored = loaded();
  saves = [];
});
afterEach(async () => {
  await page?.unmount();
  page = null;
  // Its cache timers (5 minutes) would keep the test process waiting
  client?.clear();
  client = null;
});

const settle = () => React.act(async () => new Promise((done) => setTimeout(done, 5)));
async function open(name: string) {
  window.history.replaceState(null, '', `/?section=${name}`);
  const { TranslationEditor } = await import('../src/app/(protected)/translations/components/TranslationEditor');
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  page = await mount(React.createElement(QueryClientProvider, { client }, React.createElement(TranslationEditor, { availableLocales: ['en', 'ar'] })));
  await settle();
}
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="translation-row"]')];
const row = (key: string) => rows().find((r) => r.dataset.key === key)!;
async function edit(key: string, text: string) {
  await React.act(async () => [...row(key).querySelectorAll('button')].at(-1)!.click());
  await React.act(async () => {
    const box = row(key).querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value')!.set!.call(box, text);
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
async function save() {
  await page!.click('translation-save');
  await settle();
}

describe('Translations: lists', () => {
  it('shows each entry on its own row', async () => {
    await open('communityGuidelines');
    assert.deepEqual(
      rows().map((r) => [r.dataset.key, r.querySelector('[data-testid="translation-value"]')!.textContent]),
      [['title', 'Rules'], ['sections.respect.points.0', 'One'], ['sections.respect.points.1', 'Two (edited)'], ['sections.respect.points.2', 'Three, with a comma']],
    );
  });

  it('saves one entry as the whole list, the other entries as they are now', async () => {
    await open('communityGuidelines');
    await edit('sections.respect.points.0', 'New one');
    await edit('title', 'New rules');
    stored!.communityGuidelines.sections.respect.points[2] = 'Changed by another admin meanwhile';
    await save();
    assert.deepEqual(saves, [
      ['en', { communityGuidelines: { title: 'New rules', sections: { respect: { points: ['New one', 'Two (edited)', 'Changed by another admin meanwhile'] } } } }, 'merge'],
    ]);
  });

  it('saves nothing when the lists as they are now cannot be read', async () => {
    await open('communityGuidelines');
    await edit('sections.respect.points.0', 'New one');
    stored = null;
    await save();
    assert.deepEqual(saves, []);
    assert.ok(page!.q('save-status')!.textContent);
    assert.equal(row('sections.respect.points.0').querySelector('textarea')!.value, 'New one', 'the edit is kept');
  });

  it('shows the texts inside a list of sections, not its codes, and sends the sections whole', async () => {
    await open('help');
    const first = ['heading', 'blocks.0.text', 'blocks.1.head.0', 'blocks.1.head.1', 'blocks.1.rows.0.0', 'blocks.1.rows.0.1'];
    assert.deepEqual(rows().map((r) => r.dataset.key), [0, 1].flatMap((i) => first.map((k) => `topics.start.sections.${i}.${k}`)));
    await edit('topics.start.sections.1.blocks.0.text', 'New text');
    await save();
    assert.deepEqual(saves, [['en', { help: { topics: { start: { sections: [section('a', 'First', 'Text a'), section('b', 'Second', 'New text')] } } } }, 'merge']]);
  });
});

describe('the built-in lists', () => {
  it('have entries of the same shape in both languages, so either may be saved', () => {
    assert.deepEqual(translationKindProblems(EN_TRANSLATIONS, AR_TRANSLATIONS), []);
    assert.deepEqual(translationKindProblems(AR_TRANSLATIONS, EN_TRANSLATIONS), []);
  });

  it('leave out of the editor only codes, which both languages share, and show every text', () => {
    const leaves = (node: unknown, path: string[] = []): [string, unknown][] =>
      node && typeof node === 'object' ? Object.entries(node).flatMap(([k, v]) => leaves(v, [...path, k])) : [[path.join('.'), node]];
    const arabic = new Map(leaves(AR_TRANSLATIONS));
    const shown = new Map(flattenSection(EN_TRANSLATIONS).map((e) => [e.key, e]));
    const hidden = leaves(EN_TRANSLATIONS).filter(([key]) => !shown.has(key));
    assert.ok(hidden.length > 0);
    for (const [key, value] of hidden) assert.equal(arabic.get(key), value, `${key} is hidden, so it must be a code`);
    const codes = [...shown.values()].filter((e) => e.inList && /^[a-z][A-Za-z-]*$/.test(e.value) && arabic.get(e.key) === e.value).map((e) => e.key);
    assert.deepEqual(codes, [], 'a code is shown as if it were text');
  });
});
