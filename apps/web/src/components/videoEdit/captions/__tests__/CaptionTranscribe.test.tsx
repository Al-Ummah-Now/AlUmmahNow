import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
let mockFeatures: Record<string, boolean> = {};
const mockRefreshFeatures = jest.fn(async () => undefined);
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }), refreshFeatures: (...a: unknown[]) => mockRefreshFeatures(...(a as [])) }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
jest.mock('../CaptionVersionEditor', () => ({ __esModule: true, default: () => null }));

const listCaptionVersions = jest.fn();
const listCaptionJobs = jest.fn();
const getCaptionMinutes = jest.fn();
const startCaptionJob = jest.fn();
const cancelCaptionJob = jest.fn();
jest.mock('@/lib/api/caption-versions', () => ({
  listCaptionVersions: (...a: unknown[]) => listCaptionVersions(...a),
  getReviewTranscript: jest.fn(async () => ({ ok: true, data: { transcriptAvailable: false } })),
  listCaptionJobs: (...a: unknown[]) => listCaptionJobs(...a),
  getCaptionMinutes: (...a: unknown[]) => getCaptionMinutes(...a),
  startCaptionJob: (...a: unknown[]) => startCaptionJob(...a),
  cancelCaptionJob: (...a: unknown[]) => cancelCaptionJob(...a),
  claimReviewTranscript: jest.fn(),
  startCaptionTranslation: jest.fn(),
  getCaptionVersion: jest.fn(),
  saveCaptionVersion: jest.fn(),
  deleteCaptionVersion: jest.fn(),
  publishCaptionVersion: jest.fn(),
  unpublishCaptionVersion: jest.fn(),
  getQuranPassage: jest.fn(),
}));
jest.mock('@/lib/api/subtitles', () => ({ setDefaultSubtitle: jest.fn() }));

import { reportError } from '@/lib/errors/reporter';
import CaptionVersionsPanel from '../CaptionVersionsPanel';
import { jobStepText } from '../caption-minutes';
import { job, usage, version } from './versions-fixture';
import { CAPTIONS_EN } from '@al-ummah/shared-types';

const PRESS = '00000000-0000-4000-8000-000000000001';
beforeAll(() => Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: jest.fn(() => PRESS) }));

const panel = (over: Record<string, unknown> = {}) => <CaptionVersionsPanel videoId="v1" channelId="c1" tracks={[]} onTracksChanged={jest.fn()} empty={<p>none yet</p>} {...over} />;

const setup = ({ jobs = [] as unknown[], minutes = { usage: usage(), minutesNeeded: 17 } as unknown, versions = [] as unknown[] } = {}) => {
  listCaptionVersions.mockResolvedValue({ ok: true, data: { versions } });
  listCaptionJobs.mockResolvedValue({ ok: true, data: { jobs } });
  getCaptionMinutes.mockResolvedValue(minutes ? { ok: true, data: minutes } : { ok: false, status: 403, error: 'forbidden' });
};

beforeEach(() => {
  jest.clearAllMocks();
  startCaptionJob.mockResolvedValue({ ok: true, data: { job: job({ status: 'queued', progress: null }), existing: false } });
});
afterEach(() => jest.useRealTimers());

describe('CaptionTranscribe helpers', () => {
  it('names each step, with the chunks while transcribing', () => {
    expect(jobStepText(CAPTIONS_EN.jobs, job() as never)).toBe('Transcribing: 3 of 7');
    expect(jobStepText(CAPTIONS_EN.jobs, job({ progress: null }) as never)).toBe('Transcribing');
    expect(jobStepText(CAPTIONS_EN.jobs, job({ status: 'extracting' }) as never)).toBe('Preparing audio');
    expect(jobStepText(CAPTIONS_EN.jobs, job({ status: 'postprocessing' }) as never)).toBe('Checking Quran');
  });
});

