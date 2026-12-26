/**
 * A choice made on a page is in its address: leaving the page and opening that address again shows the same thing, in
 * both languages, and the default choice adds nothing to it. And the link back from a page that opens from anywhere.
 */
import { stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { BULK_TRANSCRIBE_STATES, BULK_TRANSCRIBE_STATUS_PAGE, type BulkTranscribeRun, type DuplicateGroup, type PaymentProviderConfig } from '@al-ummah/shared-types';
import type { ThemePackage } from '@al-ummah/theme-packages';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { createTranslator } from '../src/i18n/translate';
import { lastOutside, rememberAddress } from '../src/lib/list/return-trail';

const LANGUAGES = [['en', en], ['ar', ar]] as const;
const el = (component: unknown, props: object = {}) => React.createElement(component as React.FC<object>, props);
const settle = (ms = 5) => React.act(async () => new Promise((done) => setTimeout(done, ms)));
const query = () => window.location.search;
const pressed = (page: { q: (id: string) => HTMLElement | null }, id: string) => page.q(id)?.getAttribute('aria-pressed') ?? page.q(id)?.getAttribute('data-value');

stubModule('../../src/lib/api/i18n', {
  getTranslations: async () => ({ translations: { common: { save: 'Save it', close: 'Close it' } } }),
  getI18nMetadata: async () => ({}),
  updateTranslations: async () => ({}),
});
let asked: unknown[] = [];
stubModule('../../src/lib/api/admin', {
  getTranscodeLogs: async (search: unknown) => {
    asked.push(search);
    return { ok: true, data: { lines: [], sources: { worker: 'ok', container: 'ok' } } };
  },
});
let pageLocale: 'en' | 'ar' = 'en';
stubModule('@/i18n/server', { getI18n: async () => ({ t: createTranslator(pageLocale), locale: pageLocale }) });
stubModule('@/lib/auth', { getAdminSession: async () => ({ user: { role: 'admin' } }) });
stubModule('@/components/auth-requests/UserAuthRequestsPanel', { UserAuthRequestsPanel: () => null });
stubModule('@/components/creators/UserCreatorTierPanel', { UserCreatorTierPanel: () => null });

let dom: JSDOM;
let answer: (url: URL) => unknown = () => null;
let page: Awaited<ReturnType<typeof mount>> | null = null;
const realFetch = globalThis.fetch;
before(() => {
  dom = openDom();
  Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} } });
  globalThis.fetch = (async (input: string) => {
    const result = answer(new URL(String(input), 'http://localhost'));
    return result ? Response.json({ success: true, result }) : Response.json({ success: false, error: 'gone' }, { status: 404 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  dom.window.close();
});
beforeEach(() => window.history.replaceState(null, '', '/'));
afterEach(async () => {
  await page?.unmount();
  page = null;
});

async function open(element: React.ReactElement, locale: 'en' | 'ar') {
  await page?.unmount();
  page = await mount(element, locale);
  await settle();
  return page;
}
async function choose(id: string, value: string) {
  await page!.click(id);
  await React.act(async () => page!.container.querySelector<HTMLElement>(`[data-testid="${id}-list"] [role="option"][data-value="${value}"]`)!.click());
}

for (const [locale, words] of LANGUAGES) {
  describe(`leaving a page and coming back (${locale})`, () => {
    it('Translations: the search text', async () => {
      const { TranslationEditor } = await import('../src/app/(protected)/translations/components/TranslationEditor');
      const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
      const editor = () => React.createElement(QueryClientProvider, { client }, el(TranslationEditor, { availableLocales: ['en', 'ar'] }));
      const rows = () => [...page!.container.querySelectorAll('[data-testid="translation-row"]')].map((r) => r.getAttribute('data-key'));
      await open(editor(), locale);
      assert.equal(rows().length, 2);
      const entries = window.history.length;
      await page!.type('translation-search', 'close ');
      assert.equal(page!.q<HTMLInputElement>('translation-search')!.value, 'close ', 'a space at the end stays while typing');
      await page!.type('translation-search', 'close');
      assert.equal(query(), '?q=close');
      assert.equal(window.history.length, entries, 'no history entry for each letter');
      await open(editor(), locale);
      assert.equal(page!.q<HTMLInputElement>('translation-search')!.value, 'close');
      assert.deepEqual(rows(), ['close']);
      await page!.type('translation-search', '');
      assert.equal(query(), '');
      client.clear();
    });

    it('Payment providers: test or live', async () => {
      const { ProvidersPanel } = await import('../src/components/payments/ProvidersPanel');
      const panel = (mode: string) => el(ProvidersPanel, { providers: [{ id: 'paygood', enabled: false, mode, settings: {}, credentials: { apiKey: {}, webhookSecret: {} }, webhookUrl: 'https://x.example', missing: [], updatedAt: null, updatedBy: null } as unknown as PaymentProviderConfig], credentialStorage: true, canManage: true, onRefresh: async () => {} });
      const shown = () => ['test', 'live'].filter((mode) => page!.q<HTMLInputElement>(`payments-view-paygood-${mode}`)!.checked);
      await open(panel('test'), locale);
      await page!.click('payments-view-paygood-live');
      assert.equal(query(), '?paygoodMode=live');
      await open(panel('test'), locale);
      assert.deepEqual(shown(), ['live']);
      await page!.click('payments-view-paygood-test');
      assert.equal(query(), '', 'the mode it is in is the default');
      await open(panel('live'), locale);
      assert.deepEqual(shown(), ['live']);
      await page!.click('payments-view-paygood-test');
      await open(panel('live'), locale);
      assert.deepEqual(shown(), ['test']);
    });

    it('Transcode troubleshooting: what the logs were looked up for', async () => {
      asked = [];
      const { TranscodeTroubleshooting } = await import('../src/app/(protected)/media/TranscodeTroubleshooting');
      const status = { at: '2026-12-26T10:00:00.000Z', token: 'ok', enabled: true };
      const card = (focusVideo: string | null = null) => el(TranscodeTroubleshooting, { initial: { status, jobs: null, token: { set: true, last4: null, updatedAt: null, updatedBy: null, test: null } }, focusVideo, failures: {}, canSetToken: false });
      answer = () => ({ items: [{ kind: 'video', id: 'video-123', label: 'Baghdad', secondary: null, imageUrl: null }] });
      const load = () => page!.submit(page!.q('troubleshoot-logs-load')!.closest('form'));
      await open(card(), locale);
      await page!.type('troubleshoot-logs-filter-input', 'Baghdad');
      await settle(350);
      await page!.click('troubleshoot-logs-filter-option');
      assert.equal(query(), '', 'nothing is looked up yet');
      await choose('troubleshoot-logs-hours', '24');
      await load();
      assert.equal(query(), '?logs=video-123&logsHours=24');
      await open(card(), locale);
      assert.equal(asked.length, 1, 'log lines load only when asked for');
      await load();
      assert.deepEqual(asked[1], { q: 'video-123', hours: 24, source: 'all' });
      window.history.replaceState(null, '', '/?video=video-999');
      await open(card('video-999'), locale);
      await load();
      assert.equal(query(), '?video=video-999', 'the video the page is about is the default');
    });

    it('Theme editor: the mode being edited, and what the preview shows', async () => {
      const { ThemeEditor } = await import('../src/app/(protected)/site-theme/builder/ThemeEditor');
      const initial = JSON.parse(readFileSync(new URL('../../../packages/theme-packages/themes/fawanees/theme.json', import.meta.url), 'utf8')) as ThemePackage;
      const editor = () => el(ThemeEditor, { initial, assets: [], latestVersion: null, activeVersion: null, canEdit: true });
      const on = (...ids: string[]) => ids.map((id) => pressed(page!, id));
      await open(editor(), locale);
      assert.deepEqual(on('edit-mode-dark', 'preview-mode-dark', 'preview-page-home', `preview-lang-${locale}`), ['true', 'true', 'true', 'true']);
      await page!.click('edit-mode-light');
      assert.deepEqual(on('preview-mode-light'), ['true'], 'the preview follows the mode being edited');
      await page!.click('preview-page-watch');
      await page!.click('preview-mode-dark');
      await page!.click('preview-device-phone');
      await open(editor(), locale);
      assert.deepEqual(on('edit-mode-light', 'preview-page-watch', 'preview-mode-dark', 'preview-device-phone'), ['true', 'true', 'true', 'true']);
      for (const id of ['edit-mode-dark', 'preview-page-home', 'preview-device-desktop']) await page!.click(id);
      assert.equal(query(), '');
    });

    it('Duplicates: the opened group', async () => {
      const { DuplicateAdminBoard } = await import('../src/app/(protected)/videos/duplicates/DuplicateAdminBoard');
      const { duplicateStrings } = await import('../src/app/(protected)/videos/duplicates/strings');
      const t = duplicateStrings[locale];
      const video = { id: 'v1', title: 'Harbour', titleEn: 'Harbour', titleAr: 'الميناء', channelName: 'Nur', channelNameEn: 'Nur', channelNameAr: 'نور', thumbnailUrl: null, durationSeconds: 60, sizeBytes: null, views: 1, uploadedAt: '2026-12-01T00:00:00.000Z', captionLanguages: [], hasChapters: false, playlists: [], canRemove: true };
      const group = { id: 'g1', revision: 1, crossChannel: false, confidence: 'exact', members: [video], matches: [], suggestedKeeperId: 'v1', pinnedKeeperId: null } as unknown as DuplicateGroup;
      const row = { id: 'g1', confidence: 'exact', keeper: video, channels: [] };
      answer = (url) => url.pathname.endsWith('/groups/g1') ? group : url.pathname.endsWith('/groups') ? { items: [row], nextCursor: null, activeJobs: [], lastScannedAt: null, canBulkRemove: false } : null;
      const press = (label: string) => React.act(async () => [...page!.container.querySelectorAll('button')].find((b) => b.textContent === label)!.click());
      const title = () => page!.container.querySelector('h1')!.textContent;
      await open(el(DuplicateAdminBoard, { canDelete: true }), locale);
      await press(t.compare);
      await settle();
      assert.deepEqual([title(), query()], [t.compare, '?group=g1']);
      await open(el(DuplicateAdminBoard, { canDelete: true }), locale);
      assert.equal(title(), t.compare);
      await press(t.back);
      await settle();
      assert.deepEqual([title(), query()], [t.title, '']);
      window.history.replaceState(null, '', '/?group=gone');
      await open(el(DuplicateAdminBoard, { canDelete: true }), locale);
      assert.deepEqual([title(), query()], [t.title, ''], 'a group that is no longer there opens the list');
      assert.ok(page!.container.querySelector('[role="alert"]'));
    });

    it('Transcribe: the page of the last run, which itself comes from the server', async () => {
      const { TranscribeMissingPanel } = await import('../src/app/(protected)/channels/[id]/TranscribeMissingPanel');
      const counts = { ...(Object.fromEntries(BULK_TRANSCRIBE_STATES.map((s) => [s, 0])) as BulkTranscribeRun['counts']), ready: 25 };
      const run = (offset: number, total = 25): BulkTranscribeRun => ({ id: 'r1', status: 'succeeded', createdAt: '2026-12-20T10:00:00.000Z', language: 'auto', checking: false, total, counts, active: false, retryable: 0, nextOffset: null, items: [{ videoId: `v_${offset}`, title: `Video ${offset}`, state: 'ready', language: 'ar', error: null }] } as BulkTranscribeRun);
      const never = async () => ({ ok: false as const, status: 500, error: 'not called' });
      let total = 25;
      const read = async (_channel: string, _run: string, offset: number) => ({ ok: true as const, data: { run: run(offset, total) } });
      const panel = () => el(TranscribeMissingPanel, { channelId: 'ch_1', run: run(0, total), api: { preview: never, read, start: never, retry: never } });
      const next = () => [...page!.container.querySelectorAll('button')].find((b) => b.textContent === words.channels.transcribe.next)!;
      const second = `/videos/v_${BULK_TRANSCRIBE_STATUS_PAGE}`;
      const first = () => page!.container.querySelector('[data-testid="channel-transcribe-item"] a')!.getAttribute('href');
      await open(panel(), locale);
      await React.act(async () => next().click());
      assert.deepEqual([first(), query()], [second, '?transcribePage=2']);
      await open(panel(), locale);
      assert.equal(first(), second);
      total = 3;
      await open(panel(), locale);
      assert.deepEqual([first(), query()], ['/videos/v_0', ''], 'a shorter run has no such page');
    });

    it('a user\'s auth requests: back to the list as it was left', async () => {
      const { default: UserPage } = await import('../src/app/(protected)/auth-requests/users/[userId]/page');
      pageLocale = locale;
      const back = async () => {
        await open(await UserPage({ params: Promise.resolve({ userId: 'usr_1' }) }), locale);
        const link = page!.q('auth-requests-back')!;
        assert.equal(link.textContent, words.authRequests.title);
        return link.getAttribute('href');
      };
      window.sessionStorage.clear();
      assert.equal(await back(), '/auth-requests');
      for (const address of ['/auth-requests?status=rejected&offset=25', '/auth-requests/users/usr_1']) rememberAddress(address);
      assert.equal(await back(), '/auth-requests?status=rejected&offset=25');
    });

    it('the guide: back to the page it was opened from', async () => {
      const { BackToPage } = await import('../src/components/BackToPage');
      const link = () => el(BackToPage, { area: '/help', children: words.adminHelp.back });
      window.sessionStorage.clear();
      rememberAddress('/help');
      await open(link(), locale);
      assertNoElement(page!.q('back-to-page'));
      for (const address of ['/payments?tab=prices', '/help/glossary', '/help?q=tax']) rememberAddress(address);
      await open(link(), locale);
      assert.deepEqual([page!.q('back-to-page')!.getAttribute('href'), page!.q('back-to-page')!.textContent], ['/payments?tab=prices', words.adminHelp.back]);
    });
  });
}

it('the page before the guide is always one of this site', () => {
  assert.equal(lastOutside('/help', ['//evil.example', '/\\evil.example', 'https://evil.example/', '/x/..//evil.example', 'javascript:alert(1)', '/help/a', '/helpers?x=1']), '/helpers?x=1');
  assert.equal(lastOutside('/help', ['/help']), null);
});
