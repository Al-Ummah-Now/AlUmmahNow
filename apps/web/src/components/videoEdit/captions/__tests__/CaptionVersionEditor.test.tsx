import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
let quranText = true;
jest.mock('@/hooks/useFeatures', () => ({
  useFeatures: () => ({ ready: true, features: { ...jest.requireActual('@al-ummah/shared-types').NO_FEATURES, quranText } }),
}));

const HEARD = 'قل هو الله احد';
const draft = {
  id: 'cv1',
  number: 2,
  language: 'ar',
  version: 3,
  kind: 'review',
  state: 'ready',
  published: false,
  edited: false,
  cueCount: 2,
  pendingQuran: 2,
  updatedAt: 'x',
  cues: [
    { id: 'a', startMs: 0, endMs: 3000, segments: [{ type: 'speech', text: 'قال الشيخ' }] },
    { id: 'b', startMs: 3000, endMs: 6000, segments: [{ type: 'quran', range: '112:1:1-112:1:4', status: 'confirmed', heard: HEARD }] },
    { id: 'c', startMs: 6000, endMs: 8000, segments: [{ type: 'quran', range: '55:13:1-55:13:4', status: 'review', heard: 'فباي الاء ربكما تكذبان' }] },
  ],
};

const getCaptionVersion = jest.fn();
const saveCaptionVersion = jest.fn();
const publishCaptionVersion = jest.fn();
const getQuranPassage = jest.fn();
jest.mock('@/lib/api/caption-versions', () => ({
  getCaptionVersion: (...a: unknown[]) => getCaptionVersion(...a),
  saveCaptionVersion: (...a: unknown[]) => saveCaptionVersion(...a),
  publishCaptionVersion: (...a: unknown[]) => publishCaptionVersion(...a),
  getQuranPassage: (...a: unknown[]) => getQuranPassage(...a),
}));

import CaptionVersionEditor from '../CaptionVersionEditor';

beforeEach(() => {
  jest.clearAllMocks();
  quranText = true;
  getCaptionVersion.mockResolvedValue({ ok: true, data: JSON.parse(JSON.stringify(draft)) });
  saveCaptionVersion.mockImplementation(async (_v: string, _l: string, base: number) => ({ ok: true, data: { ...draft, version: base + 1, cues: 3 } }));
  publishCaptionVersion.mockResolvedValue({ ok: true, data: { version: { ...draft, version: 4, publishedVersion: 4, published: true, cues: 3 } } });
  getQuranPassage.mockResolvedValue({
    ok: true,
    data: { range: '112:1:1-112:1:4', label: '112:1', surah: { number: 112, nameArabic: 'الإخلاص', nameSimple: 'Al-Ikhlas' }, ayat: [{ ayah: 1, text: 'قُلْ هُوَ ٱللَّهُ أَحَدٌ', partial: false }], quranComUrl: 'https://quran.com/112/1' },
  });
});

const renderEditor = () =>
  render(<CaptionVersionEditor videoId="v1" version={{ id: 'cv1', number: 2, language: 'ar', published: false }} languageLabel="Arabic" open onClose={jest.fn()} onChanged={jest.fn()} />);

/** The header buttons render (disabled) before the draft loads: wait for the loaded draft. */
const loaded = async () => {
  await waitFor(() => expect(screen.getByTestId('caption-publish')).toBeEnabled());
};

