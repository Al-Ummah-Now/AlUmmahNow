import React, { useState } from 'react';
import { render, renderHook, act, waitFor } from '@testing-library/react';
import { WebSocketProvider } from '@/lib/websocket/WebSocketProvider';
import { useVideoWebSocket } from '@/hooks/useVideoWebSocket';
import { useRealTimeVideoMetrics } from '@/hooks/useRealTimeVideoMetrics';

jest.mock('@/lib/logger-client', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockFetchRealtimeToken = jest.fn<Promise<string | null>, []>();
jest.mock('@/lib/auth/client-token', () => ({
  fetchRealtimeToken: () => mockFetchRealtimeToken(),
}));

interface FakeSocketInstance {
  url: string;
  readyState: number;
  sent: Array<Record<string, unknown>>;
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: { wasClean: boolean; code: number; reason: string }) => void) | null;
  onerror: ((error: unknown) => void) | null;
  send: (raw: string) => void;
  close: (code?: number, reason?: string) => void;
  emitOpen: () => void;
  emitMessage: (payload: unknown) => void;
}

let sockets: FakeSocketInstance[] = [];

class FakeWebSocket implements FakeSocketInstance {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { wasClean: boolean; code: number; reason: string }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }

  send = jest.fn((raw: string) => {
    this.sent.push(JSON.parse(raw));
  });

  close = jest.fn((code = 1000, reason = '') => {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ wasClean: true, code, reason });
  });

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe('useVideoWebSocket (#379 shared provider connection)', () => {
  const realWebSocket = globalThis.WebSocket;
  const originalWsUrl = process.env.NEXT_PUBLIC_WEBSOCKET_URL;

  beforeEach(() => {
    sockets = [];
    jest.clearAllMocks();
    mockFetchRealtimeToken.mockResolvedValue('wst_test_ticket');
    process.env.NEXT_PUBLIC_WEBSOCKET_URL = 'wss://realtime.example/ws';
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    globalThis.WebSocket = realWebSocket;
    process.env.NEXT_PUBLIC_WEBSOCKET_URL = originalWsUrl;
    jest.useRealTimers();
  });

  it('shares the single authenticated WebSocketProvider connection across multiple consumers', async () => {
    let playerHook: ReturnType<typeof useVideoWebSocket> | undefined;
    let metricsHook: ReturnType<typeof useRealTimeVideoMetrics> | undefined;

    function WatchConsumers() {
      playerHook = useVideoWebSocket({
        videoId: 'vid-1',
        userId: 'user-1',
        autoConnect: true,
        isPlaying: false,
      });
      metricsHook = useRealTimeVideoMetrics({
        videoId: 'vid-1',
        userId: 'user-1',
        initialMetrics: { viewCount: 10, likesCount: 2, commentsCount: 5 },
      });
      return null;
    }

    render(
      <WebSocketProvider user={{ id: 'user-1', email: 'u@example.com' }}>
        <WatchConsumers />
      </WebSocketProvider>
    );

    await waitFor(() => expect(sockets).toHaveLength(1));

    await act(async () => {
      sockets[0].emitOpen();
      await Promise.resolve();
    });

    // Only ONE socket opened and authenticated via the provider
    expect(sockets).toHaveLength(1);
    expect(mockFetchRealtimeToken).toHaveBeenCalledTimes(1);
    expect(sockets[0].sent).toContainEqual({ type: 'authenticate', token: 'wst_test_ticket' });

    act(() => {
      sockets[0].emitMessage({ type: 'authenticated', data: { userId: 'user-1' } });
    });

    // Only ONE wire subscribe frame for video:vid-1
    const subscribeFrames = sockets[0].sent.filter((m) => m.type === 'subscribe');
    expect(subscribeFrames.map((m) => m.channel)).toEqual(['video:vid-1']);

    await waitFor(() => {
      expect(playerHook?.isConnected).toBe(true);
      expect(metricsHook?.isConnected).toBe(true);
    });

    // Both consumers receive updates from the single shared socket
    act(() => {
      sockets[0].emitMessage({
        type: 'viewer_count',
        channel: 'video:vid-1',
        timestamp: Date.now(),
        data: { type: 'viewer_count', viewerCount: 17 },
      });
    });

    await waitFor(() => {
      expect(playerHook?.viewerCount).toBe(17);
      expect(metricsHook?.metrics.liveViewers).toBe(17);
    });
  });

  it('keeps other subscribers receiving updates when one unmounts and unsubscribes on the wire only when the last unmounts', async () => {
    let consumerA: ReturnType<typeof useVideoWebSocket> | undefined;
    let consumerB: ReturnType<typeof useVideoWebSocket> | undefined;
    let setShowA!: React.Dispatch<React.SetStateAction<boolean>>;
    let setShowB!: React.Dispatch<React.SetStateAction<boolean>>;

    function ConsumerA() {
      consumerA = useVideoWebSocket({ videoId: 'vid-2', autoConnect: true });
      return null;
    }

    function ConsumerB() {
      consumerB = useVideoWebSocket({ videoId: 'vid-2', autoConnect: true });
      return null;
    }

    function Harness() {
      const [showA, _setShowA] = useState(true);
      const [showB, _setShowB] = useState(true);
      setShowA = _setShowA;
      setShowB = _setShowB;
      return (
        <WebSocketProvider user={{ id: 'user-1', email: 'u@example.com' }}>
          {showA && <ConsumerA />}
          {showB && <ConsumerB />}
        </WebSocketProvider>
      );
    }

    render(<Harness />);

    await waitFor(() => expect(sockets).toHaveLength(1));

    await act(async () => {
      sockets[0].emitOpen();
      await Promise.resolve();
      sockets[0].emitMessage({ type: 'authenticated', data: { userId: 'user-1' } });
    });

    // Unmount ConsumerA while ConsumerB remains mounted
    act(() => {
      setShowA(false);
    });

    expect(sockets[0].sent.filter((m) => m.type === 'unsubscribe')).toHaveLength(0);
    expect(sockets[0].closed).toBe(false);

    // ConsumerB still receives updates on video:vid-2
    act(() => {
      sockets[0].emitMessage({
        type: 'view_count_updated',
        channel: 'video:vid-2',
        timestamp: Date.now(),
        data: { type: 'view_count_updated', videoId: 'vid-2', viewCount: 99 },
      });
    });

    await waitFor(() => {
      expect(consumerB?.liveCounts.viewCount).toBe(99);
      expect(consumerA?.liveCounts.viewCount).toBeUndefined();
    });

    // Unmount ConsumerB (last subscriber) -> sends unsubscribe on the wire, keeps shared socket open
    act(() => {
      setShowB(false);
    });

    expect(sockets[0].sent.filter((m) => m.type === 'unsubscribe').map((m) => m.channel)).toEqual(['video:vid-2']);
    expect(sockets[0].closed).toBe(false);
  });

  it('disconnect() only unsubscribes that hook and stops its heartbeats without disconnecting the shared socket', async () => {
    jest.useFakeTimers();

    let playerHook: ReturnType<typeof useVideoWebSocket> | undefined;
    let siblingHook: ReturnType<typeof useVideoWebSocket> | undefined;

    function Pair() {
      playerHook = useVideoWebSocket({
        videoId: 'vid-3',
        userId: 'user-1',
        autoConnect: true,
        isPlaying: true,
      });
      siblingHook = useVideoWebSocket({
        videoId: 'vid-3',
        userId: 'user-1',
        autoConnect: true,
        isPlaying: false,
      });
      return null;
    }

    render(
      <WebSocketProvider user={{ id: 'user-1', email: 'u@example.com' }}>
        <Pair />
      </WebSocketProvider>
    );

    expect(sockets).toHaveLength(1);

    await act(async () => {
      sockets[0].emitOpen();
      await Promise.resolve();
      sockets[0].emitMessage({ type: 'authenticated', data: { userId: 'user-1' } });
    });

    // Only the playing hook sends a single initial viewing heartbeat
    expect(sockets[0].sent.filter((m) => m.type === 'viewing')).toHaveLength(1);

    // Disconnect only the player hook
    act(() => {
      playerHook?.disconnect();
    });

    expect(playerHook?.isConnected).toBe(false);
    expect(siblingHook?.isConnected).toBe(true);
    expect(sockets[0].closed).toBe(false);
    // Sibling is still subscribed, so no wire unsubscribe was sent
    expect(sockets[0].sent.filter((m) => m.type === 'unsubscribe')).toHaveLength(0);

    // Advancing timers should NOT send any further viewing heartbeats from the disconnected hook
    act(() => {
      jest.advanceTimersByTime(65000);
    });
    expect(sockets[0].sent.filter((m) => m.type === 'viewing')).toHaveLength(1);

    // Sibling still receives live updates while the disconnected hook does not
    act(() => {
      sockets[0].emitMessage({
        type: 'viewer_count',
        channel: 'video:vid-3',
        timestamp: Date.now(),
        data: { type: 'viewer_count', viewerCount: 42 },
      });
    });

    expect(siblingHook?.viewerCount).toBe(42);
    expect(playerHook?.viewerCount).toBe(0);
  });

  it('degrades gracefully when rendered outside WebSocketProvider', () => {
    const { result } = renderHook(() =>
      useVideoWebSocket({
        videoId: 'vid-isolated',
        userId: 'user-1',
        autoConnect: true,
        isPlaying: true,
      })
    );

    expect(sockets).toHaveLength(0);
    expect(result.current.isConnected).toBe(false);
    expect(result.current.viewerCount).toBe(0);
    expect(result.current.liveCounts).toEqual({});

    expect(() => {
      act(() => {
        result.current.sendViewingHeartbeat();
        result.current.disconnect();
      });
    }).not.toThrow();

    expect(sockets).toHaveLength(0);
  });

  it('updates viewerCount and liveCounts (viewCount, likesCount, commentsAdded) from channel events', async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <WebSocketProvider user={{ id: 'user-1', email: 'u@example.com' }}>
        {children}
      </WebSocketProvider>
    );

    const { result } = renderHook(
      () => useVideoWebSocket({ videoId: 'vid-4', userId: 'user-1', autoConnect: true }),
      { wrapper }
    );

    await waitFor(() => expect(sockets).toHaveLength(1));

    await act(async () => {
      sockets[0].emitOpen();
      await Promise.resolve();
      sockets[0].emitMessage({ type: 'authenticated', data: { userId: 'user-1' } });
    });

    act(() => {
      sockets[0].emitMessage({
        type: 'presence_update',
        channel: 'video:vid-4',
        timestamp: Date.now(),
        data: { type: 'presence_update', videoId: 'vid-4', userId: 'u2', viewerCount: 12 },
      });
      // Broadcast presence_update for a different video should be ignored
      sockets[0].emitMessage({
        type: 'presence_update',
        channel: 'video:other-video',
        timestamp: Date.now(),
        data: { type: 'presence_update', videoId: 'other-video', userId: 'u3', viewerCount: 999 },
      });
      sockets[0].emitMessage({
        type: 'view_count_updated',
        channel: 'video:vid-4',
        timestamp: Date.now(),
        data: { type: 'view_count_updated', videoId: 'vid-4', viewCount: 250 },
      });
      sockets[0].emitMessage({
        type: 'video_liked',
        channel: 'video:vid-4',
        timestamp: Date.now(),
        data: { type: 'video_liked', videoId: 'vid-4', userId: 'u2', likesCount: 33 },
      });
      sockets[0].emitMessage({
        type: 'comment_added',
        channel: 'video:vid-4',
        timestamp: Date.now(),
        data: { type: 'comment_added', videoId: 'vid-4', commentId: 'c1' },
      });
      sockets[0].emitMessage({
        type: 'comment_added',
        channel: 'video:vid-4',
        timestamp: Date.now(),
        data: { type: 'comment_added', videoId: 'vid-4', commentId: 'c2' },
      });
    });

    await waitFor(() => {
      expect(result.current.viewerCount).toBe(12);
      expect(result.current.liveCounts).toEqual({
        viewCount: 250,
        likesCount: 33,
        commentsAdded: 2,
      });
    });

    act(() => {
      sockets[0].emitMessage({
        type: 'video_unliked',
        channel: 'video:vid-4',
        timestamp: Date.now(),
        data: { type: 'video_unliked', videoId: 'vid-4', userId: 'u2', likesCount: 32 },
      });
    });

    await waitFor(() => {
      expect(result.current.liveCounts.likesCount).toBe(32);
    });
  });

  it('sends periodic viewing heartbeats on the shared connection only while playing', async () => {
    jest.useFakeTimers();

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <WebSocketProvider user={{ id: 'user-1', email: 'u@example.com' }}>
        {children}
      </WebSocketProvider>
    );

    const { rerender } = renderHook(
      ({ isPlaying }) =>
        useVideoWebSocket({
          videoId: 'vid-5',
          userId: 'user-1',
          autoConnect: true,
          isPlaying,
        }),
      { wrapper, initialProps: { isPlaying: false } }
    );

    expect(sockets).toHaveLength(1);

    await act(async () => {
      sockets[0].emitOpen();
      await Promise.resolve();
      sockets[0].emitMessage({ type: 'authenticated', data: { userId: 'user-1' } });
    });

    // Not playing yet -> no viewing heartbeats
    expect(sockets[0].sent.filter((m) => m.type === 'viewing')).toHaveLength(0);

    // Start playing -> immediate viewing heartbeat + 30s interval
    rerender({ isPlaying: true });
    expect(sockets[0].sent.filter((m) => m.type === 'viewing')).toHaveLength(1);
    expect(sockets[0].sent.find((m) => m.type === 'viewing')).toEqual(
      expect.objectContaining({
        type: 'viewing',
        data: expect.objectContaining({
          videoId: 'vid-5',
          userId: 'user-1',
          isPlaying: true,
        }),
      })
    );

    act(() => {
      jest.advanceTimersByTime(30000);
    });
    expect(sockets[0].sent.filter((m) => m.type === 'viewing')).toHaveLength(2);

    // Pause -> stops sending viewing heartbeats
    rerender({ isPlaying: false });
    act(() => {
      jest.advanceTimersByTime(60000);
    });
    expect(sockets[0].sent.filter((m) => m.type === 'viewing')).toHaveLength(2);
  });
});
