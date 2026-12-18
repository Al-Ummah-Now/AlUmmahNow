import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EN_TRANSLATIONS, type ShortSuggestionView } from '@al-ummah/shared-types';
import { ShortsSuggestionsBoard } from '../ShortsSuggestionsBoard';

jest.mock('@/hooks/useLanguage', () => ({ useLanguage: () => ({ t: mockT, lang: 'en', isRTL: false }) }));
jest.mock('@/lib/auth/client-token', () => ({ fetchClientAuthToken: jest.fn(async () => 'tok') }));
jest.mock('@/lib/runtime-config', () => ({ getApiUrl: () => 'https://api.test' }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(() => 'ref') }));
const mockT = EN_TRANSLATIONS;
const text = EN_TRANSLATIONS.studio.shortSuggest;

const suggestion = (id: string, over: Partial<ShortSuggestionView> = {}): ShortSuggestionView => ({
  id, runId: 'r', videoId: `video-${id}`, channelId: 'c1', startSec: 100, endSec: 160, durationSec: 60, titleEn: `Title ${id}`, titleAr: `عنوان ${id}`,
  hookQuote: 'hook', reason: 'reason', score: 80, audioSignals: [], status: 'new', extractedVideoId: null, createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z', ...over,
});

type Hit = { status: number; body: unknown };
let listHandler: (params: URLSearchParams) => Hit = () => ok({ items: [], nextCursor: null });
let settingsGet: () => Hit = () => ok({ auto: false, includePrivate: false, usedMinutes: 90, limitMinutes: 2400 });
let settingsPut: (body: Record<string, unknown>) => Hit = (body) => ok({ ...body, usedMinutes: 90, limitMinutes: 2400 });
let bulk: (body: { ids: string[] }) => Hit = (body) => ok({ dismissed: body.ids.length });
function ok(data: unknown, status = 200): Hit {
  return { status, body: { success: true, data } };
}
const fetchMock = jest.fn(async (url: string, init: RequestInit = {}) => {
  const u = new URL(url);
  const method = init.method ?? 'GET';
  let hit: Hit | undefined;
  if (method === 'GET' && u.pathname === '/api/studio/short-suggestions') hit = listHandler(u.searchParams);
  else if (method === 'GET' && u.pathname === '/api/studio/short-suggest-settings') hit = settingsGet();
  else if (method === 'PUT' && u.pathname === '/api/studio/short-suggest-settings') hit = settingsPut(JSON.parse(String(init.body)));
  else if (method === 'POST' && u.pathname === '/api/studio/short-suggestions/bulk-dismiss') hit = bulk(JSON.parse(String(init.body)));
  else if (method === 'POST' && /\/api\/studio\/short-suggestions\/[^/]+\/dismiss$/.test(u.pathname)) hit = ok(suggestion('x', { status: 'dismissed' }));
  hit ??= { status: 404, body: { success: false, code: 'not_found' } };
  return { ok: hit.status < 400, status: hit.status, json: async () => hit!.body } as Response;
});
const listCalls = () => fetchMock.mock.calls.filter(([u, i]) => (i?.method ?? 'GET') === 'GET' && new URL(String(u)).pathname === '/api/studio/short-suggestions').map(([u]) => new URL(String(u)).searchParams);
const renderBoard = (canManageAuto = true) => render(<ShortsSuggestionsBoard locale="en" channelId="c1" canExtractShort canManageAuto={canManageAuto} />);

beforeEach(() => {
  fetchMock.mockClear();
  global.fetch = fetchMock as unknown as typeof fetch;
  listHandler = () => ok({ items: [suggestion('a'), suggestion('b')], nextCursor: null });
  settingsGet = () => ok({ auto: false, includePrivate: false, usedMinutes: 90, limitMinutes: 2400 });
  settingsPut = (body) => ok({ ...body, usedMinutes: 90, limitMinutes: 2400 });
  bulk = (body) => ok({ dismissed: body.ids.length });
});

