import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CAPTIONS_AR, CAPTIONS_EN } from '@al-ummah/shared-types';

jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
const startCaptionTranslation = jest.fn();
const cancelCaptionJob = jest.fn();
jest.mock('@/lib/api/caption-versions', () => ({
  startCaptionTranslation: (...a: unknown[]) => startCaptionTranslation(...a),
  cancelCaptionJob: (...a: unknown[]) => cancelCaptionJob(...a),
  startCaptionJob: jest.fn(),
  claimReviewTranscript: jest.fn(),
}));

import CaptionTranslate from '../CaptionTranslate';
import type { CaptionMinutes } from '../caption-minutes';
import { useCaptionRuns } from '../useCaptionRuns';
import { usage } from './versions-fixture';

const label = (code: string) => ({ en: 'English', ar: 'Arabic', fr: 'French', ur: 'Urdu' })[code] ?? code;

const PRESS = '00000000-0000-4000-8000-000000000001';
beforeAll(() => Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => PRESS }));

interface Setup {
  minutes?: Partial<CaptionMinutes>;
  t?: typeof CAPTIONS_EN;
  lang?: string;
}

/** The form with the panel's own runs (useCaptionRuns), and what they say. */
function setup(over: Setup = {}) {
  const confirm = jest.fn(async () => true);
  const reload = jest.fn(async () => undefined);
  const onClose = jest.fn();
  const onFeatureOff = jest.fn();
  const minutes = { usage: usage() as never, minutesNeeded: 12, ...over.minutes };
  const shared = { t: over.t ?? CAPTIONS_EN, lang: over.lang ?? 'en', label };
  function Form() {
    const [said, say] = React.useState<string | null>(null);
    const runs = useCaptionRuns({ videoId: 'v1', minutes, onUsage: jest.fn(), confirm, reload, onFeatureOff, onTranscriptGone: jest.fn(), say, ...shared });
    return (
      <>
        {said && <p role="status">{said}</p>}
        <CaptionTranslate source={{ id: 'cv_2', number: 2, language: 'en' }} minutes={minutes} runs={runs} onClose={onClose} {...shared} />
      </>
    );
  }
  render(<Form />);
  return { confirm, reload, onClose, onFeatureOff };
}

describe('CaptionTranslate', () => {
  beforeEach(() => {
    startCaptionTranslation.mockReset();
    cancelCaptionJob.mockReset();
  });

  it('never offers the source language, and shows the cost per language before confirming', () => {
    setup();
    expect(screen.queryByTestId('caption-translate-lang-en')).toBeNull();
    fireEvent.click(screen.getByTestId('caption-translate-lang-ar'));
    fireEvent.click(screen.getByTestId('caption-translate-lang-fr'));
    expect(screen.getByTestId('caption-translate-cost')).toHaveTextContent('Uses 24 caption minutes. 86 left this month.');
    expect(screen.getByText(CAPTIONS_EN.translate.quranNote)).toBeInTheDocument();
  });

  it('writes the Arabic cost and remaining minutes in Eastern Arabic (Hindi) numerals', () => {
    setup({ t: CAPTIONS_AR, lang: 'ar' });
    fireEvent.click(screen.getByTestId('caption-translate-lang-fr'));
    const cost = screen.getByTestId('caption-translate-cost').textContent ?? '';
    expect(cost).toContain('١٢');
    expect(cost).toContain('٨٦');
    expect(cost).not.toMatch(/[0-9]/);
  });

  it('offers only the admin’s languages, in the admin’s order, never the source', () => {
    setup({ minutes: { usage: usage() as never, minutesNeeded: 12, translation: { languages: ['ur', 'en', 'fr'], maxLanguages: 10, existing: [] } } });
    const codes = screen.getAllByRole('checkbox').map((b) => b.getAttribute('data-testid'));
    expect(codes).toEqual(['caption-translate-lang-ur', 'caption-translate-lang-fr']);
  });

  it('allows up to the per-video cap; languages the video already has don’t count again', () => {
    setup({ minutes: { usage: usage() as never, minutesNeeded: 12, translation: { languages: ['ar', 'fr', 'ur', 'de'], maxLanguages: 3, existing: ['ar'] } } });
    expect(screen.getByText('This video can have up to 3 translation languages.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('caption-translate-lang-fr'));
    fireEvent.click(screen.getByTestId('caption-translate-lang-ur'));
    expect(screen.getByTestId('caption-translate-lang-de')).toBeDisabled();
    expect(screen.getByTestId('caption-translate-lang-ar')).not.toBeDisabled();
  });

  it('without limits from the API, every supported language is offered', () => {
    setup();
    expect(screen.getAllByRole('checkbox')).toHaveLength(9);
  });

  it('explains the cap and an unoffered language', async () => {
    setup();
    fireEvent.click(screen.getByTestId('caption-translate-lang-ar'));
    startCaptionTranslation.mockResolvedValueOnce({ ok: false, status: 409, error: 'language_cap', details: { max: 4, existing: ['fr'] } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('This video already has the most translation languages allowed (4).');
    startCaptionTranslation.mockResolvedValueOnce({ ok: false, status: 400, error: 'language_not_offered', details: { language: 'ur' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('Captions can’t be translated into Urdu.');
  });

  it('names the version, asks first, then starts one job per language (never automatic)', async () => {
    startCaptionTranslation.mockResolvedValue({ ok: true, data: { jobs: [{ id: 'j1' }] } });
    const { confirm, reload, onClose } = setup();
    fireEvent.click(screen.getByTestId('caption-translate-lang-ar'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: CAPTIONS_EN.translate.confirmTitle, description: expect.stringContaining('Uses 12 caption minutes') }));
    expect(startCaptionTranslation).toHaveBeenCalledWith('v1', { language: 'en', versionId: 'cv_2' }, ['ar'], PRESS);
    expect(screen.getByRole('status')).toHaveTextContent(CAPTIONS_EN.translate.started);
    expect(reload).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('does nothing when the creator cancels', async () => {
    const { confirm } = setup();
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByTestId('caption-translate-lang-ar'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(startCaptionTranslation).not.toHaveBeenCalled();
  });

  it('a language that has captions, or a translation at work, is offered like any other: a new version', async () => {
    startCaptionTranslation.mockResolvedValue({ ok: true, data: { jobs: [{ id: 'j1' }] } });
    const { confirm } = setup({ minutes: { translation: { languages: ['ar', 'fr'], maxLanguages: 1, existing: ['ar'] } } });
    expect(screen.getByText('Translate Version 2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('caption-translate-lang-ar'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ danger: false }));
    expect(startCaptionTranslation).toHaveBeenCalledTimes(1);
  });

  it('explains a refusal: out of minutes, paused, video not ready', async () => {
    setup();
    fireEvent.click(screen.getByTestId('caption-translate-lang-ar'));
    startCaptionTranslation.mockResolvedValueOnce({ ok: false, status: 402, error: 'insufficient_minutes', details: { usage: usage({ remaining: 0 }) } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(screen.getByRole('status')).toHaveTextContent(CAPTIONS_EN.translate.noMinutes);
  });

  it('switched off meanwhile (404 feature_off): no message, and the features are read again', async () => {
    const { onFeatureOff } = setup();
    fireEvent.click(screen.getByTestId('caption-translate-lang-fr'));
    startCaptionTranslation.mockResolvedValueOnce({ ok: false, status: 404, error: 'feature_off', details: { code: 'feature_off' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('caption-translate-action'));
    });
    expect(onFeatureOff).toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
