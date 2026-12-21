/**
 * Tests for CustomVideoPlayer component (Phase 1.4/1.5)
 *
 * Tests cover:
 * - Basic rendering and initialization
 * - Video.js player setup
 * - Analytics integration (Phase 1.5)
 * - Error handling (Phase 1.4)
 * - Accessibility features
 */
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import CustomVideoPlayer from '../CustomVideoPlayer';
import type { VideoError } from '@/lib/video/error-handler';
import { VideoErrorType, VideoErrorSeverity } from '@/lib/video/error-handler';
import { createVideoPlayer, disposeVideoPlayer } from '@/lib/video/videojs-setup';
import { logger } from '@/lib/logger-client';
import { VideoAnalytics } from '@/services/analytics/video-analytics';

// Mock Video.js setup
const mockDispose = jest.fn();
const mockOn = jest.fn();
const mockReady = jest.fn((callback) => callback());
const mockSrc = jest.fn();
const mockPlayer = {
  dispose: mockDispose,
  on: mockOn,
  ready: mockReady,
  src: mockSrc,
  error: jest.fn(() => null),
  // Methods the component calls in its effects (video.js Player API)
  currentSrc: jest.fn(() => ''),
  currentTime: jest.fn(() => 0),
  duration: jest.fn(() => 0),
  load: jest.fn(),
  poster: jest.fn(),
  one: jest.fn(),
  off: jest.fn(),
  readyState: jest.fn(() => 4),
  loop: jest.fn(() => false),
  liveTracker: { isLive: jest.fn(() => false) },
  paused: jest.fn(() => false),
  play: jest.fn(() => Promise.resolve()),
  el: jest.fn(() => document.createElement('div')),
  videoWidth: jest.fn(() => 1280),
  videoHeight: jest.fn(() => 720),
  isFullscreen: jest.fn(() => false),
  volume: jest.fn(() => 1),
  muted: jest.fn(() => false),
};

jest.mock('@/lib/video/videojs-setup', () => ({
  createVideoPlayer: jest.fn(),
  disposeVideoPlayer: jest.fn(),
}));
// Typed refs to the mocked exports (assigned after the hoisted jest.mock runs).
// Their behaviour is configured in beforeEach — referencing module-scope consts
// inside the hoisted factory throws a TDZ "Cannot access ... before initialization".
const mockCreateVideoPlayer = createVideoPlayer as jest.Mock;

// Mock VideoAnalytics
const mockTrackReady = jest.fn();
const mockTrackPlay = jest.fn();
const mockTrackPause = jest.fn();
const mockTrackComplete = jest.fn();
const mockTrackError = jest.fn();
const mockDestroy = jest.fn();
const mockGetSessionId = jest.fn(() => '12345-abcde');

jest.mock('@/services/analytics/video-analytics', () => ({
  VideoAnalytics: jest.fn(),
}));
const mockVideoAnalytics = VideoAnalytics as jest.Mock;

// Mock error handler
const mockCategorizeError = jest.fn();
const mockHandleWithRetry = jest.fn();
const mockResetRetryCount = jest.fn();
const mockAddErrorReporter = jest.fn();

jest.mock('@/lib/video/error-handler', () => ({
  createVideoErrorHandler: jest.fn(() => ({
    categorizeError: mockCategorizeError,
    handleWithRetry: mockHandleWithRetry,
    resetRetryCount: mockResetRetryCount,
    addErrorReporter: mockAddErrorReporter,
  })),
  VideoErrorType: {
    NETWORK_ERROR: 'NETWORK_ERROR',
    FORMAT_ERROR: 'FORMAT_ERROR',
    DECODE_ERROR: 'DECODE_ERROR',
    HLS_ERROR: 'HLS_ERROR',
    TIMEOUT_ERROR: 'TIMEOUT_ERROR',
    UNKNOWN_ERROR: 'UNKNOWN_ERROR',
  },
  VideoErrorSeverity: {
    INFO: 'info',
    WARNING: 'warning',
    ERROR: 'error',
    CRITICAL: 'critical',
  },
}));

