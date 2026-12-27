/**
 * Captions & translation split into tabs (owner 2026-12-20: "why is this page not split into tabs?"): an area of the
 * tab registry (nav-model SUB_PAGES) like Costs or Newsletter, one route per tab; every link to a section of the old
 * one-page address opens the tab that holds it and the section is there to focus; the settings draft is shared by the
 * tabs, so moving between them keeps every edit and marks the tabs with unsaved edits; a save whose field to fix is on
 * another tab opens that tab.
 */
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { CAPTION_SETTING_PATHS, defaultCaptionSettings, FEATURE_REGISTRY, type CaptionSettingSource } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import type { CaptionSettingsView as View } from '../src/lib/api/captions';
import { SUB_PAGES, visibleItems, breadcrumbs } from '../src/components/shell/nav-model';
import { SETTINGS_REGISTRY, getRelatedSettings } from '../src/lib/settings-relations';
import { readFocusAnchor, settingHref } from '../src/components/settings/anchor';
import {
  CAPTION_ANCHOR_TABS,
  CAPTION_FORM_TABS,
  CAPTION_TABS,
  CAPTIONS_AREA,
  anchorRedirect,
  captionTabHref,
  changedTabs,
  errorTabToShow,
  tabForAnchor,
  tabOfPath,
  tabsWithProblems,
  type CaptionTab,
} from '../src/app/(protected)/captions-settings/tabs';
import { assertNoElement, assertSameElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

// The server actions, stubbed before the component loads; a test sets what Save answers
let saveAnswer: unknown = { ok: true };
const require = Module.createRequire(__filename);
const apiId = require.resolve('../src/lib/api/captions');
const stub = new Module(apiId);
stub.filename = apiId;
stub.loaded = true;
stub.exports = { saveCaptionSettings: async () => saveAnswer, listQuranEditions: async () => ({ ok: true, data: { editions: [] } }), setQuranEdition: async () => ({ ok: true }), resetQuranEdition: async () => ({ ok: true }) };
require.cache[apiId] = stub;

const defaults = defaultCaptionSettings({ ENVIRONMENT: 'production' });
const view = (): View => ({
  settings: defaults,
  sources: Object.fromEntries(CAPTION_SETTING_PATHS.map((p) => [p, { kind: 'default' } as CaptionSettingSource])) as View['sources'],
  deeplKeyBound: false,
  environment: { deeplKey: 'missing', environment: 'production' },
  waitingBudget: { total: 0, translate: 0, oldest: null },
  failedJobs: { total: 0 },
  defaults,
  spend: null,
  editions: [{ language: 'en', id: 20, name: 'Saheeh International', source: 'default' }],
  translations30d: [],
  audit: [],
  deeplKey: null,
} as unknown as View);

const app = (path: string) => new URL(`../src/app/(protected)${path}`, import.meta.url);

async function renderTab(tab: CaptionTab, locale: 'en' | 'ar' = 'en'): Promise<string> {
  const { I18nProvider } = await import('../src/i18n/I18nProvider');
  const { CaptionSettingsProvider, CaptionSettingsTab } = await import('../src/components/captions/CaptionSettingsView');
  const { NavAccessContext } = await import('../src/components/shell/nav-access');
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  // The shell's access of a plain admin: Related settings link only what they may open
  const access = { contact: true, processing: true, errors: true, manageUsers: true, staleUploads: true, media: true, mediaRead: true, ops: true };
  const tabEl = React.createElement(CaptionSettingsProvider, { view: view(), canManage: true, canManageDeeplKey: true }, React.createElement(CaptionSettingsTab, { tab }));
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'dark' }, React.createElement(NavAccessContext.Provider, { value: access }, tabEl)) as never);
}
const ids = (html: string) => new Set([...new JSDOM(html).window.document.querySelectorAll('[id]')].map((el) => el.id));

