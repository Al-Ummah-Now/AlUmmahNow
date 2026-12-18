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

type BellOpBody =
  | { kind: 'state'; event: Partial<NotificationStateEvent> }
  | { kind: 'all-read'; excludedIds: Set<string> }
  | { kind: 'read'; id: string; delta: number }
  | { kind: 'unread-one'; id: string; delta: number }
  | { kind: 'unread-event'; count: number; unseen?: number }
  | { kind: 'new'; item: NotificationItem };

type PendingBellOp = BellOpBody & {
  seq: number;
  /** null while the server write is still in flight; set to the sequence number when it settles. */
  settledAtSeq: number | null;
};

function applySingleOp(state: BellState, op: BellOpBody, mode: 'list' | 'counts'): BellState {
  switch (op.kind) {
    case 'state':
      return applyStateEvent(state, op.event);
    case 'all-read': {
      const latest = state.latest.map((n) =>
        op.excludedIds.has(n.id) || n.isRead ? n : { ...n, isRead: true },
      );
      // Count only excluded items already present and unread in latest; any newer realtime
      // notification not yet in this snapshot will be counted when its `new` op replays next.
      const remainingUnread = latest.filter((n) => op.excludedIds.has(n.id) && !n.isRead).length;
      return {
        ...state,
        latest,
        unreadCount: remainingUnread,
        unseenCount: Math.min(state.unseenCount, remainingUnread),
      };
    }
    case 'read': {
      if (mode === 'counts') {
        const unreadCount = Math.max(0, state.unreadCount + op.delta);
        return { ...state, unreadCount, unseenCount: Math.min(state.unseenCount, unreadCount) };
      }
      const target = state.latest.find((n) => n.id === op.id);
      const wasUnread = target ? !target.isRead : false;
      const next = applyStateEvent(state, { readIds: [op.id] });
      if (!wasUnread) return next;
      const unreadCount = Math.max(0, next.unreadCount - 1);
      return { ...next, unreadCount, unseenCount: Math.min(next.unseenCount, unreadCount) };
    }
    case 'unread-one': {
      if (mode === 'counts') {
        return { ...state, unreadCount: Math.max(0, state.unreadCount + op.delta) };
      }
      const target = state.latest.find((n) => n.id === op.id);
      const wasRead = target ? target.isRead : false;
      const next = applyStateEvent(state, { unreadIds: [op.id] });
      if (!wasRead) return next;
      return { ...next, unreadCount: next.unreadCount + 1 };
    }
    case 'unread-event':
      return {
        ...state,
        unreadCount: op.count,
        unseenCount: op.unseen !== undefined ? op.unseen : Math.min(state.unseenCount, op.count),
      };
    case 'new':
      return applyNewNotification(state, op.item, BELL_DROPDOWN_SIZE);
  }
}

function replayOps(base: BellState, ops: PendingBellOp[], afterSeq: number, mode: 'list' | 'counts'): BellState {
  let next = base;
  for (const op of ops) {
    if (op.settledAtSeq !== null && op.settledAtSeq <= afterSeq) continue;
    next = applySingleOp(next, op, mode);
  }
  return next;
}

