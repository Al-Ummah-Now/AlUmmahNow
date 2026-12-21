/**
 * Mobile apps: every field has its own "?" (owner 2026-12-15: "why there is only one (!) on the whole android
 * card", "there should be a guide for each of these settings").
 *
 * Renders the real form on each settings tab in English and Arabic and checks that:
 *  - every control (text box, list, switch, choice, App picker) names a help id (`data-help`);
 *  - each field has an id of its own: one id per field and one field per id, never the card's "!" id;
 *  - a "?" for that id is shown on the tab (HelpTip renders only when the id has text in the page's language);
 *  - each id has a label and a short text in both languages (Arabic with ٠–٩, never 0–9), and a guide section.
 * A new field without help, or one sharing another field's id, fails here.
 */
import Module from 'node:module';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { defaultMobileAppsSettings } from '@al-ummah/shared-types';
import { brandOf } from '@al-ummah/tenancy';

Object.assign(globalThis, { React });
const req = Module.createRequire(__filename);
function stub(name: string, exports: unknown) {
  const id = req.resolve(name);
  const mod = new Module(id);
  mod.filename = id;
  mod.loaded = true;
  mod.exports = exports;
  req.cache[id] = mod;
}
let search = '';
stub('next/navigation', {
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }),
  usePathname: () => '/mobile-apps',
  useSearchParams: () => new URLSearchParams(search),
});
// The form saves through the admin API client; nothing is saved here
stub(req.resolve('../src/lib/api/admin.ts'), { saveMobileApps: async () => ({ ok: true }) });

const SETTINGS_TABS = ['apple', 'android', 'attestation'] as const;
const LOCALES = ['en', 'ar'] as const;
/** The controls a field can be: native inputs and the shared Select (a button with a listbox). */
const CONTROLS = 'input:not([type="hidden"]), textarea, select, [aria-haspopup="listbox"]';

