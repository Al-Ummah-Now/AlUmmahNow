import './support/next-navigation-stub';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import * as React from 'react';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { DownloadsVisibilitySection } from '../src/components/app-config/DownloadsVisibilitySection';
import type { AppReleasesView } from '../src/lib/api/appConfig';

const req = createRequire(__filename);
req.cache[req.resolve('../src/lib/api/appConfig')] = {
  id: req.resolve('../src/lib/api/appConfig'),
  filename: req.resolve('../src/lib/api/appConfig'),
  loaded: true,
  exports: {
    markStoreAvailable: async () => ({ ok: true, data: {} }),
    refreshAppReleases: async () => ({ ok: true, data: {} }),
    saveDownloadsVisibility: async () => ({ ok: true, data: {} }),
  },
} as unknown as NodeJS.Module;
const { ReleasesPanel } = req('../src/components/app-config/ReleasesPanel') as typeof import('../src/components/app-config/ReleasesPanel');
const { VersionList } = req('../src/components/app-config/VersionList') as typeof import('../src/components/app-config/VersionList');

(globalThis as unknown as { React: unknown }).React = React;

const sampleView: AppReleasesView = {
  updatedAt: '2026-12-02T12:00:00Z',
  entries: {
    'viewer/windows/stable': {
      app: 'viewer',
      platform: 'windows',
      channel: 'stable',
      repo: 'AlUmmahNowDesktop',
      version: '0.1.0-preview.1',
      tag: 'v0.1.0-preview.1',
      publishedAt: '2026-12-01T10:00:00Z',
      notes: { en: 'Desktop preview', ar: 'معاينة سطح المكتب' },
      signed: false,
      private: false,
      url: 'https://github.com/Al-Ummah-Now/AlUmmahNowDesktop/releases/tag/v0.1.0-preview.1',
      stores: [],
      artifacts: [{ app: 'viewer', platform: 'windows', kind: 'msi' }],
    },
    'viewer/android/stable': {
      app: 'viewer',
      platform: 'android',
      channel: 'stable',
      repo: 'AlUmmahNowAndroid',
      version: '2026.11.11',
      tag: 'v2026.11.11',
      publishedAt: '2026-11-11T12:00:00Z',
      notes: { en: 'Android release', ar: 'إصدار أندرويد' },
      signed: false,
      private: false,
      url: null,
      stores: ['play'],
      artifacts: [],
    },
  },
  appStore: {},
  keys: {},
  quarantined: [],
  availability: {},
  downloadsVisibility: { 'viewer/windows': true },
};

function render(locale: 'en' | 'ar') {
  const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, theme: 'dark' },
      React.createElement(DownloadsVisibilitySection, {
        view: sampleView,
        visibility: sampleView.downloadsVisibility ?? {},
        busy: false,
        onToggle: () => {},
      }),
    ),
  );
}

