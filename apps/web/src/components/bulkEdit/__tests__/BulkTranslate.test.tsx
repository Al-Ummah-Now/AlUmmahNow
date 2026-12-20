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
const row = (videoId: string, source: string, translation: string, current = ''): BulkTranslateRow => ({ videoId, name: { en: source, ar: current }, title: { source, current, translation } });
const AR = 'bulk-translate-title-ar';

let run: BulkTranslateRun;
let rows: BulkTranslateRow[];
const calls = (action: BulkTranslateRequest['action']) => mockTranslate.mock.calls.map(([r]) => r as BulkTranslateRequest).filter((r) => r.action === action);
const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
const open = (list = videos) => render(<BulkEditPanel open onOpenChange={jest.fn()} videos={list} />);
/** Change title, only the Arabic one, from the other language */
const openTranslate = async (list = videos) => {
  open(list);
  await click('bulk-edit-tick-title');
  if ((screen.getByTestId('rename-lang-en') as HTMLInputElement).checked) await click('rename-lang-en');
  if (!(screen.getByTestId('rename-lang-ar') as HTMLInputElement).checked) await click('rename-lang-ar');
  await click('rename-mode-translate-ar');
};
const rowIn = (preview: string, id: string) => within(screen.getAllByTestId(`${preview}-row`).find((r) => r.getAttribute('data-id') === id)!);
const rowOf = (id: string) => rowIn('bulk-edit-preview', id);
const input = (id: string) => rowOf(id).getByTestId('bulk-edit-preview-translation');
const apply = async () => { await click('bulk-edit-review'); await click('bulk-edit-apply'); };
const sent = () => mockBulkEdit.mock.calls.map(([r]) => r);

beforeEach(() => {
  mockLang = 'en';
  localStorage.clear();
  if (!globalThis.crypto.randomUUID) Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => '00000000-0000-4000-8000-000000000000' });
  mockBulkEdit.mockReset();
  mockUndo.mockReset();
  mockTranslate.mockReset();
  mockBulkEdit.mockImplementation(async ({ ids }: { ids: string[] }) => ({ results: ids.map((videoId) => ({ videoId, success: true, changed: true })) }));
  run = { id: 'job', status: 'done', from: 'en', to: 'ar', fields: ['title'], replace: false, items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'ready' }, { videoId: 'v4', title: 'quran' }] };
  rows = [row('v1', 'Lesson one', 'الدرس الأول'), row('v3', 'Lesson three', 'الدرس الثالث'), row('v4', 'Lesson four', '')];
  mockTranslate.mockImplementation(async (r: BulkTranslateRequest) => (r.action === 'rows' ? { rows: rows.filter((x) => r.ids.includes(x.videoId)) } : { run }));
  registerTranslator(async (text) => text);
});
afterEach(() => act(() => registerTranslator(null)));

