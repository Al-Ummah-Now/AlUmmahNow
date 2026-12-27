import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EN_TRANSLATIONS as en } from '@/lib/i18n/translations/en';
import { AR_TRANSLATIONS as ar } from '@/lib/i18n/translations/ar';
import { getExploreData } from '@/lib/api/search';
import type { SearchPageModel } from '@/hooks/useSearchPage';
import { SearchPageBody } from '../SearchPageBody';

let mockLang = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ lang: mockLang, locale: mockLang, t: mockLang === 'en' ? en : ar }),
}));
jest.mock('@/lib/api/search', () => ({ getExploreData: jest.fn() }));
const mockOnAir = jest.fn();
jest.mock('@/hooks/useOnAir', () => ({ useOnAir: (...a: unknown[]) => mockOnAir(...a) }));
jest.mock('@/components/live/LiveNowRow', () => ({ LiveNowRow: ({ streams, testId }: { streams: { id: string }[]; testId: string }) => (streams.length ? <p data-testid={testId}>{streams.map((s) => s.id).join()}</p> : null) }));
jest.mock('../SearchBar', () => ({ SearchBar: () => null }));
jest.mock('../SearchFilterPanel', () => ({
  ActiveFilterChips: () => null, SearchTypeChips: () => null, SearchFilterButton: () => null, SearchFilterPanel: () => null,
}));
jest.mock('../SearchResultList', () => ({ SearchResultList: () => null, SearchResultSkeleton: () => null }));
jest.mock('../SearchTranscriptMatches', () => ({ SearchTranscriptMatches: () => null }));
jest.mock('@/components/videoCard/index', () => () => null);
jest.mock('@/components/viewer-blocks/ViewerBlocksProvider', () => ({ useViewerBlocks: () => ({ isChannelBlocked: (id: string) => id === '0' }) }));

const explore = getExploreData as jest.Mock;
const channels = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: 'Channel ' + i }));
const categories = Array.from({ length: 10 }, (_, i) => ({ value: 'topic' + i, label: { en: 'Topic ' + i, ar: 'موضوع' }, count: i }));
const base = {
  status: 'done', state: { q: 'صبر', sort: 'relevance' }, results: [], transcripts: [], clearFilters: jest.fn(), retry: jest.fn(),
} as unknown as SearchPageModel;

beforeEach(() => {
  mockLang = 'en';
  jest.clearAllMocks();
  mockOnAir.mockReturnValue({ streams: [], pending: false });
});

it('announces an empty result, isolates the query and links only visible Explore choices in order', async () => {
  explore.mockResolvedValue({ success: true, newChannels: channels, categories });
  const { container, rerender } = render(<SearchPageBody model={base} />);
  expect(container.querySelector('[aria-live]')).toHaveTextContent('No results found');
  expect(screen.getByTestId('search-empty')).toHaveTextContent('Nothing matches “صبر”. Check the spelling or try other words.');
  expect(screen.getByText('صبر')).toHaveAttribute('dir', 'auto');
  expect(screen.queryByText(en.search.clearFilters)).toBeNull();
  expect(await screen.findAllByTestId('channel-tile')).toHaveLength(6);
  expect(screen.getAllByTestId('channel-tile')[0]).toHaveAttribute('href', '/en/channels/1');
  expect(screen.getAllByTestId('explore-category')).toHaveLength(8);
  expect(screen.getAllByTestId('explore-category')[0]).toHaveAttribute('href', '/en/search?type=video&category=topic1');
  rerender(<SearchPageBody model={{ ...base, status: 'loading' }} />);
  expect(screen.queryByTestId('explore-categories')).toBeNull();
  expect(screen.queryByTestId('explore-new-channels')).toBeNull();
});

it('keeps the Arabic message and clear action when suggestions fail', async () => {
  mockLang = 'ar';
  explore.mockResolvedValue(null);
  render(<SearchPageBody model={{ ...base, state: { ...base.state, q: 'test', type: 'video' } }} />);
  await waitFor(() => expect(explore).toHaveBeenCalled());
  expect(screen.getByTestId('search-empty')).toHaveTextContent('لا شيء يطابق «test». تحقق من الإملاء أو جرّب كلمات أخرى.');
  fireEvent.click(screen.getByText(ar.search.clearFilters));
  expect(base.clearFilters).toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByTestId('explore-new-channels')).toBeNull();
});

it('leaves out empty sections independently', async () => {
  explore.mockResolvedValue({ success: true, newChannels: channels.slice(0, 1), categories });
  render(<SearchPageBody model={base} />);
  await screen.findByTestId('explore-categories');
  expect(screen.queryByTestId('explore-new-channels')).toBeNull();
});

it('does not quote an empty query on filter-only searches', async () => {
  explore.mockResolvedValue({ success: true, categories: [], newChannels: channels });
  render(<SearchPageBody model={{ ...base, state: { ...base.state, q: '', verified: true } }} />);
  await screen.findByTestId('explore-new-channels');
  expect(screen.queryByTestId('explore-categories')).toBeNull();
  expect(screen.getByTestId('search-empty')).toHaveTextContent(en.search.noFilteredResults);
  expect(screen.getByText(en.search.clearFilters)).toBeVisible();
});

it('never requests Explore for idle, pending, results, caption matches or errors', () => {
  const { rerender } = render(<SearchPageBody model={{ ...base, status: 'idle' }} />);
  rerender(<SearchPageBody model={{ ...base, status: 'loading' }} />);
  rerender(<SearchPageBody model={{ ...base, results: [{} as never] }} />);
  rerender(<SearchPageBody model={{ ...base, transcripts: [{} as never] }} />);
  rerender(<SearchPageBody model={{ ...base, status: 'error' }} />);
  fireEvent.click(screen.getByText(en.search.retry));
  expect(base.retry).toHaveBeenCalled();
  expect(screen.queryByTestId('search-empty')).toBeNull();
  expect(explore).not.toHaveBeenCalled();
});

it('lists the streams on air that say it, alone too, and only for a search one can match', () => {
  mockOnAir.mockReturnValue({ streams: [{ id: 's1' }], pending: false });
  const { container, rerender } = render(<SearchPageBody model={base} />);
  expect(screen.getByTestId('search-live-now')).toHaveTextContent('s1');
  expect(screen.queryByTestId('search-empty')).toBeNull();
  expect(container.querySelector('[aria-live]')).toHaveTextContent(en.search.foundOneResult);
  expect(mockOnAir).toHaveBeenLastCalledWith({ q: 'صبر', channelId: undefined }, { enabled: true });
  const asks = (state: object) => {
    rerender(<SearchPageBody model={{ ...base, state: { ...base.state, ...state } } as SearchPageModel} />);
    return (mockOnAir.mock.lastCall as [unknown, { enabled: boolean }])[1].enabled;
  };
  expect(asks({ type: 'video', channelId: 'c1' })).toBe(true);
  expect(asks({ type: 'channel' })).toBe(false);
  expect(asks({ duration: 'short' })).toBe(false);
  expect(asks({ q: '' })).toBe(false);
});

it('does not say nothing was found before the streams on air are known', () => {
  mockOnAir.mockReturnValue({ streams: [], pending: true });
  render(<SearchPageBody model={base} />);
  expect(screen.queryByTestId('search-empty')).toBeNull();
});
