/**
 * Home's category chips (Epic 29.11, #372): All and the categories in their order, the picked one in the URL;
 * a category shows its own videos, an empty state that leads back, a retry when it fails and more pages; a
 * video marked "Not interested" is neither in the grid nor the hero. en and ar.
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import HomePageClient from '../HomePageClient';
import { NotInterestedProvider } from '@/components/not-interested/NotInterestedProvider';
import { FALLBACK_CATEGORIES, FIRST_ANSWER_WAIT_MS, LAST_CATEGORIES_KEY, loadCategories, resetCategoriesForTests } from '@/lib/api/categories';
import { getCategoryVideos } from '@/lib/api/sections';
import { fetchVideosWithPagination } from '@/lib/api/videos';
import { writeDeviceList } from '@/lib/not-interested/device';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useOptionalMultiAccount: () => null }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: mockLang === 'ar'
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: mockLang,
    locale: mockLang,
    dir: mockLang === 'ar' ? 'rtl' : 'ltr',
    isRTL: mockLang === 'ar',
  }),
}));
let mockUrl: Record<string, string | null> = {};
jest.mock('nuqs', () => ({
  useQueryState: (key: string) => {
    const [value, set] = jest.requireActual('react').useState(mockUrl[key] ?? null);
    return [value, (next: string | null) => { mockUrl[key] = next; set(next); return Promise.resolve(); }];
  },
}));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: null }), useOptionalAuth: () => ({ user: null }) }));
jest.mock('@/components/live/LiveNowRow', () => ({ HomeLiveNow: () => null }));
jest.mock('@/components/home/SignInBanner', () => ({ SignInBanner: () => null }));
jest.mock('@/components/home/LibraryRow', () => ({ LibraryRow: () => null }));
jest.mock('@/components/ThemeDemo/HomeHero', () => ({
  HomeHero: ({ video }: { video: { id: string } }) => <div data-testid="hero">{video.id}</div>,
  HomeHeroPlaceholder: () => null,
}));
jest.mock('@/lib/api/discovery-home', () => ({ getHomeRails: jest.fn(() => Promise.resolve([])) }));
jest.mock('@/lib/api/featured', () => ({ getFeatured: jest.fn(() => Promise.resolve(undefined)) }));
jest.mock('@/lib/api/sections', () => ({ getCategoryVideos: jest.fn() }));
jest.mock('@/lib/api/shorts', () => ({ getHomeShorts: jest.fn(() => Promise.resolve([])) }));
jest.mock('@/lib/api/videos', () => ({ fetchVideosWithPagination: jest.fn() }));
jest.mock('@/components/common/AppLink', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
jest.mock('@/components/videoCard/index', () => ({ __esModule: true, default: ({ id }: { id: string }) => <div data-testid="video-card">{id}</div> }));
jest.mock('@/components/videoCard/rtl/index', () => ({ __esModule: true, default: ({ id }: { id: string }) => <div data-testid="video-card">{id}</div> }));
jest.mock('@/lib/logger-client', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));

const category = getCategoryVideos as jest.MockedFunction<typeof getCategoryVideos>;
const list = fetchVideosWithPagination as jest.MockedFunction<typeof fetchVideosWithPagination>;
const CATEGORIES = [
  { value: 'quran', label: { en: 'Quran', ar: 'القرآن' }, retired: false },
  { value: 'seerah', label: { en: 'Seerah', ar: 'السيرة' }, retired: false },
] as never;
const V = ['0f8fad5b-d9cb-469f-a165-70867728950e', '7c9e6679-7425-40de-944b-e07fc1f90ae7', '16fd2706-8baf-433b-82eb-8c7fada847da'];
const page = (ids: string[], cursor: string | null = null, degraded = false) =>
  ({ data: ids.map((id) => ({ id, title: id })), cursor, metadata: { lastUpdated: '', ...(degraded ? { degraded } : {}) } }) as never;
const cards = () => screen.queryAllByTestId('video-card').map((el) => el.textContent);
const show = (props: Partial<React.ComponentProps<typeof HomePageClient>> = {}) =>
  render(<NotInterestedProvider><HomePageClient initialPage={page([V[0]!, V[1]!])} initialCategories={CATEGORIES} {...props} /></NotInterestedProvider>);

beforeEach(() => {
  jest.clearAllMocks();
  mockLang = 'en';
  mockUrl = {};
  writeDeviceList([]);
});

it.each([
  ['en', ['All', 'Quran', 'Seerah']],
  ['ar', ['الكل', 'القرآن', 'السيرة']],
] as const)('shows All, picked, and the categories in order (%s)', (lang, names) => {
  mockLang = lang;
  show();
  const chips = screen.getByTestId('home-chips').querySelectorAll('button');
  expect([...chips].map((c) => c.textContent)).toEqual(names);
  expect([...chips].map((c) => c.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
  expect(category).not.toHaveBeenCalled();
});

it('a picked chip goes in the URL and shows only its videos; All comes back', async () => {
  category.mockResolvedValue(page([V[2]!]));
  show();
  fireEvent.click(screen.getByTestId('home-chip-quran'));
  expect(mockUrl.category).toBe('quran');
  await waitFor(() => expect(cards()).toEqual([V[2]]));
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Quran');
  expect(screen.queryByTestId('hero')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('home-chip-all'));
  expect(mockUrl.category).toBeNull();
  expect(cards()).toEqual([V[0], V[1]]);
});

it('uses the page the server read, without asking again', () => {
  mockUrl = { category: 'quran' };
  show({ initialCategoryPage: { category: 'quran', page: page([V[2]!]) } });
  expect(cards()).toEqual([V[2]]);
  expect(category).not.toHaveBeenCalled();
});

it('a category that does not exist shows All', () => {
  mockUrl = { category: 'retired' };
  show();
  expect(screen.getByTestId('home-chip-all')).toHaveAttribute('aria-pressed', 'true');
  expect(cards()).toEqual([V[0], V[1]]);
});

it.each(['en', 'ar'] as const)('an empty category says so by name and leads back to All (%s)', async (lang) => {
  mockLang = lang;
  category.mockResolvedValue(page([]));
  show();
  fireEvent.click(screen.getByTestId('home-chip-seerah'));
  const empty = await screen.findByTestId('home-category-empty');
  expect(empty).toHaveTextContent(lang === 'ar' ? 'السيرة' : 'Seerah');
  fireEvent.click(empty.querySelector('button')!);
  expect(cards()).toEqual([V[0], V[1]]);
});

it('a list the API could not read is a failure with a retry, not an empty category', async () => {
  category.mockResolvedValueOnce(page([], null, true)).mockResolvedValueOnce(page([V[2]!]));
  show();
  fireEvent.click(screen.getByTestId('home-chip-quran'));
  const alert = await screen.findByTestId('home-category-failed');
  expect(screen.queryByTestId('home-category-empty')).not.toBeInTheDocument();
  fireEvent.click(alert.querySelector('button')!);
  await waitFor(() => expect(cards()).toEqual([V[2]]));
});

it('loads the next page after the first', async () => {
  category.mockResolvedValueOnce(page([V[0]!], 'next')).mockResolvedValueOnce(page([V[0]!, V[2]!]));
  show();
  fireEvent.click(screen.getByTestId('home-chip-quran'));
  fireEvent.click(await screen.findByText('Load More', { exact: false }));
  await waitFor(() => expect(cards()).toEqual([V[0], V[2]]));
  expect(category).toHaveBeenLastCalledWith('quran', expect.objectContaining({ cursor: 'next' }));
  expect(screen.queryByTestId('home-load-more')).not.toBeInTheDocument();
});

it('a video marked Not interested is neither the hero nor in the grid', async () => {
  writeDeviceList([V[0]!]);
  show({ initialFeatured: { id: V[0], title: 'x' } as never });
  await waitFor(() => expect(cards()).toEqual([V[1]]));
  expect(screen.queryByTestId('hero')?.textContent).not.toBe(V[0]);
});

it('reads on when everything on the first page is hidden', async () => {
  writeDeviceList([V[0]!, V[1]!]);
  list.mockResolvedValue({ data: [{ id: V[2], title: 'x' }], cursor: '' } as never);
  show({ initialPage: page([V[0]!, V[1]!], 'c2') });
  await waitFor(() => expect(cards()).toEqual([V[2]]));
  expect(screen.queryByTestId('home-empty')).not.toBeInTheDocument();
});

describe.each(['en', 'ar'] as const)('categories hidden from viewers (%s)', (lang) => {
  beforeEach(() => { mockLang = lang; });

  it('no chips at all, not even All; the videos as always', () => {
    show({ initialCategories: [] });
    expect(screen.queryByTestId('home-chips')).not.toBeInTheDocument();
    expect(screen.queryByTestId('home-chip-all')).not.toBeInTheDocument();
    expect(cards()).toEqual([V[0], V[1]]);
  });

  it('an old link with a category opens the plain Home', () => {
    mockUrl = { category: 'quran' };
    show({ initialCategories: [], initialCategoryPage: { category: 'quran', page: page([V[2]!]) } });
    expect(cards()).toEqual([V[0], V[1]]);
    expect(screen.queryByTestId('home-category-failed')).not.toBeInTheDocument();
    expect(category).not.toHaveBeenCalled();
  });
});

describe.each(['en', 'ar'] as const)('the server could not read the categories (%s)', (lang) => {
  const names = () => [...screen.getByTestId('home-chips').querySelectorAll('button')].slice(1).map((c) => c.textContent);
  const builtIn = FALLBACK_CATEGORIES.map((c) => c.label[lang]);
  const body = (hidden: boolean) => ({ result: { categories: CATEGORIES, hidden } });
  let reply: (response: unknown) => Promise<void>;
  beforeEach(() => {
    mockLang = lang;
    resetCategoriesForTests();
    const response = new Promise((resolve) => { reply = async (r) => { await act(async () => { resolve(r); await loaded; }); }; });
    const loaded = loadCategories(Date.now(), (() => response) as unknown as typeof fetch);
  });
  afterEach(() => resetCategoriesForTests());
  const open = () => {
    show({ initialCategories: undefined });
    expect(screen.getByTestId('home-chips-place')).toHaveClass('invisible');
    expect(screen.queryByTestId('home-chips')).not.toBeInTheDocument();
  };

  it('keeps the place of the row, names nothing, then shows the chips in it', async () => {
    open();
    for (const name of builtIn) expect(screen.queryByText(name)).not.toBeInTheDocument();
    await reply({ ok: true, json: async () => body(false) });
    expect(names()).toEqual(lang === 'ar' ? ['القرآن', 'السيرة'] : ['Quran', 'Seerah']);
    expect(screen.queryByTestId('home-chips-place')).not.toBeInTheDocument();
  });

  it('hidden: neither the row nor its place', async () => {
    open();
    await reply({ ok: true, json: async () => body(true) });
    expect(screen.queryByTestId('home-chips')).not.toBeInTheDocument();
    expect(screen.queryByTestId('home-chips-place')).not.toBeInTheDocument();
  });

  it('the browser cannot read them either: the built-in list', async () => {
    open();
    await reply({ ok: false, status: 503 });
    expect(names()).toEqual(builtIn);
  });

  it.each([true, false])('nor can it, but it had an answer before (hidden: %s): that one', async (hidden) => {
    localStorage.setItem(LAST_CATEGORIES_KEY, JSON.stringify(body(hidden)));
    open();
    await reply({ ok: false, status: 503 });
    if (hidden) expect(screen.queryByTestId('home-chips')).not.toBeInTheDocument();
    else expect(names()).toEqual(lang === 'ar' ? ['القرآن', 'السيرة'] : ['Quran', 'Seerah']);
    expect(screen.queryByTestId('home-chips-place')).not.toBeInTheDocument();
  });

  it('no answer at all: the built-in list after the wait', () => {
    jest.useFakeTimers();
    try {
      resetCategoriesForTests();
      void loadCategories(Date.now(), (() => new Promise(() => undefined)) as unknown as typeof fetch);
      open();
      act(() => { jest.advanceTimersByTime(FIRST_ANSWER_WAIT_MS); });
      expect(names()).toEqual(builtIn);
    } finally {
      jest.useRealTimers();
    }
  });
});

it.each([
  ['hidden: nothing', [], [false, false]],
  ['shown: the chips', CATEGORIES, [true, false]],
  ['not read: the place', undefined, [false, true]],
])('the first HTML, %s', (_, initialCategories, expected) => {
  resetCategoriesForTests();
  const html = renderToString(<NotInterestedProvider><HomePageClient initialPage={page([V[0]!])} initialCategories={initialCategories as never} /></NotInterestedProvider>);
  expect([html.includes('data-testid="home-chips"'), html.includes('data-testid="home-chips-place"')]).toEqual(expected);
});