describe('the Captions & translation area', () => {
  it('is an area of the tab registry: one sidebar entry, one route per tab, the first tab the area’s own page', () => {
    const pages = SUB_PAGES[CAPTIONS_AREA]!;
    assert.deepEqual(pages.map((p) => p.id), [...CAPTION_TABS]);
    for (const p of pages) {
      assert.equal(p.href, captionTabHref(p.id as CaptionTab));
      assert.ok(existsSync(app(`${p.href}/page.tsx`)), `${p.href} has a page`);
      assert.equal(p.requires, undefined, `${p.id}: every admin reads it`);
    }
    assert.equal(pages[0]!.href, CAPTIONS_AREA);
    assert.ok(existsSync(app('/captions-settings/layout.tsx')) && existsSync(app('/captions-settings/error.tsx')));
    const admin = { contact: false, processing: false, errors: false, manageUsers: false, staleUploads: false, media: false, mediaRead: false, ops: false };
    assert.equal(visibleItems(admin).filter((i) => i.href === CAPTIONS_AREA).length, 1);
    assert.deepEqual(breadcrumbs('/captions-settings/translation', visibleItems(admin)).map((c) => c.label), ['nav.groupContent', 'nav.captionSettings', 'subPages.captions.translation']);
  });

  it('every tab has a short label in English and Arabic, and Arabic never says «فيديو» (the brand DeepL is the only Latin)', () => {
    const te = createTranslator('en');
    const ta = createTranslator('ar');
    for (const p of SUB_PAGES[CAPTIONS_AREA]!) {
      assert.notEqual(te(p.label), p.label);
      assert.notEqual(ta(p.label), p.label);
      assert.doesNotMatch(ta(p.label).replace('DeepL', ''), /فيديو|[A-Za-z]/);
      // PriorityTabs moves what does not fit under More: a label is never cut, but a short one keeps the row useful
      assert.ok(te(p.label).length <= 22 && ta(p.label).length <= 22, p.id);
    }
    for (const key of ['tabUnsaved', 'tabProblem', 'savesOtherTabs', 'noAccess'] as const) {
      assert.ok(en.captionSettings[key] && ar.captionSettings[key], key);
      assert.doesNotMatch(ar.captionSettings[key], /فيديو/);
    }
  });
});

