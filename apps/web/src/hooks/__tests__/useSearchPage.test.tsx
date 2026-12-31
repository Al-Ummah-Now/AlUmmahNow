/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { useSearchPage } from '../useSearchPage';
import { searchContent } from '@/lib/api/search';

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
