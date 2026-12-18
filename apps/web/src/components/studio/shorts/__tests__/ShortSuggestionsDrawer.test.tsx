import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EN_TRANSLATIONS, type ShortSuggestionRunView, type ShortSuggestionView } from '@al-ummah/shared-types';
import { ShortSuggestionsDrawer, SUGGEST_POLL_MS } from '../ShortSuggestionsDrawer';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockT, lang: 'en', isRTL: false }) }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn(async () => 'tok') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
const mockT = EN_TRANSLATIONS;
const text = EN_TRANSLATIONS.studio.shortSuggest;
const UUID = '0b5e3c1a-6f4d-4f2b-9a51-2b0d7a1c9e10';

const runView = (over: Partial<ShortSuggestionRunView> = {}): ShortSuggestionRunView => ({
  id: 'run1', videoId: 'v1', channelId: 'c1', trigger: 'manual', status: 'ready', error: null, transcriptSource: 'draft', transcriptLanguage: 'ar', model: 'm',
  countedMinutes: 60, createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', completedAt: '2026-12-08T00:01:00Z', ...over,
});
const suggestion = (over: Partial<ShortSuggestionView> = {}): ShortSuggestionView => ({
  id: UUID, runId: 'run1', videoId: 'v1', channelId: 'c1', startSec: 751, endSec: 842, durationSec: 91, titleEn: 'Why we pray Duha', titleAr: 'لماذا نصلي الضحى',
  hookQuote: 'The Prophet ﷺ advised three things', reason: 'Self-contained answer', score: 92,
  audioSignals: [{ kind: 'emphasis', atSec: 760, value: 2.1 }, { kind: 'pause_before', atSec: 750, value: 0.8 }, { kind: 'emphasis', atSec: 800, value: 2 }],
  status: 'new', extractedVideoId: null, createdAt: '2026-12-08T00:01:00Z', updatedAt: '2026-12-08T00:01:00Z', ...over,
});

type Route = (url: string, init: RequestInit) => { status: number; body: unknown } | undefined;
let routes: Route[] = [];
const fetchMock = jest.fn(async (url: string, init: RequestInit = {}) => {
  for (const route of routes) {
    const hit = route(url, init);
    if (hit) return { ok: hit.status < 400, status: hit.status, json: async () => hit.body } as Response;
  }
  return { ok: false, status: 404, json: async () => ({ success: false, code: 'not_found' }) } as Response;
});
const ok = (data: unknown, status = 200) => ({ status, body: { success: true, data } });
const PATH = '/api/studio/projects/v1/short-suggestions';
const isGet = (u: string, i: RequestInit) => (i.method ?? 'GET') === 'GET' && u.includes(PATH);
const isPost = (u: string, i: RequestInit) => i.method === 'POST' && u.endsWith(PATH);
const calls = (pred: (u: string, i: RequestInit) => boolean) => fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i ?? {}));

const renderDrawer = (props: Partial<React.ComponentProps<typeof ShortSuggestionsDrawer>> = {}) =>
  render(<ShortSuggestionsDrawer locale="en" channelId="c1" videoId="v1" canExtractShort canTranscribe {...props} />);
const openDrawer = () => fireEvent.click(screen.getByTestId('studio-suggest-shorts-button'));

beforeEach(() => {
  jest.useRealTimers();
  fetchMock.mockClear();
  global.fetch = fetchMock as unknown as typeof fetch;
  routes = [];
});

