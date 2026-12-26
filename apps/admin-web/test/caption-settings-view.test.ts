/**
 * Captions & translation (components/captions/CaptionSettingsView): a budget no admin has set says
 * so with its value ("Default ($100.00 a month), not set"), the waiting and failed counts open
 * Operations › Captions jobs on the matching tab (Retry is there), and the oldest-first rule is said.
 * Every amount is to the cent with the exact amount in its tooltip, counts from 1,000 are compact
 * («١٨٢٫٣ ألف»), the DeepL line matches the key that is set, and each card has one related list.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { CAPTION_SETTING_PATHS, defaultCaptionSettings, type CaptionSettingSource, type DeeplKeyView } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import type { CaptionSettingsView as View } from '../src/lib/api/captions';
import { CAPTION_TABS, type CaptionTab } from '../src/app/(protected)/captions-settings/tabs';
import { saveEndsPageProblems } from './support/save-ends-page';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

// The server actions, stubbed in the require cache before the component loads: render tests never save
const require = Module.createRequire(__filename);
const id = require.resolve('../src/lib/api/captions');
const stub = new Module(id);
stub.filename = id;
stub.loaded = true;
stub.exports = { saveCaptionSettings: async () => ({ ok: true }), getCaptionResumeRun: async () => ({ ok: false, status: 404, error: 'x' }), listQuranEditions: async () => ({ ok: true, data: { editions: [] } }), setQuranEdition: async () => ({ ok: true }), resetQuranEdition: async () => ({ ok: true }) };
require.cache[id] = stub;

const defaults = defaultCaptionSettings({ ENVIRONMENT: 'production' });
const view = (over: Partial<View> = {}): View => ({
  settings: defaults,
  sources: Object.fromEntries(CAPTION_SETTING_PATHS.map((p) => [p, { kind: 'default' } as CaptionSettingSource])) as View['sources'],
  deeplKeyBound: false,
  environment: { deeplKey: 'missing', environment: 'production' },
  waitingBudget: { total: 585, translate: 585, oldest: '2026-12-01T00:00:00.000Z' },
  failedJobs: { total: 63 },
  defaults,
  spend: null,
  editions: [],
  translations30d: [],
  audit: [],
  ...over,
});

/** Renders tabs of the page in one CaptionSettingsProvider (the area's layout keeps it): every tab by default */
async function render(v: View, locale: 'en' | 'ar' = 'en', tabs: readonly CaptionTab[] = CAPTION_TABS, canManage = true, canManageDeeplKey = false): Promise<string> {
  const { I18nProvider } = await import('../src/i18n/I18nProvider');
  const { CaptionSettingsProvider, CaptionSettingsTab } = await import('../src/components/captions/CaptionSettingsView');
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const page = React.createElement(CaptionSettingsProvider, { view: v, canManage, canManageDeeplKey }, ...tabs.map((tab) => React.createElement(CaptionSettingsTab, { key: tab, tab })));
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'dark' }, page) as never);
}
/** The page as a DOM, without the tooltip bubbles (their text is not on the page until one opens) */
function dom(html: string): Document {
  const doc = new JSDOM(html).window.document;
  for (const pop of doc.querySelectorAll('[data-testid="tip-pop"]')) pop.remove();
  return doc;
}
/** The text of one element of the rendered page as it shows, tooltips left out */
const text = (html: string, testId: string) => dom(html).querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;
/** The tooltip texts (CompactCount, Money) inside `testId`, joined by " | "; null when it has none */
const tip = (html: string, testId: string) => {
  const host = new JSDOM(html).window.document.querySelector(`[data-testid="${testId}"]`);
  const pops = [...(host?.querySelectorAll('[data-testid="tip-pop"]') ?? [])].map((p) => p.textContent);
  return pops.length ? pops.join(' | ') : null;
};
const deeplKey = (over: Partial<DeeplKeyView> = {}): DeeplKeyView => ({ set: true, last4: 'a1fx', plan: 'free', updatedBy: null, updatedByName: 'Admin', updatedAt: '2026-12-12T09:28:00.000Z', test: { ok: true, code: 'ok', characterCount: 182_340, characterLimit: 500_000, at: '2026-12-20T08:00:00.000Z' }, source: 'admin', ...over });