// Mock fallback strategy
const mockGetNextFallback = jest.fn();
const mockReset = jest.fn();
const mockGetCurrentSource = jest.fn();

jest.mock('@/lib/video/fallback-strategy', () => ({
  createVideoFallbackStrategy: jest.fn(() => ({
    getNextFallback: mockGetNextFallback,
    reset: mockReset,
    getCurrentSource: mockGetCurrentSource,
  })),
}));

// Mock ErrorDisplay
// The settings panel has its own tests and needs a full Video.js player
const mockSettingsMenu = jest.fn((_props: { captionDownloadUrl?: (language: string, label?: string) => string | null }) => null);
jest.mock('../SettingsMenu', () => ({ SettingsMenu: (props: { captionDownloadUrl?: (language: string, label?: string) => string | null }) => mockSettingsMenu(props) }));

// The features answer (useFeatures fetches it; here it is set per test)
let mockFeatures: Record<string, boolean> = {};
jest.mock('@/hooks/useFeatures', () => ({ useFeatures: () => ({ ready: true, features: mockFeatures }) }));

jest.mock('../ErrorDisplay', () => ({
  ErrorDisplay: ({ error }: { error: VideoError }) => (
    <div data-testid="error-display">{error.message}</div>
  ),
}));

// Mock Phase 2.5: Volume controls
jest.mock('@/lib/video/volume-control', () => ({
  initializeVolumeControls: jest.fn(() => jest.fn()), // Returns cleanup function
}));

// Mock Phase 2.6: Fullscreen and PiP
jest.mock('@/lib/video/fullscreen-pip', () => ({
  setupFullscreenPiP: jest.fn(),
  lockOrientationLandscape: jest.fn(() => Promise.resolve()),
}));

// Mock Phase 2.3: Keyboard shortcuts
jest.mock('@/lib/video/keyboard-shortcuts', () => ({
  setupKeyboardShortcuts: jest.fn(() => jest.fn()), // Returns cleanup function
}));

