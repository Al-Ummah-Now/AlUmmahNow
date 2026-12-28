import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar' ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    isRTL: mockLang === 'ar',
  }),
}));
const mockFeatures: Record<string, boolean> = {};
const mockRefreshFeatures = jest.fn(async () => undefined);
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }), refreshFeatures: (...a: unknown[]) => mockRefreshFeatures(...(a as [])) }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
const mockEditor = jest.fn((_p: Record<string, unknown>) => null);
jest.mock('../CaptionVersionEditor', () => ({ __esModule: true, default: (p: Record<string, unknown>) => mockEditor(p) }));
const mockCopy = jest.fn(async (_text: string) => true);
jest.mock('@/lib/share/copy', () => ({ copyText: (text: string) => mockCopy(text) }));
const mockDownload = jest.fn();
jest.mock('../caption-download', () => ({ ...jest.requireActual('../caption-download'), downloadCaptionFile: (...a: unknown[]) => mockDownload(...a) }));
const mockSetDefault = jest.fn();
jest.mock('@/lib/api/subtitles', () => ({ setDefaultSubtitle: (...a: unknown[]) => mockSetDefault(...a) }));

const mockApi = {
  listCaptionVersions: jest.fn(),
  getReviewTranscript: jest.fn(),
  claimReviewTranscript: jest.fn(),
  listCaptionJobs: jest.fn(),
  getCaptionMinutes: jest.fn(),
  publishCaptionVersion: jest.fn(),
  unpublishCaptionVersion: jest.fn(),
  deleteCaptionVersion: jest.fn(),
  startCaptionTranslation: jest.fn(),
};
jest.mock('@/lib/api/caption-versions', () => {
  const call = (name: keyof typeof mockApi) => (...a: unknown[]) => mockApi[name](...a);
  return {
    ...Object.fromEntries(['listCaptionVersions', 'getReviewTranscript', 'claimReviewTranscript', 'listCaptionJobs', 'getCaptionMinutes', 'publishCaptionVersion', 'unpublishCaptionVersion', 'deleteCaptionVersion', 'startCaptionTranslation'].map((name) => [name, call(name as never)])),
    startCaptionJob: jest.fn(),
    cancelCaptionJob: jest.fn(),
    getCaptionVersion: jest.fn(),
    saveCaptionVersion: jest.fn(),
    getQuranPassage: jest.fn(),
  };
});

import CaptionVersionsPanel from '../CaptionVersionsPanel';
import { usage, version } from './versions-fixture';

const PRESS = '00000000-0000-4000-8000-000000000001';
beforeAll(() => Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => PRESS }));

const listed = (versions: unknown[]) => mockApi.listCaptionVersions.mockResolvedValue({ ok: true, data: { versions } });
const transcript = (transcriptAvailable: boolean) => mockApi.getReviewTranscript.mockResolvedValue({ ok: true, data: { transcriptAvailable } });
const track = (language: string, isDefault: boolean) => ({ videoId: 'v1', language, source: 'machine', note: null, edited: false, label: language, url: 'u', isDefault, fileSize: 1, uploadDate: 'x', status: 'active' }) as never;
const onTracksChanged = jest.fn();
const show = (over: Record<string, unknown> = {}) => render(<CaptionVersionsPanel videoId="v1" channelId="c1" tracks={[]} onTracksChanged={onTracksChanged} empty={<p>none yet</p>} {...over} />);
const row = (number: number) => screen.getAllByTestId('caption-version').find((r) => r.getAttribute('data-number') === String(number))!;
const openMenu = (number: number) => fireEvent.keyDown(within(row(number)).getByTestId('caption-version-more'), { key: 'Enter' });

beforeEach(() => {
  jest.clearAllMocks();
  mockLang = 'en';
  Object.assign(mockFeatures, { captionsTranscribe: true, captionsTranslate: true });
  listed([]);
  transcript(false);
  mockApi.listCaptionJobs.mockResolvedValue({ ok: true, data: { jobs: [] } });
  mockApi.getCaptionMinutes.mockResolvedValue({ ok: false, status: 403, error: 'forbidden' });
  mockApi.claimReviewTranscript.mockResolvedValue({ ok: true, data: { status: 'queued', versionId: 'cv', number: 1 } });
});

