/**
 * Home page featured hero: its frame is on the page from the first paint, so the hero arriving
 * with the first page of videos does not push the heading and grid down (Lighthouse CLS 0.84).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import VideosPage from '../HomePageClient';
import { fetchVideosWithPagination } from '@/lib/api/videos';
import { getFeatured } from '@/lib/api/featured';

let mockChannel: string | null = null;
let mockSessionLoading = false;
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: {} }) }));
jest.mock('@/hooks/useMultiAccount', () => ({
  useOptionalMultiAccount: () => ({ loading: mockSessionLoading, user: mockChannel ? { id: 'member', channel: { id: mockChannel } } : null }),
}));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => ({
    t: jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
    lang: 'en',
    locale: 'en',
    dir: 'ltr',
    isRTL: false,
  }),
}));
jest.mock('nuqs', () => ({ useQueryState: () => [null, jest.fn()] }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: null }) }));
jest.mock('@/components/live/LiveNowRow', () => ({ HomeLiveNow: () => null }));
jest.mock('@/components/home/SignInBanner', () => ({ SignInBanner: () => null }));
jest.mock('@/components/home/LibraryRow', () => ({ LibraryRow: () => null }));
jest.mock('@/components/videoCard/index', () => ({
  __esModule: true,
  default: ({ title, imageLoading }: { title: string; imageLoading?: string }) => <div data-testid="video-card" data-loading={imageLoading ?? 'lazy'}>{title}</div>,
}));
jest.mock('@/components/videoCard/rtl/index', () => ({ __esModule: true, default: () => null }));
jest.mock('@/lib/api/shorts', () => ({ getHomeShorts: jest.fn(() => Promise.resolve([])) }));
jest.mock('@/lib/api/videos', () => ({ fetchVideosWithPagination: jest.fn() }));
jest.mock('@/lib/api/discovery-home', () => ({ getHomeRails: jest.fn(() => Promise.resolve([])) }));
jest.mock('@/lib/api/featured', () => ({ getFeatured: jest.fn(() => Promise.resolve(undefined)) }));

const mockFetchVideos = fetchVideosWithPagination as jest.MockedFunction<typeof fetchVideosWithPagination>;
const mockGetFeatured = getFeatured as jest.MockedFunction<typeof getFeatured>;

const video = (id: string, title: string) =>
  ({ id, title, channelName: 'Lectures', thumbnailUrl: `https://cdn.example/${id}.jpg` }) as never;

/**
 * The hero's rows in order: placeholder and hero must match. The button is a link in the hero and
 * an inert box in the placeholder; both are `.b` (one inline-flex button size), so it is compared
 * by class, the other rows by tag and class.
 */
function frame(section: Element) {
  const body = section.querySelector('.home-hero-b')!;
  return {
    thumb: section.querySelectorAll(':scope > .home-hero-t').length,
    rows: Array.from(body.children).map((el) =>
      el.classList.contains('b') ? '.b.b-primary' : `${el.tagName.toLowerCase()}.${el.className.split(' ').filter((c) => c.startsWith('home-hero')).join('.')}`),
  };
}

