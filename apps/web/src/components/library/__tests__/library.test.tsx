import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

let mockLang: 'en' | 'ar' = 'en';
jest.mock('@/hooks/useLanguage', () => ({
  useLanguage: () => {
    const isAr = mockLang === 'ar';
    return {
      t: isAr
        ? jest.requireActual('@/lib/i18n/translations/ar').AR_TRANSLATIONS
        : jest.requireActual('@/lib/i18n/translations/en').EN_TRANSLATIONS,
      lang: mockLang,
      locale: mockLang,
      dir: isAr ? 'rtl' : 'ltr',
      isRTL: isAr,
    };
  },
}));

let mockUser: { id: string } | null = { id: 'u1' };
jest.mock('@/components/AuthProvider/authContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

jest.mock('@/hooks/useMultiAccount', () => ({
  useMultiAccount: () => ({ user: mockUser ? { id: mockUser.id, channel: null } : null }),
}));

jest.mock('@/components/duplicates/PlaylistDuplicates', () => ({
  PlaylistDuplicates: () => null,
}));
jest.mock('@/services/api/watch-history', () => ({
  WatchHistoryService: { list: jest.fn() },
}));

jest.mock('@/lib/api/playlists', () => ({
  listPlaylists: jest.fn(),
}));

jest.mock('@/components/VideoThumbnail', () => ({
  __esModule: true,
  default: ({ alt }: { alt: string }) => <span data-testid="thumb">{alt}</span>,
}));

jest.mock('@/services/api/library', () => ({
  LibraryService: {
    watchLater: jest.fn(),
    liked: jest.fn(),
    savedPosts: jest.fn(),
    isInWatchLater: jest.fn(),
    addToWatchLater: jest.fn(),
    removeFromWatchLater: jest.fn(),
    reorderWatchLater: jest.fn(),
  },
}));

// The card menu's Save to playlist dialog (its own tests: SaveToPlaylist/__tests__)
jest.mock('@/components/SaveToPlaylist', () => ({
  __esModule: true,
  default: ({ videoId, open }: { videoId: string; open?: boolean }) => (open ? <div role="dialog" data-testid="card-save-to-playlist" data-video-id={videoId} /> : null),
}));

import { LibraryService } from '@/services/api/library';
import { LibraryHubView } from '../LibraryHub';
import { LibraryListPage } from '../LibraryListPage';
import { WatchLaterButton } from '../WatchLaterButton';
import { VideoCardMenu } from '../VideoCardMenu';

const service = LibraryService as jest.Mocked<typeof LibraryService>;

const video = (id: string) => ({ id, title: `Video ${id}`, thumbnailUrl: null, channelName: 'Noor', duration: 125 });

describe('Watch later page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLang = 'en';
    mockUser = { id: 'u1' };
    service.watchLater.mockResolvedValue({
      items: [video('a'), video('b')] as never,
      nextCursor: null,
      total: 2,
      playlistId: 'watch-later-u1',
      videoIds: ['a', 'b'],
    });
    service.reorderWatchLater.mockResolvedValue(true);
    service.removeFromWatchLater.mockResolvedValue({ ok: true, saved: false });
  });

  it('lists saved videos, reorders with buttons and removes', async () => {
    render(<LibraryListPage kind="watch-later" dir="ltr" />);
    await waitFor(() => expect(screen.getAllByTestId('library-list-item')).toHaveLength(2));
    // Played as the viewer's Watch later list (docs/specs/PLAYLIST-PLAYBACK.md: WL alias, stored index)
    expect(screen.getAllByTestId('library-video')[0]).toHaveAttribute('href', '/en/video/a?list=WL&index=0');
    expect(screen.getAllByTestId('library-video')[1]).toHaveAttribute('href', '/en/video/b?list=WL&index=1');
    expect(screen.getByTestId('library-play-all')).toHaveAttribute('href', '/en/video/a?list=WL&index=0');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move down: Video a' }));
    });
    expect(service.reorderWatchLater).toHaveBeenCalledWith(['b', 'a']);
    expect(screen.getAllByTestId('library-list-item').map((el) => el.getAttribute('data-video-id'))).toEqual(['b', 'a']);

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('watch-later-remove')[0]);
    });
    expect(service.removeFromWatchLater).toHaveBeenCalledWith('b');
    expect(screen.getAllByTestId('library-list-item')).toHaveLength(1);
  });

  it('shows the playlist panel and shuffles from a random video (player per-tab shuffle)', async () => {
    const push = jest.fn();
    jest.spyOn(jest.requireMock('next/navigation'), 'useRouter').mockReturnValue({ push, replace: jest.fn(), prefetch: jest.fn(), back: jest.fn() });
    jest.spyOn(Math, 'random').mockReturnValue(0.75);
    render(<LibraryListPage kind="watch-later" dir="ltr" />);
    await waitFor(() => expect(screen.getAllByTestId('library-list-item')).toHaveLength(2));
    const panel = screen.getByTestId('library-panel');
    expect(panel).toHaveTextContent('Watch later');
    expect(panel).toHaveTextContent('Private');
    expect(panel).toHaveTextContent('2 videos');
    fireEvent.click(screen.getByTestId('library-shuffle'));
    expect(push).toHaveBeenCalledWith('/en/video/b?list=WL&index=1');
    const mode = jest.requireActual('@/lib/playlists/playback').readListMode('WL');
    expect(mode.loop).toBe(false);
    expect(mode.shuffleFirst).toBe(1);
    expect(typeof mode.shuffleSeed).toBe('number');
    (Math.random as jest.Mock).mockRestore();
  });

  it('renders the Arabic RTL page with an empty state', async () => {
    mockLang = 'ar';
    service.liked.mockResolvedValue({ items: [], nextCursor: null, total: 0 });
    render(<LibraryListPage kind="liked" dir="rtl" />);
    await waitFor(() => expect(screen.getByTestId('library-list-empty')).toHaveTextContent('ستظهر هنا المرئيات التي تعجبك'));
    expect(screen.getByTestId('library-liked-page')).toHaveAttribute('dir', 'rtl');
    // The empty line sits on the page itself, on a street plate (the title and back link are in the solid panel)
    expect(screen.getByTestId('library-list-empty')).toHaveClass('street-plate');
  });

  it('asks anonymous visitors to sign in with page-specific copy, matching Heart icon on Liked, and a button returning to the same page (en + ar, #721)', () => {
    mockUser = null;
    const { rerender } = render(<LibraryListPage kind="watch-later" dir="ltr" />);
    expect(screen.getByText('Sign in to see the videos you saved for later.')).toBeInTheDocument();
    expect(screen.getByTestId('library-signed-out').querySelector('svg')).toHaveClass('h-10', 'w-10');
    const enLink = screen.getByTestId('library-sign-in');
    expect(enLink).toHaveTextContent('Sign in');
    expect(enLink).toHaveAttribute('href', '/api/auth/login?locale=en&return=%2Fen%2Flibrary%2Fwatch-later');
    expect(service.watchLater).not.toHaveBeenCalled();

    rerender(<LibraryListPage kind="liked" dir="ltr" />);
    expect(screen.getByText('Sign in to see the videos you’ve liked.')).toBeInTheDocument();
    const likedIcon = screen.getByTestId('library-signed-out').querySelector('svg');
    expect(likedIcon).toHaveClass('lucide-heart', 'h-10', 'w-10');

    rerender(<LibraryListPage kind="saved-posts" dir="ltr" />);
    expect(screen.getByText('Sign in to see the posts you’ve saved.')).toBeInTheDocument();

    mockLang = 'ar';
    rerender(<LibraryListPage kind="watch-later" dir="rtl" />);
    expect(screen.getByText('سجّل الدخول لعرض المرئيات التي حفظتها لمشاهدتها لاحقًا.')).toBeInTheDocument();

    rerender(<LibraryListPage kind="liked" dir="rtl" />);
    expect(screen.getByText('سجّل الدخول لعرض المرئيات التي أعجبتك.')).toBeInTheDocument();
    const arLink = screen.getByTestId('library-sign-in');
    expect(arLink).toHaveTextContent('تسجيل الدخول');
    expect(arLink).toHaveAttribute('href', '/api/auth/login?locale=ar&return=%2Far%2Flibrary%2Fliked');

    rerender(<LibraryListPage kind="saved-posts" dir="rtl" />);
    expect(screen.getByText('سجّل الدخول لعرض المنشورات التي حفظتها.')).toBeInTheDocument();
  });

  it('shows a sign-in button and period-terminated copy on the signed-out Library hub (en + ar, #721)', () => {
    mockUser = null;
    mockLang = 'en';
    const { rerender } = render(<LibraryHubView dir="ltr" />);
    const signedOut = screen.getByTestId('library-signed-out');
    expect(signedOut).toBeInTheDocument();
    expect(signedOut.querySelector('svg')).toHaveClass('h-10', 'w-10');
    expect(screen.getByText('Sign in to see your history, playlists and saved videos.')).toBeInTheDocument();
    expect(screen.getByTestId('library-sign-in')).toHaveTextContent('Sign in');
    expect(screen.getByTestId('library-sign-in')).toHaveAttribute('href', '/api/auth/login?locale=en&return=%2Fen%2Flibrary');

    mockLang = 'ar';
    rerender(<LibraryHubView dir="rtl" />);
    expect(screen.getByText('سجّل الدخول لعرض سجلّك وقوائم التشغيل والمرئيات المحفوظة.')).toBeInTheDocument();
    expect(screen.getByTestId('library-sign-in')).toHaveTextContent('تسجيل الدخول');
    expect(screen.getByTestId('library-sign-in')).toHaveAttribute('href', '/api/auth/login?locale=ar&return=%2Far%2Flibrary');
  });
});

