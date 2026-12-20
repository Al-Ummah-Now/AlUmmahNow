import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BulkTranslateRequest, BulkTranslateRow, BulkTranslateRun } from '@al-ummah/shared-types';
import { BulkEditPanel, type BulkPanelVideo } from '../BulkEditPanel';
import { registerTranslator } from '@/lib/i18n/translate-text';
import { captionTitleErrorText } from '@/lib/caption-title-text';
import { bulkTranslateText } from '@/lib/bulk-translate-text';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar'
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));
const mockBulkEdit = jest.fn();
const mockUndo = jest.fn();
jest.mock('@/lib/api/videos', () => ({
  bulkEditVideos: (...args: unknown[]) => mockBulkEdit(...args),
  undoBulkEdit: (...args: unknown[]) => mockUndo(...args),
}));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn() }));
jest.mock('@/hooks/useCreatorAccess', () => ({
  useCreatorAccess: () => ({ status: 'ready', access: { canUpload: true, canCreateChannel: true, termsAccepted: true } }),
  acceptCreatorTerms: jest.fn(),
  markCreatorTermsRequired: jest.fn(),
}));
jest.mock('@/lib/api/playlists', () => ({ getPlaylistById: jest.fn(), reorderPlaylistVideos: jest.fn() }));
const mockTranslate = jest.fn();
jest.mock('@/lib/api/bulk-translate', () => ({ bulkTranslate: (...args: unknown[]) => mockTranslate(...args) }));

const videos: BulkPanelVideo[] = [
  { id: 'v1', title: 'Lesson one', channelId: 'ch' },
  { id: 'v2', title: 'Lesson two', titleLocalized: { en: 'Lesson two', ar: 'الدرس الثاني' }, channelId: 'ch' },
  { id: 'v3', title: 'Lesson three', channelId: 'ch' },
  { id: 'v4', title: 'Lesson four', channelId: 'ch' },
];
const row = (videoId: string, source: string, translation: string, current = ''): BulkTranslateRow => ({ videoId, title: { source, current, translation } });

let run: BulkTranslateRun;
let rows: BulkTranslateRow[];
const calls = (action: BulkTranslateRequest['action']) => mockTranslate.mock.calls.map(([r]) => r as BulkTranslateRequest).filter((r) => r.action === action);
const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
const openTranslate = async (list = videos) => {
  render(<BulkEditPanel open onOpenChange={jest.fn()} videos={list} />);
  await click('bulk-edit-mode-translate');
};
const rowOf = (id: string) => within(screen.getAllByTestId('bulk-translate-row').find((r) => r.getAttribute('data-id') === id)!);

