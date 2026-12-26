import { stubModule, testRouter } from './support/next-navigation-stub';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { withI18n } from './support/render';
import { createTranslator } from '../src/i18n/translate';
import { AdminApiError } from '../src/lib/api/errors';
import { logger } from '../src/lib/logger';
import type { ServerErrorDetails } from '@al-ummah/shared-types';
import { assertNoElement } from './support/elements';

const theme = {
  id: 'fawanees', name: { en: 'Fawanees', ar: 'فوانيس' }, builtIn: true, kind: 'built-in',
  basedOn: null, latestVersion: null, draftUpdatedAt: null, versions: [], active: true,
};
const api = {
  getSiteThemeState: async () => ({ theme: theme.id }),
  getSiteThemeHistory: async () => [],
  listThemes: async () => ({ themes: [theme] }),
};
const i18n = { getI18n: async () => ({ locale: 'en', t: createTranslator('en') }) };
const reporter = { reportAdminServerError: async (_error: unknown, _details: ServerErrorDetails) => {} };
stubModule('@/lib/errors/server', reporter);
stubModule('@/lib/api/admin', api);
stubModule('@/lib/auth', { getAdminSession: async () => ({ user: { role: 'admin' } }) });
stubModule('@/i18n/server', i18n);

for (const locale of ['en', 'ar'] as const) {
  it(`keeps the library help and recovers a failed theme read on Retry (${locale})`, async (t) => {
    const translate = createTranslator(locale);
    t.mock.method(i18n, 'getI18n', async () => ({ locale, t: translate }));
    const failure = new AdminApiError('Service unavailable', 503);
    const listThemes = t.mock.method(api, 'listThemes');
    listThemes.mock.mockImplementationOnce(async () => { throw failure; });
    t.mock.method(logger, 'error', () => {});
    const report = t.mock.method(reporter, 'reportAdminServerError', async () => {});

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/site-theme' });
    for (const key of ['window', 'document', 'HTMLElement', 'Node', 'Event'] as const) {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
    }
    Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
    const { createRoot } = await import('react-dom/client');
    const { default: SiteThemePage } = await import('../src/app/(protected)/site-theme/page');
    const root = createRoot(document.body);
    const renderPage = async () => root.render(withI18n(await SiteThemePage(), locale));
    t.mock.method(testRouter, 'refresh', renderPage);
    t.after(async () => {
      await React.act(() => root.unmount());
      dom.window.close();
    });

    await React.act(renderPage);
    const library = document.querySelector('[data-testid="theme-library"]');
    assert.ok(library);
    assert.equal(library.getAttribute('data-help-card'), 'site-theme.library');
    assert.equal(library.querySelector('h2')?.textContent, translate('themeBuilder.title'));
    assert.ok(document.querySelector('[data-testid="site-theme-options"]'));
    assert.ok(document.querySelector('[data-testid="site-theme-history-empty"]'));
    const alert = library.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.ok(alert.textContent?.includes(translate('themeBuilder.loadFailed')));
    const retry = alert.querySelector('button');
    assert.ok(retry);
    assert.equal(retry.textContent, translate('common.retry'));
    assert.deepEqual(report.mock.calls.map(call => call.arguments), [[failure, {
      kind: 'fetch', route: '/site-theme', method: 'GET', status: 503, extra: { endpoint: '/api/themes' },
    }]]);

    await React.act(() => retry.click());
    assert.equal(listThemes.mock.callCount(), 2);
    assertNoElement(library.querySelector('[role="alert"]'));
    assert.ok(library.querySelector('[data-testid="theme-row-fawanees"]')?.textContent?.includes(theme.name[locale]));
    assert.equal(report.mock.callCount(), 1);
  });
}