describe('Bulk edit: translate from the other language', () => {
  it('is one of the ways to rename, only while translation is on and for one channel', async () => {
    act(() => registerTranslator(null));
    const { rerender } = open();
    await click('bulk-edit-tick-title');
    await click('bulk-edit-tick-description');
    expect(screen.queryByTestId('rename-mode-translate-en')).toBeNull();
    expect(screen.getByTestId('rename-mode-swap-en')).toBeInTheDocument();
    act(() => registerTranslator(async (text) => text));
    expect(screen.queryByTestId('bulk-edit-modes')).toBeNull();
    expect(screen.getByLabelText('Translate from the other language', { selector: '[data-testid="rename-mode-translate-en"]' })).toBeInTheDocument();
    expect(screen.getByTestId('rename-mode-remove-extension-en')).toBeInTheDocument();
    expect(screen.getByTestId('bulk-edit-desc-en-translate')).toBeInTheDocument();
    rerender(<BulkEditPanel open onOpenChange={jest.fn()} videos={[...videos, { id: 'x', title: 'x', channelId: 'other' }]} />);
    expect(screen.queryByTestId('rename-mode-translate-en')).toBeNull();
  });

  it('fills only empty titles by default, previews each one editable, and saves nothing before Apply', async () => {
    mockBulkEdit.mockResolvedValue({ results: [{ videoId: 'v1', success: true, changed: true }, { videoId: 'v3', success: false, code: 'changed_since' }] });
    mockUndo.mockResolvedValue({ results: [{ videoId: 'v1', success: true, changed: true }] });
    await openTranslate();
    expect(screen.getByTestId(`${AR}-eligible`)).toHaveTextContent('3 titles to translate');
    expect(rowOf('v2').getByTestId('bulk-edit-preview-state')).toHaveTextContent('Already written');
    expect(screen.getByTestId('bulk-edit-review')).toBeDisabled();
    expect(screen.queryByText(/never mixed/)).toBeNull();
    await click(`${AR}-start`);
    expect(calls('start')[0]).toMatchObject({ channelId: 'ch', ids: ['v1', 'v3', 'v4'], from: 'en', fields: ['title'], replace: false });

    expect(rowOf('v1').getByTestId('bulk-edit-preview-source')).toHaveTextContent('Lesson one');
    expect(input('v1')).toHaveValue('الدرس الأول');
    expect(input('v1')).toHaveAttribute('dir', 'rtl');
    expect(input('v1')).toHaveAttribute('lang', 'ar');
    expect(input('v1')).toHaveAccessibleName('Arabic title of “Lesson one”');
    expect(rowOf('v1').getByTestId('bulk-edit-preview-label')).toHaveTextContent('Machine translation');
    expect(rowOf('v4').getByTestId('bulk-edit-preview-note')).toHaveTextContent('never machine-translated');
    expect(screen.getByTestId('bulk-edit-preview-summary')).toHaveAttribute('data-videos', '2');

    fireEvent.change(input('v1'), { target: { value: 'الدرس ١' } });
    expect(rowOf('v1').getByTestId('bulk-edit-preview-label')).toHaveTextContent('Edited');
    expect(mockBulkEdit).not.toHaveBeenCalled();

    await apply();
    expect(sent()[0]).toMatchObject({ ids: ['v1', 'v3'], changes: {}, perVideo: { v1: { title: { ar: 'الدرس ١' } }, v3: { title: { ar: 'الدرس الثالث' } } } });
    expect(sent()[0].perVideo.v1.translation).toEqual({ title: { ar: { onlyEmpty: true } } });
    expect(await screen.findByTestId('bulk-edit-reasons')).toHaveTextContent('Already has a title or description in this language (1)');
    // One was not saved: the run is still there to finish
    expect(localStorage.getItem('studio-bulk-translate:ch:title:ar')).toBe('job');
    await click('bulk-edit-undo');
    expect(mockUndo.mock.calls[0][1]).toEqual(['v1']);
  });

  it('is applied together with other fields, which reach every selected video', async () => {
    await openTranslate();
    await click(`${AR}-start`);
    await click('bulk-edit-tick-comments');
    await apply();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ ids: ['v1', 'v2', 'v3', 'v4'], changes: { commentSettings: 'on' } });
    expect(Object.keys(sent()[0].perVideo)).toEqual(['v1', 'v3']);
  });

  it('asks before replacing existing translations, and keeps "only empty" when refused', async () => {
    await openTranslate();
    await click(`${AR}-replace`);
    expect(screen.getByText('Replace existing translations?')).toBeInTheDocument();
    expect(screen.getByText(/undo it for 24 hours/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Only empty ones' })); });
    expect(screen.getByTestId(`${AR}-only-empty`)).toBeChecked();
    await click(`${AR}-replace`);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Replace' })); });
    expect(screen.getByTestId(`${AR}-eligible`)).toHaveAttribute('data-count', '4');
    run = { ...run, replace: true, items: [{ videoId: 'v2', title: 'ready' }] };
    rows = [row('v2', 'Lesson two', 'درس ٢', 'الدرس الثاني')];
    await click(`${AR}-start`);
    expect(calls('start')[0]).toMatchObject({ replace: true, ids: ['v1', 'v2', 'v3', 'v4'] });
    expect(rowOf('v2').getByTestId('bulk-edit-preview-replaces')).toHaveTextContent('Replaces: الدرس الثاني');
    await apply();
    expect(sent()[0].perVideo).toEqual({ v2: { title: { ar: 'درس ٢' }, translation: { title: { ar: { onlyEmpty: false } } } } });
  });

  it('leaves an unticked video out of the translation', async () => {
    await openTranslate();
    fireEvent.click(rowOf('v3').getByTestId('bulk-edit-preview-include'));
    await click(`${AR}-start`);
    expect(calls('start')[0]).toMatchObject({ ids: ['v1', 'v4'] });
  });

  it('translates descriptions from Arabic to English, on their own', async () => {
    run = { ...run, from: 'ar', to: 'en', fields: ['description'], items: [{ videoId: 'v5', description: 'ready' }] };
    rows = [{ videoId: 'v5', name: { en: '', ar: 'درس' }, description: { source: 'وصف', current: '', translation: 'Description' } }];
    open([{ id: 'v5', title: 'درس', description: 'وصف', channelId: 'ch' }, { id: 'v6', title: 'Other', channelId: 'ch' }]);
    await click('bulk-edit-tick-description');
    await click('bulk-edit-desc-en-translate');
    expect(screen.queryByTestId('bulk-edit-desc-en-text')).toBeNull();
    expect(screen.getByTestId('bulk-translate-description-en-eligible')).toHaveTextContent(/^1 description to translate$/);
    expect(screen.getByTestId('bulk-edit-review')).toBeDisabled();
    await click('bulk-translate-description-en-start');
    expect(calls('start')[0]).toMatchObject({ from: 'ar', fields: ['description'], ids: ['v5'] });
    expect(rowIn('bulk-edit-desc-preview', 'v5').getByTestId('bulk-edit-desc-preview-translation')).toHaveValue('Description');
    await apply();
    expect(sent()[0]).toMatchObject({ ids: ['v5'], changes: {} });
    expect(sent()[0].perVideo).toEqual({ v5: { description: { en: 'Description' }, translation: { description: { en: { onlyEmpty: true } } } } });
  });

  it('shows what waits only as Queued, continues by itself, and applies what is ready', async () => {
    jest.useFakeTimers();
    try {
      run = { ...run, status: 'working', items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'queued' }] };
      await openTranslate();
      await click(`${AR}-start`);
      expect(rowOf('v3').getByTestId('bulk-edit-preview-state')).toHaveTextContent(/^Queued$/);
      expect(screen.getByTestId('bulk-edit-preview-summary')).toHaveAttribute('data-videos', '1');
      expect(screen.getByTestId(AR).textContent).not.toMatch(/limit|budget|allowance|quota|today|tomorrow|paused/i);
      run = { ...run, status: 'done', items: run.items.map((i) => ({ ...i, title: 'ready' as const })) };
      await act(async () => { await jest.advanceTimersByTimeAsync(2100); });
      expect(input('v3')).toHaveValue('الدرس الثالث');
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
    await click(`${AR}-start`);
    expect(rowOf('v3').getByTestId('bulk-edit-preview-note')).toHaveTextContent('Couldn’t translate this');
    run = { ...run, status: 'done', items: [{ videoId: 'v1', title: 'ready' }, { videoId: 'v3', title: 'ready' }] };
    rows = [rows[0]!, row('v3', 'Lesson three', 'الدرس الثالث')];
    await click(`${AR}-retry`);
    expect(calls('retry')).toEqual([{ action: 'retry', channelId: 'ch', jobId: 'job' }]);
    expect(input('v3')).toHaveValue('الدرس الثالث');
  });

  it('offers an unfinished run when the panel opens, keeps edits, and forgets it once everything is saved', async () => {
    localStorage.setItem('studio-bulk-translate:ch:title:ar', 'job');
    open();
    await waitFor(() => expect(screen.getByTestId(`${AR}-earlier`)).toBeInTheDocument());
    await click(`${AR}-resume`);
    expect(screen.getByTestId('rename-mode-translate-ar')).toBeChecked();
    expect(screen.getByTestId('rename-lang-en')).not.toBeChecked();
    fireEvent.change(input('v1'), { target: { value: 'عنواني' } });
    await click(`${AR}-again`);
    await click(`${AR}-resume`);
    expect(input('v1')).toHaveValue('عنواني');
    fireEvent.change(input('v4'), { target: { value: 'الدرس الرابع' } });
    await apply();
    expect(Object.keys(sent()[0].perVideo)).toEqual(['v1', 'v3', 'v4']);
    expect(localStorage.getItem('studio-bulk-translate:ch:title:ar')).toBeNull();
  });

  it('discards an unfinished run', async () => {
    localStorage.setItem('studio-bulk-translate:ch:title:ar', 'job');
    open();
    await waitFor(() => expect(screen.getByTestId(`${AR}-earlier`)).toBeInTheDocument());
    await click(`${AR}-discard`);
    expect(localStorage.getItem('studio-bulk-translate:ch:title:ar')).toBeNull();
    expect(screen.queryByTestId(`${AR}-earlier`)).toBeNull();
  });

  it('finishes an earlier run on videos outside the selection, which get only their translation', async () => {
    localStorage.setItem('studio-bulk-translate:ch:title:ar', 'job');
    open([videos[0]!]);
    await waitFor(() => expect(screen.getByTestId(`${AR}-earlier`)).toBeInTheDocument());
    await click(`${AR}-resume`);
    expect(input('v3')).toHaveValue('الدرس الثالث');
    await click('bulk-edit-tick-comments');
    await apply();
    expect(sent().map((r) => [r.ids, r.changes])).toEqual([[['v1'], { commentSettings: 'on' }], [['v3'], {}]]);
    expect(mockBulkEdit.mock.calls[1][1]).toEqual({ channelId: 'ch' });
  });

  it('keeps a title that is too long out of Apply', async () => {
    await openTranslate();
    await click(`${AR}-start`);
    fireEvent.change(input('v1'), { target: { value: 'ا'.repeat(1001) } });
    expect(rowOf('v1').getByText('Over 1,000 characters')).toBeInTheDocument();
    await apply();
    expect(sent()[0].ids).toEqual(['v3']);
  });

  it('speaks Arabic with Arabic digits and plurals', async () => {
    mockLang = 'ar';
    await openTranslate();
    expect(screen.getByLabelText('ترجمة من اللغة الأخرى', { selector: '[data-testid="rename-mode-translate-ar"]' })).toBeChecked();
    expect(screen.getByTestId(`${AR}-eligible`)).toHaveTextContent('٣ عناوين للترجمة');
    await click(`${AR}-start`);
    expect(screen.getByTestId(`${AR}-counts`)).toHaveTextContent('ترجمتان للمراجعة');
    expect(screen.getByTestId(AR).textContent).not.toMatch(/[0-9]/);
  });

  it('never names the site’s limits, budget or pauses, here or for title suggestions', () => {
    const words = /limit|budget|allowance|quota|paused|tomorrow|الحد اليومي|ميزانية|متوقف|غدًا|نفدت/i;
    for (const lang of ['en', 'ar']) {
      expect(JSON.stringify(bulkTranslateText(lang))).not.toMatch(words);
      for (const code of ['budget_spent', 'daily_limit', 'translation_paused', 'feature_off']) expect(captionTitleErrorText(lang, code, 503)).not.toMatch(words);
    }
  });
});

