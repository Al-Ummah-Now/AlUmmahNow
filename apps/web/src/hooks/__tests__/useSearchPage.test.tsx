/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { useSearchPage } from '../useSearchPage';
import { searchContent } from '@/lib/api/search';
import { FALLBACK_CATEGORIES, FIRST_ANSWER_WAIT_MS, loadCategories, resetCategoriesForTests } from '@/lib/api/categories';

let mockParams = new URLSearchParams('q=patience');
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockParams,
  usePathname: () => '/en/search',
}));
jest.mock('@/lib/api/search', () => ({ searchContent: jest.fn() }));

const search = searchContent as jest.Mock;
const answer = { ok: true, data: { results: [], transcripts: [], nextCursor: null, relaxed: false } };

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = new URLSearchParams('q=patience');
  window.history.replaceState(null, '', '/en/search?q=patience');
  search.mockResolvedValue(answer);
});

it('shows loading as soon as a filter is picked, then the new answer', async () => {
  const { result, rerender } = renderHook(() => useSearchPage());
  await waitFor(() => expect(result.current.status).toBe('done'));
  act(() => result.current.update({ type: 'video' }));
  expect(result.current.status).toBe('loading');
  mockParams = new URLSearchParams(window.location.search);
  rerender();
  await waitFor(() => expect(result.current.status).toBe('done'));
  expect(search).toHaveBeenCalledTimes(2);
});

it('never stays on loading when the filter is undone before the address changed', async () => {
  const { result } = renderHook(() => useSearchPage());
  await waitFor(() => expect(result.current.status).toBe('done'));
  act(() => result.current.update({ type: 'video' }));
  expect(result.current.status).toBe('loading');
  act(() => result.current.update({ type: undefined }));
  await waitFor(() => expect(result.current.status).toBe('done'));
});

it('a second change before the page followed the first keeps both, and Back undoes the last one', async () => {
  mockParams = new URLSearchParams('q=patience&type=video&language=ar');
  window.history.replaceState(null, '', '/en/search?q=patience&type=video&language=ar');
  const { result } = renderHook(() => useSearchPage());
  await waitFor(() => expect(result.current.status).toBe('done'));
  const steps = window.history.length;
  act(() => result.current.removeFilter('language'));
  act(() => result.current.update({ sort: 'date' }));
  const now = new URLSearchParams(window.location.search);
  expect(now.get('language')).toBeNull();
  expect(now.get('type')).toBe('video');
  expect(now.get('sort')).toBe('date');
  expect(window.history.length).toBe(steps + 2);
});

describe('an old link with a category', () => {
  const open = () => {
    mockParams = new URLSearchParams('q=patience&category=fiqh');
    window.history.replaceState(null, '', '/en/search?q=patience&category=fiqh');
    return renderHook(() => useSearchPage());
  };
  /** Holds the categories answer until `reply` */
  const categories = () => {
    let reply!: (body: unknown | null) => Promise<unknown>;
    const pending = new Promise((resolve) => {
      reply = (body) => {
        resolve({ ok: body !== null, status: body === null ? 503 : 200, json: async () => body });
        return loaded;
      };
    });
    const loaded = loadCategories(Date.now(), (() => pending) as unknown as typeof fetch);
    return (hidden: boolean | null) => act(async () => { await reply(hidden === null ? null : { result: { categories: FALLBACK_CATEGORIES, hidden } }); });
  };
  const searched = () => search.mock.calls.map(([query]) => query.category);
  beforeEach(() => resetCategoriesForTests());
  afterAll(() => resetCategoriesForTests());

  it('waits for whether viewers see categories, then searches by it', async () => {
    const reply = categories();
    const { result } = open();
    expect(result.current.status).toBe('loading');
    expect(search).not.toHaveBeenCalled();
    await reply(false);
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(searched()).toEqual(['fiqh']);
    expect(result.current.state.category).toBe('fiqh');
  });

  it('hidden: a normal search without the category, and it leaves the address with the next change', async () => {
    const reply = categories();
    const { result } = open();
    await reply(true);
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(searched()).toEqual([undefined]);
    expect(result.current.state.category).toBeUndefined();
    act(() => result.current.update({ type: 'video' }));
    const now = new URLSearchParams(window.location.search);
    expect([now.get('category'), now.get('type')]).toEqual([null, 'video']);
  });

  it('the list cannot be read: the search still runs, as the link says', async () => {
    const reply = categories();
    const { result } = open();
    await reply(null);
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(searched()).toEqual(['fiqh']);
  });

  it('the list never answers: after a short wait the search runs as the link says, once', async () => {
    jest.useFakeTimers();
    try {
      categories();
      const { result } = open();
      act(() => { jest.advanceTimersByTime(FIRST_ANSWER_WAIT_MS - 1); });
      expect(search).not.toHaveBeenCalled();
      await act(async () => { await jest.advanceTimersByTimeAsync(1); });
      expect(result.current.status).toBe('done');
      expect(searched()).toEqual(['fiqh']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('an answer after the wait still counts: hidden drops the category, shown changes nothing', async () => {
    for (const [hidden, expected] of [[false, ['fiqh']], [true, ['fiqh', undefined]]] as const) {
      search.mockClear();
      resetCategoriesForTests();
      jest.useFakeTimers();
      const reply = categories();
      const { unmount } = open();
      await act(async () => { await jest.advanceTimersByTimeAsync(FIRST_ANSWER_WAIT_MS); });
      jest.useRealTimers();
      await reply(hidden);
      expect(searched()).toEqual(expected);
      unmount();
    }
  });
});
