import { logger } from '@/lib/logger-client';
import { resolveNotificationText } from '../notification-text';
import { EN_TRANSLATIONS, AR_TRANSLATIONS } from '@/lib/i18n/translations';
import { MAX_CREDENTIAL_RETRIES, WebSocketManager } from '../WebSocketManager';
import type { NotificationEvent } from '@/interfaces/websocket';

jest.mock('@/lib/logger-client', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

describe('resolveNotificationText', () => {
  const base: NotificationEvent = {
    type: 'notification',
    notificationId: 'n1',
    userId: 'u1',
    notificationType: 'comment',
  };

  it('renders keyed notifications in English with params', () => {
    const text = resolveNotificationText(
      { ...base, notificationKey: 'newComment', params: { videoTitle: 'Tafsir' } },
      EN_TRANSLATIONS
    );
    expect(text).toEqual({ title: 'New Comment', message: 'Someone commented on your video “Tafsir”' });
  });

  it('renders keyed notifications in Arabic', () => {
    const text = resolveNotificationText(
      { ...base, notificationType: 'subscription', notificationKey: 'newSubscriber', params: { channelName: 'قناة' } },
      AR_TRANSLATIONS
    );
    expect(text.title).toBe(AR_TRANSLATIONS.notifications.realtime.newSubscriberTitle);
    expect(text.message).toContain('قناة');
  });

  it("names the channel in the viewer's language (channelName_<lang>), else the default name", () => {
    const params = { channelName: 'Al Ummah Now', channelName_en: 'Al Ummah Now', channelName_ar: 'الأمة الآن', videoTitle: 'V' };
    const event = { ...base, notificationType: 'upload' as const, notificationKey: 'newVideo' as const, params };
    expect(resolveNotificationText(event, AR_TRANSLATIONS, 'ar').message).toContain('الأمة الآن');
    expect(resolveNotificationText(event, AR_TRANSLATIONS, 'ar').message).not.toContain('Al Ummah Now');
    expect(resolveNotificationText(event, EN_TRANSLATIONS, 'en').message).toContain('Al Ummah Now');
    // An older notification without per-language names keeps its name
    const old = { ...event, params: { channelName: 'Al Ummah Now', videoTitle: 'V' } };
    expect(resolveNotificationText(old, AR_TRANSLATIONS, 'ar').message).toContain('Al Ummah Now');
  });

  it('falls back to legacy text or the per-type label', () => {
    expect(resolveNotificationText({ ...base, title: 'T', message: 'M' }, EN_TRANSLATIONS)).toEqual({ title: 'T', message: 'M' });
    expect(resolveNotificationText({ ...base, notificationType: 'upload' }, EN_TRANSLATIONS).title)
      .toBe(EN_TRANSLATIONS.notifications.uploadNotification);
  });
});

describe('WebSocketManager routing', () => {
  function deliver(manager: WebSocketManager, message: unknown) {
    (manager as unknown as { handleMessage: (m: unknown) => void }).handleMessage(message);
  }

  it('routes server broadcasts by their explicit channel', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const onLive = jest.fn();
    const onVideo = jest.fn();
    manager.subscribe('live-streams', onLive);
    manager.subscribe('video:v1', onVideo);

    deliver(manager, {
      type: 'live_stream_updated',
      channel: 'live-streams',
      timestamp: 1,
      data: { type: 'live_stream_updated', liveStreamId: 'l1', status: 'live' },
    });
    deliver(manager, {
      type: 'view_count_updated',
      channel: 'video:v1',
      timestamp: 2,
      data: { type: 'view_count_updated', videoId: 'v1', viewCount: 7 },
    });

    expect(onLive).toHaveBeenCalledWith(expect.objectContaining({ liveStreamId: 'l1' }));
    expect(onLive).toHaveBeenCalledTimes(1);
    expect(onVideo).toHaveBeenCalledWith(expect.objectContaining({ viewCount: 7 }));
    expect(onVideo).toHaveBeenCalledTimes(1);
  });

  it('delivers notifications once to each subscriber', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const onUser = jest.fn();
    manager.subscribe('user:u1', onUser);
    deliver(manager, {
      type: 'notification',
      channel: 'user:u1',
      timestamp: 1,
      data: { type: 'notification', notificationId: 'n1', userId: 'u1', notificationType: 'comment', notificationKey: 'newComment' },
    });
    expect(onUser).toHaveBeenCalledTimes(1);
  });
});

