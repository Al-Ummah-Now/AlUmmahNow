/**
 * Captions & translation (components/captions/CaptionSettingsView): a budget no admin has set says
 * so with its value ("Default ($100 a month), not set"), the waiting and failed counts open
 * Operations › Captions jobs on the matching tab (Retry is there), and the oldest-first rule is said.
 */
import './support/next-navigation-stub';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { JSDOM } from 'jsdom';
import { CAPTION_SETTING_PATHS, defaultCaptionSettings, type CaptionSettingSource } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import type { CaptionSettingsView as View } from '../src/lib/api/captions';
import { CAPTION_TABS, type CaptionTab } from '../src/app/(protected)/captions-settings/tabs';

(globalThis as unknown as { React: unknown }).React = React;

// The server actions, stubbed in the require cache before the component loads: render tests never save
const require = Module.createRequire(__filename);
const id = require.resolve('../src/lib/api/captions');
const stub = new Module(id);
stub.filename = id;
stub.loaded = true;
stub.exports = { saveCaptionSettings: async () => ({ ok: true }), listQuranEditions: async () => ({ ok: true, data: { editions: [] } }), setQuranEdition: async () => ({ ok: true }), resetQuranEdition: async () => ({ ok: true }) };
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
async function render(v: View, locale: 'en' | 'ar' = 'en', tabs: readonly CaptionTab[] = CAPTION_TABS, canManage = true): Promise<string> {
  const { I18nProvider } = await import('../src/i18n/I18nProvider');
  const { CaptionSettingsProvider, CaptionSettingsTab } = await import('../src/components/captions/CaptionSettingsView');
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  const page = React.createElement(CaptionSettingsProvider, { view: v, canManage }, ...tabs.map((tab) => React.createElement(CaptionSettingsTab, { key: tab, tab })));
  return renderToStaticMarkup(React.createElement(Provider, { locale, theme: 'dark' }, page) as never);
}
/** The text of one element of the rendered page, read by a DOM parser */
const text = (html: string, testId: string) => new JSDOM(html).window.document.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;

describe('Captions & translation page', () => {
  it('a budget no admin has set says "Default ($100 a month), not set"; other unset values say "Default, not set"', async () => {
    const html = await render(view());
    assert.equal(defaults.monthlyBudgetUsd, 100);
    assert.equal(text(html, 'source-monthlyBudgetUsd'), 'Default ($100 a month), not set');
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
    assert.ok(html.includes(en.captionSettings.failedSome.replace('{count}', '63')));
    assert.ok(html.includes(en.captionSettings.budgetOrder.replace(/’/g, '&#x27;')) || html.includes(en.captionSettings.budgetOrder));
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

  it('money keeps its cents ($31.40, not $31.4) and whole dollars stay whole ($100)', async () => {
    const spend = { day: '2026-12-20', month: '2026-12', captions: { todayUsd: 1.2734, monthUsd: 31.4 }, inline: { todayUsd: 0, monthUsd: 0.5 } };
    const html = await render(view({ spend }), 'en', ['budget', 'translation']);
    assert.equal(text(html, 'caption-budget-month'), '$31.40 of $100');
    assert.equal(text(html, 'caption-budget-today'), '$1.2734');
    assert.match(text(html, 'translation-deepl-price')!, /\$27\.50 /);
  });

  it('in Arabic: the default with its value, Arabic digits, and no «فيديو»', async () => {
    const html = await render(view(), 'ar');
    assert.match(text(html, 'source-monthlyBudgetUsd')!, /^افتراضي \(.+\)، لم يُحدَّد$/);
    assert.ok(html.includes('٦٣'));
    assert.ok(!ar.captionSettings.budgetOrder.includes('فيديو'));
  });
});