describe('CaptionVersionEditor', () => {
  it('shows Quran spans as references, never the heard text; a confirmed span shows the official text', async () => {
    renderEditor();
    const spans = await screen.findAllByTestId('caption-quran-span');
    expect(spans).toHaveLength(2);
    expect(document.body.textContent).not.toContain(HEARD);
    expect(document.body.textContent).not.toContain('فباي الاء');
    expect(getQuranPassage).not.toHaveBeenCalled(); // suggestions show no text
    fireEvent.click(within(spans[0]!).getByTestId('caption-quran-accept'));
    expect(await screen.findByText(/قُلْ هُوَ ٱللَّهُ أَحَدٌ/)).toBeTruthy();
    expect(screen.getByText('Source: Quran Foundation')).toHaveAttribute('href', 'https://quran.foundation/');
  });

  it('a translated draft names the Arabic text and the translation its viewers see', async () => {
    const translated = { ...draft, language: 'en', kind: 'translate', quranEdition: { name: 'Saheeh International' }, cues: [{ ...draft.cues[1]!, segments: [{ type: 'quran', range: '112:1:1-112:1:4', status: 'accepted' }] }] };
    getCaptionVersion.mockResolvedValue({ ok: true, data: translated });
    render(<CaptionVersionEditor videoId="v1" version={{ id: 'cv1', number: 2, language: 'en', published: false }} languageLabel="English" open onClose={jest.fn()} onChanged={jest.fn()} />);
    expect(await screen.findByText('Quran text: Uthmani (Hafs)')).toBeTruthy();
    expect(screen.getByText('Saheeh International').closest('p')!.textContent).toBe('Translation shown to viewers: Saheeh International');
  });

  it('keeps a translation review flag until the editor marks the line reviewed', async () => {
    const cue = { ...draft.cues[0]!, translationNeedsReview: true };
    getCaptionVersion.mockResolvedValue({ ok: true, data: { ...draft, kind: 'translate', cues: [cue] } });
    renderEditor();
    expect(await screen.findByText('Translation needs review')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    expect(screen.queryByText('Translation needs review')).toBeNull();
    fireEvent.click(screen.getByTestId('caption-publish'));
    await waitFor(() => expect(saveCaptionVersion).toHaveBeenCalledWith('v1', 'cv1', 3, [draft.cues[0]]));
  });

  it('the preview has its own controls (the page’s digits), not the browser’s', async () => {
    render(<CaptionVersionEditor videoId="v1" version={{ id: 'cv1', number: 2, language: 'ar', published: false }} languageLabel="Arabic" videoUrl="/clip.mp4" open onClose={jest.fn()} onChanged={jest.fn()} />);
    await loaded();
    const video = document.querySelector('video')!;
    expect(video.hasAttribute('controls')).toBe(false);
    expect(screen.getByRole('button', { name: 'Play video' })).toBeTruthy();
    expect(screen.getByRole('slider')).toBeTruthy();
    // Current time and duration each isolated left to right, so Arabic digits never swap them
    const clock = screen.getByRole('slider').previousElementSibling!;
    expect(Array.from(clock.querySelectorAll('span')).map((s) => s.getAttribute('dir'))).toEqual(['ltr', 'ltr']);
  });

  it('"Confirm all suggested" leaves possible Quran for a look; publish saves over the loaded version first', async () => {
    renderEditor();
    await loaded();
    const confirmAll = screen.getByTestId('caption-confirm-all');
    expect(confirmAll.textContent).toContain('(1)');
    fireEvent.click(confirmAll);
    const spans = screen.getAllByTestId('caption-quran-span');
    expect(spans.map((s) => s.getAttribute('data-status'))).toEqual(['accepted', 'review']);
    fireEvent.click(screen.getByTestId('caption-publish'));
    await waitFor(() => expect(publishCaptionVersion).toHaveBeenCalledWith('v1', 'cv1', 4));
    expect(saveCaptionVersion).toHaveBeenCalledWith('v1', 'cv1', 3, expect.any(Array));
    const saved = saveCaptionVersion.mock.calls[0]![3] as Array<{ segments: Array<{ status?: string }> }>;
    expect(saved[1].segments[0].status).toBe('accepted');
    expect(await screen.findByText('Viewers now see Version 2.')).toBeTruthy();
  });

  it('without our copy of the Quran text: reference and quran.com link only, no text, no note, no Different reference', async () => {
    quranText = false;
    renderEditor();
    const spans = await screen.findAllByTestId('caption-quran-span');
    expect(within(spans[0]!).queryByTestId('caption-quran-change')).toBeNull();
    fireEvent.click(within(spans[0]!).getByTestId('caption-quran-accept'));
    expect(screen.getAllByTestId('caption-quran-span')[0]!.getAttribute('data-status')).toBe('accepted');
    expect(within(screen.getAllByTestId('caption-quran-span')[0]!).getByRole('link')).toHaveAttribute('href', 'https://quran.com/112/1');
    expect(screen.queryByText('Source: Quran Foundation')).toBeNull();
    expect(getQuranPassage).not.toHaveBeenCalled();
  });

  it('"Not Quran" turns a span back into editable speech', async () => {
    renderEditor();
    const spans = await screen.findAllByTestId('caption-quran-span');
    fireEvent.click(within(spans[1]!).getByTestId('caption-quran-reject'));
    expect(screen.getAllByTestId('caption-quran-span')).toHaveLength(1);
    expect(screen.getByDisplayValue('فباي الاء ربكما تكذبان')).toBeTruthy();
  });

  it('a save over a changed draft stops and offers Reload', async () => {
    saveCaptionVersion.mockResolvedValue({ ok: false, status: 409, error: 'draft_conflict', version: 9 });
    renderEditor();
    await loaded();
    fireEvent.click(screen.getByTestId('caption-confirm-all'));
    fireEvent.click(screen.getByTestId('caption-publish'));
    await waitFor(() => expect(screen.getByTestId('caption-save-state').getAttribute('data-state')).toBe('conflict'));
    expect(publishCaptionVersion).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });

  it('names the version, and says whether viewers see it', async () => {
    const { unmount } = renderEditor();
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Edit Arabic captions · Version 2');
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Viewers don’t see this version until you publish it.');
    unmount();
    render(<CaptionVersionEditor videoId="v1" version={{ id: 'cv1', number: 2, language: 'ar', published: true }} languageLabel="Arabic" open onClose={jest.fn()} onChanged={jest.fn()} />);
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Viewers see this version. Your changes show once you publish them.');
  });

  describe('an edit made while a save is on its way', () => {
    const field = () => screen.getAllByRole('textbox').find((el) => el.tagName === 'TEXTAREA')! as HTMLTextAreaElement;
    const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
    const sent = () => saveCaptionVersion.mock.calls.map((c) => [c[2], (c[3] as Array<{ segments: Array<{ text?: string }> }>)[0]!.segments[0]!.text]);
    const state = () => screen.getByTestId('caption-save-state').getAttribute('data-state');
    let letThrough: Array<() => void>;
    let onClose: jest.Mock;

    beforeEach(async () => {
      letThrough = [];
      onClose = jest.fn();
      saveCaptionVersion.mockImplementation(
        (_v: string, _l: string, base: number) => new Promise((resolve) => letThrough.push(() => resolve({ ok: true, data: { ...draft, version: base + 1, cues: 3 } }))),
      );
      render(<CaptionVersionEditor videoId="v1" version={{ id: 'cv1', number: 2, language: 'ar', published: false }} languageLabel="Arabic" open onClose={onClose} onChanged={jest.fn()} />);
      await loaded();
    });
    const release = async (n: number) => {
      await waitFor(() => expect(letThrough).toHaveLength(n));
      await act(async () => letThrough[n - 1]!());
    };

    it('stays unsaved, is saved next over the new version, and can be undone', async () => {
      type('one');
      await waitFor(() => expect(letThrough).toHaveLength(1), { timeout: 3000 });
      type('two');
      await release(1);
      expect(field().value).toBe('two');
      expect(state()).toBe('unsaved');
      await waitFor(() => expect(letThrough).toHaveLength(2), { timeout: 3000 });
      await release(2);
      await waitFor(() => expect(state()).toBe('saved'));
      expect(sent()).toEqual([[3, 'one'], [4, 'two']]);
      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    });

    it('is in what Publish publishes', async () => {
      type('one');
      fireEvent.click(screen.getByTestId('caption-publish'));
      await waitFor(() => expect(letThrough).toHaveLength(1));
      type('two');
      await release(1);
      await waitFor(() => expect(letThrough).toHaveLength(2));
      expect(publishCaptionVersion).not.toHaveBeenCalled();
      await release(2);
      await waitFor(() => expect(publishCaptionVersion).toHaveBeenCalledWith('v1', 'cv1', 5));
      expect(sent()).toEqual([[3, 'one'], [4, 'two']]);
    });

    it('is saved before the editor closes', async () => {
      type('one');
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      await waitFor(() => expect(letThrough).toHaveLength(1));
      type('two');
      await release(1);
      await waitFor(() => expect(letThrough).toHaveLength(2));
      expect(onClose).not.toHaveBeenCalled();
      await release(2);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(sent()).toEqual([[3, 'one'], [4, 'two']]);
    });

    it('a save that fails says so, is not sent again by itself, and closing again leaves', async () => {
      saveCaptionVersion.mockResolvedValue({ ok: false, status: 500, error: 'server_error' });
      type('one');
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      await waitFor(() => expect(state()).toBe('error'));
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
      await act(async () => new Promise((r) => setTimeout(r, 1400)));
      expect(saveCaptionVersion).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });
  });
});