describe('Bulk edit: Translate titles', () => {
  beforeEach(() => {
    mockLang = 'en';
    localStorage.clear();
    if (!globalThis.crypto.randomUUID) Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => '00000000-0000-4000-8000-000000000000' });
    mockBulkEdit.mockReset();
    mockUndo.mockReset();
    mockTranslate.mockReset();
    run = { id: 'job', status: 'done', from: 'en', to: 'ar', descriptions: false, replace: false, items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'ready' }, { videoId: 'v4', title: 'quran' }] };
    rows = [row('v1', 'Lesson one', 'الدرس الأول'), row('v3', 'Lesson three', 'الدرس الثالث'), row('v4', 'Lesson four', '')];
    mockTranslate.mockImplementation(async (r: BulkTranslateRequest) => (r.action === 'rows' ? { rows: rows.filter((x) => r.ids.includes(x.videoId)) } : { run }));
    registerTranslator(async (text) => text);
  });
  afterEach(() => act(() => registerTranslator(null)));

  it('is offered only while translation is on, for one channel', () => {
    act(() => registerTranslator(null));
    const { rerender } = render(<BulkEditPanel open onOpenChange={jest.fn()} videos={videos} />);
    expect(screen.queryByTestId('bulk-edit-modes')).toBeNull();
    act(() => registerTranslator(async (text) => text));
    expect(screen.getByTestId('bulk-edit-modes')).toBeInTheDocument();
    rerender(<BulkEditPanel open onOpenChange={jest.fn()} videos={[...videos, { id: 'x', title: 'x', channelId: 'other' }]} />);
    expect(screen.queryByTestId('bulk-edit-modes')).toBeNull();
  });

  it('fills only empty titles by default, previews each one editable, and saves nothing before Apply', async () => {
    mockBulkEdit.mockResolvedValue({ results: [{ videoId: 'v1', success: true, changed: true }, { videoId: 'v3', success: false, code: 'changed_since' }] });
    mockUndo.mockResolvedValue({ results: [{ videoId: 'v1', success: true, changed: true }] });
    await openTranslate();
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveTextContent('3 titles to translate');
    await click('bulk-translate-start');
    expect(calls('start')[0]).toMatchObject({ channelId: 'ch', ids: ['v1', 'v3', 'v4'], from: 'en', descriptions: false, replace: false });

    expect(rowOf('v1').getByTestId('bulk-translate-source-title')).toHaveTextContent('Lesson one');
    const title = rowOf('v1').getByTestId('bulk-translate-title');
    expect(title).toHaveValue('الدرس الأول');
    expect(title).toHaveAttribute('dir', 'rtl');
    expect(title).toHaveAttribute('lang', 'ar');
    expect(rowOf('v1').getByTestId('bulk-translate-label')).toHaveTextContent('Machine translation');
    expect(rowOf('v4').getByTestId('bulk-translate-note')).toHaveTextContent('never machine-translated');
    expect(rowOf('v4').getByTestId('bulk-translate-include')).toBeDisabled();
    expect(screen.getByTestId('bulk-translate-apply')).toHaveTextContent('Apply to 2 videos');

    fireEvent.change(title, { target: { value: 'الدرس ١' } });
    expect(rowOf('v1').getByTestId('bulk-translate-label')).toHaveTextContent('Edited');
    expect(mockBulkEdit).not.toHaveBeenCalled();

    await click('bulk-translate-apply');
    expect(mockBulkEdit.mock.calls[0][0]).toMatchObject({
      ids: ['v1', 'v3'],
      changes: {},
      perVideo: {
        v1: { title: { ar: 'الدرس ١' }, translation: { from: 'en', onlyEmpty: true } },
        v3: { title: { ar: 'الدرس الثالث' }, translation: { from: 'en', onlyEmpty: true } },
      },
    });
    expect(await screen.findByTestId('bulk-edit-reasons')).toHaveTextContent('Already has a title or description in this language (1)');
    await click('bulk-edit-undo');
    expect(mockUndo.mock.calls[0][1]).toEqual(['v1']);
  });

  it('asks before replacing existing translations, and keeps "only empty" when refused', async () => {
    await openTranslate();
    await click('bulk-translate-replace');
    expect(screen.getByText('Replace existing translations?')).toBeInTheDocument();
    expect(screen.getByText(/undo it for 24 hours/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Only empty ones' })); });
    expect(screen.getByTestId('bulk-translate-only-empty')).toBeChecked();
    await click('bulk-translate-replace');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace' })); });
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveAttribute('data-count', '4');
    await click('bulk-translate-start');
    expect(calls('start')[0]).toMatchObject({ replace: true, ids: ['v1', 'v2', 'v3', 'v4'] });
  });

  it('translates Arabic to English, descriptions too', async () => {
    run = { ...run, from: 'ar', to: 'en', descriptions: true, items: [{ videoId: 'v5', title: 'ready', description: 'ready' }] };
    rows = [{ videoId: 'v5', title: { source: 'درس', current: '', translation: 'Lesson' }, description: { source: 'وصف', current: '', translation: 'Description' } }];
    mockBulkEdit.mockResolvedValue({ results: [{ videoId: 'v5', success: true, changed: true }] });
    await openTranslate([{ id: 'v5', title: 'درس', description: 'وصف', channelId: 'ch' }]);
    await click('bulk-translate-from-ar');
    await click('bulk-translate-descriptions');
    await click('bulk-translate-start');
    expect(calls('start')[0]).toMatchObject({ from: 'ar', descriptions: true, ids: ['v5'] });
    expect(screen.getByTestId('bulk-translate-title')).toHaveAttribute('dir', 'ltr');
    await click('bulk-translate-apply');
    expect(mockBulkEdit.mock.calls[0][0].perVideo).toEqual({ v5: { title: { en: 'Lesson' }, description: { en: 'Description' }, translation: { from: 'ar', onlyEmpty: true } } });
  });

  it('counts titles and descriptions that need a translation, and sends only those videos', async () => {
    const list: BulkPanelVideo[] = [
      { id: 'a', title: 'One', description: 'About one', channelId: 'ch' },
      { id: 'b', title: 'Two', titleLocalized: { en: 'Two', ar: 'اثنان' }, description: 'About two', channelId: 'ch' },
      { id: 'c', title: 'Three', channelId: 'ch' },
      { id: 'd', title: 'Four', titleLocalized: { en: 'Four', ar: 'أربعة' }, channelId: 'ch' },
    ];
    const first = render(<BulkEditPanel open onOpenChange={jest.fn()} videos={list} />);
    await click('bulk-edit-mode-translate');
    expect(screen.getByRole('group', { name: 'Existing translations' })).toBeInTheDocument();
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveTextContent(/^2 titles to translate$/);
    await click('bulk-translate-descriptions');
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveTextContent(/^2 titles and 2 descriptions to translate$/);
    await click('bulk-translate-start');
    expect(calls('start')[0]).toMatchObject({ ids: ['a', 'b', 'c'], descriptions: true });
    first.unmount();

    mockLang = 'ar';
    localStorage.clear();
    await openTranslate([...list, { id: 'e', title: 'Five', description: 'About five', channelId: 'ch' }]);
    await click('bulk-translate-descriptions');
    expect(screen.getByRole('group', { name: 'الترجمات الموجودة' })).toBeInTheDocument();
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveTextContent(/^٣ عناوين و٣ أوصاف للترجمة$/);
  });

  it('counts descriptions alone when no title needs one, and nothing at all', async () => {
    await openTranslate([{ id: 'b', title: 'Two', titleLocalized: { en: 'Two', ar: 'اثنان' }, description: 'About two', channelId: 'ch' }]);
    expect(screen.getByTestId('bulk-translate-start')).toBeDisabled();
    await click('bulk-translate-descriptions');
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveTextContent(/^1 description to translate$/);
    expect(screen.getByTestId('bulk-translate-start')).toBeEnabled();
  });

  it('shows what waits only as Queued, continues by itself, and applies what is ready', async () => {
    jest.useFakeTimers();
    try {
      run = { ...run, status: 'working', items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'queued' }] };
      await openTranslate();
      await click('bulk-translate-start');
      expect(rowOf('v3').getByTestId('bulk-translate-queued')).toHaveTextContent(/^Queued$/);
      expect(screen.getByTestId('bulk-translate-apply')).toHaveTextContent('Apply to 1 video');
      expect(screen.getByTestId('bulk-translate-run').textContent).not.toMatch(/limit|budget|allowance|quota|today|tomorrow|paused/i);
      run = { ...run, status: 'done', items: run.items.map((i) => ({ ...i, title: 'ready' as const })) };
      await act(async () => { await jest.advanceTimersByTimeAsync(2100); });
      expect(rowOf('v3').getByTestId('bulk-translate-title')).toHaveValue('الدرس الثالث');
      const polls = calls('status').length;
      await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
      expect(calls('status')).toHaveLength(polls);
    } finally {
      jest.useRealTimers();
    }
  });

  it('retries only what failed', async () => {
    run = { ...run, status: 'failed', items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'failed' }] };
    rows = [rows[0]!, row('v3', 'Lesson three', '')];
    await openTranslate();
    await click('bulk-translate-start');
    expect(rowOf('v3').getByTestId('bulk-translate-note')).toHaveTextContent('Couldn’t translate this');
    run = { ...run, status: 'done', items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'ready' }] };
    rows = [rows[0]!, row('v3', 'Lesson three', 'الدرس الثالث')];
    await click('bulk-translate-retry');
    expect(calls('retry')).toEqual([{ action: 'retry', channelId: 'ch', jobId: 'job' }]);
    expect(rowOf('v3').getByTestId('bulk-translate-title')).toHaveValue('الدرس الثالث');
  });

  it('offers an unfinished run again, and keeps the edits when leaving the review', async () => {
    localStorage.setItem('studio-bulk-translate:ch', 'job');
    await openTranslate();
    await click('bulk-translate-resume');
    fireEvent.change(rowOf('v1').getByTestId('bulk-translate-title'), { target: { value: 'عنواني' } });
    await click('bulk-translate-back');
    await click('bulk-translate-resume');
    expect(rowOf('v1').getByTestId('bulk-translate-title')).toHaveValue('عنواني');
    await click('bulk-translate-back');
    await click('bulk-translate-discard');
    expect(localStorage.getItem('studio-bulk-translate:ch')).toBeNull();
    expect(screen.queryByTestId('bulk-translate-earlier')).toBeNull();
  });

  it('keeps a title that is too long out of Apply', async () => {
    await openTranslate();
    await click('bulk-translate-start');
    fireEvent.change(rowOf('v1').getByTestId('bulk-translate-title'), { target: { value: 'ا'.repeat(101) } });
    expect(rowOf('v1').getByTestId('bulk-translate-note')).toHaveTextContent('Longer than 100 characters');
    expect(screen.getByTestId('bulk-translate-apply')).toHaveTextContent('Apply to 1 video');
  });

  it('speaks Arabic with Arabic digits and plurals', async () => {
    mockLang = 'ar';
    await openTranslate();
    expect(screen.getByTestId('bulk-translate-eligible')).toHaveTextContent('٣ عناوين للترجمة');
    await click('bulk-translate-start');
    expect(screen.getByTestId('bulk-translate-apply')).toHaveTextContent('تطبيق على مرئيين');
    await waitFor(() => expect(screen.getByTestId('bulk-translate-counts').textContent).not.toMatch(/[0-9]/));
  });

  it('never names the site’s limits, budget or pauses, here or for title suggestions', () => {
    const words = /limit|budget|allowance|quota|paused|tomorrow|الحد اليومي|ميزانية|متوقف|غدًا|نفدت/i;
    for (const lang of ['en', 'ar']) {
      expect(Object.values(bulkTranslateText(lang)).join('\n')).not.toMatch(words);
      for (const code of ['budget_spent', 'daily_limit', 'translation_paused', 'feature_off']) expect(captionTitleErrorText(lang, code, 503)).not.toMatch(words);
    }
  });
});