describe('ShortsSuggestionsBoard', () => {
  it('lists new suggestions by score first, with the channelId header and card links', async () => {
    renderBoard();
    expect(await screen.findAllByTestId('short-suggestion-card')).toHaveLength(2);
    const [first] = listCalls();
    expect(first.get('status')).toBe('new');
    expect(first.get('sort')).toBe('score');
    expect(first.get('minSec')).toBeNull();
    expect(((fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>).channelId).toBe('c1');
    const card = screen.getAllByTestId('short-suggestion-card')[0];
    expect(within(card).getByTestId('short-suggestion-open-video')).toHaveAttribute('href', '/en/studio/c1/content/videos/video-a/edit?suggestShorts=1');
    expect(within(card).getByTestId('short-suggestion-extract').getAttribute('href')).toMatch(/^\/en\/studio\/c1\/content\/videos\/video-a\/extract-short\?start=100&end=160&title=Title%20a&suggestionId=a$/);
  });

  it('filters by status and length and sorts by newest', async () => {
    renderBoard();
    await screen.findAllByTestId('short-suggestion-card');
    fireEvent.click(screen.getByTestId('short-suggestions-length-medium'));
    await waitFor(() => expect(listCalls().at(-1)?.get('minSec')).toBe('60'));
    expect(listCalls().at(-1)?.get('maxSec')).toBe('120');
    fireEvent.click(screen.getByTestId('short-suggestions-length-short'));
    await waitFor(() => expect(listCalls().at(-1)?.get('maxSec')).toBe('60'));
    expect(listCalls().at(-1)?.get('minSec')).toBeNull();
    fireEvent.click(screen.getByTestId('short-suggestions-length-long'));
    await waitFor(() => expect(listCalls().at(-1)?.get('minSec')).toBe('120'));
    expect(listCalls().at(-1)?.get('maxSec')).toBe('180');
    fireEvent.click(screen.getByTestId('short-suggestions-status-extracted'));
    await waitFor(() => expect(listCalls().at(-1)?.get('status')).toBe('extracted'));
    fireEvent.click(screen.getByTestId('short-suggestions-sort-recent'));
    await waitFor(() => expect(listCalls().at(-1)?.get('sort')).toBe('recent'));
    expect(screen.getByTestId('short-suggestions-sort-recent')).toHaveAttribute('aria-pressed', 'true');
  });

  it('loads more with the cursor and appends', async () => {
    listHandler = (params) => (params.get('cursor') === 'next1' ? ok({ items: [suggestion('c')], nextCursor: null }) : ok({ items: [suggestion('a'), suggestion('b')], nextCursor: 'next1' }));
    renderBoard();
    await screen.findAllByTestId('short-suggestion-card');
    fireEvent.click(screen.getByTestId('short-suggestions-load-more'));
    await waitFor(() => expect(screen.getAllByTestId('short-suggestion-card')).toHaveLength(3));
    expect(listCalls().at(-1)?.get('cursor')).toBe('next1');
    expect(screen.queryByTestId('short-suggestions-load-more')).toBeNull();
  });

  it('dismisses the selected suggestions in one call', async () => {
    let sent: string[] = [];
    bulk = (body) => {
      sent = body.ids;
      return ok({ dismissed: body.ids.length });
    };
    renderBoard();
    const cards = await screen.findAllByTestId('short-suggestion-card');
    fireEvent.click(within(cards[0]).getByTestId('short-suggestion-select'));
    fireEvent.click(within(cards[1]).getByTestId('short-suggestion-select'));
    const button = screen.getByTestId('short-suggestions-dismiss-selected');
    expect(button).toHaveTextContent('Dismiss selected (2)');
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryAllByTestId('short-suggestion-card')).toHaveLength(0));
    expect(sent.sort()).toEqual(['a', 'b']);
    expect(screen.queryByTestId('short-suggestions-selection')).toBeNull();
  });

  it('dismisses one card', async () => {
    renderBoard();
    const cards = await screen.findAllByTestId('short-suggestion-card');
    fireEvent.click(within(cards[0]).getByTestId('short-suggestion-dismiss'));
    await waitFor(() => expect(screen.getAllByTestId('short-suggestion-card')).toHaveLength(1));
  });

  it('hides the automatic setting without canManageAuto, and never reads it', async () => {
    renderBoard(false);
    await screen.findAllByTestId('short-suggestion-card');
    expect(screen.queryByTestId('short-suggestions-auto')).toBeNull();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('short-suggest-settings'))).toBe(false);
  });

  it('shows and saves the automatic setting with canManageAuto', async () => {
    const puts: unknown[] = [];
    settingsPut = (body) => {
      puts.push(body);
      return ok({ ...body, usedMinutes: 90, limitMinutes: 2400 });
    };
    renderBoard();
    const toggle = await screen.findByTestId('short-suggestions-auto-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('short-suggestions-auto-usage')).toHaveTextContent('90 of 2,400 minutes used this month');
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId('short-suggestions-auto-note')).toHaveTextContent(text.auto.saved));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('short-suggestions-auto-private'));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts).toEqual([{ auto: true, includePrivate: false }, { auto: true, includePrivate: true }]);
    expect(screen.getByTestId('short-suggestions-auto-private')).toHaveAttribute('aria-checked', 'true');
  });

  it('puts the setting back when saving fails', async () => {
    settingsPut = () => ({ status: 500, body: { success: false, code: 'internal_error' } });
    renderBoard();
    const toggle = await screen.findByTestId('short-suggestions-auto-toggle');
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId('short-suggestions-auto-note')).toHaveTextContent(text.auto.saveFailed));
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('empty states follow the automatic setting and the filters', async () => {
    listHandler = () => ok({ items: [], nextCursor: null });
    settingsGet = () => ok({ auto: true, includePrivate: false, usedMinutes: 0, limitMinutes: null });
    renderBoard();
    await waitFor(() => expect(screen.getByTestId('short-suggestions-board-empty')).toHaveTextContent(text.board.emptyAutoOn));
    expect(screen.getByTestId('short-suggestions-auto-usage')).toHaveTextContent('0 minutes used this month');
    fireEvent.click(screen.getByTestId('short-suggestions-status-dismissed'));
    await waitFor(() => expect(screen.getByTestId('short-suggestions-board-empty')).toHaveTextContent(text.board.emptyFiltered));
  });
});