describe('CaptionVersionsPanel: Transcribe', () => {
  beforeEach(() => {
    mockFeatures = { captionsTranscribe: true, captionsTranslate: true };
  });

  it('is not there at all while transcription is off for the channel, even with minutes', async () => {
    mockFeatures = { captionsTranscribe: false, captionsTranslate: true };
    setup();
    const { container } = render(panel());
    await waitFor(() => expect(getCaptionMinutes).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="caption-transcribe"]')).toBeNull();
  });

  it('switched off meanwhile (404 feature_off): no message, the features are read again', async () => {
    setup();
    startCaptionJob.mockResolvedValue({ ok: false, status: 404, error: 'feature_off', details: { code: 'feature_off' } });
    render(panel());
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(mockRefreshFeatures).toHaveBeenCalledWith('c1'));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stays hidden when the minutes cannot be read and there is nothing else', async () => {
    setup({ minutes: null });
    const { container } = render(panel());
    await waitFor(() => expect(getCaptionMinutes).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="caption-transcribe"]')).toBeNull();
  });

  it('shows the meter and the cost, picks the video language and starts after confirming', async () => {
    setup();
    render(panel({ spokenLanguage: 'en' }));
    expect(await screen.findByTestId('caption-minutes')).toHaveTextContent('Caption minutes: 34 / 120 this month • resets Dec 1');
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '34');
    expect(screen.getByTestId('caption-transcribe-cost')).toHaveTextContent('This uses 17 of your 86 remaining caption minutes.');
    expect(screen.getByLabelText('Language spoken in the video', { selector: 'select' })).toHaveValue('en');
    fireEvent.click(screen.getByTestId('caption-transcribe-action'));
    expect(await screen.findByText('Transcribe this video?')).toBeInTheDocument();
    expect(startCaptionJob).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'en', PRESS));
  });

  it('with captions there already, and while another run is at work, it asks nothing about replacing: a new version', async () => {
    setup({ jobs: [job()], versions: [version(3, { state: 'in_progress', jobId: 'j1' }), version(2, { published: true })] });
    render(panel());
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Transcribe this video?');
    expect(dialog).not.toHaveTextContent(/replace|already/i);
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'ar', PRESS));
  });

  it('each press is a run of its own; after one with no answer, the next press sends the same id', async () => {
    setup();
    (crypto.randomUUID as jest.Mock).mockReturnValueOnce('press-one').mockReturnValueOnce('press-two');
    startCaptionJob.mockResolvedValueOnce({ ok: false, status: 0, error: 'network' });
    render(panel());
    for (let n = 1; n <= 3; n++) {
      await waitFor(() => expect(screen.getByTestId('caption-transcribe-action')).toBeEnabled());
      fireEvent.click(screen.getByTestId('caption-transcribe-action'));
      fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
      await waitFor(() => expect(startCaptionJob).toHaveBeenCalledTimes(n));
    }
    expect(startCaptionJob.mock.calls.map((c) => c[2])).toEqual(['press-one', 'press-one', 'press-two']);
  });

  it('a 402 (balance 0 or below) says when the minutes reset instead of the button, with no link', async () => {
    setup();
    startCaptionJob.mockResolvedValue({
      ok: false,
      status: 402,
      error: 'upgrade_required',
      details: { entitlement: 'captions.monthlyMinutes', minutesNeeded: 17, usage: usage({ monthUsed: 120, remaining: 0, warning: true }) },
    });
    render(panel());
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    expect(await screen.findByTestId('caption-minutes-short')).toHaveTextContent("You’ve used all of this month’s caption minutes. They reset on Dec 1.");
    expect(screen.getByTestId('caption-minutes-short').querySelector('a')).toBeNull();
    expect(screen.queryByTestId('caption-transcribe-action')).toBeNull();
    expect(screen.queryByTestId('caption-minutes-warning')).toBeNull();
  });

  it('a job that costs more than is left still starts, and the confirm says how far over it goes', async () => {
    setup({ minutes: { usage: usage({ monthUsed: 110, remaining: 10, warning: true }), minutesNeeded: 17 } });
    render(panel());
    const overText = "This uses 17 minutes and you have 10 left. You’ll go 7 minutes over, and that comes off next month’s minutes.";
    expect(await screen.findByTestId('caption-transcribe-cost')).toHaveTextContent(overText);
    expect(screen.queryByTestId('caption-minutes-short')).toBeNull();
    fireEvent.click(screen.getByTestId('caption-transcribe-action'));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(overText);
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'ar', PRESS));
  });

  it('a negative balance shows the overdraft in red and stops new starts', async () => {
    setup({ minutes: { usage: usage({ monthUsed: 120, overdraft: 7, remaining: -7, warning: true }), minutesNeeded: 17 } });
    const { unmount } = render(panel());
    expect(await screen.findByTestId('caption-minutes')).toHaveTextContent('Caption minutes: 127 / 120 this month • 7 over');
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuetext', 'Caption minutes: 127 / 120 this month • 7 over');
    expect(screen.getByTestId('caption-minutes-short')).toHaveTextContent("You’re 7 minutes over this month’s caption minutes.");
    expect(screen.queryByTestId('caption-transcribe-action')).toBeNull();
    unmount();
  });

  it('while a job runs, the meter says its minutes are already counted', async () => {
    setup({ jobs: [job()], minutes: { usage: usage({ monthUsed: 51, remaining: 69, held: 17 }), minutesNeeded: 17 } });
    render(panel());
    expect(await screen.findByTestId('caption-minutes-held')).toHaveTextContent('Includes 17 minutes for the transcription in progress.');
  });

  it('unlimited plans see no meter limit and the unlimited cost', async () => {
    setup({ minutes: { usage: usage({ unlimited: true, via: 'super_admin', monthLimit: null, remaining: null }), minutesNeeded: 17 } });
    render(panel());
    expect(await screen.findByTestId('caption-minutes')).toHaveTextContent('Caption minutes: no monthly limit');
    expect(screen.queryByRole('meter')).toBeNull();
    expect(screen.getByTestId('caption-transcribe-cost')).toHaveTextContent('This uses 17 caption minutes. Your plan has no monthly limit.');
  });

  it('waits for the video length before offering Transcribe', async () => {
    setup({ minutes: { usage: usage(), minutesNeeded: null } });
    render(panel());
    expect(await screen.findByTestId('caption-transcribe-cost')).toHaveTextContent('once it has finished processing');
    expect(screen.getByTestId('caption-transcribe-action')).toBeDisabled();
  });

  it('a job waiting for the site budget reads like any queued job (no cap, reason or reset), and polls until its version is ready', async () => {
    jest.useFakeTimers();
    setup({ jobs: [job({ status: 'waiting_budget', progress: null })], versions: [version(1, { state: 'in_progress', jobId: 'j1', cues: 0 })] });
    render(panel());
    await act(async () => void (await jest.advanceTimersByTimeAsync(0)));
    const row = screen.getByTestId('caption-version');
    expect(row).toHaveTextContent('Version 1');
    expect(screen.getByTestId('caption-version-state')).toHaveTextContent('Waiting to start');
    // People are never told about the site's caption budget (owner 2026-12-20)
    expect(row.textContent).not.toMatch(/capacity|budget|used up|tomorrow|today|limit/i);
    listCaptionJobs.mockResolvedValue({ ok: true, data: { jobs: [job({ status: 'ready', minutesCharged: 17 })] } });
    listCaptionVersions.mockResolvedValue({ ok: true, data: { versions: [version(1, { jobId: 'j1' })] } });
    await act(async () => void (await jest.advanceTimersByTimeAsync(8000)));
    expect(screen.getByTestId('caption-versions-notice')).toHaveTextContent('Version 1 in Arabic is ready to check.');
    expect(screen.getByTestId('caption-version')).toHaveAttribute('data-state', 'unpublished');
  });

  it('cancels after confirming; a job writing its text says it is almost done', async () => {
    setup({ jobs: [job()], versions: [version(1, { state: 'in_progress', jobId: 'j1' })] });
    cancelCaptionJob.mockResolvedValueOnce({ ok: false, status: 409, error: 'job_finishing' });
    render(panel());
    expect(await screen.findByTestId('caption-version-state')).toHaveTextContent('Transcribing: 3 of 7');
    fireEvent.click(screen.getByTestId('caption-version-cancel'));
    expect(await screen.findByRole('button', { name: 'Keep transcribing' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel transcription' }));
    await waitFor(() => expect(cancelCaptionJob).toHaveBeenCalledWith('v1', 'j1'));
    expect(await screen.findByText(/the captions are being written/)).toBeInTheDocument();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('a failed run says why and that the minutes came back; Try again is a new version, and the good ones stay', async () => {
    setup({ jobs: [job({ id: 'j4', status: 'failed', error: 'no_speech', progress: null })], versions: [version(4, { state: 'failed', error: 'no_speech', jobId: 'j4' }), version(3), version(2), version(1, { published: true })] });
    render(panel());
    const rows = await screen.findAllByTestId('caption-version');
    expect(rows.map((r) => r.getAttribute('data-number'))).toEqual(['4', '3', '2', '1']);
    expect(rows[0]).toHaveTextContent('No speech was found in this video.');
    expect(rows[0]).toHaveTextContent('Your 17 caption minutes were given back.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again (Version 4)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'ar', PRESS));
  });

  it('a server failure is reported and shown in plain words', async () => {
    setup();
    startCaptionJob.mockResolvedValue({ ok: false, status: 500, error: 'internal' });
    render(panel());
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    expect(await screen.findByText("Couldn’t start the transcription. Try again.")).toBeInTheDocument();
    expect(reportError).toHaveBeenCalled();
  });
});