describe('Captions & translation page', () => {
  it('a budget no admin has set says "Default ($100.00 a month), not set"; other unset values say "Default, not set"', async () => {
    const html = await render(view());
    assert.equal(defaults.monthlyBudgetUsd, 100);
    assert.equal(text(html, 'source-monthlyBudgetUsd'), 'Default ($100.00 a month), not set');
    assert.match(text(html, 'source-budgetDailyShare')!, /^Default \(.*30.*\), not set$/);
    assert.equal(text(html, 'source-budgetDailyShare')!.match(/default/gi)!.length, 1, 'says “default” once');
    assert.equal(text(html, 'source-model'), en.captionSettings.sourceDefault);
    assert.match(html, /data-testid="source-monthlyBudgetUsd"[^>]*data-source="default"/);
  });

  it('a budget an admin set says who and when, not "Default"', async () => {
    const html = await render(view({ sources: { ...view().sources, monthlyBudgetUsd: { kind: 'admin', by: null, at: '2026-12-05T15:00:00.000Z' } as unknown as CaptionSettingSource } }));
    assert.match(html, /data-testid="source-monthlyBudgetUsd"[^>]*data-source="admin"/);
    assert.doesNotMatch(text(html, 'source-monthlyBudgetUsd') ?? '', /Default/);
  });

  it('waiting and failed jobs open Operations › Captions jobs on their tab, where Retry is', async () => {
    const html = await render(view());
    assert.match(html, /data-testid="caption-budget-waiting-link"[^>]*href="\/operations\/caption-jobs\?filter=waiting_budget"|href="\/operations\/caption-jobs\?filter=waiting_budget"[^>]*data-testid="caption-budget-waiting-link"/);
    assert.match(html, /href="\/operations\/caption-jobs\?filter=failed"[^>]*data-testid="caption-budget-failed-link"|data-testid="caption-budget-failed-link"[^>]*href="\/operations\/caption-jobs\?filter=failed"/);
    assert.equal(text(html, 'caption-budget-failed')!.split(en.captionSettings.failedOpen)[0].trim(), en.captionSettings.failedSome.replace('{count}', '63'));
    // The order: people first, bulk capped at 80% (shared-types CAPTION_PERSON_RESERVE_SHARE), then oldest first
    const order = en.captionSettings.budgetOrder.replace('{share}', '80%');
    assert.ok(html.includes(order.replace(/’/g, '&#x27;')) || html.includes(order));
    // No failed jobs: no line
    assert.doesNotMatch(await render(view({ failedJobs: { total: 0 } })), /caption-budget-failed/);
  });

  it('the daily limit choices are short enough for the closed control at 390 px (never cut off)', async () => {
    for (const [locale, html] of [['en', await render(view())], ['ar', await render(view(), 'ar')]] as const) {
      // The admin Select: a button with each label stacked (truncated when too wide) and a listbox of the same labels
      const labels = [...new JSDOM(html).window.document.querySelectorAll('[data-testid="caption-daily-share-list"] [role="option"]')].map((o) => o.textContent ?? '');
      assert.ok(labels.length >= 4, locale);
      // About 300 px of text fits beside the chevron at 390 px: at most 26 characters at the field's size
      for (const label of labels) assert.ok(label.length <= 26, `${locale}: "${label}" is ${label.length} characters`);
    }
  });

  it('every amount is to the cent ($2.00, $1.27, $31.40 of $60.00), the exact amount in its tooltip', async () => {
    const spend = { day: '2026-12-20', month: '2026-12', captions: { todayUsd: 1.2734, monthUsd: 31.4 }, inline: { todayUsd: 0.0412, monthUsd: 0.87 } };
    const settings = { ...defaults, monthlyBudgetUsd: 60 };
    const html = await render(view({ spend, settings, deeplKey: deeplKey({ plan: 'pro', last4: 'b2c3', test: null }) }));
    assert.equal(text(html, 'caption-budget-allowance'), '$2.00');
    assert.equal(text(html, 'caption-budget-month'), '$31.40 of $60.00');
    assert.equal(text(html, 'caption-budget-today'), '$1.27');
    assert.equal(tip(html, 'caption-budget-today'), '$1.2734');
    assert.equal(tip(html, 'caption-budget-allowance'), null, 'a whole-cent amount has no tooltip');
    assert.match(text(html, 'inline-budget-stats')!, /spent today \$0\.04, this month \$0\.87/);
    assert.match(tip(html, 'inline-budget-stats')!, /\$0\.0412/);
    // A price under a cent a minute is shown an hour at a time: $0.000513 a minute is $0.03 an hour, exact in the tooltip
    assert.match(text(html, 'transcription-model-price')!, /\$0\.03 per audio hour/);
    assert.match(tip(html, 'transcription-model-price')!, /\$0\.03078/);
    // Every amount on every tab has exactly two decimals
    const shown = [...dom(html).body.textContent!.matchAll(/\$\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0]);
    assert.ok(shown.length >= 10, `${shown.length} amounts`);
    for (const amount of shown) assert.match(amount, /\.\d{2}$/, amount);
  });

  it('the DeepL line matches the key that is set: Free its monthly allowance, Pro its price, none no price', async () => {
    const plan = (html: string) => dom(html).querySelector('[data-testid="translation-deepl-plan"]');
    const tabs = ['translation'] as const;
    // Free (ends in :fx): the allowance DeepL reported, compact, and no per-character price
    const free = await render(view({ deeplKeyBound: true, environment: { deeplKey: 'bound', environment: 'production' }, deeplKey: deeplKey() }), 'en', tabs);
    assert.equal(plan(free)!.getAttribute('data-plan'), 'free');
    assert.equal(plan(free)!.textContent, 'Key: DeepL API Free, 500K characters a month at no charge.');
    assert.doesNotMatch(plan(free)!.textContent!, /\$/);
    assert.equal(plan(free)!.querySelector('a')!.getAttribute('href'), '/captions-settings/deepl-key', 'the plan opens the DeepL key tab');
    // Pro: the price per million characters
    const pro = await render(view({ deeplKeyBound: true, environment: { deeplKey: 'bound', environment: 'production' }, deeplKey: deeplKey({ plan: 'pro', last4: 'b2c3' }) }), 'en', tabs);
    assert.equal(plan(pro)!.getAttribute('data-plan'), 'pro');
    assert.equal(plan(pro)!.textContent, 'Key: DeepL API Pro, $27.50 per million characters.');
    // Free before its first test: the allowance without a number, still no price
    const untested = await render(view({ deeplKeyBound: true, environment: { deeplKey: 'bound', environment: 'production' }, deeplKey: deeplKey({ test: null }) }), 'en', tabs);
    assert.equal(plan(untested)!.textContent, 'Key: DeepL API Free, a monthly character allowance at no charge.');
    // Bound in the environment: no plan known, both named
    const bound = await render(view({ deeplKeyBound: true, environment: { deeplKey: 'bound', environment: 'production' }, deeplKey: deeplKey({ set: false, last4: null, plan: null, test: null, source: 'binding' }) }), 'en', tabs);
    assert.equal(plan(bound)!.getAttribute('data-plan'), 'unknown');
    assert.match(plan(bound)!.textContent!, /plan not known.*\$27\.50.*monthly allowance/);
    // No key: no plan line; the hint says there is no key and links to the key card
    const none = await render(view({ deeplKey: deeplKey({ set: false, last4: null, plan: null, test: null, source: null }) }), 'en', tabs);
    assertNoElement(plan(none));
    assert.ok(dom(none).querySelector('[data-testid="deepl-no-key-link"]'));
    // The old "DeepL key: set." line is gone: the key card says it
    assertNoElement(dom(free).querySelector('[data-testid="translation-deepl-key"]'));
    // Arabic: «٥٠٠ ألف حرف», Arabic digits, no Latin digits
    const freeAr = await render(view({ deeplKeyBound: true, environment: { deeplKey: 'bound', environment: 'production' }, deeplKey: deeplKey() }), 'ar', tabs);
    assert.match(plan(freeAr)!.textContent!, /٥٠٠\u00a0ألف حرف شهريًا/);
  });

  it('DeepL character counts are compact and cut («١٨٢٫٣ ألف من أصل ٥٠٠ ألف»), the exact count in the tooltip', async () => {
    const v = view({ deeplKeyBound: true, environment: { deeplKey: 'bound', environment: 'production' }, deeplKey: deeplKey() });
    const ar = await render(v, 'ar', ['deepl-key']);
    const line = text(ar, 'deepl-key-test-result')!;
    assert.match(line, /استُخدم ١٨٢٫٣\u00a0ألف من أصل ٥٠٠\u00a0ألف حرف في/);
    assert.doesNotMatch(line, /١٨٢٣٤٠|٥٠٠٠٠٠|[0-9]/);
    assert.equal(tip(ar, 'deepl-key-used'), null, 'the tooltip sits beside the count, not inside it');
    const doc = new JSDOM(ar).window.document;
    const pops = [...doc.querySelectorAll('[data-testid="deepl-key-test-result"] [data-testid="tip-pop"]')].map((p) => p.textContent);
    assert.ok(pops.some((p) => p?.includes('١٨٢٣٤٠')), `exact used count in a tooltip: ${pops.join(' | ')}`);
    assert.ok(pops.some((p) => p?.includes('٥٠٠٠٠٠')), 'exact limit in a tooltip');
    const en = await render(v, 'en', ['deepl-key']);
    assert.match(text(en, 'deepl-key-test-result')!, /182\.3K of 500K characters/);
  });

  it('the Translation card has one related-settings list: no repeats, no link to its own settings', async () => {
    const html = await render(view(), 'en', ['translation']);
    const card = dom(html).querySelector('#caption-translation')!;
    const lists = card.querySelectorAll('nav[aria-label="Related settings"]');
    assert.equal(lists.length, 1);
    const targets = [...lists[0].querySelectorAll('[data-target]')].map((a) => a.getAttribute('data-target'));
    const labels = [...lists[0].querySelectorAll('li')].map((li) => li.textContent);
    assert.ok(labels.length >= 8, `${labels.length} links`);
    assert.equal(new Set(labels).size, labels.length, `no repeats: ${labels.join(' | ')}`);
    assert.equal(targets.length, labels.length);
    assert.equal(new Set(targets).size, targets.length);
    assert.ok(!targets.includes('caption-translation') && !targets.includes('caption-deepl'), targets.join(' '));
    // DeepL's own relations are in it (its key, its cost line), next to the translation ones
    assert.ok(targets.includes('captions-deepl-key') || targets.some((t) => t!.includes('deepl')), targets.join(' '));
  });

  it('in Arabic: the default with its value, Arabic digits, and no «فيديو»', async () => {
    const html = await render(view(), 'ar');
    assert.match(text(html, 'source-monthlyBudgetUsd')!, /^افتراضي \(.+\)، لم يُحدَّد$/);
    assert.ok(html.includes('٦٣'));
    assert.ok(!ar.captionSettings.budgetOrder.includes('فيديو'));
    assert.ok(html.includes('٨٠٪'), 'the 80% share in Arabic digits');
  });

  describe('a tab ends at its Save (owner 2026-12-20)', () => {
    const fullView = () => view({ deeplKey: deeplKey(), translations30d: [{ kind: 'caption', requests: 386, items: 386, cached: 41 }], editions: [{ language: 'en', id: 20, name: 'Saheeh International', source: 'platform' }] } as Partial<View>);
    for (const tab of CAPTION_TABS) {
      for (const locale of ['en', 'ar'] as const) {
        it(`${tab} (${locale}): nothing renders below its Save`, async () => {
          const doc = dom(await render(fullView(), locale, [tab], true, true));
          assert.deepEqual(saveEndsPageProblems(doc.body), []);
        });
      }
    }
    it('every form tab and the DeepL key tab have exactly one Save row; the 30-day usage sits above the budget form', async () => {
      for (const tab of ['budget', 'transcription', 'translation', 'titles', 'deepl-key', 'quran'] as const) {
        const doc = dom(await render(fullView(), 'en', [tab], true, true));
        assert.equal(doc.querySelectorAll('[data-save-bar]').length, 1, tab);
      }
      const budget = dom(await render(fullView(), 'en', ['budget'], true, true));
      const usage = budget.querySelector('[data-testid="translation-usage"]')!;
      const save = budget.querySelector('[data-testid="caption-settings-save"]')!;
      assert.ok(usage.compareDocumentPosition(save) & 4, 'the usage table comes before Save');
      const translation = dom(await render(fullView(), 'en', ['translation'], true, true));
      assertNoElement(translation.querySelector('[data-testid="deepl-key"]'), 'the key card is its own tab');
      assert.ok(dom(await render(fullView(), 'en', ['deepl-key'], true, true)).querySelector('[data-testid="deepl-key-save"]'));
    });
    it('the check flags a card or a control below Save', () => {
      const doc = new JSDOM('<main><form><input><div data-save-bar><button>Save</button></div><p role="status">Saved.</p></form><section><h2>Key</h2><button>Save key</button></section></main>').window.document;
      const problems = saveEndsPageProblems(doc.body);
      assert.ok(problems.some((p) => p.includes('"Key"')), problems.join('\n'));
      assert.ok(problems.some((p) => p.startsWith('control after Save: <button')), problems.join('\n'));
      const ok = new JSDOM('<main><form><input><div data-save-bar><button>Save</button></div><p role="status">Saved.</p></form></main>').window.document;
      assert.deepEqual(saveEndsPageProblems(ok.body), []);
    });
  });

  it('a save that adds budget says what the wake did, from its record: started and still waiting, never just the count that waited', async () => {
    const { resumeNoticeAfterSave, resumeNoticeFromRun, ResumeNoticeText } = await import('../src/components/captions/CaptionSettingsView');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
    // Nothing waited, or the budget did not grow: plain "Saved."
    assert.equal(resumeNoticeAfterSave(undefined), null);
    assert.equal(resumeNoticeAfterSave({ id: null, waiting: 0, queued: false }), null);
    // 732 waited and the wake is queued: "starting" until its first round reports, not "732 being started"
    assert.deepEqual(resumeNoticeAfterSave({ id: 'r1', waiting: 732, queued: true }), { kind: 'starting' });
    assert.deepEqual(resumeNoticeAfterSave({ id: null, waiting: 5, queued: false }), { kind: 'failed' });
    assert.deepEqual(resumeNoticeFromRun({ state: 'queued', started: 0, stillWaiting: null }), { kind: 'starting' });
    assert.deepEqual(resumeNoticeFromRun({ state: 'running', started: 20, stillWaiting: 712 }), { kind: 'ran', started: 20, stillWaiting: 712 });
    assert.deepEqual(resumeNoticeFromRun({ state: 'done', started: 3, stillWaiting: 0 }), { kind: 'ran', started: 3, stillWaiting: 0 });
    assert.deepEqual(resumeNoticeFromRun({ state: 'failed', started: 0, stillWaiting: null }), { kind: 'failed' });
    const show = (resume: Parameters<typeof ResumeNoticeText>[0]['resume'], locale: 'en' | 'ar') =>
      dom(renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'dark' }, React.createElement(ResumeNoticeText, { resume })) as never)).body;
    const ran = show({ kind: 'ran', started: 20, stillWaiting: 712 }, 'en');
    assert.equal(ran.textContent, `${en.captionSettings.savedResumed.replace('{started}', '20').replace('{left}', '712')} ${en.captionSettings.savedResumeOpen}`);
    assert.equal(ran.querySelector('a')?.getAttribute('href'), '/operations/caption-jobs?filter=waiting_budget');
    assert.equal(show({ kind: 'ran', started: 3, stillWaiting: 0 }, 'en').textContent, `${en.captionSettings.savedResumedAll.replace('{started}', '3')} ${en.captionSettings.savedResumeOpen}`);
    assert.equal(show({ kind: 'starting' }, 'en').textContent, en.captionSettings.savedResuming);
    assertNoElement(show({ kind: 'starting' }, 'en').querySelector('a'));
    assert.ok(show({ kind: 'slow' }, 'en').querySelector('a'));
    // Arabic: Arabic digits, no Latin
    const arText = show({ kind: 'ran', started: 20, stillWaiting: 712 }, 'ar').textContent!;
    assert.ok(arText.includes('٢٠') && arText.includes('٧١٢'), arText);
    assert.doesNotMatch(arText, /[0-9A-Za-z]/);
  });

  it('the save notice sits right under Save and is the last thing on the tab', async () => {
    const html = await render(view(), 'en', ['budget']);
    const doc = dom(html);
    const bar = doc.querySelector('[data-save-bar]')!;
    assert.equal(bar.lastElementChild?.getAttribute('data-testid'), 'caption-settings-saved');
  });
});