describe('ReleasesPanel public download visibility controls', () => {
  it('renders per-app, per-platform toggles in English without exposing admin or store-only ios/ipados', () => {
    const html = render('en');
    assert.match(html, /data-testid="app-downloads-visibility"/);
    assert.match(html, /data-testid="downloads-vis-viewer-windows"[^>]*checked=""/);
    assert.match(html, /data-testid="downloads-vis-viewer-android"/);
    assert.doesNotMatch(html, /data-testid="downloads-vis-viewer-android"[^>]*checked=""/);
    assert.doesNotMatch(html, /data-testid="downloads-vis-app-admin"/);
    assert.doesNotMatch(html, /data-testid="downloads-vis-viewer-ios"/);
    assert.doesNotMatch(html, /data-testid="downloads-vis-viewer-ipados"/);
  });

  it('keeps version identifiers verbatim with 0–9 inside <bdi dir="ltr"> in Arabic', () => {
    const html = render('ar');
    assert.match(html, /<bdi dir="ltr">0\.1\.0-preview\.1<\/bdi>/);
    assert.match(html, /<bdi dir="ltr">2026\.11\.11<\/bdi>/);
    assert.doesNotMatch(html, /٠\.١\.٠-preview\.١/);
    assert.doesNotMatch(html, /٢٠٢٦\.١١\.١١/);
  });

  it('derives ReleasesPanel channel column using resolveDownloadChannel (Preview / معاينة for prereleases)', () => {
    const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
    const releasesView: AppReleasesView = {
      ...sampleView,
      entries: {
        'viewer/windows/stable': { ...sampleView.entries['viewer/windows/stable'], prerelease: true },
        'studio/linux/stable': {
          ...sampleView.entries['viewer/windows/stable'],
          app: 'studio',
          platform: 'linux',
          channel: 'stable',
          version: '2026.11.11',
          tag: 'v2026.11.11',
          prerelease: true,
          signed: true,
        },
        'viewer/android/stable': { ...sampleView.entries['viewer/android/stable'], prerelease: false },
      },
    };
    const renderTable = (locale: 'en' | 'ar') =>
      renderToStaticMarkup(
        React.createElement(
          Provider,
          { locale, theme: 'dark' },
          React.createElement(ReleasesPanel, {
            initial: releasesView,
            versions: {},
            canEdit: false,
            onEdit: () => {},
          }),
        ),
      );
    const enHtml = renderTable('en');
    assert.match(enHtml, /data-target="viewer\/windows\/stable"[\s\S]*?data-testid="app-releases-channel">.*?Preview<\/td>/);
    assert.match(enHtml, /data-target="studio\/linux\/stable"[\s\S]*?data-testid="app-releases-channel">.*?Preview<\/td>/);
    assert.match(enHtml, /data-target="viewer\/android\/stable"[\s\S]*?data-testid="app-releases-channel">.*?Stable<\/td>/);

    const arHtml = renderTable('ar');
    assert.match(arHtml, /data-target="viewer\/windows\/stable"[\s\S]*?data-testid="app-releases-channel">.*?معاينة<\/td>/);
    assert.match(arHtml, /data-target="studio\/linux\/stable"[\s\S]*?data-testid="app-releases-channel">.*?معاينة<\/td>/);
    assert.match(arHtml, /data-target="viewer\/android\/stable"[\s\S]*?data-testid="app-releases-channel">.*?المستقرة<\/td>/);
  });

  it('keeps all versions verbatim (0-9) inside <bdi dir="ltr"> in Arabic across ReleasesPanel and VersionList while dates stay ٠–٩', () => {
    const Provider = I18nProvider as unknown as React.FC<{ locale: string; theme: string; children?: React.ReactNode }>;
    const view: AppReleasesView = {
      ...sampleView,
      entries: {
        'viewer/windows/stable': { ...sampleView.entries['viewer/windows/stable'], prerelease: true },
        'studio/linux/stable': {
          ...sampleView.entries['viewer/windows/stable'],
          app: 'studio',
          platform: 'linux',
          channel: 'stable',
          version: '2026.11.11',
          tag: 'v2026.11.11',
          prerelease: true,
          signed: true,
        },
        'studio/android/stable': {
          ...sampleView.entries['viewer/android/stable'],
          app: 'studio',
          platform: 'android',
          channel: 'stable',
          version: '1.2.0',
          tag: 'v1.2.0',
          prerelease: false,
          stores: ['amazon'],
        },
      },
      appStore: {
        'net.alummahnow.viewer.mac': { version: '2026.10.05', url: 'https://apps.apple.com/app/id1', checkedAt: '2026-12-01T00:00:00Z' },
      },
      availability: {
        'studio/android/amazon': '1.1.0',
      },
    };
    const arReleasesHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale: 'ar', theme: 'dark' },
        React.createElement(ReleasesPanel, {
          initial: view,
          versions: { 'viewer/windows': { minimumVersion: '0.0.9' } },
          canEdit: true,
          onEdit: () => {},
        }),
      ),
    );
    for (const v of ['0.1.0-preview.1', '2026.11.11', '1.2.0', '0.0.9', '1.1.0']) {
      assert.ok(arReleasesHtml.includes(`<bdi dir="ltr"`) && arReleasesHtml.includes(`>${v}</bdi>`), `Expected verbatim <bdi dir="ltr">${v}</bdi>`);
    }
    for (const bad of ['٠.١.٠-preview.١', '٢٠٢٦.١١.١١', '١.٢.٠', '٠.٠.٩', '١.١.٠']) {
      assert.ok(!arReleasesHtml.includes(bad), `Unexpected localized version digits: ${bad}`);
    }
    assert.match(arReleasesHtml, /٢٠٢٦/, 'Expected Arabic numerals in rendered release dates');

    const drafts = [
      {
        id: 'ver_1',
        app: 'viewer',
        platform: 'windows',
        channel: '' as const,
        minimumVersion: '0.1.0',
        latestVersion: '0.1.0-preview.1',
        storeUrl: '',
        messageEn: 'Please update.',
        messageAr: 'يرجى التحديث.',
        notesOverrides: [{ id: 'n1', version: '2026.11.11', en: 'Notes', ar: 'ملاحظات' }],
      },
    ];
    const readOnlyVersionsHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale: 'ar', theme: 'dark' },
        React.createElement(VersionList, {
          drafts,
          onChange: () => {},
          problems: [],
          readOnly: true,
        }),
      ),
    );
    assert.ok(readOnlyVersionsHtml.includes('<bdi dir="ltr">0.1.0</bdi>'));
    assert.ok(readOnlyVersionsHtml.includes('<bdi dir="ltr">2026.11.11</bdi>'));
    assert.ok(!readOnlyVersionsHtml.includes('٠.١.٠'));
    assert.ok(!readOnlyVersionsHtml.includes('٢٠٢٦.١١.١١'));

    const editVersionsHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale: 'ar', theme: 'dark' },
        React.createElement(VersionList, {
          drafts,
          onChange: () => {},
          problems: [],
          readOnly: false,
        }),
      ),
    );
    assert.ok(editVersionsHtml.includes('<bdi dir="ltr" class="py-2 font-mono text-fg">0.1.0-preview.1</bdi>'));
    assert.ok(!editVersionsHtml.includes('٠.١.٠-preview.١'));
  });
});
