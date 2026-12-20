import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BULK_TRANSCRIBE_STATES, type BulkTranscribeRun } from '@al-ummah/shared-types';
import { BulkTranscribeDialog } from '../BulkTranscribeDialog';
import { BulkTranscribeError } from '@/lib/api/bulk-transcribe';
import { reportError } from '@/lib/errors/reporter';

const mockApi = jest.fn();
jest.mock('@/lib/api/bulk-transcribe', () => ({
  BulkTranscribeError: class extends Error { constructor(code: string, readonly status: number) { super(code); } },
  bulkTranscribe: (...args: unknown[]) => mockApi(...args),
}));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn() }));

const usage = { unlimited: false, remaining: 30, resetsAt: '2027-01-01T00:00:00.000Z' };
const candidate = (videoId: string, minutes: number) => ({ videoId, title: `Video ${videoId}`, titleLocalized: { ar: `مرئي ${videoId}` }, durationSeconds: minutes * 60, minutes, isShort: false });
const page = (items: unknown[], extra = {}) => ({ preview: { usage, items, notReady: 0, captioned: 0, inProgress: 0, checked: items.length, nextCursor: null, indexComplete: true, ...extra } });
const run = (extra: Partial<BulkTranscribeRun> = {}, counts = {}): BulkTranscribeRun => ({
  id: 'run1', status: 'succeeded', createdAt: '2026-12-20T10:00:00.000Z', language: 'auto', checking: false, total: 2, active: true, retryable: 0, nextOffset: null,
  counts: { ...(Object.fromEntries(BULK_TRANSCRIBE_STATES.map((s) => [s, 0])) as BulkTranscribeRun['counts']), queued: 2, ...counts },
  items: [
    { videoId: 'a', title: 'Video a', state: 'queued', language: null, error: null },
    { videoId: 'b', title: 'Video b', state: 'queued', language: null, error: null },
  ],
  ...extra,
});

let answers: Record<string, unknown[]>;
const open = (props = {}) => render(<BulkTranscribeDialog locale="en" channelId="c1" open onClose={jest.fn()} onFeatureOff={jest.fn()} {...props} />);
const sent = (action: string) => mockApi.mock.calls.map(([input]) => input).filter((input) => input.action === action);

