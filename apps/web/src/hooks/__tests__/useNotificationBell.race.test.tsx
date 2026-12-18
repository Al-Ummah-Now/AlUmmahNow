import { renderHook, act, waitFor } from '@testing-library/react';
import type { NotificationItem, NotificationMenuOpenMode } from '@al-ummah/shared-types';
import type { NotificationPage } from '@/services/api/notifications';
import { publishUnreadCount } from '@/lib/notifications/render';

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

const wsListeners = new Map<string, (data: unknown) => void>();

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
jest.mock('@/lib/websocket/WebSocketProvider', () => ({
  useWebSocketSubscription: (channel: string, handler: (data: unknown) => void) => {
    if (channel) wsListeners.set(channel, handler);
  },
}));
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

const makePage = (
  items: NotificationItem[],
  unreadCount: number,
  unseenCount = 0,
  menuOpen: NotificationMenuOpenMode = 'seen',
): NotificationPage => ({
  items,
  nextCursor: null,
  unreadCount,
  unseenCount,
  menuOpen,
});

const pushRealtimeNotif = (userId: string, id: string) => {
  const handler = wsListeners.get(`user:${userId}`);
  expect(handler).toBeDefined();
  handler!({
    type: 'notification',
    notificationId: id,
    userId,
    category: 'comments',
    notificationType: 'comment',
    notificationKey: 'newComment',
    params: {},
  });
};