describe('Bulk edit: swap English and Arabic', () => {
  const mixed: BulkPanelVideo[] = [
    { id: 'right', title: 'Fasting', titleLocalized: { en: 'Fasting', ar: 'الصيام' }, description: 'About fasting', channelId: 'ch' },
    { id: 'both', title: 'درس في الصبر', titleLocalized: { en: 'درس في الصبر', ar: 'On patience' }, description: 'وصف الدرس', channelId: 'ch' },
    { id: 'one', title: 'الصلاة', channelId: 'ch' },
    { id: 'latin', title: 'Zakah', channelId: 'ch' },
  ];

  it('is suggested for titles in the wrong field, ticks and marks only those, and swaps both languages at once', async () => {
    mockUndo.mockResolvedValue({ results: [] });
    open(mixed);
    await click('bulk-edit-tick-title');
    const suggestion = screen.getByTestId('bulk-edit-suggest-swap-title');
    expect(suggestion).toHaveTextContent('2 videos seem to have their titles in the wrong language field.');
    await act(async () => { fireEvent.click(within(suggestion).getByRole('button')); });
    expect(screen.queryByTestId('bulk-edit-suggest-swap-title')).toBeNull();
    for (const l of ['en', 'ar']) {
      expect(screen.getByTestId(`rename-mode-swap-${l}`)).toBeChecked();
      expect(screen.getByTestId(`rename-lang-${l}`)).toBeChecked();
    }
    expect(rowOf('both').getByText('Arabic in the English field')).toBeInTheDocument();
    expect(rowOf('both').getByText('English in the Arabic field')).toBeInTheDocument();
    expect(screen.getAllByTestId('bulk-edit-preview-row').map((r) => [r.getAttribute('data-id'), r.getAttribute('data-excluded')])).toEqual([['both', 'false'], ['one', 'false'], ['right', 'true'], ['latin', 'true']]);
    expect(rowOf('one').getAllByTestId('bulk-edit-preview-after').map((x) => x.textContent)).toEqual(['(empty)', 'الصلاة']);

    // One that isn't detected can be ticked by hand
    fireEvent.click(rowOf('latin').getByTestId('bulk-edit-preview-include'));
    await apply();
    expect(sent()[0]).toMatchObject({ ids: ['both', 'one', 'latin'], changes: {} });
    expect(sent()[0].perVideo).toEqual({
      both: { title: { en: 'On patience', ar: 'درس في الصبر' }, swap: { title: true } },
      one: { title: { en: '', ar: 'الصلاة' }, swap: { title: true } },
      latin: { title: { en: '', ar: 'Zakah' }, swap: { title: true } },
    });
    expect(mockTranslate).not.toHaveBeenCalled();
    await click('bulk-edit-undo');
    expect(mockUndo.mock.calls[0][1]).toEqual(['both', 'one', 'latin']);
  });

  it('swaps descriptions too, and changes nothing else', async () => {
    open(mixed);
    await click('bulk-edit-tick-description');
    await click('bulk-edit-desc-en-swap');
    expect(screen.getByTestId('bulk-edit-desc-ar-swap')).toBeChecked();
    expect(screen.queryByTestId('bulk-edit-desc-en-text')).toBeNull();
    await apply();
    expect(sent()[0]).toMatchObject({ ids: ['both'], changes: {} });
    expect(sent()[0].perVideo).toEqual({ both: { description: { en: '', ar: 'وصف الدرس' }, swap: { description: true } } });
  });

  it('says so when nothing looks misplaced, and leaves every row for the creator to tick', async () => {
    open([mixed[0]!, mixed[3]!]);
    await click('bulk-edit-tick-title');
    expect(screen.queryByTestId('bulk-edit-suggest-swap-title')).toBeNull();
    await click('rename-mode-swap-en');
    expect(screen.getByTestId('rename-swap-hint-en')).toHaveTextContent('None of these look like they’re in the wrong field');
    expect(screen.getByTestId('bulk-edit-review')).toBeDisabled();
  });

  it('leaving the swap in one language leaves it in the other', async () => {
    open(mixed);
    await click('bulk-edit-tick-title');
    await click('rename-mode-swap-en');
    await click('rename-mode-case-en');
    expect(screen.getByTestId('rename-lang-ar')).not.toBeChecked();
    await click('rename-lang-ar');
    expect(screen.getByTestId('rename-mode-swap-ar')).not.toBeChecked();
    await click('rename-mode-swap-ar');
    await click('rename-lang-ar');
    expect(screen.getByTestId('rename-mode-swap-en')).not.toBeChecked();
  });
});