export function useNotificationBell(userId: string | undefined): UseNotificationBellResult {
  const [state, setState] = useState<BellState>(() => (userId && lastShown?.userId === userId ? lastShown.state : EMPTY_BELL));
  const stateUser = useRef<string | undefined>(userId && lastShown?.userId === userId ? userId : undefined);
  const mountedRef = useRef(true);
  // Incremented on every user switch and unmount so stale async continuations from an older
  // account or unmounted bell can never touch state, counters, or trigger server writes.
  const generationRef = useRef(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(false);
  const known = useRef<Set<string>>(new Set());
  // Monotonic sequence for mutations, realtime events, and settled writes so in-flight reads
  // replay every action that was still in flight when the read started or started afterward.
  const seqRef = useRef(0);
  const listReqIdRef = useRef(0);
  const listCompletedSeqRef = useRef(0);
  // Active read start sequences (both list and counts) for the current generation.
  const activeReadsRef = useRef<Map<number, number>>(new Map());
  const readTokenRef = useRef(0);
  const pendingOpsRef = useRef<PendingBellOp[]>([]);
  const publishingSelfRef = useRef(false);
  // Read from async callbacks without re-subscribing
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
    if (stateUser.current) lastShown = { userId: stateUser.current, state };
  }, [state]);

  useEffect(() => {
    const activeReads = activeReadsRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      activeReads.clear();
      pendingOpsRef.current = [];
    };
  }, []);

  const pruneSettledOps = useCallback(() => {
    if (activeReadsRef.current.size === 0) {
      pendingOpsRef.current = pendingOpsRef.current.filter((op) => op.settledAtSeq === null);
      return;
    }
    let minReadStart = Infinity;
    for (const startSeq of activeReadsRef.current.values()) {
      if (startSeq < minReadStart) minReadStart = startSeq;
    }
    pendingOpsRef.current = pendingOpsRef.current.filter(
      (op) => op.settledAtSeq === null || op.settledAtSeq > minReadStart,
    );
  }, []);

  const recordOp = useCallback(
    (op: BellOpBody, inFlight: boolean): number => {
      const seq = ++seqRef.current;
      const settledAtSeq = inFlight ? null : seq;
      if (inFlight || activeReadsRef.current.size > 0) {
        pendingOpsRef.current.push({ ...op, seq, settledAtSeq });
      }
      return seq;
    },
    [],
  );

  const settleOp = useCallback(
    (seq: number, replacement?: BellOpBody) => {
      const settledAtSeq = ++seqRef.current;
      const idx = pendingOpsRef.current.findIndex((op) => op.seq === seq);
      if (idx !== -1) {
        const current = pendingOpsRef.current[idx]!;
        pendingOpsRef.current[idx] = replacement
          ? { ...replacement, seq, settledAtSeq }
          : { ...current, settledAtSeq };
      }
      pruneSettledOps();
    },
    [pruneSettledOps],
  );

  const dropOp = useCallback(
    (seq: number) => {
      pendingOpsRef.current = pendingOpsRef.current.filter((op) => op.seq !== seq);
      pruneSettledOps();
    },
    [pruneSettledOps],
  );

  useEffect(() => {
    const activeReads = activeReadsRef.current;
    const gen = ++generationRef.current;
    known.current = new Set();
    seqRef.current = 0;
    listReqIdRef.current = 0;
    listCompletedSeqRef.current = 0;
    activeReads.clear();
    pendingOpsRef.current = [];
    setIsLoading(false);
    setError(false);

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
    const startSeq = seqRef.current;
    const startListCompleted = listCompletedSeqRef.current;
    const readToken = ++readTokenRef.current;
    activeReads.set(readToken, startSeq);
    const controller = new AbortController();
    void NotificationsService.counts(controller.signal).then((counts) => {
      if (!mountedRef.current || generationRef.current !== gen) return;
      activeReads.delete(readToken);
      const opsSnapshot = pendingOpsRef.current.slice();
      pruneSettledOps();
      if (controller.signal.aborted || !counts || listCompletedSeqRef.current !== startListCompleted) return;
      const relevant = opsSnapshot.filter((op) => op.settledAtSeq === null || op.settledAtSeq > startSeq);
      const hasRealtimeNew = relevant.some((op) => op.kind === 'new');
      if (!hasRealtimeNew) {
        setState((s) =>
          replayOps(
            { ...s, unreadCount: counts.unreadCount, unseenCount: unseenOf(counts), menuOpen: counts.menuOpen ?? s.menuOpen },
            opsSnapshot,
            startSeq,
            'counts',
          ),
        );
        return;
      }
      // A realtime notification arrived while counts() was in flight, and counts() carries no IDs
      // so we cannot tell whether the snapshot already included it. Always adopt menuOpen; keep
      // current counts if markAllRead ran, otherwise take the safe lower bound without double
      // counting and issue one follow-up counts() fetch to converge to exact server counts.
      const hasAllRead = relevant.some((op) => op.kind === 'all-read');
      setState((s) => ({
        ...s,
        menuOpen: counts.menuOpen ?? s.menuOpen,
        unreadCount: hasAllRead ? s.unreadCount : Math.max(s.unreadCount, counts.unreadCount),
        unseenCount: hasAllRead ? s.unseenCount : Math.max(s.unseenCount, unseenOf(counts)),
      }));
      const hasInFlightWrite = relevant.some((op) => op.settledAtSeq === null);
      if (!hasAllRead && !hasInFlightWrite) {
        const followUpSeq = seqRef.current;
        const followUpListCompleted = listCompletedSeqRef.current;
        void Promise.resolve(NotificationsService.counts(controller.signal)).then((fresh) => {
          if (
            !mountedRef.current ||
            generationRef.current !== gen ||
            controller.signal.aborted ||
            !fresh ||
            listCompletedSeqRef.current !== followUpListCompleted ||
            seqRef.current !== followUpSeq ||
            pendingOpsRef.current.some((op) => op.settledAtSeq === null)
          ) {
            return;
          }
          setState((s) => ({
            ...s,
            unreadCount: fresh.unreadCount,
            unseenCount: unseenOf(fresh),
            menuOpen: fresh.menuOpen ?? s.menuOpen,
          }));
        });
      }
    });
    return () => {
      controller.abort();
      if (generationRef.current === gen) {
        activeReads.delete(readToken);
        pruneSettledOps();
      }
    };
  }, [userId, pruneSettledOps]);

  const emitUnreadCount = useCallback((count: number, unseen?: number) => {
    publishingSelfRef.current = true;
    try {
      publishUnreadCount(count, unseen);
    } finally {
      publishingSelfRef.current = false;
    }
  }, []);

  // Counts follow read/delete actions taken elsewhere in the tab (notifications page)
  useEffect(() => {
    const onUnread = (e: Event) => {
      if (publishingSelfRef.current) return;
      const detail = (e as CustomEvent<{ count: number; unseen?: number }>).detail;
      if (typeof detail?.count !== 'number') return;
      const unseen = typeof detail.unseen === 'number' ? detail.unseen : undefined;
      const op: BellOpBody = { kind: 'unread-event', count: detail.count, ...(unseen !== undefined ? { unseen } : {}) };
      recordOp(op, false);
      setState((s) => applySingleOp(s, op, 'list'));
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
      recordOp({ kind: 'state', event: stateEvent }, false);
      setState((s) => applyStateEvent(s, stateEvent));
      return;
    }
    if (event.type !== 'notification') return;
    const item = eventToItem(event as NotificationEvent);
    if (!item || known.current.has(item.id)) return;
    known.current.add(item.id);
    logger.debug('[useNotificationBell] Realtime notification', { key: item.notificationKey });
    for (const op of pendingOpsRef.current) {
      if (op.kind === 'all-read') op.excludedIds.add(item.id);
    }
    recordOp({ kind: 'new', item }, false);
    setState((s) => applyNewNotification(s, item, BELL_DROPDOWN_SIZE));
  }, [recordOp]);

  useWebSocketSubscription(userId ? `user:${userId}` : '', onRealtime, [userId]);

  const fetchLatest = useCallback(async (): Promise<{ page: NotificationPage; state: BellState } | null> => {
    if (!userId) return null;
    const gen = generationRef.current;
    const reqId = ++listReqIdRef.current;
    const startSeq = seqRef.current;
    const readToken = ++readTokenRef.current;
    activeReadsRef.current.set(readToken, startSeq);
    setIsLoading(true);
    setError(false);
    const page = await NotificationsService.list({ limit: BELL_DROPDOWN_SIZE });
    if (!mountedRef.current || generationRef.current !== gen) return null;
    activeReadsRef.current.delete(readToken);
    if (reqId !== listReqIdRef.current) {
      pruneSettledOps();
      return null;
    }
    setIsLoading(false);
    if (!page) {
      pruneSettledOps();
      setError(true);
      return null;
    }
    page.items.forEach((i) => known.current.add(i.id));
    const opsSnapshot = pendingOpsRef.current.slice();
    pruneSettledOps();
    listCompletedSeqRef.current += 1;
    const merged = replayOps(
      {
        latest: page.items,
        unreadCount: page.unreadCount,
        unseenCount: unseenOf(page),
        menuOpen: page.menuOpen ?? stateRef.current.menuOpen,
      },
      opsSnapshot,
      startSeq,
      'list',
    );
    setState((s) =>
      replayOps(
        { ...s, latest: page.items, unreadCount: page.unreadCount, unseenCount: unseenOf(page), menuOpen: page.menuOpen ?? s.menuOpen },
        opsSnapshot,
        startSeq,
        'list',
      ),
    );
    return { page, state: merged };
  }, [userId, pruneSettledOps]);

  const loadLatest = useCallback(async (): Promise<NotificationPage | null> => {
    const loaded = await fetchLatest();
    return loaded?.page ?? null;
  }, [fetchLatest]);

  const menuOpened = useCallback(async () => {
    const gen = generationRef.current;
    const loaded = await fetchLatest();
    if (!loaded || !mountedRef.current || generationRef.current !== gen) return;
    const current = loaded.state;
    const shown = current.latest;
    if (!needsSeenCall(current, shown)) return;
    const ids = idsToReadOnOpen(current.menuOpen, shown);
    const optimistic: Partial<NotificationStateEvent> = {
      unseenCount: 0,
      unreadCount: Math.max(0, current.unreadCount - ids.length),
      ...(ids.length > 0 ? { readIds: ids } : {}),
    };
    const mySeq = recordOp({ kind: 'state', event: optimistic }, true);
    setState((s) => applyMenuOpened(s, shown));
    const result = await NotificationsService.markSeen(ids);
    if (!mountedRef.current || generationRef.current !== gen) return;
    if (result) {
      const noNewerOp = seqRef.current === mySeq;
      const applied: Partial<NotificationStateEvent> = {
        unreadCount: result.unreadCount,
        unseenCount: result.unseenCount,
        readIds: result.readIds,
      };
      settleOp(mySeq, noNewerOp ? { kind: 'state', event: applied } : undefined);
      if (noNewerOp) {
        setState((s) => applyStateEvent({ ...s, menuOpen: result.menuOpen }, applied));
        emitUnreadCount(result.unreadCount, result.unseenCount);
      } else {
        setState((s) => ({ ...s, menuOpen: result.menuOpen }));
      }
    } else {
      dropOp(mySeq);
      void loadLatest();
    }
  }, [fetchLatest, loadLatest, recordOp, settleOp, dropOp, emitUnreadCount]);

  const markRead = useCallback(async (id: string) => {
    const gen = generationRef.current;
    const existing = stateRef.current.latest.find((n) => n.id === id);
    const op: BellOpBody = { kind: 'read', id, delta: existing && !existing.isRead ? -1 : 0 };
    const mySeq = recordOp(op, true);
    setState((s) => applySingleOp(s, op, 'list'));
    const result = await NotificationsService.markRead([id]);
    if (!mountedRef.current || generationRef.current !== gen) return;
    if (result) {
      const noNewerOp = seqRef.current === mySeq;
      const applied: Partial<NotificationStateEvent> = {
        readIds: [id],
        unreadCount: result.unreadCount,
        unseenCount: result.unseenCount,
      };
      settleOp(mySeq, noNewerOp ? { kind: 'state', event: applied } : undefined);
      if (noNewerOp) {
        setState((s) => applyStateEvent(s, applied));
        emitUnreadCount(result.unreadCount, result.unseenCount);
      }
    } else {
      dropOp(mySeq);
      void loadLatest();
    }
  }, [recordOp, settleOp, dropOp, loadLatest, emitUnreadCount]);

  const markUnread = useCallback(async (id: string) => {
    const gen = generationRef.current;
    const existing = stateRef.current.latest.find((n) => n.id === id);
    const op: BellOpBody = { kind: 'unread-one', id, delta: existing && existing.isRead ? 1 : 0 };
    const mySeq = recordOp(op, true);
    setState((s) => applySingleOp(s, op, 'list'));
    const result = await NotificationsService.markUnread([id]);
    if (!mountedRef.current || generationRef.current !== gen) return;
    if (result) {
      const noNewerOp = seqRef.current === mySeq;
      const applied: Partial<NotificationStateEvent> = {
        unreadIds: [id],
        unreadCount: result.unreadCount,
        unseenCount: result.unseenCount,
      };
      settleOp(mySeq, noNewerOp ? { kind: 'state', event: applied } : undefined);
      if (noNewerOp) {
        setState((s) => applyStateEvent(s, applied));
        emitUnreadCount(result.unreadCount, result.unseenCount);
      }
    } else {
      dropOp(mySeq);
      void loadLatest();
    }
  }, [recordOp, settleOp, dropOp, loadLatest, emitUnreadCount]);

  const markAllRead = useCallback(async () => {
    const gen = generationRef.current;
    const optimistic: Partial<NotificationStateEvent> = { allRead: true, unreadCount: 0, unseenCount: 0 };
    const mySeq = recordOp({ kind: 'all-read', excludedIds: new Set<string>() }, true);
    setState((s) => applyStateEvent(s, optimistic));
    const result = await NotificationsService.markAllRead();
    if (!mountedRef.current || generationRef.current !== gen) return;
    if (result) {
      const noNewerOp = seqRef.current === mySeq;
      settleOp(mySeq);
      if (noNewerOp) {
        setState((s) => applyStateEvent(s, optimistic));
        emitUnreadCount(0, 0);
      }
    } else {
      dropOp(mySeq);
      void loadLatest();
    }
  }, [recordOp, settleOp, dropOp, loadLatest, emitUnreadCount]);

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