describe('useNotificationBell async mutation races', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    wsListeners.clear();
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

    await act(async () => {
      readAllReq.resolve({ updated: 3, unreadCount: 0, unseenCount: 0 });
      await readAllDone;
    });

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

  it('replays a pending markAllRead over a menu reopen that started before markAllRead settled', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 2, unseenCount: 0, menuOpen: 'seen' });
    const readAllReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    const reopenListReq = deferred<NotificationPage | null>();
    mockMarkAllRead.mockReturnValueOnce(readAllReq.promise);
    mockList.mockReturnValueOnce(reopenListReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-reopen'));
    await waitFor(() => expect(result.current.unreadCount).toBe(2));

    let readAllDone!: Promise<void>;
    let reopenDone!: Promise<void>;
    act(() => {
      readAllDone = result.current.markAllRead();
      reopenDone = result.current.menuOpened();
    });

    await act(async () => {
      readAllReq.resolve({ updated: 2, unreadCount: 0, unseenCount: 0 });
      await readAllDone;
    });

    await act(async () => {
      reopenListReq.resolve(makePage([makeItem('r1'), makeItem('r2')], 2, 0));
      await reopenDone;
    });

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['r1', true],
      ['r2', true],
    ]);
    expect(mockMarkSeen).not.toHaveBeenCalled();
    unmount();
  });

  it('does not call markSeen or broadcast counts after an unmounted bell resolves', async () => {
    mockCounts
      .mockResolvedValueOnce({ unreadCount: 2, unseenCount: 2, menuOpen: 'read' })
      .mockResolvedValueOnce({ unreadCount: 2, unseenCount: 2, menuOpen: 'seen' });
    const listA = deferred<NotificationPage | null>();
    mockList.mockReturnValueOnce(listA.promise);

    const hookA = renderHook(() => useNotificationBell('race-unmount-a'));
    await waitFor(() => expect(hookA.result.current.unreadCount).toBe(2));

    let openA!: Promise<void>;
    act(() => {
      openA = hookA.result.current.menuOpened();
    });
    hookA.unmount();

    const hookB = renderHook(() => useNotificationBell('race-unmount-b'));
    await waitFor(() => expect(hookB.result.current.unreadCount).toBe(2));

    await act(async () => {
      listA.resolve(makePage([makeItem('ua1'), makeItem('ua2')], 2, 2, 'read'));
      await openA;
    });

    expect(mockMarkSeen).not.toHaveBeenCalled();
    expect(hookB.result.current.unreadCount).toBe(2);
    expect(hookB.result.current.unseenCount).toBe(2);
    hookB.unmount();
  });

  it('does not let a stale list from account A discard account B realtime events or stick isLoading', async () => {
    mockCounts
      .mockResolvedValueOnce({ unreadCount: 1, unseenCount: 1, menuOpen: 'seen' })
      .mockResolvedValueOnce({ unreadCount: 1, unseenCount: 0, menuOpen: 'seen' });
    const listA = deferred<NotificationPage | null>();
    const listB = deferred<NotificationPage | null>();
    mockList.mockReturnValueOnce(listA.promise).mockReturnValueOnce(listB.promise);

    const hook = renderHook(({ id }: { id: string }) => useNotificationBell(id), {
      initialProps: { id: 'race-switch-a' },
    });
    await waitFor(() => expect(hook.result.current.unreadCount).toBe(1));

    act(() => {
      void hook.result.current.loadLatest();
    });
    expect(hook.result.current.isLoading).toBe(true);

    hook.rerender({ id: 'race-switch-b' });
    await waitFor(() => expect(hook.result.current.unreadCount).toBe(1));
    expect(hook.result.current.isLoading).toBe(false);

    let loadBDone!: Promise<NotificationPage | null>;
    act(() => {
      loadBDone = hook.result.current.loadLatest();
      pushRealtimeNotif('race-switch-b', 'rt-b-new');
    });

    // Account A's old list resolves first: must NOT disturb account B's pendingOps
    await act(async () => {
      listA.resolve(makePage([makeItem('a-old')], 1, 1));
    });

    await act(async () => {
      listB.resolve(makePage([makeItem('b-old')], 1, 0));
      await loadBDone;
    });

    expect(hook.result.current.isLoading).toBe(false);
    expect(hook.result.current.latest.map((i) => i.id)).toEqual(['rt-b-new', 'b-old']);
    expect(hook.result.current.unreadCount).toBe(2);
    hook.unmount();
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

  it('keeps unreadCount accurate when a realtime notification arrives during markRead and resyncs on failed markAllRead', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 2, unseenCount: 0, menuOpen: 'seen' });
    const initialList = makePage([makeItem('m1'), makeItem('m2')], 2, 0);
    const readReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    const failAllReq = deferred<null>();
    const resyncList = deferred<NotificationPage | null>();
    mockList.mockResolvedValueOnce(initialList).mockReturnValueOnce(resyncList.promise);
    mockMarkRead.mockReturnValueOnce(readReq.promise);
    mockMarkAllRead.mockReturnValueOnce(failAllReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-rt-mut'));
    await waitFor(() => expect(result.current.unreadCount).toBe(2));
    await act(async () => {
      await result.current.loadLatest();
    });

    // Start markRead('m1') while 2 rows are unread, then a 3rd realtime notification arrives
    let readDone!: Promise<void>;
    act(() => {
      readDone = result.current.markRead('m1');
      pushRealtimeNotif('race-rt-mut', 'm3');
    });

    await act(async () => {
      readReq.resolve({ updated: 1, unreadCount: 1, unseenCount: 0 });
      await readDone;
    });

    // m1 is read, m2 and m3 are unread => 2 unread
    expect(result.current.unreadCount).toBe(2);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['m3', false],
      ['m1', true],
      ['m2', false],
    ]);

    // Now start markAllRead, receive a 4th realtime notification, then fail markAllRead
    let failAllDone!: Promise<void>;
    act(() => {
      failAllDone = result.current.markAllRead();
      pushRealtimeNotif('race-rt-mut', 'm4');
    });

    await act(async () => {
      failAllReq.resolve(null);
      await failAllDone;
      resyncList.resolve(makePage([makeItem('m4'), makeItem('m3'), makeItem('m1', true), makeItem('m2')], 3, 2));
    });

    await waitFor(() => {
      expect(result.current.unreadCount).toBe(3);
      expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
        ['m4', false],
        ['m3', false],
        ['m1', true],
        ['m2', false],
      ]);
    });
    unmount();
  });

  it('preserves initial counts baseline and menuOpen when a realtime notification arrives before counts resolves', async () => {
    const countsReq = deferred<{ unreadCount: number; unseenCount: number; menuOpen: NotificationMenuOpenMode } | null>();
    mockCounts.mockReturnValueOnce(countsReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-counts-rt'));

    act(() => {
      pushRealtimeNotif('race-counts-rt', 'rt-early');
    });
    expect(result.current.unreadCount).toBe(1);

    await act(async () => {
      countsReq.resolve({ unreadCount: 5, unseenCount: 5, menuOpen: 'read' });
    });

    expect(result.current.menuOpen).toBe('read');
    expect(result.current.unreadCount).toBe(5);
    expect(result.current.unseenCount).toBe(5);
    expect(result.current.latest.map((i) => i.id)).toEqual(['rt-early']);
    unmount();
  });

  it('does not mark a newer realtime notification read when reopening the menu while markAllRead is pending', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 1, unseenCount: 0, menuOpen: 'seen' });
    const readAllReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    const reopenListReq = deferred<NotificationPage | null>();
    mockMarkAllRead.mockReturnValueOnce(readAllReq.promise);
    mockList.mockReturnValueOnce(reopenListReq.promise);
    mockMarkSeen.mockResolvedValueOnce({ unreadCount: 1, unseenCount: 0, menuOpen: 'seen', readIds: [] });

    const { result, unmount } = renderHook(() => useNotificationBell('race-allread-newer'));
    await waitFor(() => expect(result.current.unreadCount).toBe(1));

    let readAllDone!: Promise<void>;
    let reopenDone!: Promise<void>;
    act(() => {
      readAllDone = result.current.markAllRead();
      pushRealtimeNotif('race-allread-newer', 'newer-1');
      reopenDone = result.current.menuOpened();
    });

    await act(async () => {
      readAllReq.resolve({ updated: 1, unreadCount: 0, unseenCount: 0 });
      await readAllDone;
    });

    await act(async () => {
      reopenListReq.resolve(makePage([makeItem('newer-1', false), makeItem('old-1', true)], 1, 1, 'seen'));
      await reopenDone;
    });

    expect(result.current.unreadCount).toBe(1);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['newer-1', false],
      ['old-1', true],
    ]);
    unmount();
  });

  it('counts a newer realtime notification once when a delayed pre-arrival list resolves during markAllRead', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 1, unseenCount: 0, menuOpen: 'seen' });
    const readAllReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    const listReq = deferred<NotificationPage | null>();
    mockMarkAllRead.mockReturnValueOnce(readAllReq.promise);
    mockList.mockReturnValueOnce(listReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-allread-delayed-list'));
    await waitFor(() => expect(result.current.unreadCount).toBe(1));

    let readAllDone!: Promise<void>;
    let listDone!: Promise<NotificationPage | null>;
    act(() => {
      readAllDone = result.current.markAllRead();
      listDone = result.current.loadLatest();
      pushRealtimeNotif('race-allread-delayed-list', 'newer-after-list');
    });

    // Delayed list snapshot contains only the old item (pre-arrival)
    await act(async () => {
      listReq.resolve(makePage([makeItem('old-only', false)], 1, 0, 'seen'));
      await listDone;
    });

    await act(async () => {
      readAllReq.resolve({ updated: 1, unreadCount: 0, unseenCount: 0 });
      await readAllDone;
    });

    expect(result.current.unreadCount).toBe(1);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['newer-after-list', false],
      ['old-only', true],
    ]);
    unmount();
  });

  it('does not let a follow-up counts() overwrite a still-pending markRead(A) when initial counts(0) resolves', async () => {
    const initialCountsReq = deferred<{ unreadCount: number; unseenCount: number; menuOpen: NotificationMenuOpenMode } | null>();
    const readReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    mockCounts
      .mockReturnValueOnce(initialCountsReq.promise)
      .mockResolvedValueOnce({ unreadCount: 2, unseenCount: 2, menuOpen: 'seen' });
    mockMarkRead.mockReturnValueOnce(readReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-counts-pending-read'));

    let readDone!: Promise<void>;
    act(() => {
      pushRealtimeNotif('race-counts-pending-read', 'p-a');
      readDone = result.current.markRead('p-a');
      pushRealtimeNotif('race-counts-pending-read', 'p-b');
    });

    // Initial counts(0) resolves while markRead('p-a') is STILL in flight
    await act(async () => {
      initialCountsReq.resolve({ unreadCount: 0, unseenCount: 0, menuOpen: 'seen' });
    });

    await act(async () => {
      readReq.resolve({ updated: 1, unreadCount: 1, unseenCount: 1 });
      await readDone;
    });

    expect(mockCounts).toHaveBeenCalledTimes(1);
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['p-b', false],
      ['p-a', true],
    ]);
    unmount();
  });

  it('keeps unreadCount accurate when initial counts(0) resolves after realtime A, markRead(A), and realtime B', async () => {
    const countsReq = deferred<{ unreadCount: number; unseenCount: number; menuOpen: NotificationMenuOpenMode } | null>();
    const readReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    mockCounts.mockReturnValueOnce(countsReq.promise);
    mockMarkRead.mockReturnValueOnce(readReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-counts-read-ab'));

    let readDone!: Promise<void>;
    act(() => {
      pushRealtimeNotif('race-counts-read-ab', 'not-a');
      readDone = result.current.markRead('not-a');
      pushRealtimeNotif('race-counts-read-ab', 'not-b');
    });

    await act(async () => {
      readReq.resolve({ updated: 1, unreadCount: 1, unseenCount: 1 });
      await readDone;
    });

    expect(result.current.unreadCount).toBe(1);

    await act(async () => {
      countsReq.resolve({ unreadCount: 0, unseenCount: 0, menuOpen: 'seen' });
    });

    expect(result.current.unreadCount).toBe(1);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['not-b', false],
      ['not-a', true],
    ]);
    unmount();
  });

  it('does not double-count when initial counts already includes a realtime notification', async () => {
    const countsReq = deferred<{ unreadCount: number; unseenCount: number; menuOpen: NotificationMenuOpenMode } | null>();
    mockCounts.mockReturnValueOnce(countsReq.promise).mockResolvedValueOnce({ unreadCount: 1, unseenCount: 1, menuOpen: 'seen' });

    const { result, unmount } = renderHook(() => useNotificationBell('race-counts-no-double'));

    act(() => {
      pushRealtimeNotif('race-counts-no-double', 'only-one');
    });
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.unseenCount).toBe(1);

    await act(async () => {
      countsReq.resolve({ unreadCount: 1, unseenCount: 1, menuOpen: 'seen' });
    });

    expect(result.current.unreadCount).toBe(1);
    expect(result.current.unseenCount).toBe(1);
    unmount();
  });

  it('keeps unreadCount accurate when a realtime notification arrives during markUnread', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 1, unseenCount: 0, menuOpen: 'seen' });
    const unreadReq = deferred<{ updated: number; unreadCount: number; unseenCount: number } | null>();
    mockList.mockResolvedValueOnce(makePage([makeItem('u-read', true), makeItem('u-unread', false)], 1, 0));
    mockMarkUnread.mockReturnValueOnce(unreadReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-rt-markunread'));
    await waitFor(() => expect(result.current.unreadCount).toBe(1));
    await act(async () => {
      await result.current.loadLatest();
    });

    let unreadDone!: Promise<void>;
    act(() => {
      unreadDone = result.current.markUnread('u-read');
      pushRealtimeNotif('race-rt-markunread', 'u-new');
    });

    await act(async () => {
      unreadReq.resolve({ updated: 1, unreadCount: 2, unseenCount: 0 });
      await unreadDone;
    });

    expect(result.current.unreadCount).toBe(3);
    expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
      ['u-new', false],
      ['u-read', false],
      ['u-unread', false],
    ]);
    unmount();
  });

  it('resyncs the badge when markSeen fails in seen mode', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 2, unseenCount: 2, menuOpen: 'seen' });
    const firstList = makePage([makeItem('seen-1'), makeItem('seen-2')], 2, 2, 'seen');
    const resyncList = makePage([makeItem('seen-1'), makeItem('seen-2')], 2, 2, 'seen');
    mockList.mockResolvedValueOnce(firstList).mockResolvedValueOnce(resyncList);
    mockMarkSeen.mockResolvedValueOnce(null);

    const { result, unmount } = renderHook(() => useNotificationBell('race-seen-mode-fail'));
    await waitFor(() => expect(result.current.unseenCount).toBe(2));

    await act(async () => {
      await result.current.menuOpened();
    });

    await waitFor(() => {
      expect(result.current.unseenCount).toBe(2);
      expect(result.current.unreadCount).toBe(2);
    });
    unmount();
  });

  it('ignores stale initial counts unread values after markAllRead while still preserving menuOpen', async () => {
    const countsReq = deferred<{ unreadCount: number; unseenCount: number; menuOpen: NotificationMenuOpenMode } | null>();
    mockCounts.mockReturnValueOnce(countsReq.promise);
    mockMarkAllRead.mockResolvedValueOnce({ updated: 2, unreadCount: 0, unseenCount: 0 });

    const { result, unmount } = renderHook(() => useNotificationBell('race-u4'));

    await act(async () => {
      await result.current.markAllRead();
    });

    await act(async () => {
      countsReq.resolve({ unreadCount: 2, unseenCount: 2, menuOpen: 'read' });
    });

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.unseenCount).toBe(0);
    expect(result.current.menuOpen).toBe('read');
    unmount();
  });

  it('resyncs from server when markSeen fails in seen or read mode', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 2, unseenCount: 2, menuOpen: 'read' });
    const firstList = makePage([makeItem('s1'), makeItem('s2')], 2, 2, 'read');
    const resyncList = makePage([makeItem('s1'), makeItem('s2')], 2, 2, 'read');
    mockList.mockResolvedValueOnce(firstList).mockResolvedValueOnce(resyncList);
    mockMarkSeen.mockResolvedValueOnce(null);

    const { result, unmount } = renderHook(() => useNotificationBell('race-seen-fail'));
    await waitFor(() => expect(result.current.unseenCount).toBe(2));

    await act(async () => {
      await result.current.menuOpened();
    });

    await waitFor(() => {
      expect(result.current.unseenCount).toBe(2);
      expect(result.current.unreadCount).toBe(2);
      expect(result.current.latest.map((i) => [i.id, i.isRead])).toEqual([
        ['s1', false],
        ['s2', false],
      ]);
    });
    unmount();
  });

  it('clamps unseenCount consistently when replaying UNREAD_EVENT without explicit unseen over an in-flight list', async () => {
    mockCounts.mockResolvedValueOnce({ unreadCount: 5, unseenCount: 5, menuOpen: 'seen' });
    const listReq = deferred<NotificationPage | null>();
    mockList.mockReturnValueOnce(listReq.promise);

    const { result, unmount } = renderHook(() => useNotificationBell('race-unread-clamp'));
    await waitFor(() => expect(result.current.unseenCount).toBe(5));

    let loadDone!: Promise<NotificationPage | null>;
    act(() => {
      loadDone = result.current.loadLatest();
      publishUnreadCount(2);
    });

    expect(result.current.unreadCount).toBe(2);
    expect(result.current.unseenCount).toBe(2);

    await act(async () => {
      listReq.resolve(makePage([makeItem('u1'), makeItem('u2')], 5, 5));
      await loadDone;
    });

    expect(result.current.unreadCount).toBe(2);
    expect(result.current.unseenCount).toBe(2);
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