describe('CaptionVersionsPanel: the versions of a language', () => {
  it('without versions, the empty state', async () => {
    show();
    expect(await screen.findByText('none yet')).toBeInTheDocument();
  });

  it('says what viewers see, and each version’s number, kind, date and source', async () => {
    listed([
      version(3, { language: 'en', kind: 'translate', sourceVersionId: version(2).id, sourceLanguage: 'ar', sourceNumber: 2 }),
      version(2, { published: true, publishedVersion: 1, version: 2, edited: true, createdBy: { id: 'u1', name: 'Maryam' } }),
      version(1),
    ]);
    show();
    const cards = await screen.findAllByTestId('caption-language');
    expect(cards.map((c) => c.getAttribute('data-language'))).toEqual(['ar', 'en']);
    expect(within(cards[0]!).getByTestId('caption-language-seen')).toHaveTextContent('Viewers see Version 2.');
    expect(within(cards[1]!).getByTestId('caption-language-seen')).toHaveTextContent('Viewers have no captions in this language yet.');
    expect(row(2)).toHaveTextContent('Edited since publishing');
    expect(row(2)).toHaveTextContent('By Maryam');
    expect(row(2).textContent).toMatch(/Automatic transcription · Dec 2, 2026, \d+:\d\d [AP]M · 42 lines/);
    expect(row(3)).toHaveTextContent('From Version 2 · Arabic');
    expect(row(3)).toHaveTextContent('Machine translation: check it before publishing.');
  });

  it('shows the newest three, then all on request', async () => {
    listed([version(5), version(4), version(3), version(2), version(1)]);
    show();
    expect(await screen.findAllByTestId('caption-version')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 5 versions' }));
    expect(screen.getAllByTestId('caption-version')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.getAllByTestId('caption-version')).toHaveLength(3);
  });

  it('publishes one, says which viewers now see, and reads the tracks again', async () => {
    listed([version(2, { version: 4 }), version(1, { published: true, publishedVersion: 1 })]);
    mockApi.publishCaptionVersion.mockResolvedValue({ ok: true, data: { version: version(2, { published: true }) } });
    show();
    await screen.findAllByTestId('caption-version');
    listed([version(2, { version: 4, published: true, publishedVersion: 4 }), version(1)]);
    fireEvent.click(screen.getByRole('button', { name: 'Publish (Version 2)' }));
    await waitFor(() => expect(mockApi.publishCaptionVersion).toHaveBeenCalledWith('v1', version(2).id, 4));
    expect(await screen.findByRole('status')).toHaveTextContent('Viewers now see Version 2.');
    await waitFor(() => expect(row(2)).toHaveAttribute('data-state', 'published'));
    expect(row(1)).toHaveAttribute('data-state', 'unpublished');
    expect(onTracksChanged).toHaveBeenCalled();
  });

  it('a version changed in another window is not published: it says so and shows the current list', async () => {
    listed([version(1)]);
    mockApi.publishCaptionVersion.mockResolvedValue({ ok: false, status: 409, error: 'draft_conflict', version: 2 });
    show();
    fireEvent.click(await screen.findByTestId('caption-version-publish'));
    expect(await screen.findByText(/changed in another window/)).toBeInTheDocument();
    expect(mockApi.listCaptionVersions).toHaveBeenCalledTimes(2);
  });

  it('unpublishes, and the version stays', async () => {
    listed([version(1, { published: true, publishedVersion: 1 })]);
    mockApi.unpublishCaptionVersion.mockResolvedValue({ ok: true, data: { version: version(1) } });
    show();
    fireEvent.click(await screen.findByTestId('caption-version-unpublish'));
    expect(await screen.findByText('Viewers no longer have captions in Arabic. Version 1 is still here to publish again.')).toBeInTheDocument();
  });

  it('deletes after a confirmation; the one viewers see says why it can’t be', async () => {
    listed([version(2), version(1, { published: true, publishedVersion: 1 })]);
    mockApi.deleteCaptionVersion.mockResolvedValue({ ok: true, data: {} });
    show();
    await screen.findAllByTestId('caption-version');
    openMenu(1);
    const off = await screen.findByTestId('caption-version-delete');
    expect(off).toHaveAttribute('aria-disabled', 'true');
    expect(off).toHaveTextContent('Unpublish it or publish another version first');
    fireEvent.keyDown(off, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('caption-version-delete')).toBeNull());

    openMenu(2);
    fireEvent.click(await screen.findByTestId('caption-version-delete'));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Version 2?' });
    expect(dialog).toHaveTextContent('Your other versions stay, and so do translations made from it.');
    expect(mockApi.deleteCaptionVersion).not.toHaveBeenCalled();
    listed([version(1, { published: true, publishedVersion: 1 })]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mockApi.deleteCaptionVersion).toHaveBeenCalledWith('v1', version(2).id));
    await waitFor(() => expect(screen.getAllByTestId('caption-version')).toHaveLength(1));
  });

  it('opens, copies the id of and downloads one version', async () => {
    listed([version(2), version(1)]);
    mockDownload.mockResolvedValue({ ok: false, status: 404 });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Open (Version 1)' }));
    expect(mockEditor).toHaveBeenLastCalledWith(expect.objectContaining({ version: expect.objectContaining({ number: 1 }) }));
    openMenu(1);
    fireEvent.click(await screen.findByTestId('caption-version-copy-id'));
    expect(await screen.findByText('ID copied.')).toBeInTheDocument();
    expect(mockCopy).toHaveBeenCalledWith(version(1).id);
    openMenu(1);
    fireEvent.click(await screen.findByTestId('caption-version-download-srt'));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledWith({ videoId: 'v1', language: 'ar', format: 'srt', source: version(1).id }));
    expect(await screen.findByText('Couldn’t download the captions. Try again.')).toBeInTheDocument();
  });

  it('sets the language viewers get first', async () => {
    listed([version(2, { language: 'en', published: true, publishedVersion: 1 }), version(1, { published: true, publishedVersion: 1 })]);
    mockSetDefault.mockResolvedValue({ success: true });
    show({ tracks: [track('ar', true), track('en', false)] });
    await screen.findAllByTestId('caption-language');
    expect(screen.getAllByTestId('caption-language-default')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Set as default (English)' }));
    await waitFor(() => expect(mockSetDefault).toHaveBeenCalledWith('v1', 'en', 'machine', { channelId: 'c1' }));
    await waitFor(() => expect(onTracksChanged).toHaveBeenCalled());
  });

  it('reads in Arabic with Arabic digits, and no dot next to them', async () => {
    mockLang = 'ar';
    listed([version(3, { language: 'en', kind: 'translate', sourceLanguage: 'ar', sourceNumber: 2 })]);
    show();
    await screen.findByTestId('caption-version');
    expect(row(3)).toHaveTextContent('النسخة ٣');
    expect(row(3)).toHaveTextContent('من النسخة ٢، العربية');
    expect(row(3).textContent).not.toMatch(/[0-9·•]/);
  });

  it('a list that cannot be read offers to try again', async () => {
    mockApi.listCaptionVersions.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    show();
    expect(await screen.findByText('Couldn’t load the captions.')).toBeInTheDocument();
    listed([version(1)]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('caption-version')).toBeInTheDocument();
  });
});

