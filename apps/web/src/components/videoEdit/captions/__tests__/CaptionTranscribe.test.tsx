import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', isRTL: false }),
}));
let mockFeatures: Record<string, boolean> = {};
const mockRefreshFeatures = jest.fn(async () => undefined);
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }), refreshFeatures: (...a: unknown[]) => mockRefreshFeatures(...(a as [])) }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
jest.mock('../CaptionDraftEditor', () => ({ __esModule: true, default: () => null }));

const listCaptionDrafts = jest.fn();
const listCaptionJobs = jest.fn();
const getCaptionMinutes = jest.fn();
const startCaptionJob = jest.fn();
const cancelCaptionJob = jest.fn();
jest.mock('@/lib/api/caption-drafts', () => ({
  listCaptionDrafts: (...a: unknown[]) => listCaptionDrafts(...a),
  listCaptionJobs: (...a: unknown[]) => listCaptionJobs(...a),
  getCaptionMinutes: (...a: unknown[]) => getCaptionMinutes(...a),
  startCaptionJob: (...a: unknown[]) => startCaptionJob(...a),
  cancelCaptionJob: (...a: unknown[]) => cancelCaptionJob(...a),
  claimReviewTranscript: jest.fn(),
  deleteCaptionDraft: jest.fn(),
  publishCaptionDraft: jest.fn(),
}));

import { reportError } from '@/lib/errors/reporter';
import CaptionDraftsPanel from '../CaptionDraftsPanel';
import { jobStepText, visibleJobs } from '../CaptionTranscribe';
import { CAPTIONS_EN } from '@al-ummah/shared-types';

const usage = (over: Record<string, unknown> = {}) => ({
  period: '2026-11',
  resetsAt: '2026-12-01T00:00:00.000Z',
  unlimited: false,
  via: 'tier',
  tierMinutes: 120,
  monthGranted: 0,
  monthLimit: 120,
  monthUsed: 34,
  packsRemaining: 0,
  overdraft: 0,
  held: 0,
  remaining: 86,
  warning: false,
  ...over,
});
const job = (over: Record<string, unknown> = {}) => ({
  id: 'j1',
  videoId: 'v1',
  language: 'ar',
  replace: false,
  status: 'transcribing',
  progress: { done: 3, total: 7 },
  minutesReserved: 17,
  minutesCharged: null,
  waived: false,
  error: null,
  createdAt: '2026-11-14T00:00:00Z',
  updatedAt: '2026-11-14T00:00:00Z',
  finishedAt: null,
  ...over,
});
const arDraft = { language: 'ar', version: 2, kind: 'source', origin: 'transcription', edited: false, cues: 4, pendingQuran: 0, updatedAt: '2026-11-13T00:00:00Z', track: 'none' };

const setup = ({ jobs = [] as unknown[], minutes = { usage: usage(), minutesNeeded: 17 } as unknown, drafts = [] as unknown[] } = {}) => {
  listCaptionDrafts.mockResolvedValue({ ok: true, data: { drafts, claims: [], transcriptAvailable: false } });
  listCaptionJobs.mockResolvedValue({ ok: true, data: { jobs } });
  getCaptionMinutes.mockResolvedValue(minutes ? { ok: true, data: minutes } : { ok: false, status: 403, error: 'forbidden' });
};

beforeEach(() => {
  jest.clearAllMocks();
  startCaptionJob.mockResolvedValue({ ok: true, data: { job: job({ status: 'queued', progress: null }), existing: false } });
});
afterEach(() => jest.useRealTimers());

describe('CaptionTranscribe helpers', () => {
  it('shows the newest job of each language while it runs or after it failed', () => {
    const list = [
      job({ id: 'a', language: 'ar', status: 'ready' }),
      job({ id: 'b', language: 'ar', status: 'failed' }),
      job({ id: 'c', language: 'en', status: 'failed', error: 'no_speech' }),
      job({ id: 'd', language: 'fr', status: 'cancelled' }),
    ];
    expect(visibleJobs(list as never).map((j) => j.id)).toEqual(['c']);
    expect(visibleJobs([job({ id: 'x', status: 'queued' })] as never).map((j) => j.id)).toEqual(['x']);
  });

  it('names each step, with the chunks while transcribing', () => {
    expect(jobStepText(CAPTIONS_EN.jobs, job() as never)).toBe('Transcribing 3/7');
    expect(jobStepText(CAPTIONS_EN.jobs, job({ progress: null }) as never)).toBe('Transcribing');
    expect(jobStepText(CAPTIONS_EN.jobs, job({ status: 'extracting' }) as never)).toBe('Preparing audio');
    expect(jobStepText(CAPTIONS_EN.jobs, job({ status: 'postprocessing' }) as never)).toBe('Checking Quran');
  });
});