describe('Mobile apps: a "?" for every field', () => {
  let MobileAppsForm: typeof import('../src/app/(protected)/mobile-apps/MobileAppsForm').MobileAppsForm;
  let I18nProvider: typeof import('../src/i18n/I18nProvider').I18nProvider;
  let HelpTips: typeof import('../src/components/help/HelpTips').HelpTips;
  let tipsFor: typeof import('../src/lib/help/content').tipsFor;
  let helpArea: typeof import('../src/lib/help/content').helpArea;
  before(async () => {
    ({ MobileAppsForm } = await import('../src/app/(protected)/mobile-apps/MobileAppsForm'));
    ({ I18nProvider } = await import('../src/i18n/I18nProvider'));
    ({ HelpTips } = await import('../src/components/help/HelpTips'));
    ({ tipsFor, helpArea } = await import('../src/lib/help/content'));
  });

  function panel(locale: (typeof LOCALES)[number], tab: string): HTMLElement {
    search = `tab=${tab}`;
    const settings = defaultMobileAppsSettings('qa', brandOf().apps);
    // Fingerprints filled in, so the Android rows look as they do once set up
    settings.android.apps[0]!.sha256Fingerprints = ['AA:'.repeat(31) + 'AA'];
    const form = React.createElement(MobileAppsForm, {
      state: { settings, isDefault: false, updatedAt: null, updatedBy: null } as never,
      history: [],
      canEdit: true,
      siteUrl: 'https://videos.qa.alummahnow.net',
      // A super admin: the Play Integrity key field is shown too
      canManageKey: true,
    });
    const html = renderToStaticMarkup(
      React.createElement(I18nProvider, { locale, theme: null } as never, React.createElement(HelpTips, { tips: tipsFor(locale, 'mobile-apps') } as never, form)) as never,
    );
    const el = new JSDOM(html).window.document.querySelector<HTMLElement>('[data-testid="mobile-apps-panel"]');
    assert.ok(el, `the ${tab} panel renders`);
    assert.equal(el.dataset.tab, tab);
    return el;
  }

  /** The field a control belongs to, by its visible name (row numbers dropped, so the rows of one list are one field). */
  function fieldOf(control: Element, doc: Document): string {
    const id = control.getAttribute('id');
    const byFor = id ? doc.querySelector(`label[for="${id}"]`) : null;
    if (byFor) return byFor.textContent!.trim();
    if (control.getAttribute('type') === 'radio') return control.closest('fieldset')?.querySelector('legend')?.textContent?.trim() ?? '';
    if (control.getAttribute('type') === 'checkbox') return control.closest('label')?.querySelector('.font-medium')?.textContent?.trim() ?? '';
    return (control.getAttribute('aria-label') ?? '').replace(/[0-9٠-٩]+/g, '').trim();
  }

  for (const locale of LOCALES) {
    for (const tab of SETTINGS_TABS) {
      it(`${tab} (${locale}): every control has its own help id, and its "?" is shown`, () => {
        const el = panel(locale, tab);
        const controls = [...el.querySelectorAll(CONTROLS)];
        assert.ok(controls.length > 0, 'the tab has fields');
        const fieldToId = new Map<string, string>();
        const idToField = new Map<string, string>();
        const card = el.querySelector('[data-help-card]')?.getAttribute('data-help-card');
        for (const c of controls) {
          const help = c.getAttribute('data-help');
          const field = fieldOf(c, el.ownerDocument);
          assert.ok(help, `"${field || c.outerHTML.slice(0, 80)}" has no help id (data-help)`);
          assert.ok(field, `a control with help ${help} has no name`);
          assert.notEqual(help, card, `"${field}" uses the card's "!" id instead of its own`);
          assert.equal(fieldToId.get(field) ?? help, help, `"${field}" has two help ids`);
          assert.equal(idToField.get(help) ?? field, field, `${help} is shared by "${idToField.get(help)}" and "${field}": each field needs its own`);
          fieldToId.set(field, help);
          idToField.set(help, field);
          const tip = el.querySelector(`[data-testid="help-tip"][data-help-id="${help}"]`);
          assert.ok(tip, `no "?" shown for ${help} ("${field}")`);
          assert.ok(tip.querySelector('[role="button"]'), `the "?" for ${help} is a button`);
          assert.ok(!tip.closest('label'), `the "?" for ${help} sits inside a <label>`);
        }
      });
    }
  }

  it('every help id of the page has a label and short text in both languages, and a guide section', () => {
    const ids = new Set<string>();
    for (const tab of SETTINGS_TABS) for (const c of panel('en', tab).querySelectorAll(CONTROLS)) ids.add(c.getAttribute('data-help')!);
    // The Play Integrity key is pasted in a dialog (a page has one Save), so its field is not in the panel
    const keyPanel = readFileSync(new URL('../src/app/(protected)/mobile-apps/PlayIntegrityKeyPanel.tsx', import.meta.url), 'utf8');
    assert.match(keyPanel, /data-help="mobile\.android\.playIntegrityKey"/);
    ids.add('mobile.android.playIntegrityKey');
    const en = tipsFor('en', 'mobile-apps');
    const ar = tipsFor('ar', 'mobile-apps');
    const guide = { en: helpArea('en', 'mobile-apps'), ar: helpArea('ar', 'mobile-apps') };
    assert.deepEqual([...ids].sort(), Object.keys(en).sort(), 'every help entry of the area is a field on the page, and every field has an entry');
    for (const id of ids) {
      for (const [locale, tips] of [['en', en], ['ar', ar]] as const) {
        const tip = tips[id];
        assert.ok(tip?.label.trim() && tip.summary.trim(), `${id} has no ${locale} label or text`);
        assert.match(tip.href, /^\/help\/mobile-apps#[a-z0-9-]+$/, `${id}: "Learn more" opens its guide section`);
        const entry = guide[locale]!.settings.find((s) => s.id === id);
        assert.ok(entry?.what.trim() && entry.changes.trim(), `${id} has no ${locale} guide section`);
      }
      assert.notEqual(ar[id]!.summary, en[id]!.summary, `${id}: the Arabic text is translated`);
      const arPlain = ar[id]!.summary.replace(/[A-Za-z][A-Za-z0-9._-]*/g, '');
      assert.doesNotMatch(arPlain, /[0-9]/, `${id}: Arabic shows ٠–٩`);
    }
  });

  it('the fingerprint guide names both certificates and where Play Console shows them', () => {
    const entry = helpArea('en', 'mobile-apps')!.settings.find((s) => s.id === 'mobile.android.sha256Fingerprints')!;
    for (const words of ['Test and release', 'App integrity', 'App signing', 'App signing key certificate', 'Upload key certificate', 'SHA-256']) {
      assert.ok(entry.summary.includes(words) || entry.what.includes(words), `the fingerprint help names "${words}"`);
    }
  });
});