describe('CustomVideoPlayer (Phase 1.4/1.5)', () => {
  const defaultProps = {
    videoId: 'test-video-123',
    sources: [
      { src: 'https://example.com/video.m3u8', type: 'application/x-mpegURL' },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockFeatures = {};
    (mockPlayer.error as jest.Mock).mockReturnValue(null);

    // Configure the mocked module exports here (kept out of the hoisted jest.mock
    // factories to avoid a TDZ error referencing module-scope consts).
    mockCreateVideoPlayer.mockReturnValue(mockPlayer);
    mockVideoAnalytics.mockImplementation(() => ({
      trackReady: mockTrackReady,
      trackPlay: mockTrackPlay,
      trackPause: mockTrackPause,
      trackComplete: mockTrackComplete,
      trackError: mockTrackError,
      destroy: mockDestroy,
      getSessionId: mockGetSessionId,
    }));

    // Set up default mock return value for categorizeError to prevent undefined errors
    mockCategorizeError.mockReturnValue({
      type: 'UNKNOWN_ERROR',
      severity: 'INFO',
      message: 'Test error',
      timestamp: Date.now(),
      retryable: false,
      fallbackAvailable: false,
    });
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  describe('Basic Rendering', () => {
    it('should render without errors', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Video player loaded and ready')).toBeInTheDocument();
      });
    });

    it('should render with custom className', () => {
      const { container } = render(
        <CustomVideoPlayer {...defaultProps} className="custom-class" />
      );

      expect(container.querySelector('.custom-video-player.custom-class')).toBeInTheDocument();
    });

    it('should render with custom ariaLabel', () => {
      render(<CustomVideoPlayer {...defaultProps} ariaLabel="My Video" />);

      const video = document.querySelector('video');
      expect(video).toHaveAttribute('aria-label', 'My Video');
    });
  });

  describe('Video.js Integration', () => {
    it('should initialize Video.js player with correct options', async () => {
      

      render(
        <CustomVideoPlayer
          {...defaultProps}
          controls={true}
          autoplay={true}
          poster="https://example.com/poster.jpg"
        />
      );

      await waitFor(() => {
        expect(mockCreateVideoPlayer).toHaveBeenCalled();
      });

      const calls = mockCreateVideoPlayer.mock.calls as unknown[][];
      const options = calls[0]?.[1] as Record<string, unknown> | undefined;
      expect(options).toBeDefined();
      expect(options).toMatchObject({
        controls: true,
        autoplay: true,
        sources: defaultProps.sources,
        poster: 'https://example.com/poster.jpg',
      });
    });

    it('should dispose player on unmount', async () => {
      
      const { unmount } = render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockReady).toHaveBeenCalled();
      });

      unmount();

      expect(disposeVideoPlayer).toHaveBeenCalledWith(mockPlayer);
    });
  });

  describe('Analytics Integration (Phase 1.5)', () => {
    it('should initialize VideoAnalytics when enabled', async () => {
      

      render(
        <CustomVideoPlayer
          {...defaultProps}
          userId="user-456"
          enableAnalytics={true}
        />
      );

      await waitFor(() => {
        expect(mockVideoAnalytics).toHaveBeenCalledWith('test-video-123', 'user-456', { context: expect.objectContaining({ source: 'watch' }) });
      });
    });

    it('tags analytics with the embed context (docs/embeds §6)', async () => {
      mockVideoAnalytics.mockClear();
      const context = { source: 'embed' as const, embedOrigin: 'https://www.alummahnow.net' };
      render(<CustomVideoPlayer {...defaultProps} userId="user-456" enableAnalytics={true} analyticsContext={context} />);
      await waitFor(() => {
        expect(mockVideoAnalytics).toHaveBeenCalledWith('test-video-123', 'user-456', { context: { ...context, trafficSource: 'embed' } });
      });
    });

    it('should not initialize analytics when disabled', async () => {

      mockVideoAnalytics.mockClear();

      render(<CustomVideoPlayer {...defaultProps} enableAnalytics={false} />);

      await waitFor(() => {
        expect(mockReady).toHaveBeenCalled();
      });

      expect(mockVideoAnalytics).not.toHaveBeenCalled();
    });

    it('should track ready event', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockTrackReady).toHaveBeenCalled();
      });
    });

    const emitPlayerEvent = (eventName: string) => {
      const handlers = mockOn.mock.calls.filter(call => call[0] === eventName).map(call => call[1]);
      act(() => {
        handlers.forEach((handler) => handler?.());
      });
    };

    it('should track play event', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('play', expect.any(Function));
      });

      emitPlayerEvent('play');

      expect(mockTrackPlay).toHaveBeenCalled();
    });

    it('should track pause event', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('pause', expect.any(Function));
      });

      emitPlayerEvent('pause');

      expect(mockTrackPause).toHaveBeenCalled();
    });

    it('should track ended event', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('ended', expect.any(Function));
      });

      emitPlayerEvent('ended');

      expect(mockTrackComplete).toHaveBeenCalled();
    });

    it('should cleanup analytics on unmount', async () => {
      const { unmount } = render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockReady).toHaveBeenCalled();
      });

      unmount();

      expect(mockDestroy).toHaveBeenCalled();
    });
  });

  describe('Error Handling (Phase 1.4)', () => {
    it('should initialize error handler and fallback strategy', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockReady).toHaveBeenCalled();
      });
    });

    it('should display ErrorDisplay when error occurs', async () => {
      const mockError: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        message: 'Network failed',
        code: 'NET_ERR',
        severity: VideoErrorSeverity.WARNING,
        timestamp: Date.now(),
        retryable: true,
        fallbackAvailable: false,
      };

      mockCategorizeError.mockReturnValue(mockError);

      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
      });

      // Simulate error across all registered 'error' listeners
      (mockPlayer.error as jest.Mock).mockReturnValue({ code: 2, message: 'Network error' });
      act(() => {
        mockOn.mock.calls.filter(call => call[0] === 'error').forEach(call => call[1]?.());
      });
      (mockPlayer.error as jest.Mock).mockReturnValue(null);

      await waitFor(() => {
        expect(screen.getByTestId('error-display')).toBeInTheDocument();
        expect(screen.getByText('Network failed')).toBeInTheDocument();
      });
    });

    it('should call onError callback when error occurs', async () => {
      const onError = jest.fn();
      const mockError: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        message: 'Network failed',
        code: 'NET_ERR',
        severity: VideoErrorSeverity.WARNING,
        timestamp: Date.now(),
        retryable: true,
        fallbackAvailable: false,
      };

      mockCategorizeError.mockReturnValue(mockError);

      render(<CustomVideoPlayer {...defaultProps} onError={onError} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
      });

      // Simulate error across all registered 'error' listeners
      (mockPlayer.error as jest.Mock).mockReturnValue({ code: 2 });
      act(() => {
        mockOn.mock.calls.filter(call => call[0] === 'error').forEach(call => call[1]?.());
      });
      (mockPlayer.error as jest.Mock).mockReturnValue(null);

      await waitFor(() => {
        expect(onError).toHaveBeenCalledWith(mockError);
      });
    });

    it('should track errors in analytics', async () => {
      const mockError: VideoError = {
        type: VideoErrorType.HLS_ERROR,
        message: 'HLS failed',
        code: 'HLS_ERR',
        severity: VideoErrorSeverity.CRITICAL,
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: true,
      };

      mockCategorizeError.mockReturnValue(mockError);

      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
      });

      // Simulate error across all registered 'error' listeners
      (mockPlayer.error as jest.Mock).mockReturnValue({ code: 4 });
      act(() => {
        mockOn.mock.calls.filter(call => call[0] === 'error').forEach(call => call[1]?.());
      });
      (mockPlayer.error as jest.Mock).mockReturnValue(null);

      await waitFor(() => {
        expect(mockTrackError).toHaveBeenCalledWith({
          code: 'HLS_ERR',
          message: 'HLS failed',
          type: 'HLS_ERROR',
        });
      });
    });

    it('should attempt fallback when error has fallback available', async () => {
      const mockError: VideoError = {
        type: VideoErrorType.HLS_ERROR,
        message: 'HLS failed',
        code: 'HLS_ERR',
        severity: VideoErrorSeverity.CRITICAL,
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: true,
      };

      const fallbackSource = {
        type: 'mp4' as const,
        url: 'https://example.com/video-720p.mp4',
        quality: '720p' as const,
      };

      mockCategorizeError.mockReturnValue(mockError);
      mockGetNextFallback.mockReturnValue(fallbackSource);

      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
      });

      // Simulate error across all registered 'error' listeners
      (mockPlayer.error as jest.Mock).mockReturnValue({ code: 4 });
      act(() => {
        mockOn.mock.calls.filter(call => call[0] === 'error').forEach(call => call[1]?.());
      });
      (mockPlayer.error as jest.Mock).mockReturnValue(null);

      await waitFor(() => {
        expect(mockGetNextFallback).toHaveBeenCalledWith(mockError);
        expect(mockSrc).toHaveBeenCalledWith([
          {
            src: 'https://example.com/video-720p.mp4',
            type: 'video/mp4',
          },
        ]);
      });
    });
  });

  describe('Accessibility', () => {
    it('should have sr-only status message', () => {
      const { container } = render(<CustomVideoPlayer {...defaultProps} />);

      const status = within(container).getByRole('status');
      expect(status).toHaveClass('sr-only');
      expect(status).toHaveAttribute('aria-live', 'polite');
      expect(status).toHaveAttribute('aria-atomic', 'true');
    });

    it('should update status message when player is ready', async () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText('Video player loaded and ready')).toBeInTheDocument();
      });
    });

    it('should show loading message initially', () => {
      // Prevent ready callback from being called immediately
      mockReady.mockImplementationOnce(() => {});

      render(<CustomVideoPlayer {...defaultProps} />);

      expect(screen.getByText('Loading video player...')).toBeInTheDocument();
    });

    it('should apply tabIndex to video element', () => {
      render(<CustomVideoPlayer {...defaultProps} />);

      const video = document.querySelector('video');
      expect(video).toHaveAttribute('tabIndex', '0');
    });
  });

  describe('Bilingual Support (i18n)', () => {
    it('should support English language (default)', async () => {
      render(<CustomVideoPlayer {...defaultProps} lang="en" />);

      await waitFor(() => {
        expect(screen.getByText('Video player loaded and ready')).toBeInTheDocument();
      });
    });

    it('should support Arabic language with i18n', async () => {
      render(<CustomVideoPlayer {...defaultProps} lang="ar" />);

      await waitFor(() => {
        expect(screen.getByText('تم تحميل مشغّل المرئيات وهو جاهز')).toBeInTheDocument();
      });
    });

    it('should show Arabic loading message', () => {
      // Prevent ready callback from being called immediately
      mockReady.mockImplementationOnce(() => {});

      render(<CustomVideoPlayer {...defaultProps} lang="ar" />);

      expect(screen.getByText('جاري تحميل مشغّل المرئيات...')).toBeInTheDocument();
    });

    it('should apply RTL direction for Arabic', () => {
      const { container } = render(<CustomVideoPlayer {...defaultProps} lang="ar" />);

      const player = container.querySelector('.custom-video-player');
      expect(player).toHaveAttribute('dir', 'rtl');
    });

    it('should apply LTR direction for English', () => {
      const { container } = render(<CustomVideoPlayer {...defaultProps} lang="en" />);

      const player = container.querySelector('.custom-video-player');
      expect(player).toHaveAttribute('dir', 'ltr');
    });

    it('should use translated accessibility label', () => {
      render(<CustomVideoPlayer {...defaultProps} lang="ar" />);

      const video = document.querySelector('video');
      expect(video).toHaveAttribute('aria-label', 'مشغّل المرئيات');
    });

    it('should use custom ariaLabel over translated default', () => {
      render(<CustomVideoPlayer {...defaultProps} lang="ar" ariaLabel="My Custom Label" />);

      const video = document.querySelector('video');
      expect(video).toHaveAttribute('aria-label', 'My Custom Label');
    });
  });

  describe('Subtitle tracks', () => {
    it('owns the tracks it adds, so setting the source again does not drop them', async () => {
      const addRemoteTextTrack = jest.fn(() => ({ track: {} }));
      const removeRemoteTextTrack = jest.fn();
      mockCreateVideoPlayer.mockReturnValue({ ...mockPlayer, addRemoteTextTrack, removeRemoteTextTrack });
      const tracks = [
        { kind: 'subtitles' as const, src: '/en.vtt', srclang: 'en', label: 'English', default: false },
        { kind: 'subtitles' as const, src: '/ar.vtt', srclang: 'ar', label: 'العربية', default: false },
      ];
      const { rerender } = render(<CustomVideoPlayer {...defaultProps} textTracks={tracks} />);
      await waitFor(() => expect(addRemoteTextTrack).toHaveBeenCalledTimes(2));
      // manualCleanup: Video.js must not remove them on its own when the source is reset
      for (const call of addRemoteTextTrack.mock.calls as unknown as [unknown, boolean][]) expect(call[1]).toBe(true);
      // A new list replaces the old tracks rather than adding to them
      rerender(<CustomVideoPlayer {...defaultProps} textTracks={tracks.slice(0, 1)} />);
      await waitFor(() => expect(removeRemoteTextTrack).toHaveBeenCalledTimes(2));
      expect(addRemoteTextTrack).toHaveBeenCalledTimes(3);
    });
  });

  describe('Caption download (viewerCaptionDownload)', () => {
    const tracks = [{ kind: 'subtitles' as const, src: 'https://api.test/api/videos/v1/subtitles/en', srclang: 'en', label: 'English', default: false }];
    const lastDownloadProp = () => {
      const calls = mockSettingsMenu.mock.calls;
      return calls[calls.length - 1]?.[0].captionDownloadUrl;
    };

    it('off (the default): the settings menu gets no download link, so it has no Download row', async () => {
      render(<CustomVideoPlayer {...defaultProps} textTracks={tracks} />);
      await waitFor(() => expect(mockSettingsMenu).toHaveBeenCalled());
      expect(lastDownloadProp()).toBeUndefined();
    });

    it('on: the settings menu gets the shown track\'s download link', async () => {
      mockFeatures = { viewerCaptionDownload: true };
      render(<CustomVideoPlayer {...defaultProps} textTracks={tracks} />);
      await waitFor(() => expect(lastDownloadProp()).toBeDefined());
      expect(lastDownloadProp()?.('en')).toContain('/subtitles/en/download');
      expect(lastDownloadProp()?.('fr')).toBeNull();
    });

    it('with two tracks in the language, the link is the shown one\'s', async () => {
      mockFeatures = { viewerCaptionDownload: true };
      const two = ['creator', 'machine'].map((source) => ({ ...tracks[0], src: `${tracks[0].src}?track=${source}`, label: source === 'creator' ? 'English' : 'English (auto-translated)' }));
      render(<CustomVideoPlayer {...defaultProps} textTracks={two} />);
      await waitFor(() => expect(lastDownloadProp()).toBeDefined());
      expect(lastDownloadProp()?.('en', 'English')).toContain('/download?track=creator');
      expect(lastDownloadProp()?.('en', 'English (auto-translated)')).toContain('/download?track=machine');
    });
  });

  describe('Missing or untyped sources', () => {
    it('renders ErrorDisplay without initializing Video.js when sources are empty or blank', () => {
      render(<CustomVideoPlayer {...defaultProps} sources={[{ src: '   ', type: 'application/x-mpegURL' }]} />);
      expect(mockCreateVideoPlayer).not.toHaveBeenCalled();
      expect(screen.getByTestId('error-display')).toBeInTheDocument();
    });

    it('fills in missing MIME types before initializing Video.js', async () => {
      render(<CustomVideoPlayer {...defaultProps} sources={[{ src: 'https://example.com/video.mp4', type: '' }]} />);
      await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalled());
      const options = (mockCreateVideoPlayer.mock.calls[0]?.[1] as { sources?: unknown[] } | undefined);
      expect(options?.sources).toEqual([{ src: 'https://example.com/video.mp4', type: 'video/mp4' }]);
    });

    it('disposes the player when sources become empty and creates a fresh one when a source returns', async () => {
      const listeners = new Map<string, Array<() => void>>();
      const el = document.createElement('div');
      const livePlayer = {
        ...mockPlayer,
        el: () => el,
        tech: () => ({}),
        isDisposed: () => false,
        volume: jest.fn(() => 1),
        muted: jest.fn(() => false),
        playbackRate: jest.fn(() => 1),
        videoWidth: () => 1920,
        videoHeight: () => 1080,
        hasStarted: () => false,
        paused: () => true,
        play: jest.fn(() => Promise.resolve()),
        currentSource: () => ({ src: 'https://example.com/a.m3u8' }),
        on: jest.fn((event: string, cb: () => void) => {
          listeners.set(event, [...(listeners.get(event) ?? []), cb]);
        }),
        off: jest.fn(),
        one: jest.fn(),
      };
      mockCreateVideoPlayer.mockReturnValue(livePlayer);
      const sourceA = [{ src: 'https://example.com/a.m3u8', type: 'application/x-mpegURL' }];
      const sourceB = [{ src: 'https://example.com/b.m3u8', type: 'application/x-mpegURL' }];

      const { rerender } = render(<CustomVideoPlayer {...defaultProps} sources={sourceA} />);
      await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(1));

      rerender(<CustomVideoPlayer {...defaultProps} sources={[]} />);
      await waitFor(() => expect(disposeVideoPlayer).toHaveBeenCalledWith(livePlayer));
      expect(screen.getByTestId('error-display')).toBeInTheDocument();

      rerender(<CustomVideoPlayer {...defaultProps} sources={sourceB} />);
      await waitFor(() => expect(mockCreateVideoPlayer).toHaveBeenCalledTimes(2));
      const secondOptions = mockCreateVideoPlayer.mock.calls[1]?.[1] as { sources?: unknown[] } | undefined;
      expect(secondOptions?.sources).toEqual(sourceB);
    });

    it('logs logger.error exactly once per player error', async () => {
      const listeners = new Map<string, Array<() => void>>();
      const el = document.createElement('div');
      const livePlayer = {
        ...mockPlayer,
        el: () => el,
        tech: () => ({}),
        isDisposed: () => false,
        volume: jest.fn(() => 1),
        muted: jest.fn(() => false),
        playbackRate: jest.fn(() => 1),
        videoWidth: () => 1920,
        videoHeight: () => 1080,
        hasStarted: () => false,
        paused: () => true,
        play: jest.fn(() => Promise.resolve()),
        currentSource: () => ({ src: 'https://example.com/video.m3u8' }),
        on: jest.fn((event: string, cb: () => void) => {
          listeners.set(event, [...(listeners.get(event) ?? []), cb]);
        }),
        off: jest.fn(),
        one: jest.fn(),
      };
      mockCreateVideoPlayer.mockReturnValue(livePlayer);
      mockCategorizeError.mockReturnValue({
        type: VideoErrorType.FORMAT_ERROR,
        code: 4,
        message: 'No compatible source was found for this media.',
        severity: 'CRITICAL' as VideoError['severity'],
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: false,
      });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      try {
        render(<CustomVideoPlayer {...defaultProps} />);
        await waitFor(() => expect(listeners.has('error')).toBe(true));

        (livePlayer.error as jest.Mock).mockReturnValueOnce({ code: 4, message: 'No compatible source was found for this media.' });
        for (const cb of listeners.get('error') ?? []) cb();

        await waitFor(() => expect(screen.getByTestId('error-display')).toBeInTheDocument());
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('The frame before the video size is known', () => {
    it('has its portrait height before the first paint', () => {
      const originalObserver = global.ResizeObserver;
      global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
      const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 360, height: 0 } as DOMRect);
      let atCommit: string | undefined;
      // A parent's layout effect runs after its children's and before the browser paints
      function Page() {
        React.useLayoutEffect(() => {
          atCommit = document.querySelector<HTMLElement>('.custom-video-player')?.style.height;
        }, []);
        return <CustomVideoPlayer {...defaultProps} initialPortrait />;
      }
      try {
        render(<Page />);
        expect(atCommit).toBe('640px');
      } finally {
        rect.mockRestore();
        global.ResizeObserver = originalObserver;
      }
    });

    it('keeps a vertical video portrait while the browser reports 0x0, and follows the real size after', async () => {
      const listeners = new Map<string, Array<() => void>>();
      const el = document.createElement('div');
      const size = { width: 0, height: 0 };
      mockCreateVideoPlayer.mockReturnValue({
        ...mockPlayer,
        el: () => el,
        readyState: jest.fn(() => 1),
        videoWidth: () => size.width,
        videoHeight: () => size.height,
        on: jest.fn((event: string, cb: () => void) => {
          listeners.set(event, [...(listeners.get(event) ?? []), cb]);
        }),
      });
      const { container } = render(<CustomVideoPlayer {...defaultProps} initialPortrait />);
      await waitFor(() => expect(listeners.has('loadedmetadata')).toBe(true));
      const portrait = () => container.querySelector('.custom-video-player')?.hasAttribute('data-portrait');
      const fire = (event: string) => act(() => { for (const cb of listeners.get(event) ?? []) cb(); });

      expect(portrait()).toBe(true);
      fire('loadedmetadata');
      expect(portrait()).toBe(true);
      size.width = 1080;
      size.height = 1920;
      fire('resize');
      expect(portrait()).toBe(true);
      size.width = 1920;
      size.height = 1080;
      fire('resize');
      expect(portrait()).toBe(false);
    });
  });
});