describe('BulkTranscribeDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    answers = { status: [{ run: null }], preview: [page([candidate('a', 20), candidate('b', 25), candidate('c', 5)])], start: [{ run: run(), existing: false }], retry: [{ run: run({ id: 'run2' }) }] };
    // The last answer of an action repeats
    mockApi.mockImplementation(async ({ action }: { action: string }) => {
      const answer = answers[action].length > 1 ? answers[action].shift() : answers[action][0];
      if (answer instanceof Error) throw answer;
      return answer;
    });
  });
  afterEach(() => jest.useRealTimers());

  it('reads every page, says what fits and lists what does not, then starts one run with all of them', async () => {
    answers.preview = [page([candidate('a', 20)], { nextCursor: '50_a', notReady: 1, captioned: 4 }), page([candidate('b', 25), candidate('c', 5)], { captioned: 1, inProgress: 1 })];
    open();
    expect((await screen.findByTestId('studio-transcribe-count')).textContent).toBe('2 videos will be transcribed · 5 already have captions · 1 is being transcribed now');
    expect(screen.getByRole('heading', { name: 'Transcribe' })).toBeInTheDocument();
    expect(sent('preview').map((input) => input.cursor)).toEqual([undefined, '50_a']);
    expect(screen.getByTestId('studio-transcribe-needed')).toHaveTextContent('50');
    expect(screen.getByTestId('studio-transcribe-left')).toHaveTextContent('30');
    expect(screen.getByTestId('studio-transcribe-left')).toHaveTextContent('Resets Jan 1');
    const skipped = screen.getByTestId('studio-transcribe-skipped');
    expect(within(skipped).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Video b25 minutes']);
    expect(screen.getByText(/1 more video can’t be transcribed yet/)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('studio-transcribe-language'), { target: { value: 'ur' } });
    fireEvent.click(screen.getByTestId('studio-transcribe-confirm'));
    expect(await screen.findByTestId('studio-transcribe-progress')).toHaveTextContent('0 of 2 finished');
    expect(sent('start')).toEqual([{ action: 'start', channelId: 'c1', operationId: expect.any(String), language: 'ur' }]);
  });

  it('chosen videos: the preview and the run name only them; a run already at work shows instead, and says so', async () => {
    const { unmount } = open({ videoIds: ['a', 'b'] });
    fireEvent.click(await screen.findByTestId('studio-transcribe-confirm'));
    await screen.findByTestId('studio-transcribe-progress');
    expect([sent('preview')[0].videoIds, sent('start')[0].videoIds]).toEqual([['a', 'b'], ['a', 'b']]);
    unmount();
    answers.status = [{ run: run() }];
    open({ videoIds: ['a'] });
    expect(await screen.findByText(/already running/)).toBeInTheDocument();
  });

  it('detects each video’s language unless one is chosen, and a lost answer is sent again as the same run', async () => {
    answers.start = [new BulkTranscribeError('network', 0), { run: run(), existing: false }];
    open();
    fireEvent.click(await screen.findByTestId('studio-transcribe-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t start the transcription');
    expect(reportError).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('studio-transcribe-confirm'));
    await screen.findByTestId('studio-transcribe-progress');
    const [first, second] = sent('start');
    expect(first.language).toBe('auto');
    expect(second).toEqual(first);
  });

  it('offers no start when nothing fits or there is nothing to transcribe', async () => {
    answers.preview = [page([candidate('a', 31)])];
    const { unmount } = open();
    expect(await screen.findByTestId('studio-transcribe-count')).toHaveTextContent('No video fits');
    expect(screen.getByTestId('studio-transcribe-skipped')).toHaveTextContent('Video a');
    expect(screen.queryByTestId('studio-transcribe-confirm')).toBeNull();
    unmount();
    answers.preview = [page([])];
    open();
    expect(await screen.findByText(/No videos need a transcription/)).toBeInTheDocument();
    expect(screen.queryByTestId('studio-transcribe-confirm')).toBeNull();
  });

  it('an Unlimited owner sees no minutes left, no reset and nothing skipped', async () => {
    answers.preview = [{ preview: { ...page([candidate('a', 20), candidate('b', 600)]).preview, usage: { unlimited: true, remaining: null, resetsAt: usage.resetsAt } } }];
    const { unmount } = open();
    expect(await screen.findByTestId('studio-transcribe-count')).toHaveTextContent('2');
    expect(screen.getByTestId('studio-transcribe-needed')).toHaveTextContent('620');
    for (const id of ['left', 'skipped']) expect(screen.queryByTestId(`studio-transcribe-${id}`)).toBeNull();
    expect(screen.getByTestId('studio-transcribe-preview')).not.toHaveTextContent(/left|Resets|limit/);
    expect(screen.getByTestId('studio-transcribe-confirm')).toHaveTextContent('Transcribe 2 videos');
    unmount();
    open({ locale: 'ar' });
    expect(await screen.findByTestId('studio-transcribe-preview')).not.toHaveTextContent(/المتبقية|تتجدد|حد/);
  });

  it('a run still going through the channel gives no total; one that ended before the end can go on', async () => {
    answers.status = [{ run: run({ status: 'running', checking: true }) }];
    const { unmount } = open();
    expect(await screen.findByTestId('studio-transcribe-progress')).toHaveTextContent('Checking your videos…');
    expect(screen.getByTestId('studio-transcribe-progress')).not.toHaveTextContent('finished');
    unmount();
    answers.status = [{ run: run({ status: 'cancelled', checking: true, active: false, total: 0, items: [] }, { queued: 0 }) }];
    open();
    fireEvent.click(await screen.findByTestId('studio-transcribe-last'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(sent('retry')).toHaveLength(1));
  });

  it.each([
    ['en', 'Failed 1·Skipped 1 (not enough minutes)·Drafts ready 1', 'Started Dec 20'],
    ['ar', 'لم ينجح ١،تُخطّي ١ (الدقائق لا تكفي)،مسودة جاهزة ١', 'بدأت في ٢٠ ديسمبر'],
  ])('the totals put each count next to its label, and the date names the month (%s)', async (locale, totals, started) => {
    answers.status = [{ run: run({ active: false, total: 3 }, { queued: 0, failed: 1, no_minutes: 1, ready: 1 }) }];
    open({ locale });
    fireEvent.click(await screen.findByTestId('studio-transcribe-last'));
    expect(screen.getByTestId('studio-transcribe-counts').textContent).toBe(totals);
    expect(screen.getByTestId('studio-transcribe-progress')).toHaveTextContent(started);
  });

  it('opens on the run at work and follows it until it ends', async () => {
    jest.useFakeTimers();
    answers.status = [{ run: run() }, { run: run({ active: false, items: [{ videoId: 'a', title: 'Video a', state: 'ready', language: 'ar', error: null }] }, { queued: 0, ready: 2 }) }];
    open();
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('studio-transcribe-progress')).toHaveTextContent('0 of 2 finished');
    expect(sent('preview')).toHaveLength(0);
    await act(async () => { await jest.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByTestId('studio-transcribe-progress')).toHaveTextContent('2 of 2 finished');
    expect(screen.getByTestId('studio-transcribe-item')).toHaveTextContent('Draft ready (Arabic)');
    expect(screen.getByRole('link', { name: 'Check draft' })).toHaveAttribute('href', '/en/studio/c1/content/videos/a/edit');
    const before = mockApi.mock.calls.length;
    await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
    expect(mockApi.mock.calls).toHaveLength(before);
  });

  it('the last run shows why a video failed and retries the failed ones', async () => {
    answers.status = [{ run: run({ active: false, retryable: 1, items: [{ videoId: 'a', title: 'Video a', state: 'failed', language: null, error: 'audio_unavailable' }] }, { queued: 0, failed: 1, ready: 1 }) }];
    open();
    fireEvent.click(await screen.findByTestId('studio-transcribe-last'));
    expect(screen.getByTestId('studio-transcribe-item')).toHaveTextContent('We couldn’t get the audio of this video.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry 1 failed video' }));
    await waitFor(() => expect(sent('retry')).toEqual([{ action: 'retry', channelId: 'c1', jobId: 'run1' }]));
    expect(await screen.findByTestId('studio-transcribe-progress')).toHaveTextContent('0 of 2 finished');
  });

  it('a video the site makes wait only reads "Waiting to start", with no reason and counted once', async () => {
    answers.status = [{ run: run({ items: [{ videoId: 'a', title: 'Video a', state: 'waiting_budget', language: null, error: null }] }, { queued: 1, waiting_budget: 2 }) }];
    open();
    expect(await screen.findByTestId('studio-transcribe-item')).toHaveTextContent('Waiting to start');
    expect(screen.getByTestId('studio-transcribe-counts').textContent).toBe('Waiting to start 3');
    expect(screen.getByTestId('studio-transcribe-dialog')).not.toHaveTextContent(/capacity|tomorrow|budget/i);
  });

  it('a switched-off feature closes it; a missing permission is said, not reported', async () => {
    const onFeatureOff = jest.fn();
    answers.status = [new BulkTranscribeError('feature_off', 404)];
    const { unmount } = open({ onFeatureOff });
    await waitFor(() => expect(onFeatureOff).toHaveBeenCalled());
    unmount();
    answers.status = [new BulkTranscribeError('forbidden', 403)];
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('You don’t have permission');
    expect(reportError).not.toHaveBeenCalled();
  });

  it('Arabic: right to left, Arabic titles and digits, counted nouns agree', async () => {
    open({ locale: 'ar' });
    const dialog = await screen.findByTestId('studio-transcribe-dialog');
    await screen.findByTestId('studio-transcribe-preview');
    expect(dialog).toHaveAttribute('dir', 'rtl');
    expect(screen.getByTestId('studio-transcribe-count')).toHaveTextContent('سيُفرَّغ مرئيان');
    expect(screen.getByTestId('studio-transcribe-skipped')).toHaveTextContent('مرئي b');
    expect(dialog.textContent).not.toMatch(/[0-9{}#]/);
  });
});
