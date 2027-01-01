/** The Translations page's switches for the sections of the community guidelines page. */
import { stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { COMMUNITY_GUIDELINES_AR, COMMUNITY_GUIDELINES_EN, COMMUNITY_GUIDELINES_SECTIONS } from '@al-ummah/shared-types';
import { mount, openDom } from './support/dom';

let view: { ok: true; data: { hidden: string[]; canEdit: boolean } } | { ok: false; status: number; error: string };
let refuse = false;
let changes: unknown[] = [];
stubModule('../../src/lib/api/guidelinesSections', {
  getGuidelinesSections: async () => structuredClone(view),
  setGuidelinesSection: async (section: string, hidden: boolean) => {
    changes.push([section, hidden]);
    if (refuse || !view.ok) return { ok: false, status: 403, error: 'no', code: 'forbidden' };
    view.data.hidden = hidden ? [...view.data.hidden, section] : view.data.hidden.filter((s) => s !== section);
    return { ok: true, data: { hidden: [...view.data.hidden] } };
  },
});
stubModule('../../src/lib/api/i18n', {
  getTranslations: async () => ({ translations: { common: { ok: 'OK' }, communityGuidelines: { title: 'Rules' } } }),
  getI18nMetadata: async () => ({}),
  updateTranslations: async () => ({ success: true }),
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
  view = { ok: true, data: { hidden: ['comments'], canEdit: true } };
  refuse = false;
  changes = [];
});
async function close() {
  await page?.unmount();
  page = null;
  // Its cache timers (5 minutes) would keep the test process waiting
  client?.clear();
  client = null;
}
afterEach(close);

const settle = () => React.act(async () => new Promise((done) => setTimeout(done, 5)));
async function open(section: string, locale: 'en' | 'ar' = 'en') {
  await close();
  window.history.replaceState(null, '', `/?section=${section}`);
  const { TranslationEditor } = await import('../src/app/(protected)/translations/components/TranslationEditor');
  const { UndoToastProvider } = await import('../src/components/undo/UndoToast');
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const editor = React.createElement(TranslationEditor, { availableLocales: ['en', 'ar'] });
  const Undo = UndoToastProvider as unknown as React.FC<{ children?: React.ReactNode }>;
  page = await mount(React.createElement(QueryClientProvider, { client }, React.createElement(Undo, null, editor)), locale);
  await settle();
}
const sw = (section: string) => page!.q<HTMLButtonElement>(`guidelines-section-${section}`)!;
const on = () => COMMUNITY_GUIDELINES_SECTIONS.filter((s) => sw(s).getAttribute('aria-checked') === 'true');
const press = async (id: string) => {
  await page!.click(id);
  await settle();
};

describe('Translations: sections of the community guidelines page', () => {
  it('has one named switch per section, only while the guidelines are open', async () => {
    await open('common');
    assert.ok(!page!.q('guidelines-sections'));
    for (const [locale, text] of [['en', COMMUNITY_GUIDELINES_EN], ['ar', COMMUNITY_GUIDELINES_AR]] as const) {
      await open('communityGuidelines', locale);
      assert.deepEqual(COMMUNITY_GUIDELINES_SECTIONS.map((s) => document.getElementById(sw(s).getAttribute('aria-labelledby')!)!.textContent), COMMUNITY_GUIDELINES_SECTIONS.map((s) => text.sections[s].heading));
      assert.deepEqual(on(), COMMUNITY_GUIDELINES_SECTIONS.filter((s) => s !== 'comments'));
    }
  });

  it('hides a section at once, and Undo brings it back', async () => {
    await open('communityGuidelines');
    await press('guidelines-section-reporting');
    assert.deepEqual(changes, [['reporting', true]]);
    assert.ok(!on().includes('reporting'));
    await press('undo-toast-undo');
    assert.deepEqual(changes, [['reporting', true], ['reporting', false]]);
    assert.ok(on().includes('reporting'));
    await press('guidelines-section-comments');
    assert.deepEqual(changes.at(-1), ['comments', false]);
    assert.equal(on().length, 7);
  });

  it('keeps the switch as it was and says so when the change is refused', async () => {
    refuse = true;
    await open('communityGuidelines');
    await press('guidelines-section-respect');
    assert.ok(on().includes('respect'));
    assert.ok(page!.q('guidelines-sections-error')!.textContent);
    assert.ok(!page!.q('undo-toast'));
  });

  it('only shows the state to an admin who may not change it', async () => {
    view = { ok: true, data: { hidden: ['comments'], canEdit: false } };
    await open('communityGuidelines');
    assert.ok(COMMUNITY_GUIDELINES_SECTIONS.every((s) => sw(s).disabled));
    assert.ok(page!.q('guidelines-sections-read-only'));
  });

  it('shows no switches when the setting cannot be read, and the texts still work', async () => {
    view = { ok: false, status: 503, error: 'x' };
    await open('communityGuidelines');
    assert.ok(!sw('respect'));
    assert.ok(page!.q('guidelines-sections-error')!.textContent);
    assert.ok(page!.q('translation-row'));
  });
});
