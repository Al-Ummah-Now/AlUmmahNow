import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EN_TRANSLATIONS, type ShortExtractionView } from '@al-ummah/shared-types';
import { ShortExtractor, SHORT_POLL_MS } from '../ShortExtractor';

const UUID = '0b5e3c1a-6f4d-4f2b-9a51-2b0d7a1c9e10';
let mockSearch = new URLSearchParams();
jest.mock('next/navigation', () => ({ useSearchParams: () => mockSearch, useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }) }));
jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockT, lang: 'en', isRTL: false }) }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn(async () => 'tok') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
const mockT = EN_TRANSLATIONS;

const view = (over: Partial<ShortExtractionView> = {}): ShortExtractionView => ({
  id: 'e1', channelId: 'c1', sourceVideoId: 'v1', targetVideoId: null, startSec: 754.5, endSec: 842,
  framing: { mode: 'crop', aspect: '9:16', cropX: 0.42 }, title: 'On patience', visibility: 'draft', includeSourceLink: true,
  suggestionId: null, status: 'queued', progress: 0, error: null, createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', ...over,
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
const calls = (method: string, path: string) => fetchMock.mock.calls.filter(([u, i]) => (i?.method ?? 'GET') === method && String(u).endsWith(path));

const VIDEO = { id: 'v1', title: 'Full lecture', videoUrl: '/clip.mp4', width: 1920, height: 1080, duration: 3600 };
const renderPage = () => render(<ShortExtractor locale="en" channelId="c1" video={VIDEO} />);

beforeEach(() => {
  jest.useRealTimers();
  fetchMock.mockClear();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockSearch = new URLSearchParams();
  routes = [(u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/api/studio/projects/v1/shorts') ? ok({ items: [] }) : undefined)];
});

describe('ShortExtractor', () => {
  it('opens on the deep link: range, title, framing and the suggested badge', async () => {
    mockSearch = new URLSearchParams(`start=754.5&end=842&title=On%20patience&suggestionId=${UUID}&framing=crop&cropX=0.42`);
    renderPage();
    expect(screen.getByTestId('short-start-handle')).toHaveAttribute('aria-valuenow', '754.5');
    expect(screen.getByTestId('short-end-handle')).toHaveAttribute('aria-valuenow', '842');
    expect(screen.getByTestId('short-title')).toHaveValue('On patience');
    expect(screen.getByTestId('reframe-preview')).toHaveAttribute('data-mode', 'crop');
    expect(screen.getByTestId('short-crop-track')).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByTestId('short-suggested-badge')).toHaveTextContent('Suggested moment');
    await waitFor(() => expect(calls('GET', '/shorts')).toHaveLength(1));
  });

  it('defaults: source title, draft, link and captions on', async () => {
    renderPage();
    await waitFor(() => expect(calls('GET', '/shorts')).toHaveLength(1));
    expect(screen.getByTestId('short-title')).toHaveValue('Full lecture');
    expect(screen.getByTestId('short-visibility-draft')).toBeChecked();
    expect(screen.getByTestId('short-include-source-link')).toBeChecked();
    expect(screen.getByTestId('short-copy-captions')).toBeChecked();
    expect(screen.queryByTestId('short-suggested-badge')).toBeNull();
  });

  it('creates with the channelId header, polls, links the Short and marks the suggestion once', async () => {
    mockSearch = new URLSearchParams(`start=754.5&end=842&title=On%20patience&suggestionId=${UUID}&framing=crop&cropX=0.42`);
    let reads = 0;
    routes.push(
      (u, i) => (i.method === 'POST' && u.endsWith('/api/studio/projects/v1/shorts') ? ok(view({ suggestionId: UUID }), 201) : undefined),
      (u, i) => {
        if ((i.method ?? 'GET') !== 'GET' || !u.endsWith('/shorts/e1')) return undefined;
        reads += 1;
        return ok(reads === 1 ? view({ suggestionId: UUID, status: 'rendering', progress: 40 }) : view({ suggestionId: UUID, status: 'processing', targetVideoId: 'short9' }));
      },
      (u, i) => (i.method === 'POST' && u.endsWith(`/short-suggestions/${UUID}/extracted`) ? ok({}) : undefined),
    );
    renderPage();
    await waitFor(() => expect(calls('GET', '/shorts')).toHaveLength(1));
    jest.useFakeTimers();
    fireEvent.click(screen.getByTestId('short-create'));
    await waitFor(() => expect(screen.getByTestId('short-list-status')).toHaveTextContent('Waiting to start'));

    const [url, init] = calls('POST', '/projects/v1/shorts')[0]!;
    expect(url).toBe('https://api.test/api/studio/projects/v1/shorts');
    expect((init?.headers as Record<string, string>).channelId).toBe('c1');
    expect(JSON.parse(String(init?.body))).toEqual({
      startSec: 754.5, endSec: 842, framing: { mode: 'crop', aspect: '9:16', cropX: 0.42 }, title: 'On patience',
      visibility: 'draft', includeSourceLink: true, copyCaptions: true, suggestionId: UUID,
    });
    expect(screen.getByTestId('short-notice')).toHaveTextContent(mockT.studio.shorts.created);

    await act(async () => { jest.advanceTimersByTime(SHORT_POLL_MS); });
    await waitFor(() => expect(screen.getByTestId('short-list-status')).toHaveTextContent('Cutting your Short… 40%'));
    expect((calls('GET', '/shorts/e1')[0]?.[1]?.headers as Record<string, string>).channelId).toBe('c1');

    await act(async () => { jest.advanceTimersByTime(SHORT_POLL_MS); });
    await waitFor(() => expect(screen.getByTestId('short-open')).toHaveAttribute('href', '/en/studio/c1/content/videos/short9/edit'));
    await waitFor(() => expect(calls('POST', `/short-suggestions/${UUID}/extracted`)).toHaveLength(1));
    expect(JSON.parse(String(calls('POST', `/short-suggestions/${UUID}/extracted`)[0]?.[1]?.body))).toEqual({ shortVideoId: 'short9' });

    await act(async () => { jest.advanceTimersByTime(SHORT_POLL_MS); });
    await waitFor(() => expect(calls('GET', '/shorts/e1').length).toBeGreaterThanOrEqual(3));
    expect(calls('POST', `/short-suggestions/${UUID}/extracted`)).toHaveLength(1);
    jest.useRealTimers();
  });

  it('shows the plain allowance notice on 402, without an upgrade offer', async () => {
    routes.push((u, i) => (i.method === 'POST' && u.endsWith('/projects/v1/shorts') ? { status: 402, body: { success: false, code: 'upgrade_required' } } : undefined));
    renderPage();
    fireEvent.click(screen.getByTestId('short-create'));
    const alert = await screen.findByTestId('short-error');
    expect(alert).toHaveTextContent(mockT.studio.shorts.errors.upgrade_required);
    expect(alert.textContent).not.toMatch(/upgrade/i);
    expect(screen.queryByTestId('short-list-item')).toBeNull();
  });

  it.each([
    [429, 'too_many_running'],
    [403, 'terms_required'],
    [422, 'range_invalid'],
    [422, 'source_not_ready'],
    [422, 'framing_not_allowed'],
  ] as const)('explains %i %s', async (status, code) => {
    routes.push((u, i) => (i.method === 'POST' && u.endsWith('/projects/v1/shorts') ? { status, body: { success: false, code } } : undefined));
    renderPage();
    fireEvent.click(screen.getByTestId('short-create'));
    expect(await screen.findByTestId('short-error')).toHaveTextContent(mockT.studio.shorts.errors[code]);
  });

  it('retries a failed Short and dismisses it', async () => {
    routes = [
      (u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/projects/v1/shorts') ? ok({ items: [view({ status: 'failed', error: 'render_failed' })] }) : undefined),
      (u, i) => (i.method === 'POST' && u.endsWith('/shorts/e1/retry') ? ok(view({ status: 'queued' })) : undefined),
    ];
    renderPage();
    fireEvent.click(await screen.findByTestId('short-retry'));
    await waitFor(() => expect(screen.getByTestId('short-list-status')).toHaveTextContent('Waiting to start'));
    expect(calls('POST', '/shorts/e1/retry')).toHaveLength(1);
  });

  it('dismisses a failed Short with DELETE', async () => {
    routes = [
      (u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/projects/v1/shorts') ? ok({ items: [view({ status: 'failed' })] }) : undefined),
      (u, i) => (i.method === 'DELETE' && u.endsWith('/shorts/e1') ? ok(view({ status: 'failed' })) : undefined),
    ];
    renderPage();
    fireEvent.click(await screen.findByTestId('short-delete'));
    await waitFor(() => expect(screen.queryByTestId('short-list-item')).toBeNull());
  });

  it('stops polling once an extraction reaches ready and cleans up polling on unmount (S3)', async () => {
    let poll = 0;
    routes = [
      (u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/projects/v1/shorts') ? ok({ items: [view({ status: 'queued' })] }) : undefined),
      (u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/shorts/e1') ? ok(view(poll++ === 0 ? { status: 'ready', targetVideoId: 'short9' } : { status: 'ready', targetVideoId: 'short9' })) : undefined),
    ];
    jest.useFakeTimers();
    const { unmount } = renderPage();
    await waitFor(() => expect(screen.getByTestId('short-list-status')).toHaveTextContent('Waiting to start'));
    await act(async () => { jest.advanceTimersByTime(SHORT_POLL_MS); });
    await waitFor(() => expect(screen.getByTestId('short-open')).toHaveAttribute('href', '/en/studio/c1/content/videos/short9/edit'));
    const countAfterReady = calls('GET', '/shorts/e1').length;
    await act(async () => { jest.advanceTimersByTime(SHORT_POLL_MS * 3); });
    expect(calls('GET', '/shorts/e1')).toHaveLength(countAfterReady);
    unmount();

    // Unmounting while active stops any subsequent poll ticks
    routes = [
      (u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/projects/v1/shorts') ? ok({ items: [view({ status: 'rendering', progress: 25 })] }) : undefined),
      (u, i) => ((i.method ?? 'GET') === 'GET' && u.endsWith('/shorts/e1') ? ok(view({ status: 'rendering', progress: 50 })) : undefined),
    ];
    const second = renderPage();
    await waitFor(() => expect(screen.getByTestId('short-list-status')).toHaveTextContent('Cutting your Short… 25%'));
    const beforeUnmount = calls('GET', '/shorts/e1').length;
    second.unmount();
    await act(async () => { jest.advanceTimersByTime(SHORT_POLL_MS * 3); });
    expect(calls('GET', '/shorts/e1')).toHaveLength(beforeUnmount);
    jest.useRealTimers();
  });
});