describe('CaptionDraftsPanel: Transcribe', () => {
  beforeEach(() => {
    mockFeatures = { captionsTranscribe: true, captionsTranslate: true };
  });

  it('is not there at all while transcription is off for the channel, even with minutes', async () => {
    mockFeatures = { captionsTranscribe: false, captionsTranslate: true };
    setup();
    const { container } = render(<CaptionDraftsPanel videoId="v1" channelId="c1" />);
    await waitFor(() => expect(getCaptionMinutes).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="caption-transcribe"]')).toBeNull();
    expect(container.querySelector('[data-testid="caption-drafts"]')).toBeNull();
  });

  it('switched off meanwhile (404 feature_off): no message, the features are read again', async () => {
    setup();
    startCaptionJob.mockResolvedValue({ ok: false, status: 404, error: 'feature_off', details: { code: 'feature_off' } });
    render(<CaptionDraftsPanel videoId="v1" channelId="c1" />);
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(mockRefreshFeatures).toHaveBeenCalledWith('c1'));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stays hidden when the minutes cannot be read and there is nothing else', async () => {
    setup({ minutes: null });
    const { container } = render(<CaptionDraftsPanel videoId="v1" />);
    await waitFor(() => expect(getCaptionMinutes).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="caption-transcribe"]')).toBeNull();
  });

  it('shows the meter and the cost, picks the video language and starts after confirming', async () => {
    setup();
    render(<CaptionDraftsPanel videoId="v1" spokenLanguage="en" />);
    expect(await screen.findByTestId('caption-minutes')).toHaveTextContent('Caption minutes: 34 / 120 this month • resets Dec 1');
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '34');
    expect(screen.getByTestId('caption-transcribe-cost')).toHaveTextContent('This uses 17 of your 86 remaining caption minutes.');
    expect(screen.getByLabelText('Language spoken in the video', { selector: 'select' })).toHaveValue('en');
    fireEvent.click(screen.getByTestId('caption-transcribe-action'));
    expect(await screen.findByText('Transcribe this video?')).toBeInTheDocument();
    expect(startCaptionJob).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'en', false));
  });

  it('asks before replacing a draft in that language and starts with replace', async () => {
    setup({ drafts: [arDraft] });
    render(<CaptionDraftsPanel videoId="v1" />);
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    expect(await screen.findByText('Replace your draft?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'ar', true));
  });

  it('a 402 (balance 0 or below) says when the minutes reset instead of the button, with no link', async () => {
    setup();
    startCaptionJob.mockResolvedValue({
      ok: false,
      status: 402,
      error: 'upgrade_required',
      details: { entitlement: 'captions.monthlyMinutes', minutesNeeded: 17, usage: usage({ monthUsed: 120, remaining: 0, warning: true }) },
    });
    render(<CaptionDraftsPanel videoId="v1" />);
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    expect(await screen.findByTestId('caption-minutes-short')).toHaveTextContent("You’ve used all of this month’s caption minutes. They reset on Dec 1.");
    expect(screen.getByTestId('caption-minutes-short').querySelector('a')).toBeNull();
    expect(screen.queryByTestId('caption-transcribe-action')).toBeNull();
    expect(screen.queryByTestId('caption-minutes-warning')).toBeNull();
  });

  it('a job that costs more than is left still starts, and the confirm says how far over it goes', async () => {
    setup({ minutes: { usage: usage({ monthUsed: 110, remaining: 10, warning: true }), minutesNeeded: 17 } });
    render(<CaptionDraftsPanel videoId="v1" />);
    const overText = "This uses 17 minutes and you have 10 left. You’ll go 7 minutes over, and that comes off next month’s minutes.";
    expect(await screen.findByTestId('caption-transcribe-cost')).toHaveTextContent(overText);
    expect(screen.queryByTestId('caption-minutes-short')).toBeNull();
    fireEvent.click(screen.getByTestId('caption-transcribe-action'));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(overText);
    fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'ar', false));
  });

  it('a negative balance shows the overdraft in red and stops new starts', async () => {
    setup({ minutes: { usage: usage({ monthUsed: 120, overdraft: 7, remaining: -7, warning: true }), minutesNeeded: 17 } });
    const { unmount } = render(<CaptionDraftsPanel videoId="v1" />);
    expect(await screen.findByTestId('caption-minutes')).toHaveTextContent('Caption minutes: 127 / 120 this month • 7 over');
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuetext', 'Caption minutes: 127 / 120 this month • 7 over');
    expect(screen.getByTestId('caption-minutes-short')).toHaveTextContent("You’re 7 minutes over this month’s caption minutes.");
    expect(screen.queryByTestId('caption-transcribe-action')).toBeNull();
    unmount();
  });

  it('while a job runs, the meter says its minutes are already counted', async () => {
    setup({ jobs: [job()], minutes: { usage: usage({ monthUsed: 51, remaining: 69, held: 17 }), minutesNeeded: 17 } });
    render(<CaptionDraftsPanel videoId="v1" />);
    expect(await screen.findByTestId('caption-minutes-held')).toHaveTextContent('Includes 17 minutes for the transcription in progress.');
  });

  it('unlimited plans see no meter limit and the unlimited cost', async () => {
    setup({ minutes: { usage: usage({ unlimited: true, via: 'super_admin', monthLimit: null, remaining: null }), minutesNeeded: 17 } });
    render(<CaptionDraftsPanel videoId="v1" />);
    expect(await screen.findByTestId('caption-minutes')).toHaveTextContent('Caption minutes: no monthly limit');
    expect(screen.queryByRole('meter')).toBeNull();
    expect(screen.getByTestId('caption-transcribe-cost')).toHaveTextContent('This uses 17 caption minutes. Your plan has no monthly limit.');
  });

  it('waits for the video length before offering Transcribe', async () => {
    setup({ minutes: { usage: usage(), minutesNeeded: null } });
    render(<CaptionDraftsPanel videoId="v1" />);
    expect(await screen.findByTestId('caption-transcribe-cost')).toHaveTextContent('once it has finished processing');
    expect(screen.getByTestId('caption-transcribe-action')).toBeDisabled();
  });

  it('a job waiting for the site budget reads like any queued job (no cap, reason or reset), and polls until the draft is ready', async () => {
    jest.useFakeTimers();
    setup({ jobs: [job({ status: 'waiting_budget', progress: null })] });
    render(<CaptionDraftsPanel videoId="v1" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('caption-job')).toHaveTextContent('Arabic: Waiting to start');
    // People are never told about the site's caption budget (owner 2026-12-20)
    expect(document.body.textContent).not.toMatch(/capacity|budget|used up|tomorrow|today|limit/i);
    expect(screen.queryByTestId('caption-transcribe-action')).toBeNull();
    listCaptionJobs.mockResolvedValue({ ok: true, data: { jobs: [job({ status: 'ready', minutesCharged: 17 })] } });
    listCaptionDrafts.mockResolvedValue({ ok: true, data: { drafts: [arDraft], claims: [], transcriptAvailable: false } });
    await act(async () => {
      jest.advanceTimersByTime(8000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('caption-job-ready')).toHaveTextContent('The Arabic draft is ready to check.');
    expect(screen.queryByTestId('caption-job')).toBeNull();
  });

  it('cancels after confirming; a job writing its draft says it is almost done', async () => {
    setup({ jobs: [job()] });
    cancelCaptionJob.mockResolvedValueOnce({ ok: false, status: 409, error: 'job_finishing' });
    render(<CaptionDraftsPanel videoId="v1" />);
    fireEvent.click(await screen.findByTestId('caption-job-cancel'));
    expect(await screen.findByRole('button', { name: 'Keep transcribing' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel transcription' }));
    await waitFor(() => expect(cancelCaptionJob).toHaveBeenCalledWith('v1', 'j1'));
    expect(await screen.findByText(/the draft is being written/)).toBeInTheDocument();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('a failed job says why, that the minutes came back, and offers Try again', async () => {
    setup({ jobs: [job({ status: 'failed', error: 'no_speech', progress: null })] });
    render(<CaptionDraftsPanel videoId="v1" />);
    const failed = await screen.findByTestId('caption-job-failed');
    expect(failed).toHaveTextContent('Arabic: No speech was found in this video.');
    expect(failed).toHaveTextContent('Your 17 caption minutes were given back.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    await waitFor(() => expect(startCaptionJob).toHaveBeenCalledWith('v1', 'ar', false));
  });

  it('a server failure is reported and shown in plain words', async () => {
    setup();
    startCaptionJob.mockResolvedValue({ ok: false, status: 500, error: 'internal' });
    render(<CaptionDraftsPanel videoId="v1" />);
    fireEvent.click(await screen.findByTestId('caption-transcribe-action'));
    fireEvent.click(await screen.findByRole('button', { name: 'Transcribe' }));
    expect(await screen.findByText("Couldn’t start the transcription. Try again.")).toBeInTheDocument();
    expect(reportError).toHaveBeenCalled();
  });
});
