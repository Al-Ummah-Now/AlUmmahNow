import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
const mockReportError = jest.fn((..._a: unknown[]) => 'ref');
jest.mock('@/lib/errors/reporter', () => ({ reportError: (...a: unknown[]) => mockReportError(...a) }));
jest.mock('../captions/CaptionDraftsPanel', () => ({ __esModule: true, default: () => null }));
const mockModal = jest.fn((_props: { existingLanguages: string[] }) => null);
jest.mock('../SubtitleUploadModal', () => ({ __esModule: true, default: (p: { existingLanguages: string[] }) => mockModal(p) }));
const mockApi = { listSubtitles: jest.fn(), deleteSubtitle: jest.fn(), setDefaultSubtitle: jest.fn(), decidePendingSubtitle: jest.fn() };
jest.mock('@/lib/api/subtitles', () => ({
  listSubtitles: (...a: unknown[]) => mockApi.listSubtitles(...a),
  deleteSubtitle: (...a: unknown[]) => mockApi.deleteSubtitle(...a),
  setDefaultSubtitle: (...a: unknown[]) => mockApi.setDefaultSubtitle(...a),
  decidePendingSubtitle: (...a: unknown[]) => mockApi.decidePendingSubtitle(...a),
}));

import SubtitleUploadSection from '../SubtitleUploadSection';

const track = (source: 'creator' | 'machine', over: Record<string, unknown> = {}) => ({
  videoId: 'v1', language: 'en', source, note: source === 'machine' ? 'auto_translated' : null, edited: false, label: 'English', status: 'active', isDefault: source === 'creator', fileSize: 1200, uploadDate: '2026-11-20T00:00:00Z', url: 'u', ...over,
});
const pending = { id: 'op', language: 'en', format: 'srt', fileSize: 900, cues: 12, hash: 'h', addedAt: '2026-12-10T12:00:00Z', addedBy: 'admin' };
const both = { tracks: [track('creator'), track('machine')], pending: [] };

describe('SubtitleUploadSection: the creator\'s and the machine track of a language', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApi.listSubtitles.mockResolvedValue(both);
    for (const call of [mockApi.deleteSubtitle, mockApi.setDefaultSubtitle, mockApi.decidePendingSubtitle]) call.mockResolvedValue({ success: true, status: 200 });
  });

  it('shows each with its origin', async () => {
    mockApi.listSubtitles.mockResolvedValue({ tracks: [track('creator'), track('machine'), track('machine', { language: 'ar', note: 'auto_generated', edited: true })], pending: [] });
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    expect((await screen.findAllByTestId('subtitle-origin')).map((e) => e.textContent)).toEqual(['Uploaded', 'Auto-translated', 'Auto-generated, edited']);
    expect(screen.getByRole('group', { name: 'English, Auto-translated' })).toHaveTextContent('Set Default');
    // Uploading over the automatic Arabic track's language stays possible; English has its upload
    expect(mockModal).toHaveBeenLastCalledWith(expect.objectContaining({ existingLanguages: ['en'] }));
  });

  it('makes either the default and deletes the one chosen, then reads the list again', async () => {
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    const machine = await screen.findByRole('group', { name: 'English, Auto-translated' });
    fireEvent.click(within(machine).getByTestId('subtitle-set-default'));
    await waitFor(() => expect(mockApi.setDefaultSubtitle).toHaveBeenCalledWith('v1', 'en', 'machine', { channelId: 'c1' }));
    await waitFor(() => expect(mockApi.listSubtitles).toHaveBeenCalledTimes(2));

    fireEvent.click(within(screen.getByRole('group', { name: 'English, Uploaded' })).getByTestId('subtitle-delete'));
    expect(await screen.findByText(/The other English captions stay/)).toBeInTheDocument();
    mockApi.listSubtitles.mockResolvedValue({ tracks: [track('machine', { isDefault: true })], pending: [] });
    fireEvent.click(screen.getByTestId('subtitle-delete-confirm'));
    await waitFor(() => expect(mockApi.deleteSubtitle).toHaveBeenCalledWith('v1', 'en', 'creator', { channelId: 'c1' }));
    await waitFor(() => expect(screen.getAllByTestId('subtitle-track')).toHaveLength(1));
  });

  it('a refused change says so and reports it', async () => {
    mockApi.setDefaultSubtitle.mockResolvedValue({ success: false, error: { code: 'X', message: 'raw' } });
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    fireEvent.click(await screen.findByTestId('subtitle-set-default'));
    expect(await screen.findByTestId('subtitle-notice')).toHaveTextContent('That didn’t work. Try again.');
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ shown: true }));
  });

  it.each([
    ['caption-import-use', true, 'Replace your English captions?', 'Use imported captions'],
    ['caption-import-keep', false, 'Discard the import?', 'Keep current'],
  ])('an import waiting for a decision: %s asks first', async (testId, use, title, action) => {
    mockApi.listSubtitles.mockResolvedValue({ ...both, pending: [pending] });
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    const card = await screen.findByTestId('caption-import-pending');
    expect(card).toHaveTextContent('Imported English captions differ from yours');
    expect(card).toHaveTextContent('12 lines');
    fireEvent.click(screen.getByTestId(testId));
    const dialog = await screen.findByRole('alertdialog', { name: title });
    expect(mockApi.decidePendingSubtitle).not.toHaveBeenCalled();
    mockApi.listSubtitles.mockResolvedValue(both);
    fireEvent.click(within(dialog).getByRole('button', { name: action }));
    await waitFor(() => expect(mockApi.decidePendingSubtitle).toHaveBeenCalledWith('v1', 'en', use, { channelId: 'c1' }));
    await waitFor(() => expect(screen.queryByTestId('caption-import-pending')).toBeNull());
  });
});