describe('CaptionVersionsPanel: translating', () => {
  beforeEach(() => mockApi.getCaptionMinutes.mockResolvedValue({ ok: true, data: { usage: usage(), minutesNeeded: 5 } }));

  it('starts from the version whose button was pressed, never from a translation', async () => {
    listed([version(3, { language: 'en', kind: 'translate', sourceLanguage: 'ar', sourceNumber: 1 }), version(2), version(1, { published: true, publishedVersion: 1 })]);
    mockApi.startCaptionTranslation.mockResolvedValue({ ok: true, data: { jobs: [] } });
    show();
    await screen.findAllByTestId('caption-version');
    expect(within(row(3)).queryByTestId('caption-version-translate')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Translate from this (Version 2)' }));
    fireEvent.click(within(row(2)).getByTestId('caption-translate-lang-en'));
    fireEvent.click(within(row(2)).getByTestId('caption-translate-action'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Translate' }));
    await waitFor(() => expect(mockApi.startCaptionTranslation).toHaveBeenCalledWith('v1', { language: 'ar', versionId: version(2).id }, ['en'], PRESS));
  });

  it('a failed translation is tried again from the same version, or the language’s current one when that is gone', async () => {
    const failed = version(3, { language: 'en', kind: 'translate', state: 'failed', error: 'translation_failed', sourceVersionId: version(9).id, sourceLanguage: 'ar', sourceNumber: 9 });
    listed([failed, version(1)]);
    mockApi.startCaptionTranslation.mockResolvedValue({ ok: true, data: { jobs: [] } });
    show();
    fireEvent.click(await screen.findByTestId('caption-version-retry'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Translate' }));
    await waitFor(() => expect(mockApi.startCaptionTranslation).toHaveBeenCalledWith('v1', { language: 'ar' }, ['en'], PRESS));
  });

  it('is not there while translation is off', async () => {
    mockFeatures.captionsTranslate = false;
    listed([version(1)]);
    show();
    await screen.findByTestId('caption-version');
    expect(screen.queryByTestId('caption-version-translate')).toBeNull();
  });
});

describe('CaptionVersionsPanel: using the review transcript (#1296)', () => {
  it('makes a new version in the chosen language, whatever it has already', async () => {
    transcript(true);
    listed([version(1, { language: 'en' })]);
    show();
    fireEvent.change(await screen.findByLabelText('Language spoken in the video'), { target: { value: 'en' } });
    listed([version(2, { language: 'en', kind: 'review', state: 'in_progress', cues: 0 }), version(1, { language: 'en' })]);
    fireEvent.click(screen.getByTestId('caption-claim-action'));
    await waitFor(() => expect(mockApi.claimReviewTranscript).toHaveBeenCalledWith('v1', 'en', PRESS));
    await waitFor(() => expect(row(2)).toHaveTextContent('Preparing'));
    expect(within(row(2)).queryByTestId('caption-version-cancel')).toBeNull();
  });

  it('a transcript that could not be used says why and offers Try again', async () => {
    transcript(true);
    listed([version(1, { kind: 'review', state: 'failed', error: 'failed' })]);
    show();
    expect(await screen.findByTestId('caption-version-reason')).toHaveTextContent('Couldn’t use the transcript. Our team has been told.');
    fireEvent.click(screen.getByTestId('caption-version-retry'));
    await waitFor(() => expect(mockApi.claimReviewTranscript).toHaveBeenCalledWith('v1', 'ar', PRESS));
  });

  it('a transcript purged meanwhile: the request says so and the offer goes', async () => {
    transcript(true);
    mockApi.claimReviewTranscript.mockResolvedValue({ ok: false, status: 404, error: 'transcript_not_found' });
    show();
    fireEvent.click(await screen.findByTestId('caption-claim-action'));
    expect(await screen.findByText('The automatic transcript is no longer available.')).toBeInTheDocument();
    expect(screen.queryByTestId('caption-claim-action')).toBeNull();
  });

  // The claim spinner always ends (owner review 2026-11-16)
  const spinner = () => screen.getByTestId('caption-claim-action').querySelector('.animate-spin');
  it.each([
    ['a server error', () => mockApi.claimReviewTranscript.mockResolvedValue({ ok: false, status: 500, error: 'internal' })],
    ['404', () => mockApi.claimReviewTranscript.mockResolvedValue({ ok: false, status: 404, error: 'not_found' })],
    ['a call that never completed (rejected)', () => mockApi.claimReviewTranscript.mockRejectedValue(new TypeError('Failed to fetch'))],
    ['a cancelled call', () => mockApi.claimReviewTranscript.mockRejectedValue(new DOMException('aborted', 'AbortError'))],
  ])('on %s: the button is free again and the panel says it could not ask', async (_name, arrange) => {
    arrange();
    transcript(true);
    show();
    fireEvent.click(await screen.findByTestId('caption-claim-action'));
    expect(await screen.findByRole('status')).toBeInTheDocument();
    await waitFor(() => expect(spinner()).toBeNull());
    expect(screen.getByTestId('caption-claim-action')).not.toBeDisabled();
  });

  it('on feature_off: the spinner ends, the offer goes and the features are read again', async () => {
    mockApi.claimReviewTranscript.mockResolvedValue({ ok: false, status: 404, error: 'feature_off' });
    transcript(true);
    show();
    fireEvent.click(await screen.findByTestId('caption-claim-action'));
    await waitFor(() => expect(screen.queryByTestId('caption-claim-action')).toBeNull());
    expect(document.querySelector('.animate-spin')).toBeNull();
    expect(mockRefreshFeatures).toHaveBeenCalled();
  });
});
