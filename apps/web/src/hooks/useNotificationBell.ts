'use client';

/**
 * Header bell state (Story 29.10; seen vs read 2026-11-13).
 *
 * - The badge is the unseen count: unread notifications newer than the last time the user
 *   opened the menu. Opening the menu (`menuOpened`) clears it on the server, for every tab
 *   and device.
 * - Read state stays per notification. What opening the menu does is a platform setting
 *   (`menuOpen`): `seen` clears the badge only; `read` also marks the shown notifications read.
 * - Realtime on `user:<id>`: `notification` adds one; `notifications_state` (another tab or
 *   device opened the menu or changed read state) applies the new counts and read flags.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { NotificationItem, NotificationMenuOpenMode, NotificationStateEvent } from '@al-ummah/shared-types';
import { useWebSocketSubscription } from '@/lib/websocket/WebSocketProvider';
import { NotificationsService, type NotificationPage } from '@/services/api/notifications';
import { isCenterKey, publishUnreadCount, UNREAD_EVENT } from '@/lib/notifications/render';
import {
  applyMenuOpened,
  applyNewNotification,
  applyStateEvent,
  EMPTY_BELL,
  idsToReadOnOpen,
  needsSeenCall,
  type BellState,
} from '@/lib/notifications/bell-state';
import type { NotificationEvent } from '@/interfaces/websocket';
import { logger } from '@/lib/logger-client';

export const BELL_DROPDOWN_SIZE = 8;

export interface UseNotificationBellResult {
  /** The badge: new since the menu was last opened */
  unseenCount: number;
  unreadCount: number;
  menuOpen: NotificationMenuOpenMode;
  latest: NotificationItem[];
  isLoading: boolean;
  error: boolean;
  /** Load the latest notifications, then record the open (clears the badge; `read` mode marks them read). */
  menuOpened: () => Promise<void>;
  loadLatest: () => Promise<NotificationPage | null>;
  markRead: (id: string) => Promise<void>;
  markUnread: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
}

/** Turn a realtime event into a list item so the open dropdown updates too. */
export function eventToItem(event: NotificationEvent): NotificationItem | null {
  if (!isCenterKey(event.notificationKey) || !event.notificationId) return null;
  return {
    id: event.notificationId,
    category: (event.category || 'new_videos') as NotificationItem['category'],
    notificationType: event.notificationType,
    notificationKey: event.notificationKey,
    params: event.params || {},
    actionUrl: event.actionUrl ?? null,
    entityId: null,
    isRead: false,
    createdAt: new Date().toISOString(),
  };
}

/** An API from before the seen state (deploy skew) has no unseenCount: the badge is then the unread count. */
export function unseenOf(counts: { unreadCount: number; unseenCount?: number }): number {
  return typeof counts.unseenCount === 'number' ? counts.unseenCount : counts.unreadCount;
}

// The last counts shown, per user: a bell that remounts (or sees no user for a render) while the
// page refreshes after an identity switch shows them at once instead of dropping its badge until
// the counts come back (AUDIT-2 2026-11-21: the badge blinked out for a frame on every switch).
// Keyed by user, so another account never sees them.
let lastShown: { userId: string; state: BellState } | null = null;

type PendingBellOp =
  | { seq: number; kind: 'state'; event: Partial<NotificationStateEvent> }
  | { seq: number; kind: 'new'; item: NotificationItem };

function replayOps(base: BellState, ops: PendingBellOp[], afterSeq: number): BellState {
  let next = base;
  for (const op of ops) {
    if (op.seq <= afterSeq) continue;
    next = op.kind === 'new' ? applyNewNotification(next, op.item, BELL_DROPDOWN_SIZE) : applyStateEvent(next, op.event);
  }
  return next;
}

