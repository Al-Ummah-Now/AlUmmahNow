import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import WatchPageContent from '../WatchPageContent';
import { fetchRelatedVideos, fetchVideoById } from '@/lib/api/videos';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockIsRTL = false;
const mockUser: { id: string } | null = null;

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => mockRouter,
  usePathname: () => '/en/video/cur',
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, prefetch: _prefetch, ...props }: { children: React.ReactNode; href?: string; prefetch?: unknown; [key: string]: unknown }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
jest.mock('@/hooks/useChannelSubscription', () => ({
  useChannelSubscription: () => ({ isSubscribed: false, subscriberCount: 120, isChecking: false, isUpdating: false, error: null, toggle: jest.fn() }),
}));
jest.mock('@/lib/api/videos', () => ({ fetchRelatedVideos: jest.fn(), fetchVideoById: jest.fn() }));
jest.mock('@/components/AuthProvider/authContext', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ features: { offlineDownloads: false } }) }));
jest.mock('@/hooks/useMultiAccount', () => ({ useMultiAccount: () => ({ user: mockUser, loading: false }) }));
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const base = mockIsRTL
      ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
      : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS;
    return {
      t: {
        ...base,
        video: { ...base.video, relatedVideos: 'Related', relatedFailed: 'Could not load', relatedRetry: 'Retry shelf' },
        a11y: { ...base.a11y, channelAvatar: '{channel} avatar' },
      },
      lang: mockIsRTL ? 'ar' : 'en',
      isRTL: mockIsRTL,
    };
  },
}));
jest.mock('@al-ummah/shared-types', () => ({ ...jest.requireActual('@al-ummah/shared-types'), getLocalizedValue: (_: unknown, title: string) => title }));
jest.mock('@/components/relatedVideo', () => ({ __esModule: true, default: ({ id }: { id: string }) => <div data-testid={`card-${id}`} /> }));
jest.mock('@/components/relatedVideo/rtl', () => ({ __esModule: true, default: ({ id }: { id: string }) => <div data-testid={`card-${id}`} /> }));
jest.mock('@/components/VideoPagePlayer/index', () => ({ __esModule: true, default: () => <div data-testid="watch-player-ltr" /> }));
jest.mock('@/components/VideoPagePlayer/rtl/index', () => ({ __esModule: true, default: () => <div data-testid="watch-player-rtl" /> }));
jest.mock('@/components/commentsSection/index', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/commentsSection/rtl/index', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/moderation/ReportContentButton', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/videoMetrics/VideoMetricsDisplay', () => ({ VideoMetricsDisplay: () => null }));
jest.mock('@/components/SaveToPlaylist', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/SaveToPlaylist/rtl', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/library/WatchLaterButton', () => ({ WatchLaterButton: () => null }));
jest.mock('@/components/video/ShareDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('@/lib/errors/reporter', () => ({ reportError: jest.fn(), forwardLoggedError: jest.fn() }));

jest.mock('@/components/shorts/useShortsMoves', () => ({ useShortsMoves: () => mockMoves }));
const mockMoves = { canPrevious: true, atEnd: false, busy: false, keepLooking: false, previous: jest.fn(), next: jest.fn(), upNext: null, nextId: null };

const details = fetchVideoById as jest.MockedFunction<typeof fetchVideoById>;
const video = (id: string, isShort = true) => ({ id, title: id, isShort, playUrl: 'https://x.test/a.m3u8', uploadStatus: 'ready', channelId: 'c1' }) as never;

describe('the page around a Short', () => {
  beforeEach(() => { jest.clearAllMocks(); details.mockReset(); (fetchRelatedVideos as jest.Mock).mockResolvedValue([]); window.history.replaceState(null, '', '/'); });

  it.each([
    ['is gone', () => Promise.resolve(undefined)],
    ['cannot be read', () => Promise.reject(new Error('offline'))],
  ])('a Short that %s keeps the player: on, Back and try again', async (_how, answer) => {
    details.mockImplementationOnce(answer).mockResolvedValueOnce(video('a'));
    render(<WatchPageContent videoId="a" short />);
    expect(await screen.findByTestId('short-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('video-not-found')).toBeNull();
    expect(screen.getByTestId('short-back')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(mockMoves.next).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByTestId('short-retry')); });
    expect(screen.queryByTestId('short-missing')).toBeNull();
    expect(screen.getByTestId('watch-player-ltr')).toBeInTheDocument();
  });

  it('a normal video that is gone keeps its own page', async () => {
    details.mockResolvedValueOnce(undefined);
    render(<WatchPageContent videoId="v" />);
    expect(await screen.findByTestId('video-not-found')).toBeInTheDocument();
  });

  it('a Short the server could not tell from a video goes to the Shorts player, with its address kept', async () => {
    window.history.replaceState(null, '', '/en/video/a?t=3&list=PL1#comments');
    details.mockResolvedValue(video('a'));
    await act(async () => { render(<WatchPageContent videoId="a" />); });
    expect(mockRouter.replace).toHaveBeenCalledWith('/en/shorts/a?t=3&list=PL1#comments');
    expect(screen.queryByTestId('watch-player-ltr')).toBeNull();
  });

  it('a normal video stays where it is', async () => {
    details.mockResolvedValue(video('v', false));
    await act(async () => { render(<WatchPageContent videoId="v" />); });
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.getByTestId('watch-player-ltr')).toBeInTheDocument();
  });
});