describe('Watch later controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLang = 'en';
    mockUser = { id: 'u1' };
  });

  it('toggles from the watch page', async () => {
    service.isInWatchLater.mockResolvedValue(false);
    service.addToWatchLater.mockResolvedValue({ ok: true, saved: true });
    render(<WatchLaterButton videoId="v1" />);
    const button = await screen.findByTestId('watch-later-button');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(service.addToWatchLater).toHaveBeenCalledWith('v1');
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(button).toHaveTextContent('Remove from Watch later');
  });

  it('saves from the card overflow menu and reports a full list', async () => {
    service.addToWatchLater.mockResolvedValue({ ok: false, error: 'full' });
    render(<VideoCardMenu videoId="v9" title="Nine" />);
    const trigger = screen.getByRole('button', { name: 'More actions for Nine' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Save to Watch later' }));
    });
    expect(service.addToWatchLater).toHaveBeenCalledWith('v9');
    expect(screen.getByTestId('video-card-menu-status')).toHaveTextContent('Watch later is full');
  });

  it('opens Save to playlist from the card overflow menu', async () => {
    render(<VideoCardMenu videoId="v9" title="Nine" />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions for Nine' }), { key: 'Enter' });
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Save to playlist' }));
    });
    expect(screen.getByTestId('card-save-to-playlist')).toHaveAttribute('data-video-id', 'v9');
  });

  it('offers anonymous viewers Copy link only', () => {
    mockUser = null;
    render(<VideoCardMenu videoId="v9" title="Nine" />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions for Nine' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Save to Watch later' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Save to playlist' })).toBeNull();
  });

  it('copies the short link from the card menu (wiki AUN-SHORT-LINKS)', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    window.__RUNTIME_CONFIG__ = { API_URL: 'https://videos.api.alummahnow.net', SHORT_LINK_URL: 'https://alummahnow.link' };
    try {
      render(<VideoCardMenu videoId="v9" title="Nine" />);
      fireEvent.keyDown(screen.getByRole('button', { name: 'More actions for Nine' }), { key: 'Enter' });
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
      });
      expect(writeText).toHaveBeenCalledWith('https://alummahnow.link/v/v9');
      expect(screen.getByTestId('video-card-menu-status')).toHaveTextContent('Link copied');
    } finally {
      delete window.__RUNTIME_CONFIG__;
    }
  });
});
