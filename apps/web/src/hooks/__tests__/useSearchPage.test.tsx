/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { useSearchPage } from '../useSearchPage';
import { searchContent } from '@/lib/api/search';

let mockParams = new URLSearchParams('q=patience');
const mockPush = jest.fn();
const mockRouter = { push: mockPush };
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockParams,
  useRouter: () => mockRouter,
  usePathname: () => '/en/search',
}));
jest.mock('@/lib/api/search', () => ({ searchContent: jest.fn() }));

const search = searchContent as jest.Mock;
const answer = { ok: true, data: { results: [], transcripts: [], nextCursor: null, relaxed: false } };

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = new URLSearchParams('q=patience');
  search.mockResolvedValue(answer);
});

it('shows loading as soon as a filter is picked, then the new answer', async () => {
  const { result, rerender } = renderHook(() => useSearchPage());
  await waitFor(() => expect(result.current.status).toBe('done'));
  act(() => result.current.update({ type: 'video' }));
  expect(result.current.status).toBe('loading');
  mockParams = new URLSearchParams(mockPush.mock.calls[0][0].split('?')[1]);
  rerender();
  await waitFor(() => expect(result.current.status).toBe('done'));
  expect(search).toHaveBeenCalledTimes(2);
});

it('never stays on loading when the filter is undone before the address changed', async () => {
  const { result } = renderHook(() => useSearchPage());
  await waitFor(() => expect(result.current.status).toBe('done'));
  act(() => result.current.update({ type: 'video' }));
  expect(result.current.status).toBe('loading');
  act(() => result.current.update({}));
  await waitFor(() => expect(result.current.status).toBe('done'));
});