describe('WebSocketManager subscriptions', () => {
  function attachSocket(manager: WebSocketManager) {
    const sent: Array<Record<string, unknown>> = [];
    const ws = { readyState: WebSocket.OPEN, send: (raw: string) => sent.push(JSON.parse(raw)) };
    (manager as unknown as { ws: unknown }).ws = ws;
    return sent;
  }
  function deliver(manager: WebSocketManager, message: unknown) {
    (manager as unknown as { handleMessage: (m: unknown) => void }).handleMessage(message);
  }
  const subscribes = (sent: Array<Record<string, unknown>>) => sent.filter(m => m.type === 'subscribe');

  it('holds subscriptions made before authentication and sends them once authenticated', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const sent = attachSocket(manager);
    manager.subscribe('video:v1', jest.fn());
    expect(subscribes(sent)).toHaveLength(0);

    deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
    // The server schema reads `channel` from the top level of the frame
    expect(subscribes(sent)).toEqual([expect.objectContaining({ type: 'subscribe', channel: 'video:v1' })]);
  });

  it('signed-out sockets join video feeds after the server acknowledges them (#301)', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const sent = attachSocket(manager);
    manager.subscribe('video:v1', jest.fn());
    manager.subscribe('notifications', jest.fn());
    expect(subscribes(sent)).toHaveLength(0);

    deliver(manager, { type: 'connection_acknowledged' });
    expect(subscribes(sent).map(m => m.channel)).toEqual(['video:v1']);

    manager.subscribe('video:v2', jest.fn());
    manager.subscribe('channel:c1', jest.fn());
    expect(subscribes(sent).map(m => m.channel)).toEqual(['video:v1', 'video:v2']);
  });

  it('a socket with a token waits for authentication even after the acknowledgement', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken: async () => 'token' });
    const sent = attachSocket(manager);
    manager.subscribe('video:v1', jest.fn());
    deliver(manager, { type: 'connection_acknowledged' });
    expect(subscribes(sent)).toHaveLength(0);
  });

  it('sends new subscriptions immediately once authenticated and resubscribes after re-auth', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const sent = attachSocket(manager);
    deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
    manager.subscribe('channel:c1', jest.fn());
    expect(subscribes(sent).map(m => m.channel)).toEqual(['channel:c1']);

    deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
    expect(subscribes(sent).map(m => m.channel)).toEqual(['channel:c1', 'channel:c1']);
  });

  it('reference-counts multiple subscribers to the same channel on the wire (#379)', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const sent = attachSocket(manager);
    deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });

    const first = jest.fn();
    const second = jest.fn();
    const unsubFirst = manager.subscribe('video:v1', first);
    const unsubSecond = manager.subscribe('video:v1', second);

    // Only one subscribe frame goes over the wire for the shared channel
    expect(subscribes(sent).map(m => m.channel)).toEqual(['video:v1']);

    deliver(manager, {
      type: 'view_count_updated',
      channel: 'video:v1',
      timestamp: 1,
      data: { type: 'view_count_updated', videoId: 'v1', viewCount: 10 },
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    // Unsubscribing the first keeps the second active and does not send unsubscribe
    unsubFirst();
    expect(sent.filter(m => m.type === 'unsubscribe')).toHaveLength(0);

    deliver(manager, {
      type: 'view_count_updated',
      channel: 'video:v1',
      timestamp: 2,
      data: { type: 'view_count_updated', videoId: 'v1', viewCount: 11 },
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    // Unsubscribing the last sends unsubscribe on the wire
    unsubSecond();
    expect(sent.filter(m => m.type === 'unsubscribe').map(m => m.channel)).toEqual(['video:v1']);
  });

  it('notifies a second subscriber to an already-joined live chat without re-subscribing', () => {
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    const sent = attachSocket(manager);
    deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });

    const first = jest.fn();
    const second = jest.fn();
    manager.subscribe('live:s1', first);
    deliver(manager, { type: 'subscribed', channel: 'live:s1' });
    manager.subscribe('live:s1', second);

    expect(subscribes(sent).map(m => m.channel)).toEqual(['live:s1']);
    expect(first.mock.calls).toEqual([[{ type: 'realtime_joined' }]]);
    expect(second.mock.calls).toEqual([[{ type: 'realtime_joined' }]]);
  });

  describe('live chats (wiki E17 §5.3)', () => {
    const make = (config = {}) => new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, ...config });

    it('signed-out sockets join and leave a public live chat, and its subscribers learn when it is confirmed', () => {
      const manager = make();
      const sent = attachSocket(manager);
      const onFrame = jest.fn();
      const onVideo = jest.fn();
      const off = manager.subscribe('live:s1', onFrame);
      manager.subscribe('video:v1', onVideo);
      deliver(manager, { type: 'connection_acknowledged' });
      expect(subscribes(sent).map((m) => m.channel)).toEqual(['live:s1', 'video:v1']);
      expect(onFrame).not.toHaveBeenCalled();
      deliver(manager, { type: 'subscribed', channel: 'live:s1' });
      deliver(manager, { type: 'subscribed', channel: 'video:v1' });
      expect(onFrame.mock.calls).toEqual([[{ type: 'realtime_joined' }]]);
      expect(onVideo).not.toHaveBeenCalled();
      off();
      expect(sent.filter((m) => m.type === 'unsubscribe').map((m) => m.channel)).toEqual(['live:s1']);
    });

    it('a closed chat and a change of what this person may see are asked for again', () => {
      const manager = make();
      const sent = attachSocket(manager);
      deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
      const onFrame = jest.fn();
      const other = jest.fn();
      manager.subscribe('live:s1', onFrame);
      manager.subscribe('live:s2', other);
      deliver(manager, { type: 'subscribed', channel: 'live:s1' });
      deliver(manager, { type: 'live_chat_closed', channel: 'live:s1', data: { type: 'live_chat_closed', streamId: 's1' } });
      expect(onFrame.mock.calls.map(([f]) => f.type)).toEqual(['realtime_joined', 'live_chat_closed', 'realtime_left']);
      expect(subscribes(sent).map((m) => m.channel)).toEqual(['live:s1', 'live:s2', 'live:s1']);
      expect(other).not.toHaveBeenCalled();
      deliver(manager, { type: 'subscribed', channel: 'live:s1' });
      deliver(manager, { type: 'access_changed', channel: 'user:u1', data: { type: 'access_changed' } });
      expect(onFrame.mock.calls.map(([f]) => f.type).slice(3)).toEqual(['realtime_joined', 'realtime_left']);
      expect(subscribes(sent).map((m) => m.channel).slice(3)).toEqual(['live:s1', 'live:s2']);
    });

    it('an expired token leaves every chat until the new one joins them again', async () => {
      const manager = make({ getAuthToken: async () => null });
      const sent = attachSocket(manager);
      deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
      const onFrame = jest.fn();
      manager.subscribe('live:s1', onFrame);
      deliver(manager, { type: 'subscribed', channel: 'live:s1' });
      deliver(manager, { type: 'error', error: 'Token expired', code: 'AUTH_EXPIRED' });
      await new Promise((r) => setTimeout(r, 0));
      // No new token: it stays left, so the page polls
      expect(onFrame.mock.calls.map(([f]) => f.type)).toEqual(['realtime_joined', 'realtime_left']);
      deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
      deliver(manager, { type: 'subscribed', channel: 'live:s1' });
      expect(onFrame.mock.calls.map(([f]) => f.type)).toEqual(['realtime_joined', 'realtime_left', 'realtime_joined']);
      expect(subscribes(sent)).toHaveLength(2);
    });

    it('a dropped socket leaves every chat; the next one confirms again', () => {
      const manager = make();
      const sockets: Array<{ onopen: () => void; onclose: (e: object) => void; readyState: number; send: () => void }> = [];
      const real = globalThis.WebSocket;
      globalThis.WebSocket = class { static OPEN = 1; readyState = 1; onopen = () => undefined; onclose = () => undefined; send = () => undefined; close = jest.fn(); constructor() { sockets.push(this as never); } } as never;
      try {
        void manager.connect();
        sockets[0].onopen();
        const onFrame = jest.fn();
        manager.subscribe('live:s1', onFrame);
        deliver(manager, { type: 'subscribed', channel: 'live:s1' });
        sockets[0].onclose({ wasClean: true, code: 1006, reason: '' });
        expect(onFrame.mock.calls.map(([f]) => f.type)).toEqual(['realtime_joined', 'realtime_left']);
      } finally {
        manager.disconnect();
        globalThis.WebSocket = real;
      }
    });
  });

  it.each([
    { type: 'error', code: 'AUTH_FAILED' },
    { type: 'error', code: 'AUTH_EXPIRED' },
    { type: 'auth_error', code: undefined },
    { type: 'error', code: 'AUTH_ERROR' },
  ])('backs off after $type $code and gets fresh tickets up to the retry limit', async (rejection) => {
    jest.clearAllMocks();
    const real = globalThis.WebSocket;
    const sockets: TestSocket[] = [];
    class TestSocket {
      static OPEN = 1;
      readyState = 1;
      onopen = () => {};
      onclose = (_event: { wasClean: boolean; code: number; reason: string }) => {};
      send = jest.fn();
      close(code: number, reason: string) {
        this.readyState = 3;
        this.onclose({ wasClean: true, code, reason });
      }
      constructor() { sockets.push(this); }
    }
    const unexpected = rejection.code === 'AUTH_ERROR';
    const onLive = jest.fn();
    let issued = 0;
    const manager = new WebSocketManager({
      url: 'wss://example/ws',
      reconnectInterval: 1000,
      maxReconnectAttempts: 2,
      heartbeatInterval: 30000,
      getAuthToken: async () => `wst_${++issued}`,
    });
    jest.useFakeTimers();
    globalThis.WebSocket = TestSocket as unknown as typeof WebSocket;
    try {
      void manager.connect();
      for (const attempt of [0, 1, 2]) {
        sockets[attempt].onopen();
        await Promise.resolve();
        expect(sockets[attempt].send).toHaveBeenCalledWith(JSON.stringify({ type: 'authenticate', token: `wst_${attempt + 1}` }));
        if (unexpected && attempt === 0) {
          deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
          manager.subscribe('live:s1', onLive);
          deliver(manager, { type: 'subscribed', channel: 'live:s1' });
        }
        deliver(manager, rejection);

        const delay = 1000 * 2 ** attempt;
        jest.advanceTimersByTime(delay - 1);
        expect(sockets).toHaveLength(attempt + 1);
        jest.advanceTimersByTime(1);
      }
      expect(sockets).toHaveLength(3);
      expect(manager.getState().reconnectAttempts).toBe(2);
      if (unexpected) {
        expect(logger.error).toHaveBeenCalledTimes(3);
        expect(logger.error).toHaveBeenCalledWith(expect.any(String), { code: 'AUTH_ERROR' });
        expect(logger.warn).not.toHaveBeenCalled();
        expect(onLive.mock.calls.map(([frame]) => frame.type)).toEqual(['realtime_joined', 'realtime_left']);
        expect(sockets[1].send).not.toHaveBeenCalledWith(expect.stringContaining('"subscribe"'));
      } else {
        expect(logger.warn).toHaveBeenCalledTimes(3);
        expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { code: rejection.code ?? rejection.type });
        expect(logger.error).not.toHaveBeenCalled();
      }
    } finally {
      manager.disconnect();
      globalThis.WebSocket = real;
      jest.useRealTimers();
    }
  });

  describe('token expiry on an open socket (#437)', () => {
    function attachSocket(manager: WebSocketManager) {
      const sent: Array<Record<string, unknown>> = [];
      const ws = { readyState: WebSocket.OPEN, send: (raw: string) => sent.push(JSON.parse(raw)) };
      (manager as unknown as { ws: unknown }).ws = ws;
      return sent;
    }
    function deliver(manager: WebSocketManager, message: unknown) {
      (manager as unknown as { handleMessage: (m: unknown) => void }).handleMessage(message);
    }

    it('discards a rejected static token and waits for a replacement', () => {
      jest.clearAllMocks();
      const manager = new WebSocketManager({
        url: 'wss://example/ws',
        authToken: 'stale',
        reconnectInterval: 1000,
        maxReconnectAttempts: 1,
        heartbeatInterval: 30000,
      });
      const sent = attachSocket(manager);
      deliver(manager, { type: 'error', code: 'AUTH_FAILED' });
      deliver(manager, { type: 'error', code: 'AUTH_EXPIRED' });
      expect(sent).toEqual([]);
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.error).not.toHaveBeenCalled();

      manager.setAuthToken('fresh');
      expect(sent).toEqual([{ type: 'authenticate', token: 'fresh' }]);
    });

    it('keeps the static token for the next handshake after AUTH_REQUIRED', async () => {
      const manager = new WebSocketManager({
        url: 'wss://example/ws',
        authToken: 'valid',
        reconnectInterval: 1000,
        maxReconnectAttempts: 1,
        heartbeatInterval: 30000,
      });
      const sent = attachSocket(manager);
      deliver(manager, { type: 'error', code: 'AUTH_REQUIRED' });
      await (manager as unknown as { authenticate(): Promise<void> }).authenticate();
      expect(sent).toEqual([{ type: 'authenticate', token: 'valid' }]);
    });

    it('asks again for a credential it could not get for now, then signs in quietly', async () => {
      jest.clearAllMocks();
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0);
      try {
        const unavailable = Object.assign(new Error('Realtime ticket unavailable for now'), { retryAfterMs: 5000 });
        const getAuthToken = jest.fn()
          .mockRejectedValueOnce(unavailable)
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValueOnce('wst_ok');
        const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken });
        const sent = attachSocket(manager);
        await (manager as unknown as { authenticate(): Promise<void> }).authenticate();
        expect(getAuthToken).toHaveBeenCalledTimes(1);

        // The server's Retry-After first, then the doubling backoff (2 s base, second try 4 s)
        await jest.advanceTimersByTimeAsync(4_999);
        expect(getAuthToken).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(getAuthToken).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(4_000);
        expect(getAuthToken).toHaveBeenCalledTimes(3);
        expect(sent).toEqual([{ type: 'authenticate', token: 'wst_ok' }]);
        expect(logger.warn).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
        jest.mocked(Math.random).mockRestore();
      }
    });

    it('a Retry-After only lengthens the backoff, never past 30 s; signing in cancels a pending try', async () => {
      jest.clearAllMocks();
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0);
      try {
        const later = (retryAfterMs: number) => Object.assign(new Error('unavailable'), { retryAfterMs });
        const getAuthToken = jest.fn()
          .mockRejectedValueOnce(later(1_000)) // shorter than the 2 s backoff: 2 s
          .mockRejectedValueOnce(later(5_000)) // the server's 5 s beats the 4 s backoff
          .mockRejectedValueOnce(later(600_000)) // capped at 30 s
          .mockResolvedValueOnce('wst_ok');
        const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken });
        const sent = attachSocket(manager);
        await (manager as unknown as { authenticate(): Promise<void> }).authenticate();
        for (const [wait, calls] of [[2_000, 2], [5_000, 3], [30_000, 4]] as const) {
          await jest.advanceTimersByTimeAsync(wait - 1);
          expect(getAuthToken).toHaveBeenCalledTimes(calls - 1);
          await jest.advanceTimersByTimeAsync(1);
          expect(getAuthToken).toHaveBeenCalledTimes(calls);
        }
        expect(sent).toEqual([{ type: 'authenticate', token: 'wst_ok' }]);

        // A try still pending when the socket signs in is dropped
        const pending = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken: jest.fn().mockRejectedValue(new Error('offline')) });
        attachSocket(pending);
        await (pending as unknown as { authenticate(): Promise<void> }).authenticate();
        deliver(pending, { type: 'authenticated', data: { userId: 'u1' } });
        expect((pending as unknown as { credentialRetryTimer: unknown }).credentialRetryTimer).toBeNull();
      } finally {
        jest.useRealTimers();
        jest.mocked(Math.random).mockRestore();
      }
    });

    it('stops asking after a few tries with one warning, and never retries a socket that is gone', async () => {
      jest.clearAllMocks();
      jest.useFakeTimers();
      try {
        const getAuthToken = jest.fn().mockRejectedValue(new Error('offline'));
        const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken });
        attachSocket(manager);
        await (manager as unknown as { authenticate(): Promise<void> }).authenticate();
        await jest.advanceTimersByTimeAsync(60_000);
        expect(getAuthToken).toHaveBeenCalledTimes(1 + MAX_CREDENTIAL_RETRIES);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.error).not.toHaveBeenCalled();

        const second = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken });
        attachSocket(second);
        Object.assign((second as unknown as { ws: object }).ws, { close: jest.fn() });
        getAuthToken.mockClear();
        await (second as unknown as { authenticate(): Promise<void> }).authenticate();
        second.disconnect();
        await jest.advanceTimersByTimeAsync(60_000);
        expect(getAuthToken).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('re-authenticates with a fresh token on AUTH_EXPIRED and resubscribes', async () => {
      let n = 0;
      const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 1000, maxReconnectAttempts: 1, heartbeatInterval: 30000, getAuthToken: async () => `token-${++n}` });
      const sent = attachSocket(manager);
      deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
      manager.subscribe('notifications', jest.fn());
      deliver(manager, { type: 'error', error: 'Token expired; authenticate again', code: 'AUTH_EXPIRED' });
      await new Promise((r) => setTimeout(r, 0));
      expect(sent.filter((m) => m.type === 'authenticate').map((m) => m.token)).toEqual(['token-1']);
      deliver(manager, { type: 'authenticated', data: { userId: 'u1' } });
      expect(sent.filter((m) => m.type === 'subscribe' && m.channel === 'notifications')).toHaveLength(2);
    });
  });
});

