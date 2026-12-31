import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MultiAccountContext } from '@/hooks/multiAccountContext';
import WatchPageContent from '../WatchPageContent';
import { fetchRelatedVideos, fetchVideoById } from '@/lib/api/videos';
import { RelatedUnavailableError } from '@/lib/video/related';

let mockIsRTL = false;
let mockUser: { id: string } | null = null;

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn() }),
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

const related = fetchRelatedVideos as jest.MockedFunction<typeof fetchRelatedVideos>;
const details = fetchVideoById as jest.MockedFunction<typeof fetchVideoById>;
const card = (id: string) => ({ id, title: id }) as never;

describe('WatchPageContent related shelf', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsRTL = false;
    mockUser = null;
    details.mockReturnValue(new Promise(() => undefined));
  });

  it.each([[false], [true]])('renders recommendations after a skeleton, without the current video (rtl=%s)', async (rtl) => {
    mockIsRTL = rtl;
    let resolve: (videos: never[]) => void = () => undefined;
    related.mockReturnValue(new Promise((r) => { resolve = r as typeof resolve; }));

    render(<WatchPageContent videoId="cur" />);
    expect(screen.getAllByTestId('related-videos-skeleton').length).toBeGreaterThan(0);

    await act(async () => resolve([card('cur'), card('rec-1')] as never[]));
    expect(screen.queryByTestId('related-videos-skeleton')).toBeNull();
    expect(screen.getAllByTestId('card-rec-1').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('card-cur')).toBeNull();
  });

  it('requests the shelf without waiting for the video details', () => {
    related.mockResolvedValue([]);
    render(<WatchPageContent videoId="cur" />);
    expect(details).toHaveBeenCalledWith('cur');
    expect(related).toHaveBeenCalledWith('cur');
  });

  it('does not refetch when the auth state settles', async () => {
    related.mockResolvedValue([]);
    const { rerender } = render(<WatchPageContent videoId="cur" />);
    await waitFor(() => expect(screen.queryByTestId('related-videos-skeleton')).toBeNull());
    mockUser = { id: 'u1' };
    rerender(<WatchPageContent videoId="cur" />);
    expect(related).toHaveBeenCalledTimes(1);
  });

  it.each([[false], [true]])('hides the shelf and its side column when the answer is empty, with no error or retry (rtl=%s)', async (rtl) => {
    mockIsRTL = rtl;
    related.mockResolvedValue([]);
    render(<WatchPageContent videoId="cur" />);
    await waitFor(() => expect(screen.queryByTestId('related-videos-skeleton')).toBeNull());
    expect(screen.queryByTestId('related-videos')).toBeNull();
    expect(screen.queryByText('Could not load')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry shelf' })).toBeNull();
    expect(screen.queryByTestId('watch-secondary')).toBeNull();
    expect(screen.queryByTestId('watch-secondary-below')).toBeNull();
  });

  it('hides the shelf when the only related video is the current one', async () => {
    related.mockResolvedValue([card('cur')] as never);
    render(<WatchPageContent videoId="cur" />);
    await waitFor(() => expect(screen.queryByTestId('related-videos-skeleton')).toBeNull());
    expect(screen.queryByTestId('related-videos')).toBeNull();
  });

  it.each([[false], [true]])('offers a retry when the request fails, then shows the videos (rtl=%s)', async (rtl) => {
    mockIsRTL = rtl;
    related.mockRejectedValueOnce(new RelatedUnavailableError()).mockResolvedValue([card('rec-1')] as never);
    render(<WatchPageContent videoId="cur" />);
    const [retry] = await screen.findAllByRole('button', { name: 'Retry shelf' });
    expect(screen.getAllByText('Could not load').length).toBeGreaterThan(0);

    fireEvent.click(retry);
    expect((await screen.findAllByTestId('card-rec-1')).length).toBeGreaterThan(0);
    expect(related).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('related-videos-failed')).toBeNull();
  });

  it.each([['owner', true], ['editor', true], ['moderator', false]])('Edit on a video another account uploaded follows the channel role (%s: %s)', async (role, offered) => {
    mockUser = { id: 'u1' };
    related.mockResolvedValue([]);
    details.mockResolvedValue({
      id: 'cur', title: 'A talk', channel: 'c1', channelId: 'c1', userId: 'importer', channelName: 'Channel', channelAvatar: '', description: '',
      views: '0', url: 'https://media.test/v.m3u8', autoplay: false, type: 'application/x-mpegURL', dateCreated: new Date(0),
    } as never);
    render(<MultiAccountContext.Provider value={{ user: { id: 'u1', channels: [{ id: 'c1', role }] } } as never}><WatchPageContent videoId="cur" /></MultiAccountContext.Provider>);
    await screen.findByTestId('watch-title');
    expect(!!screen.queryByTestId('video-owner-edit-link')).toBe(offered);
  });

  it('clears the skeleton when the request fails', async () => {
    related.mockRejectedValue(new RelatedUnavailableError());
    render(<WatchPageContent videoId="cur" />);
    expect((await screen.findAllByTestId('related-videos-failed')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('related-videos-skeleton')).toBeNull();
  });

  it('shows unavailable state instead of mounting the player when an Arabic video or short has no playable source', async () => {
    mockIsRTL = true;
    related.mockResolvedValue([]);
    details.mockResolvedValue({
      id: 'cur',
      title: 'تجربة',
      channel: 'c1',
      channelName: 'قناة',
      channelAvatar: '',
      description: '',
      views: '0',
      url: '',
      autoplay: false,
      type: 'video/mp4',
      dateCreated: new Date(0),
      uploadStatus: 'ready',
      isShort: true,
      sources: [],
    });
    global.fetch = jest.fn(() => new Promise(() => undefined)) as never;
    render(<WatchPageContent videoId="cur" short />);
    const state = await screen.findByTestId('video-processing-state');
    expect(state).toHaveAttribute('data-status', 'unavailable');
    expect(state).toHaveAttribute('data-portrait', 'true');
    expect(screen.queryByTestId('watch-player-rtl')).toBeNull();
    expect(screen.getByTestId('watch-title')).toHaveTextContent('تجربة');
    expect(screen.getByTestId('watch-channel')).toHaveTextContent('قناة');
    expect(screen.getByTestId('watch-avatar-letter')).toHaveAttribute('aria-label', 'قناة avatar');
  });

  it('shows title and channel details under VideoProcessingState in LTR too', async () => {
    mockIsRTL = false;
    related.mockResolvedValue([]);
    details.mockResolvedValue({
      id: 'cur',
      title: 'Unavailable Lecture',
      channel: 'Al-Bayan',
      channelName: 'Al-Bayan',
      channelAvatar: '',
      channelId: 'ch-1',
      description: '',
      views: '0',
      url: '',
      autoplay: false,
      type: 'video/mp4',
      dateCreated: new Date(0),
      uploadStatus: 'failed',
      sources: [],
    });
    render(<WatchPageContent videoId="cur" />);
    await screen.findByTestId('video-processing-state');
    expect(screen.getByTestId('watch-title')).toHaveTextContent('Unavailable Lecture');
    expect(screen.getByTestId('watch-channel-link')).toHaveAttribute('href', '/en/channels/ch-1');
    expect(screen.getByTestId('watch-channel-link')).toHaveTextContent('Al-Bayan');
  });
});
