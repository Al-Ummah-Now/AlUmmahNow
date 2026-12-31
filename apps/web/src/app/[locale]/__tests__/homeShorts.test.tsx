/** Home and its Shorts (wiki AUN-FEED-RANKING §10.2): every page of the list is videos only, and a row that cannot be read is no row. */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import HomePageClient from '../HomePageClient';
import { getHomeShorts } from '@/lib/api/shorts';
import { fetchVideosWithPagination } from '@/lib/api/videos';

jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useOptionalMultiAccount: () => null }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({ t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS, lang: 'en', locale: 'en', dir: 'ltr', isRTL: false }),
}));
let mockCategory: string | null = null;
jest.mock('nuqs', () => ({ useQueryState: (key: string) => [key === 'category' ? mockCategory : null, jest.fn()] }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: null }), useOptionalAuth: () => ({ user: null }) }));
jest.mock('@/components/live/LiveNowRow', () => ({ HomeLiveNow: () => null }));
jest.mock('@/components/home/SignInBanner', () => ({ SignInBanner: () => null }));
jest.mock('@/components/home/LibraryRow', () => ({ LibraryRow: () => null }));
jest.mock('@/lib/api/discovery-home', () => ({ getHomeRails: jest.fn(() => Promise.resolve([])) }));
jest.mock('@/lib/api/featured', () => ({ getFeatured: jest.fn(() => Promise.resolve(undefined)) }));
jest.mock('@/components/common/AppLink', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
jest.mock('@/components/videoCard/index', () => ({ __esModule: true, default: ({ id, tall }: { id: string; tall?: boolean }) => <div data-testid={tall ? 'short' : 'video-card'}>{id}</div> }));
jest.mock('@/lib/api/shorts', () => ({ getHomeShorts: jest.fn() }));
jest.mock('@/lib/api/videos', () => ({ fetchVideosWithPagination: jest.fn() }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const list = fetchVideosWithPagination as jest.MockedFunction<typeof fetchVideosWithPagination>;
const shorts = getHomeShorts as jest.MockedFunction<typeof getHomeShorts>;
const items = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, title: `${prefix}${i}` })) as never[];
const page = (prefix: string, cursor: string) => ({ data: items(prefix, 2), cursor }) as never;

beforeEach(() => {
  jest.clearAllMocks();
  mockCategory = null;
});

it('asks for videos only on every page, the first and each after "Load more"', async () => {
  shorts.mockResolvedValue([]);
  list.mockResolvedValueOnce(page('a', 'c1')).mockResolvedValueOnce(page('b', ''));
  render(<HomePageClient />);
  fireEvent.click((await screen.findByTestId('home-load-more')).querySelector('button')!);
  await waitFor(() => expect(screen.getAllByTestId('video-card')).toHaveLength(4));
  expect(list.mock.calls).toEqual([[null, 'video'], ['c1', 'video']]);
});

it('asks for the Shorts itself when the server could not read them', async () => {
  shorts.mockResolvedValue(items('s', 5));
  render(<HomePageClient initialPage={page('a', '')} />);
  expect(screen.getByTestId('home-shorts-loading')).toBeInTheDocument();
  expect(await screen.findAllByTestId('short')).toHaveLength(5);
  expect(screen.queryByTestId('home-shorts-loading')).toBeNull();
});

it.each([
  ['is refused', () => shorts.mockResolvedValue(null)],
  ['breaks', () => shorts.mockRejectedValue(new Error('offline'))],
])('shows no row, no placeholder and no message when that request %s', async (_how, fail) => {
  fail();
  render(<HomePageClient initialPage={page('a', '')} />);
  await waitFor(() => expect(screen.queryByTestId('home-shorts-loading')).toBeNull());
  expect(screen.queryByTestId('home-shorts')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getAllByTestId('video-card')).toHaveLength(2);
});

it('does not ask again for the ones the server read', () => {
  render(<HomePageClient initialPage={page('a', '')} initialShorts={items('s', 4)} />);
  expect(screen.getAllByTestId('short')).toHaveLength(4);
  expect(shorts).not.toHaveBeenCalled();
});

// The server does not read the Shorts for a link with a category; hidden categories make it the plain Home. Shorts only:
// the row of live streams is an empty stand-in in this file
it('has the row when an old link names a category and the categories are hidden', async () => {
  mockCategory = 'fiqh';
  shorts.mockResolvedValue(items('s', 5));
  render(<HomePageClient initialPage={page('a', '')} initialCategories={[]} />);
  expect(await screen.findAllByTestId('short')).toHaveLength(5);
  expect(screen.getAllByTestId('video-card')).toHaveLength(2);
  expect(screen.queryByTestId('home-chips')).toBeNull();
});

it('has no row while a category is shown', async () => {
  mockCategory = 'fiqh';
  render(<HomePageClient initialPage={page('a', '')} initialCategories={[{ value: 'fiqh', label: { en: 'Fiqh', ar: 'الفقه' } }] as never} />);
  expect(screen.queryByTestId('home-shorts-loading')).toBeNull();
  expect(shorts).not.toHaveBeenCalled();
});