describe('realtime recovery', () => {
  const original = globalThis.WebSocket;
  const sockets: WebSocket[] = [];
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    sockets.length = 0;
    globalThis.WebSocket = class {
      static CONNECTING = 0;
      readyState = 0;
      close = jest.fn();
      constructor() { sockets.push(this as unknown as WebSocket); }
    } as unknown as typeof WebSocket;
  });
  afterEach(() => {
    globalThis.WebSocket = original;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('parks a scheduled retry while hidden and resumes only after connectivity returns', () => {
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 100, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    void manager.connect();
    sockets[0].onclose!(new CloseEvent('close', { wasClean: false }));
    hidden.mockReturnValue(true);
    jest.advanceTimersByTime(100);
    expect(sockets).toHaveLength(1);
    hidden.mockReturnValue(false);
    online.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sockets).toHaveLength(1);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    expect(sockets).toHaveLength(2);
    manager.disconnect();
  });

  it.each(['hidden', 'offline', 'foreground'])('handles the last failure while %s', async mode => {
    const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const manager = new WebSocketManager({ url: 'wss://example/ws', reconnectInterval: 100, maxReconnectAttempts: 1, heartbeatInterval: 30000 });
    void manager.connect().catch(() => {});
    sockets[0].onclose!(new CloseEvent('close', { wasClean: false }));
    jest.advanceTimersByTime(100);
    hidden.mockReturnValue(mode === 'hidden');
    online.mockReturnValue(mode !== 'offline');
    sockets[1].onerror!(new Event('error'));
    sockets[1].onclose!(new CloseEvent('close', { wasClean: false }));
    await Promise.resolve();
    expect(logger.error).toHaveBeenCalledTimes(mode === 'foreground' ? 1 : 0);
    hidden.mockReturnValue(false);
    online.mockReturnValue(true);
    const resume = () => mode === 'offline' ? window.dispatchEvent(new Event('online')) : document.dispatchEvent(new Event('visibilitychange'));
    resume();
    resume();
    expect(sockets).toHaveLength(3);
    expect(manager.getState().reconnectAttempts).toBe(0);
    manager.disconnect();
    resume();
    expect(sockets).toHaveLength(3);
  });
});