describe('ShortSuggestionsDrawer', () => {
  it('reads nothing until opened, then offers Find moments when the video has no run', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: null, suggestions: [] }) : undefined)];
    renderDrawer();
    expect(fetchMock).not.toHaveBeenCalled();
    openDrawer();
    expect(await screen.findByTestId('short-suggestions-find')).toHaveTextContent(text.find);
    expect(calls(isPost)).toHaveLength(0);
  });

  it('needs_captions: a plain notice with the way to Subtitles, no upsell', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: null, suggestions: [] }) : undefined), (u, i) => (isPost(u, i) ? ok({ state: 'needs_captions', run: null, suggestions: [] }) : undefined)];
    const target = document.createElement('div');
    target.id = 'video-edit-subtitles';
    target.scrollIntoView = jest.fn();
    document.body.appendChild(target);
    renderDrawer();
    openDrawer();
    fireEvent.click(await screen.findByTestId('short-suggestions-find'));
    const notice = await screen.findByTestId('short-suggestions-needs-captions');
    expect(notice).toHaveTextContent(text.needsCaptions);
    expect(notice).toHaveTextContent(text.needsCaptionsTranscribe);
    expect(notice.textContent).not.toMatch(/upgrade|plan|tier/i);
    jest.useFakeTimers();
    fireEvent.click(screen.getByTestId('short-suggestions-go-subtitles'));
    act(() => jest.runOnlyPendingTimers());
    expect(target.scrollIntoView).toHaveBeenCalled();
    jest.useRealTimers();
    target.remove();
  });

  it('needs_captions without transcription: asks for a subtitle file', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: null, suggestions: [] }) : undefined), (u, i) => (isPost(u, i) ? ok({ state: 'needs_captions', run: null, suggestions: [] }) : undefined)];
    renderDrawer({ canTranscribe: false });
    openDrawer();
    fireEvent.click(await screen.findByTestId('short-suggestions-find'));
    expect(await screen.findByTestId('short-suggestions-needs-captions')).toHaveTextContent(text.needsCaptionsUpload);
  });

  it('polls a running analysis every few seconds and stops when it is ready', async () => {
    jest.useFakeTimers();
    let reads = 0;
    routes = [(u, i) => {
      if (!isGet(u, i)) return undefined;
      reads += 1;
      return reads < 3 ? ok({ run: runView({ status: reads === 1 ? 'waiting_audio' : 'analyzing', completedAt: null }), suggestions: [] }) : ok({ run: runView(), suggestions: [suggestion()] });
    }];
    renderDrawer();
    openDrawer();
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('short-suggestions-running')).toHaveTextContent(text.status.waiting_audio));
    await act(async () => { jest.advanceTimersByTime(SUGGEST_POLL_MS); });
    await waitFor(() => expect(screen.getByTestId('short-suggestions-running')).toHaveAttribute('data-status', 'analyzing'));
    await act(async () => { jest.advanceTimersByTime(SUGGEST_POLL_MS); });
    await waitFor(() => expect(screen.getAllByTestId('short-suggestion-card')).toHaveLength(1));
    expect(screen.queryByTestId('short-suggestions-running')).toBeNull();
    const before = calls(isGet).length;
    await act(async () => { jest.advanceTimersByTime(SUGGEST_POLL_MS * 3); });
    expect(calls(isGet).length).toBe(before);
    jest.useRealTimers();
  });

  it('stops polling on unmount', async () => {
    jest.useFakeTimers();
    routes = [(u, i) => (isGet(u, i) ? ok({ run: runView({ status: 'analyzing', completedAt: null }), suggestions: [] }) : undefined)];
    const { unmount } = renderDrawer();
    openDrawer();
    await act(async () => { await Promise.resolve(); });
    await waitFor(() => expect(screen.getByTestId('short-suggestions-running')).toBeInTheDocument());
    unmount();
    const before = calls(isGet).length;
    await act(async () => { jest.advanceTimersByTime(SUGGEST_POLL_MS * 4); });
    expect(calls(isGet).length).toBe(before);
    jest.useRealTimers();
  });

  it('shows cards: title, range, length, score, reason, hook, signals and the Extract deep link', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: runView(), suggestions: [suggestion(), suggestion({ id: 's2', status: 'extracted', extractedVideoId: 'short9', score: 70 })] }) : undefined)];
    renderDrawer();
    openDrawer();
    const [card, extracted] = await screen.findAllByTestId('short-suggestion-card');
    expect(within(card).getByTestId('short-suggestion-title')).toHaveTextContent('Why we pray Duha');
    expect(card).toHaveTextContent('لماذا نصلي الضحى');
    expect(within(card).getByTestId('short-suggestion-range')).toHaveTextContent('12:31 – 14:02');
    expect(within(card).getByTestId('short-suggestion-length')).toHaveTextContent('Length 1:31');
    expect(within(card).getByTestId('short-suggestion-score')).toHaveTextContent('92');
    expect(card).toHaveTextContent('Self-contained answer');
    expect(within(card).getByTestId('short-suggestion-hook')).toHaveTextContent('The Prophet');
    const signals = within(card).getByTestId('short-suggestion-signals');
    expect(signals.querySelectorAll('li')).toHaveLength(2);
    expect(signals).toHaveTextContent(text.card.signals.emphasis);
    expect(signals).toHaveTextContent(text.card.signals.pause_before);
    expect(within(card).getByTestId('short-suggestion-extract')).toHaveAttribute('href', `/en/studio/c1/content/videos/v1/extract-short?start=751&end=842&title=Why%20we%20pray%20Duha&suggestionId=${UUID}`);
    expect(within(extracted).getByTestId('short-suggestion-extracted')).toHaveAttribute('href', '/en/studio/c1/content/videos/short9/edit');
    expect(within(extracted).queryByTestId('short-suggestion-extract')).toBeNull();
    expect(screen.getByTestId('short-suggestions-count')).toHaveTextContent('2 suggestions');
  });

  it('hides Extract when the extractor is not available', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: runView(), suggestions: [suggestion()] }) : undefined)];
    renderDrawer({ canExtractShort: false });
    openDrawer();
    await screen.findByTestId('short-suggestion-card');
    expect(screen.queryByTestId('short-suggestion-extract')).toBeNull();
  });

  it('dismisses a card', async () => {
    routes = [
      (u, i) => (isGet(u, i) ? ok({ run: runView(), suggestions: [suggestion()] }) : undefined),
      (u, i) => (i.method === 'POST' && u.endsWith(`/short-suggestions/${UUID}/dismiss`) ? ok(suggestion({ status: 'dismissed' })) : undefined),
    ];
    renderDrawer();
    openDrawer();
    fireEvent.click(await screen.findByTestId('short-suggestion-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('short-suggestion-card')).toBeNull());
    expect(fetchMock.mock.calls.some(([u, i]) => String(u).endsWith(`/${UUID}/dismiss`) && (i as RequestInit).method === 'POST')).toBe(true);
  });

  it('regenerates with force, keeping the last suggestions shown while it runs', async () => {
    routes = [
      (u, i) => (isGet(u, i) ? ok({ run: runView(), suggestions: [suggestion()] }) : undefined),
      (u, i) => (isPost(u, i) ? ok({ state: 'started', run: runView({ id: 'run2', status: 'analyzing', completedAt: null }), suggestions: [] }, 201) : undefined),
    ];
    renderDrawer();
    openDrawer();
    fireEvent.click(await screen.findByTestId('short-suggestions-regenerate'));
    await waitFor(() => expect(calls(isPost)).toHaveLength(1));
    expect(JSON.parse(String((calls(isPost)[0][1] as RequestInit).body))).toEqual({ force: true });
    expect(await screen.findByTestId('short-suggestions-running')).toHaveTextContent(text.status.analyzing);
    expect(screen.getAllByTestId('short-suggestion-card')).toHaveLength(1);
  });

  it('empty: a ready run without suggestions says so', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: runView(), suggestions: [] }) : undefined)];
    renderDrawer();
    openDrawer();
    expect(await screen.findByTestId('short-suggestions-empty')).toHaveTextContent(text.empty);
  });

  it('failed: Try again starts a run', async () => {
    routes = [
      (u, i) => (isGet(u, i) ? ok({ run: runView({ status: 'failed', error: 'ai_failed' }), suggestions: [] }) : undefined),
      (u, i) => (isPost(u, i) ? ok({ state: 'started', run: runView({ id: 'run2', status: 'waiting_audio', completedAt: null }), suggestions: [] }, 201) : undefined),
    ];
    renderDrawer();
    openDrawer();
    expect(await screen.findByTestId('short-suggestions-failed')).toHaveTextContent(text.failed);
    fireEvent.click(screen.getByTestId('short-suggestions-retry'));
    expect(await screen.findByTestId('short-suggestions-running')).toHaveTextContent(text.status.waiting_audio);
    expect(JSON.parse(String((calls(isPost)[0][1] as RequestInit).body))).toEqual({ force: false });
  });

  it('402: the allowance as a plain fact with the reset date, no upsell', async () => {
    routes = [
      (u, i) => (isGet(u, i) ? ok({ run: null, suggestions: [] }) : undefined),
      (u, i) => (isPost(u, i) ? { status: 402, body: { success: false, code: 'shorts_suggest_quota', limitMinutes: 600, usedMinutes: 590, neededMinutes: 60, resetsAt: '2027-01-01T00:00:00.000Z' } } : undefined),
    ];
    renderDrawer();
    openDrawer();
    fireEvent.click(await screen.findByTestId('short-suggestions-find'));
    const notice = await screen.findByTestId('short-suggestions-quota');
    expect(notice).toHaveTextContent('590 of 600 minutes');
    expect(notice).toHaveTextContent('January 1, 2027');
    expect(notice.querySelector('a')).toBeNull();
    expect(notice.textContent).not.toMatch(/upgrade|plan|tier/i);
    expect(screen.queryByTestId('short-suggestions-find')).toBeNull();
  });

  it('opens on arrival with defaultOpen', async () => {
    routes = [(u, i) => (isGet(u, i) ? ok({ run: null, suggestions: [] }) : undefined)];
    renderDrawer({ defaultOpen: true });
    expect(await screen.findByTestId('short-suggestions-drawer')).toBeInTheDocument();
  });
});
