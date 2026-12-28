import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
const mockReportError = jest.fn((..._a: unknown[]) => 'ref');
jest.mock('@/lib/errors/reporter', () => ({ reportError: (...a: unknown[]) => mockReportError(...a) }));
jest.mock('../captions/CaptionVersionsPanel', () => ({ __esModule: true, default: (p: PanelProps) => mockPanel(p) }));
type PanelProps = { refreshKey: number; tracks: unknown[]; empty: React.ReactNode };
const mockPanel = jest.fn((p: PanelProps) => <>{p.empty}</>);
const mockModal = jest.fn((_props: { onUploadSuccess: () => void }) => null);
jest.mock('../SubtitleUploadModal', () => ({ __esModule: true, default: (p: { onUploadSuccess: () => void }) => mockModal(p) }));
const mockApi = { listSubtitles: jest.fn(), decidePendingSubtitle: jest.fn() };
jest.mock('@/lib/api/subtitles', () => ({
  listSubtitles: (...a: unknown[]) => mockApi.listSubtitles(...a),
  decidePendingSubtitle: (...a: unknown[]) => mockApi.decidePendingSubtitle(...a),
}));

import SubtitleUploadSection from '../SubtitleUploadSection';

const track = { videoId: 'v1', language: 'en', source: 'creator', note: null, edited: false, label: 'English', status: 'active', isDefault: true, fileSize: 1200, uploadDate: '2026-11-20T00:00:00Z', url: 'u' };
const pending = { id: 'op', language: 'en', format: 'srt', fileSize: 900, cues: 12, hash: 'h', addedAt: '2026-12-10T12:00:00Z', addedBy: 'admin' };
const listed = { tracks: [track], pending: [] };
const refreshKey = () => mockPanel.mock.lastCall![0].refreshKey;

describe('SubtitleUploadSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApi.listSubtitles.mockResolvedValue(listed);
    mockApi.decidePendingSubtitle.mockResolvedValue({ success: true, status: 200 });
  });

  it('gives the versions the tracks viewers get, and an empty state that adds captions', async () => {
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    await waitFor(() => expect(mockPanel).toHaveBeenLastCalledWith(expect.objectContaining({ tracks: [track], refreshKey: 0 })));
    fireEvent.click(screen.getByTestId('subtitle-add-first'));
    expect(mockModal).toHaveBeenLastCalledWith(expect.objectContaining({ open: true }));
  });

  it('after an upload the tracks and the versions are read again', async () => {
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    await waitFor(() => expect(mockApi.listSubtitles).toHaveBeenCalledTimes(1));
    act(() => mockModal.mock.lastCall![0].onUploadSuccess());
    await waitFor(() => expect(refreshKey()).toBe(1));
    expect(mockApi.listSubtitles).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['caption-import-use', true, 'Use the imported English captions?', 'Use imported captions'],
    ['caption-import-keep', false, 'Discard the import?', 'Keep current'],
  ])('an import waiting for a decision: %s asks first', async (testId, use, title, action) => {
    mockApi.listSubtitles.mockResolvedValue({ ...listed, pending: [pending] });
    render(<SubtitleUploadSection videoId="v1" channelId="c1" />);
    const card = await screen.findByTestId('caption-import-pending');
    expect(card).toHaveTextContent('Imported English captions differ from yours');
    expect(card).toHaveTextContent('12 lines');
    fireEvent.click(screen.getByTestId(testId));
    const dialog = await screen.findByRole('alertdialog', { name: title });
    expect(mockApi.decidePendingSubtitle).not.toHaveBeenCalled();
    mockApi.listSubtitles.mockResolvedValue(listed);
    fireEvent.click(within(dialog).getByRole('button', { name: action }));
    await waitFor(() => expect(mockApi.decidePendingSubtitle).toHaveBeenCalledWith('v1', 'en', use, { channelId: 'c1' }));
    await waitFor(() => expect(screen.queryByTestId('caption-import-pending')).toBeNull());
    await waitFor(() => expect(refreshKey()).toBe(1));
  });
});