export function useNotificationBell(userId: string | undefined): UseNotificationBellResult {
  const [state, setState] = useState<BellState>(() => (userId && lastShown?.userId === userId ? lastShown.state : EMPTY_BELL));
  const stateUser = useRef<string | undefined>(userId && lastShown?.userId === userId ? userId : undefined);
  const activeUserRef = useRef<string | undefined>(userId);
  activeUserRef.current = userId;
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(false);
  const known = useRef<Set<string>>(new Set());
  // Monotonic sequence for local mutations and realtime updates so an in-flight list/counts read
  // replays any newer read-state actions instead of overwriting them with a stale server snapshot.
  const mutationSeqRef = useRef(0);
  // Also bumped when loadLatest completes so a slow initial counts() cannot overwrite a fresher list.
  const countsSeqRef = useRef(0);
  const listReqIdRef = useRef(0);
  const inFlightListsRef = useRef(0);
  const pendingOpsRef = useRef<PendingBellOp[]>([]);
  // Read from async callbacks without re-subscribing
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
    if (stateUser.current) lastShown = { userId: stateUser.current, state };
  }, [state]);

  const recordOp = useCallback((op: { kind: 'state'; event: Partial<NotificationStateEvent> } | { kind: 'new'; item: NotificationItem }): number => {
    const seq = ++mutationSeqRef.current;
    countsSeqRef.current += 1;
    if (inFlightListsRef.current > 0) {
      pendingOpsRef.current.push(op.kind === 'new' ? { seq, kind: 'new', item: op.item } : { seq, kind: 'state', event: op.event });
    }
    return seq;
  }, []);

  const updateRecordedState = useCallback((seq: number, event: Partial<NotificationStateEvent>) => {
    const entry = pendingOpsRef.current.find((op) => op.seq === seq && op.kind === 'state');
    if (entry && entry.kind === 'state') {
      entry.event = { ...entry.event, ...event };
    }
  }, []);

  const dropRecordedOp = useCallback((seq: number) => {
    pendingOpsRef.current = pendingOpsRef.current.filter((op) => op.seq !== seq);
  }, []);

  useEffect(() => {
    known.current = new Set();
    mutationSeqRef.current += 1;
    countsSeqRef.current += 1;
    listReqIdRef.current += 1;
    inFlightListsRef.current = 0;
    pendingOpsRef.current = [];
    if (!userId) {
      setState(EMPTY_BELL);
      stateUser.current = undefined;
      return;
    }
    // Back to a user whose counts were shown a moment ago: those, until the fresh ones arrive
    if (stateUser.current !== userId) {
      setState(lastShown?.userId === userId ? lastShown.state : EMPTY_BELL);
      stateUser.current = userId;
    }
    const startCountsSeq = countsSeqRef.current;
    const controller = new AbortController();
    void NotificationsService.counts(controller.signal).then((counts) => {
      if (controller.signal.aborted || !counts || activeUserRef.current !== userId || countsSeqRef.current !== startCountsSeq) return;
      setState((s) => ({ ...s, unreadCount: counts.unreadCount, unseenCount: unseenOf(counts), menuOpen: counts.menuOpen ?? s.menuOpen }));
    });
    return () => {
      controller.abort();
    };
  }, [userId]);

  // Counts follow read/delete actions taken elsewhere in the tab (notifications page)
  useEffect(() => {
    const onUnread = (e: Event) => {
      const detail = (e as CustomEvent<{ count: number; unseen?: number }>).detail;
      if (typeof detail?.count !== 'number') return;
      const unseen = typeof detail.unseen === 'number' ? detail.unseen : undefined;
      recordOp({ kind: 'state', event: { unreadCount: detail.count, ...(unseen !== undefined ? { unseenCount: unseen } : {}) } });
      setState((s) => ({ ...s, unreadCount: detail.count, unseenCount: unseen !== undefined ? unseen : Math.min(s.unseenCount, detail.count) }));
    };
    window.addEventListener(UNREAD_EVENT, onUnread);
    return () => window.removeEventListener(UNREAD_EVENT, onUnread);
  }, [recordOp]);

  const onRealtime = useCallback((data: unknown) => {
    const event = data as { type?: string } | null;
    if (!event) return;
    if (event.type === 'notifications_state') {
      logger.debug('[useNotificationBell] State from another tab or device');
      const stateEvent = event as NotificationStateEvent;
      recordOp({ kind: 'state', event: stateEvent });
      setState((s) => applyStateEvent(s, stateEvent));
      return;
    }
    if (event.type !== 'notification') return;
    const item = eventToItem(event as NotificationEvent);
    if (!item || known.current.has(item.id)) return;
    known.current.add(item.id);
    logger.debug('[useNotificationBell] Realtime notification', { key: item.notificationKey });
    recordOp({ kind: 'new', item });
    setState((s) => applyNewNotification(s, item, BELL_DROPDOWN_SIZE));
  }, [recordOp]);

  useWebSocketSubscription(userId ? `user:${userId}` : '', onRealtime, [userId]);

  const fetchLatest = useCallback(async (): Promise<{ page: NotificationPage; state: BellState } | null> => {
    if (!userId) return null;
    const requestUser = userId;
    const reqId = ++listReqIdRef.current;
    const startMutationSeq = mutationSeqRef.current;
    inFlightListsRef.current += 1;
    setIsLoading(true);
    setError(false);
    const page = await NotificationsService.list({ limit: BELL_DROPDOWN_SIZE });
    inFlightListsRef.current = Math.max(0, inFlightListsRef.current - 1);
    const stale = activeUserRef.current !== requestUser || reqId !== listReqIdRef.current;
    if (stale) {
      if (inFlightListsRef.current === 0) pendingOpsRef.current = [];
      return null;
    }
    setIsLoading(false);
    if (!page) {
      if (inFlightListsRef.current === 0) pendingOpsRef.current = [];
      setError(true);
      return null;
    }
    page.items.forEach((i) => known.current.add(i.id));
    const opsSnapshot = pendingOpsRef.current.slice();
    if (inFlightListsRef.current === 0) pendingOpsRef.current = [];
    countsSeqRef.current += 1;
    const merged = replayOps(
      {
        latest: page.items,
        unreadCount: page.unreadCount,
        unseenCount: unseenOf(page),
        menuOpen: page.menuOpen ?? stateRef.current.menuOpen,
      },
      opsSnapshot,
      startMutationSeq,
    );
    setState((s) =>
      replayOps(
        { ...s, latest: page.items, unreadCount: page.unreadCount, unseenCount: unseenOf(page), menuOpen: page.menuOpen ?? s.menuOpen },
        opsSnapshot,
        startMutationSeq,
      ),
    );
    return { page, state: merged };
  }, [userId]);

  const loadLatest = useCallback(async (): Promise<NotificationPage | null> => {
    const loaded = await fetchLatest();
    return loaded?.page ?? null;
  }, [fetchLatest]);

  const menuOpened = useCallback(async () => {
    const requestUser = userId;
    const loaded = await fetchLatest();
    if (!loaded || activeUserRef.current !== requestUser) return;
    const current = loaded.state;
    const shown = current.latest;
    if (!needsSeenCall(current, shown)) return;
    const ids = idsToReadOnOpen(current.menuOpen, shown);
    const mySeq = recordOp({
      kind: 'state',
      event: { unseenCount: 0, unreadCount: Math.max(0, current.unreadCount - ids.length), ...(ids.length > 0 ? { readIds: ids } : {}) },
    });
    setState((s) => applyMenuOpened(s, shown));
    const result = await NotificationsService.markSeen(ids);
    if (activeUserRef.current !== requestUser) return;
    if (result) {
      if (mutationSeqRef.current === mySeq) {
        const applied: Partial<NotificationStateEvent> = {
          unreadCount: result.unreadCount,
          unseenCount: result.unseenCount,
          readIds: result.readIds,
        };
        updateRecordedState(mySeq, applied);
        setState((s) => applyStateEvent({ ...s, menuOpen: result.menuOpen }, applied));
        publishUnreadCount(result.unreadCount, result.unseenCount);
      }
    } else {
      dropRecordedOp(mySeq);
    }
  }, [userId, fetchLatest, recordOp, updateRecordedState, dropRecordedOp]);

  const markRead = useCallback(async (id: string) => {
    const requestUser = activeUserRef.current;
    const mySeq = recordOp({ kind: 'state', event: { readIds: [id] } });
    setState((s) => applyStateEvent(s, { readIds: [id] }));
    const result = await NotificationsService.markRead([id]);
    if (activeUserRef.current !== requestUser) return;
    if (result) {
      if (mutationSeqRef.current === mySeq) {
        const applied: Partial<NotificationStateEvent> = {
          readIds: [id],
          unreadCount: result.unreadCount,
          unseenCount: result.unseenCount,
        };
        updateRecordedState(mySeq, applied);
        setState((s) => applyStateEvent(s, applied));
        publishUnreadCount(result.unreadCount, result.unseenCount);
      }
    } else {
      dropRecordedOp(mySeq);
      if (mutationSeqRef.current === mySeq) void loadLatest();
    }
  }, [recordOp, updateRecordedState, dropRecordedOp, loadLatest]);

  const markUnread = useCallback(async (id: string) => {
    const requestUser = activeUserRef.current;
    const mySeq = recordOp({ kind: 'state', event: { unreadIds: [id] } });
    setState((s) => applyStateEvent(s, { unreadIds: [id] }));
    const result = await NotificationsService.markUnread([id]);
    if (activeUserRef.current !== requestUser) return;
    if (result) {
      if (mutationSeqRef.current === mySeq) {
        const applied: Partial<NotificationStateEvent> = {
          unreadIds: [id],
          unreadCount: result.unreadCount,
          unseenCount: result.unseenCount,
        };
        updateRecordedState(mySeq, applied);
        setState((s) => applyStateEvent(s, applied));
        publishUnreadCount(result.unreadCount, result.unseenCount);
      }
    } else {
      dropRecordedOp(mySeq);
      if (mutationSeqRef.current === mySeq) void loadLatest();
    }
  }, [recordOp, updateRecordedState, dropRecordedOp, loadLatest]);

  const markAllRead = useCallback(async () => {
    const requestUser = activeUserRef.current;
    const optimistic: Partial<NotificationStateEvent> = { allRead: true, unreadCount: 0, unseenCount: 0 };
    const mySeq = recordOp({ kind: 'state', event: optimistic });
    setState((s) => applyStateEvent(s, optimistic));
    const result = await NotificationsService.markAllRead();
    if (activeUserRef.current !== requestUser) return;
    if (result) {
      if (mutationSeqRef.current === mySeq) {
        updateRecordedState(mySeq, optimistic);
        setState((s) => applyStateEvent(s, optimistic));
        publishUnreadCount(0, 0);
      }
    } else {
      dropRecordedOp(mySeq);
      if (mutationSeqRef.current === mySeq) void loadLatest();
    }
  }, [recordOp, updateRecordedState, dropRecordedOp, loadLatest]);

  return {
    unseenCount: state.unseenCount,
    unreadCount: state.unreadCount,
    menuOpen: state.menuOpen,
    latest: state.latest,
    isLoading,
    error,
    menuOpened,
    loadLatest,
    markRead,
    markUnread,
    markAllRead,
  };
}