describe('links to a section of the old one-page address', () => {
  it('open the tab that holds the section: by ?focus= (server) and by #hash (browser), other parameters kept', () => {
    assert.equal(anchorRedirect('caption-deepl'), '/captions-settings/translation?focus=caption-deepl#caption-deepl');
    assert.equal(anchorRedirect(readFocusAnchor('', '#deepl-key')), '/captions-settings/deepl-key?focus=deepl-key#deepl-key');
    assert.equal(anchorRedirect('caption-transcription', 'env=qa&focus=x'), '/captions-settings/transcription?env=qa&focus=caption-transcription#caption-transcription');
    assert.equal(anchorRedirect('inline'), '/captions-settings/titles?focus=inline#inline');
    assert.equal(anchorRedirect('quran'), '/captions-settings/quran?focus=quran#quran');
    assert.equal(anchorRedirect('caption-history'), '/captions-settings/history?focus=caption-history#caption-history');
    // Sections on the first tab, unknown anchors and Object.prototype names stay where they are
    for (const stay of ['caption-budget', 'caption-usage', 'nothing-here', 'constructor', 'toString', null]) assert.equal(anchorRedirect(stay), null, String(stay));
  });

  it('the old page itself sends ?focus= on before it renders, and sends a bare #hash on in the browser', () => {
    const page = readFileSync(app('/captions-settings/page.tsx'), 'utf8');
    assert.match(page, /anchorRedirect\(focus/);
    assert.match(page, /redirect\(/);
    assert.match(page, /<CaptionsAnchorRedirect \/>/);
    assert.match(readFileSync(app('/captions-settings/AnchorRedirect.tsx'), 'utf8'), /readFocusAnchor\('', window\.location\.hash\)/);
  });

  it('every section anchor is rendered on the tab its links open, so the setting is there to focus', async () => {
    const rendered = new Map<CaptionTab, Set<string>>();
    for (const tab of CAPTION_TABS) rendered.set(tab, ids(await renderTab(tab)));
    for (const [anchor, tab] of Object.entries(CAPTION_ANCHOR_TABS)) {
      if (anchor === 'inline') continue; // the feature registry's old name; it now links to caption-inline
      assert.ok(rendered.get(tab)!.has(anchor), `#${anchor} is on ${tab}`);
      for (const other of CAPTION_TABS) if (other !== tab) assert.ok(!rendered.get(other)!.has(anchor), `#${anchor} only on ${tab}`);
    }
    // The settings registry links straight to the tab: its route is the tab that renders the anchor
    for (const def of Object.values(SETTINGS_REGISTRY)) {
      if (!def.route.startsWith(CAPTIONS_AREA)) continue;
      const tab = tabForAnchor(def.anchor);
      assert.ok(tab, `${def.id}: its anchor is mapped to a tab`);
      assert.equal(def.route, captionTabHref(tab!), `${def.id} links to its tab`);
      assert.ok(rendered.get(tab!)!.has(def.anchor), `${def.id}: #${def.anchor} is on ${tab}`);
      assert.equal(settingHref(def.id), `${def.route}?focus=${def.anchor}#${def.anchor}`);
    }
    // The feature registry's settings and "set it up" links, and the in-page link to the DeepL key field
    for (const def of FEATURE_REGISTRY) {
      for (const href of [def.settingsHref, def.setupHref]) {
        if (!href?.startsWith(CAPTIONS_AREA)) continue;
        const [route, anchor] = href.split('#');
        const tab = tabForAnchor(anchor);
        assert.ok(tab && route === captionTabHref(tab) && rendered.get(tab)!.has(anchor!), `${def.key}: ${href}`);
      }
    }
    assert.match(await renderTab('translation'), /href="\/captions-settings\/deepl-key"[^>]*data-testid="deepl-no-key-link"/);
  });

  it('no choice on any tab is too long to show in its closed control at 390 px, in English or Arabic', async () => {
    for (const locale of ['en', 'ar'] as const) {
      let seen = 0;
      for (const tab of CAPTION_TABS) {
        const doc = new JSDOM(await renderTab(tab, locale)).window.document;
        for (const option of doc.querySelectorAll('[role="option"]')) {
          const label = option.textContent ?? '';
          // About 300 px of text fits beside the chevron at 390 px: at most 26 characters at the field's size
          assert.ok(label.length <= 26, `${locale} ${tab}: "${label}" is ${label.length} characters`);
          seen += 1;
        }
      }
      assert.ok(seen > 40, `${locale}: the choices of every control were read (${seen})`);
    }
  });

  it('Transcription and Translation link to Operations › Captions jobs, and Captions jobs links back', async () => {
    for (const id of ['caption-transcription', 'caption-translation', 'caption-budget'] as const) {
      assert.ok(getRelatedSettings(id).some((r) => r.target.id === 'operations-caption-jobs'), id);
      assert.ok(getRelatedSettings('operations-caption-jobs').some((r) => r.target.id === id), `back to ${id}`);
    }
    for (const tab of ['transcription', 'translation'] as const) assert.ok((await renderTab(tab)).includes(settingHref('operations-caption-jobs')), tab);
  });
});

describe('the draft the tabs share', () => {
  it('every settings path belongs to a form tab, and a field to fix opens the current tab first, else the first with one', () => {
    for (const path of CAPTION_SETTING_PATHS) assert.ok(CAPTION_FORM_TABS.includes(tabOfPath(path)), path);
    assert.equal(tabOfPath('model'), 'transcription');
    assert.equal(tabOfPath('inline.dailyItems'), 'titles');
    assert.deepEqual(tabsWithProblems(['translation.model', 'monthlyBudgetUsd']), ['budget', 'translation']);
    assert.equal(errorTabToShow('translation', ['monthlyBudgetUsd', 'translation.model']), 'translation');
    assert.equal(errorTabToShow('titles', ['translation.model', 'model']), 'transcription');
    assert.equal(errorTabToShow('budget', []), null);
  });

  it('a tab is unsaved only while its own fields differ; DeepL languages compare as the list they save as', () => {
    assert.deepEqual(changedTabs(defaults, defaults, defaults.translation.deeplLanguages.join(', ')), []);
    const draft = { ...defaults, monthlyBudgetUsd: 7, transcription: { ...defaults.transcription, autoTranscribe: !defaults.transcription.autoTranscribe } };
    assert.deepEqual(changedTabs(defaults, draft, ''), ['budget', 'transcription']);
    assert.deepEqual(changedTabs(defaults, defaults, ' EN ,fr'), ['translation']);
    const saved = { ...defaults, translation: { ...defaults.translation, deeplLanguages: ['en', 'fr'] } };
    assert.deepEqual(changedTabs(saved, saved, 'en fr'), []);
  });

  describe('in a browser', () => {
    let dom: JSDOM;
    before(() => {
      dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
      const g = globalThis as Record<string, unknown>;
      for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLInputElement', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
        Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
      g.IS_REACT_ACT_ENVIRONMENT = true;
    });
    after(() => dom.window.close());
    beforeEach(() => {
      routerCalls.length = 0;
      saveAnswer = { ok: true };
    });

    /** The area as its layout keeps it: one provider, the tab below it changing (a navigation), a probe of the tab marks */
    async function mount() {
      const { createRoot } = await import('react-dom/client');
      const { I18nProvider } = await import('../src/i18n/I18nProvider');
      const { CaptionSettingsProvider, CaptionSettingsTab } = await import('../src/components/captions/CaptionSettingsView');
      const { PageTabMarksContext } = await import('../src/components/PageTabs');
      let go: (tab: CaptionTab) => void = () => undefined;
      function Probe() {
        const marks = React.useContext(PageTabMarksContext);
        return React.createElement('output', { 'data-testid': 'marks' }, CAPTION_TABS.map((id) => `${id}:${marks?.extraKey(id) ?? ''}`).join(' '));
      }
      function Area() {
        const [tab, setTab] = React.useState<CaptionTab>('transcription');
        go = setTab;
        return React.createElement(CaptionSettingsProvider, { view: view(), canManage: true }, React.createElement(Probe), React.createElement(CaptionSettingsTab, { key: tab, tab }));
      }
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale: 'en', theme: 'dark' }, React.createElement(Area))));
      const q = <T extends Element = HTMLElement>(testId: string) => container.querySelector<T & HTMLElement>(`[data-testid="${testId}"]`);
      return {
        q,
        marks: () => q('marks')!.textContent,
        open: (tab: CaptionTab) => React.act(async () => go(tab)),
        click: (el: Element) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))),
        submit: () => React.act(async () => void q('caption-settings')!.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))),
        unmount: () => React.act(async () => root.unmount()),
      };
    }

    it('an edit survives moving to another tab and back, and its tab is marked unsaved until then', async () => {
      const ui = await mount();
      const auto = ui.q<HTMLInputElement>('transcription-auto')!;
      const before = auto.checked;
      assert.equal(ui.marks(), 'budget: transcription: translation: deepl-key: titles: quran: history:');
      await ui.click(auto);
      assert.equal(ui.q<HTMLInputElement>('transcription-auto')!.checked, !before);
      assert.match(ui.marks()!, /transcription:unsaved/);
      await ui.open('translation');
      assertNoElement(ui.q('transcription-auto'), 'Translation shows its own fields');
      assert.ok(ui.q('caption-settings-saves-other-tabs'), 'Save on Translation says it saves the other tabs’ edits too');
      assert.equal(ui.q('caption-settings')!.getAttribute('data-unsaved-changes'), 'true');
      await ui.open('transcription');
      assert.equal(ui.q<HTMLInputElement>('transcription-auto')!.checked, !before, 'the edit is still there');
      assertNoElement(ui.q('caption-settings-saves-other-tabs'), 'nothing unsaved elsewhere');
      await ui.click(ui.q('transcription-auto')!);
      assert.equal(ui.marks(), 'budget: transcription: translation: deepl-key: titles: quran: history:', 'back to the saved value: no mark');
      await ui.unmount();
    });

    it('a save whose field to fix is on another tab opens that tab, marks it and focuses the field', async () => {
      const ui = await mount();
      await ui.open('titles');
      saveAnswer = { ok: false, status: 400, code: 'invalid', fields: { 'translation.maxLanguagesPerVideo': 'languages_range' } };
      await ui.submit();
      assert.deepEqual(routerCalls, ['push /captions-settings/translation']);
      assert.match(ui.marks()!, /translation:problem/);
      assert.ok(ui.q('caption-settings-error'), 'the error stays with the draft');
      // The navigation lands: the field is marked and takes the focus
      await ui.open('translation');
      assert.ok(ui.q('error-translation.maxLanguagesPerVideo'));
      assertSameElement(document.activeElement, ui.q('translation-language-cap'));
      await ui.unmount();
    });
  });
});
