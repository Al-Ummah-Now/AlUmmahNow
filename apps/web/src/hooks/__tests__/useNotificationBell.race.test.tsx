import { renderHook, act, waitFor } from '@testing-library/react';
import type { NotificationItem } from '@al-ummah/shared-types';
import type { NotificationPage } from '@/services/api/notifications';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const mockCounts = jest.fn();
const mockList = jest.fn();
const mockMarkSeen = jest.fn();
const mockMarkRead = jest.fn();
const mockMarkUnread = jest.fn();
const mockMarkAllRead = jest.fn();

jest.mock('@/services/api/notifications', () => ({
  NotificationsService: {
    counts: (...args: unknown[]) => mockCounts(...args),
    list: (...args: unknown[]) => mockList(...args),
    markSeen: (...args: unknown[]) => mockMarkSeen(...args),
    markRead: (...args: unknown[]) => mockMarkRead(...args),
    markUnread: (...args: unknown[]) => mockMarkUnread(...args),
    markAllRead: (...args: unknown[]) => mockMarkAllRead(...args),
  },
}));
jest.mock('@/lib/websocket/WebSocketProvider', () => ({ useWebSocketSubscription: () => undefined }));
jest.mock('@/lib/logger-client', () => ({ logger: { debug: () => undefined, error: () => undefined } }));

import { useNotificationBell } from '../useNotificationBell';

const makeItem = (id: string, isRead = false): NotificationItem => ({
  id,
  category: 'comments',
  notificationType: 'comment',
  notificationKey: 'newComment',
  params: {},
  actionUrl: null,
  entityId: null,
  isRead,
  createdAt: '2026-12-11T00:00:00.000Z',
});

const makePage = (items: NotificationItem[], unreadCount: number, unseenCount = 0): NotificationPage => ({
  items,
  nextCursor: null,
  unreadCount,
  unseenCount,
  menuOpen: 'seen',
});

describe('useNotificationBell async mutation races', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps items marked read when markAllRead starts while menuOpened loadLatest is in flight and list resolves first', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 3, unseenCount: 0, menuOpen: 'seen' });
    const listReq = deferred<NotificationPage | null>();
    const readAllReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    mockList.mockReturnValueOnce(listReq.promise);
    mockMarkAllRead.mockReturnValueOnce(readAllReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-u1'));
    await waitFor(() => expect(result.current.unreadCount).toBe(3));

    let openDone!: Promise<void>;
    let readAllDone!: Promise<void>;
    act(() => {
      openDone = result.current.menuOpened();
      readAllDone = result.current.markAllRead();
    });

    expect(result.current.unreadCount).toBe(0);

    // Pre-mutation list snapshot arrives BEFORE markAllRead resolves
    await act(async () => {
      listReq.resolve(makePage([makeItem('a1'), makeItem('a2'), makeItem('a3')], 3, 0));
      await openDone;
    });

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['a1', true],
      ['a2', true],
      ['a3', true],
    ]);
    expect(mockMarkSeen).not.toHaveBeenCalled();

    await act(async () => {
      readAllReq.resolve({ updated: 3, unreadCount: 0, unseenCount: 0 });
      await readAllDone;
    });

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.latest.every((i) => i.isRead)).toBe(true);
    unmount();
  });

  it('keeps items marked read when markAllRead finishes before an older loadLatest resolves', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 3, unseenCount: 3, menuOpen: 'seen' });
    const listReq = deferred<NotificationPage | null>();
    const readAllReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    mockList.mockReturnValueOnce(listReq.promise);
    mockMarkAllRead.mockReturnValueOnce(readAllReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-u2'));
    await waitFor(() => expect(result.current.unreadCount).toBe(3));

    let openDone!: Promise<void>;
    let readAllDone!: Promise<void>;
    act(() => {
      openDone = result.current.menuOpened();
      readAllDone = result.current.markAllRead();
    });

    // markAllRead completes FIRST
    await act(async () => {
      readAllReq.resolve({ updated: 3, unreadCount: 0, unseenCount: 0 });
      await readAllDone;
    });

    // Older loadLatest snapshot with unreadCount: 3, unseenCount: 3 arrives afterward
    await act(async () => {
      listReq.resolve(makePage([makeItem('b1'), makeItem('b2'), makeItem('b3')], 3, 3));
      await openDone;
    });

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.unseenCount).toBe(0);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['b1', true],
      ['b2', true],
      ['b3', true],
    ]);
    expect(mockMarkSeen).not.toHaveBeenCalled();
    unmount();
  });

  it('replays markAllRead then markUnread in causal order over a late loadLatest response', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 2, unseenCount: 0, menuOpen: 'seen' });
    const listReq = deferred<NotificationPage | null>();
    mockList.mockReturnValueOnce(listReq.promise);
    mockMarkAllRead.mockResolvedValueOnce({ updated: 2, unreadCount: 0, unseenCount: 0 });
    mockMarkUnread.mockResolvedValueOnce({ updated: 1, unreadCount: 1, unseenCount: 0 });

    const { result, unmount } = renderHook(() => useNotificationBell('race-u3'));
    await waitFor(() => expect(result.current.unreadCount).toBe(2));

    let loadDone!: Promise<NotificationPage | null>;
    act(() => {
      loadDone = result.current.loadLatest();
    });

    await act(async () => {
      await result.current.markAllRead();
      await result.current.markUnread('c2');
    });

    await act(async () => {
      listReq.resolve(makePage([makeItem('c1'), makeItem('c2')], 2, 0));
      await loadDone;
    });

    expect(result.current.unreadCount).toBe(1);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['c1', true],
      ['c2', false],
    ]);
    unmount();
  });

  it('ignores a slow initial counts response after markAllRead already cleared counts', async () => {
    const countsReq = deferred<{ unreadCount: number; unseenCount: number; menuOpen: 'seen' } | null>();
    mockCounts.mockReturnValueOnce(countsReq.promise);
    mockMarkAllRead.mockResolvedValueOnce({ updated: 2, unreadCount: 0, unseenCount: 0 });

    const { result, unmount } = renderHook(() => useNotificationBell('race-u4'));

    await act(async () => {
      await result.current.markAllRead();
    });

    await act(async () => {
      countsReq.resolve({ unreadCount: 2, unseenCount: 2, menuOpen: 'seen' });
    });

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.unseenCount).toBe(0);
    unmount();
  });

  it('resyncs from server when markAllRead fails', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 2, unseenCount: 0, menuOpen: 'seen' });
    const firstList = deferred<NotificationPage | null>();
    const resyncList = deferred<NotificationPage | null>();
    const readAllReq = deferred<null>();
    mockList.mockReturnValueOnce(firstList.promise).mockReturnValueOnce(resyncList.promise);
    mockMarkAllRead.mockReturnValueOnce(readAllReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-u5'));
    await waitFor(() => expect(result.current.unreadCount).toBe(2));

    act(() => {
      void result.current.loadLatest();
      void result.current.markAllRead();
    });

    expect(result.current.unreadCount).toBe(0);

    await act(async () => {
      readAllReq.resolve(null);
    });

    await act(async () => {
      firstList.resolve(makePage([makeItem('d1'), makeItem('d2')], 2, 0));
      resyncList.resolve(makePage([makeItem('d1'), makeItem('d2')], 2, 0));
    });

    await waitFor(() => {
      expect(result.current.unreadCount).toBe(2);
      expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
        ['d1', false],
        ['d2', false],
      ]);
    });
    unmount();
  });
});