describe('home featured hero', () => {
  it('should render the server first page (hero and cards) without fetching it', () => {
    mockFetchVideos.mockClear();
    mockGetFeatured.mockClear();
    const { container } = render(<VideosPage initialPage={{ data: [video('v1', 'Tafsir of Al-Fatiha'), video('v2', 'Hadith')], cursor: '' } as never} initialFeatured={video('v1', 'Tafsir of Al-Fatiha')} />);
    expect(screen.queryByTestId('home-hero-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('video-grid-loading')).not.toBeInTheDocument();
    expect(container.querySelector('section.home-hero')).toHaveTextContent('Tafsir of Al-Fatiha');
    expect(screen.getAllByTestId('video-card')).toHaveLength(2);
    expect(mockFetchVideos).not.toHaveBeenCalled();
    expect(mockGetFeatured).not.toHaveBeenCalled();
  });

  beforeEach(() => jest.clearAllMocks());

  it('loads the grid\'s thumbnails at once only while no rail is above them', () => {
    const page = { data: [video('v1', 'Tafsir'), video('v2', 'Hadith')], cursor: '' } as never;
    const grid = (container: HTMLElement) => [...container.querySelectorAll('[data-testid=video-grid] [data-testid=video-card]')].map((card) => card.getAttribute('data-loading'));
    const props = { initialPage: page, initialFeatured: video('v1', 'Tafsir') };
    const none = render(<VideosPage {...props} initialRails={[]} />);
    expect(grid(none.container)).toEqual(['eager', 'eager']);
    none.unmount();
    const rail = { key: 'new', category: null, info: { mode: 'new', label: 'new' }, data: [video('r1', 'Seerah')] } as never;
    const some = render(<VideosPage {...props} initialRails={[rail]} />);
    expect(grid(some.container)).toEqual(['lazy', 'lazy']);
    some.unmount();
    // Not read yet: they will most likely come
    expect(grid(render(<VideosPage {...props} />).container)).toEqual(['lazy', 'lazy']);
  });

  it('should never start a title line with a dash (it is glued to the word before it), nor end with one word alone', () => {
    const { container } = render(<VideosPage initialPage={{ data: [video('v1', 'Surah Al-Kahf — full recitation')], cursor: '' } as never} initialFeatured={video('v1', 'Surah Al-Kahf — full recitation')} />);
    expect(container.querySelector('section.home-hero h2')!.textContent).toBe('Surah Al-Kahf\u00A0— full\u00A0recitation');
  });

  it('should still break after a dash that has one word behind it, however long the words are', () => {
    const { container } = render(<VideosPage initialPage={{ data: [video('v1', 'Notes on understanding — introduction')], cursor: '' } as never} initialFeatured={video('v1', 'Notes on understanding — introduction')} />);
    expect(container.querySelector('section.home-hero h2')!.textContent).toBe('Notes on understanding\u00A0— introduction');
  });

  it('marks a long title so it gets the smaller size and more lines instead of an ellipsis', () => {
    const long = 'Tafsir of Surat Al-Kahf, part 3: the companions of the cave and what their patience teaches us today';
    const { container, unmount } = render(<VideosPage initialPage={{ data: [video('v1', long)], cursor: '' } as never} initialFeatured={video('v1', long)} />);
    expect(container.querySelector('section.home-hero h2')!.hasAttribute('data-long')).toBe(true);
    unmount();
    const short = render(<VideosPage initialPage={{ data: [video('v2', 'Hadith')], cursor: '' } as never} initialFeatured={video('v2', 'Hadith')} />);
    expect(short.container.querySelector('section.home-hero h2')!.hasAttribute('data-long')).toBe(false);
  });

  it('holds the hero frame while the first page loads, then swaps in the hero in its place', async () => {
    let resolve!: (v: unknown) => void;
    mockFetchVideos.mockReturnValueOnce(new Promise((r) => { resolve = r; }) as never);
    const { container } = render(<VideosPage />);

    const placeholder = screen.getByTestId('home-hero-loading');
    expect(placeholder).toHaveAttribute('aria-hidden', 'true');
    // Between the hero and the heading only the places of the Ramadan row and the rails
    const ramadan = container.querySelector('[data-place=ramadan]')!;
    expect(ramadan).toBeEmptyDOMElement();
    const between = [ramadan, screen.getByTestId('home-rails'), container.querySelector('h1')!.parentElement];
    expect([placeholder.nextElementSibling, ramadan.nextElementSibling, between[1]?.nextElementSibling]).toEqual(between);
    const before = frame(placeholder);

    resolve({ data: [video('v1', 'Tafsir of Al-Fatiha')], cursor: '' });
    await waitFor(() => expect(screen.queryByTestId('home-hero-loading')).not.toBeInTheDocument());
    const hero = container.querySelector('section.home-hero')!;
    expect(hero).toHaveTextContent('Tafsir of Al-Fatiha');
    expect(hero.nextElementSibling).toBe(ramadan);
    expect(ramadan.nextElementSibling?.nextElementSibling?.firstElementChild?.tagName).toBe('H1');
    // Same thumbnail box and the same rows (tag, title, channel, button) in the same order
    expect(frame(hero)).toEqual(before);
    expect(before).toEqual({ thumb: 1, rows: ['span.home-hero-tag', 'h2.', 'p.', '.b.b-primary'] });
    expect(hero.querySelector('.b')).toHaveClass('b-primary');
  });

  it('shows Load more only when there is a next page, so a short first page moves nothing into view', async () => {
    let resolve!: (v: unknown) => void;
    mockFetchVideos.mockReturnValueOnce(new Promise((r) => { resolve = r; }) as never);
    const { unmount } = render(<VideosPage />);
    // Not under the placeholder grid either: it would jump up when a short page replaced it
    expect(screen.queryByTestId('home-load-more')).not.toBeInTheDocument();
    resolve({ data: [video('v1', 'Tafsir'), video('v2', 'Hadith')], cursor: '' });
    await waitFor(() => expect(screen.queryByTestId('video-grid-loading')).not.toBeInTheDocument());
    expect(screen.queryByTestId('home-load-more')).not.toBeInTheDocument();
    unmount();

    mockFetchVideos.mockResolvedValueOnce({ data: [video('v1', 'Tafsir'), video('v2', 'Hadith')], cursor: 'next-page' } as never);
    render(<VideosPage />);
    expect((await screen.findByTestId('home-load-more')).querySelector('button')).not.toBeNull();
  });

  it('shows the featured video the API picked (an admin pin), not the first card (AUN-FEED-RANKING)', async () => {
    mockGetFeatured.mockResolvedValueOnce({ video: video('pin', 'Ramadan night prayer at the old mosque'), source: 'pin' } as never);
    const { container } = render(<VideosPage initialPage={{ data: [video('v1', 'Tafsir of Al-Fatiha')], cursor: '' } as never} />);
    // Held in the hero frame until the API answers, never the list's first card swapped out
    expect(screen.getByTestId('home-hero-loading')).toBeInTheDocument();
    await waitFor(() => expect(container.querySelector('section.home-hero')).toHaveTextContent('Ramadan night prayer at the old mosque'));
    expect(mockGetFeatured).toHaveBeenCalledWith('home', 'en');
  });

  it('keeps the server pick when the signed-in session first hydrates', () => {
    mockSessionLoading = true;
    const props = { initialPage: { data: [], cursor: '' } as never, initialFeatured: video('pin', 'Pinned lecture') };
    try {
      const { container, rerender } = render(<VideosPage {...props} />);
      mockChannel = 'studio';
      mockSessionLoading = false;
      rerender(<VideosPage {...props} />);
      expect(container.querySelector('section.home-hero')).toHaveTextContent('Pinned lecture');
      expect(mockGetFeatured).not.toHaveBeenCalled();
    } finally {
      mockSessionLoading = false;
      mockChannel = null;
    }
  });

  it('refreshes the pick after a channel switch and skips its uploads when the API fails', async () => {
    const page = { data: [
      { id: 'mine', title: 'My own upload', channelId: 'studio' },
      { id: 'other', title: 'Another channel', channelId: 'other' },
    ], cursor: '' } as never;
    const props = { initialPage: page, initialFeatured: video('mine', 'My own upload') };
    const { container, rerender } = render(<VideosPage {...props} />);
    expect(container.querySelector('section.home-hero')).toHaveTextContent('My own upload');
    mockChannel = 'studio';
    try {
      rerender(<VideosPage {...props} />);
      await waitFor(() => expect(container.querySelector('section.home-hero')).toHaveTextContent('Another channel'));
      expect(mockGetFeatured).toHaveBeenCalledWith('home', 'en');
    } finally {
      mockChannel = null;
    }
  });

  it('shows no hero when the API says nothing qualifies', async () => {
    mockGetFeatured.mockResolvedValueOnce({ video: null, source: 'newest' } as never);
    const { container } = render(<VideosPage initialPage={{ data: [video('v1', 'Tafsir of Al-Fatiha')], cursor: '' } as never} />);
    await waitFor(() => expect(screen.queryByTestId('home-hero-loading')).not.toBeInTheDocument());
    expect(container.querySelector('section.home-hero')).toBeNull();
  });

  it('drops the frame when there is nothing to feature', async () => {
    mockFetchVideos.mockResolvedValueOnce({ data: [], cursor: '' } as never);
    const { container } = render(<VideosPage />);
    expect(screen.getByTestId('home-hero-loading')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('home-hero-loading')).not.toBeInTheDocument());
    expect(container.querySelector('section.home-hero')).toBeNull();
  });
});
