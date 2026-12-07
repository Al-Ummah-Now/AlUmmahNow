/**
 * Video WebSocket Hook
 *
 * Subscribes to a video's realtime channel (`video:<id>`) on the shared
 * WebSocketProvider connection to provide real-time video metrics:
 * - Live viewer count updates
 * - Live engagement counters (views, likes, comments)
 * - Viewing heartbeat reporting (every 30s while playing)
 * - Graceful degradation if rendered outside WebSocketProvider
 *
 * Usage:
 * ```tsx
 * const { viewerCount, isConnected, sendViewingHeartbeat } = useVideoWebSocket({
 *   videoId: 'abc123',
 *   isPlaying: true
 * });
 * ```
 */

'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useOptionalWebSocket } from '@/lib/websocket/WebSocketProvider';
import { PresenceEvent } from '@/interfaces/websocket';
import { logger } from '@/lib/logger-client';

export interface VideoWebSocketOptions {
  videoId: string;
  userId?: string;
  autoConnect?: boolean;
  isPlaying?: boolean;
  onError?: (error: Error) => void;
}

/**
 * Engagement counters pushed by the API on `video:<id>` (only fields that
 * have been received are present).
 */
export interface VideoLiveCounts {
  viewCount?: number;
  likesCount?: number;
  commentsAdded?: number;
}

export interface VideoWebSocketReturn {
  viewerCount: number;
  liveCounts: VideoLiveCounts;
  isConnected: boolean;
  sendViewingHeartbeat: () => void;
  disconnect: () => void;
}

/**
 * Hook to subscribe to video real-time metrics over the shared WebSocket connection
 */
export function useVideoWebSocket({
  videoId,
  userId,
  autoConnect = true,
  isPlaying = false,
  onError
}: VideoWebSocketOptions): VideoWebSocketReturn {
  const ws = useOptionalWebSocket();
  const subscribe = ws?.subscribe;
  const sendMessage = ws?.sendMessage;
  const providerConnected = ws?.isConnected ?? false;
  const connectionStatus = ws?.connectionState.status;

  const [viewerCount, setViewerCount] = useState<number>(0);
  const [liveCounts, setLiveCounts] = useState<VideoLiveCounts>({});
  // Tracks manual disconnect() for the current (videoId, autoConnect) tuple so
  // switching videos or toggling autoConnect cleanly re-enables subscription.
  const subscriptionKey = `${videoId}:${autoConnect}`;
  const [disconnectedKey, setDisconnectedKey] = useState<string | null>(null);
  const isDisconnected = disconnectedKey === subscriptionKey;

  const isSubscribed = Boolean(subscribe && autoConnect && videoId && !isDisconnected);
  const isConnected = isSubscribed && providerConnected;

  const unsubscribeRef = useRef<(() => void) | null>(null);
  const heartbeatInterval = useRef<ReturnType<typeof setInterval> | null>(null);
  const initialHeartbeatTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHeartbeatRef = useRef<number>(0);
  const prevVideoIdRef = useRef<string>(videoId);
  const videoIdRef = useRef<string>(videoId);
  const subscriptionKeyRef = useRef<string>(subscriptionKey);
  const isPlayingRef = useRef<boolean>(isPlaying);
  const isConnectedRef = useRef<boolean>(isConnected);
  const sendMessageRef = useRef(sendMessage);
  const onErrorRef = useRef(onError);
  const prevStatusRef = useRef<string | undefined>(undefined);

  // Keep refs in sync with props/context before effects that read them
  useEffect(() => {
    videoIdRef.current = videoId;
    subscriptionKeyRef.current = subscriptionKey;
    isPlayingRef.current = isPlaying;
    isConnectedRef.current = isConnected;
    sendMessageRef.current = sendMessage;
    onErrorRef.current = onError;
  }, [videoId, subscriptionKey, isPlaying, isConnected, sendMessage, onError]);

  // Reset per-video state when switching to a different video
  useEffect(() => {
    if (prevVideoIdRef.current !== videoId) {
      prevVideoIdRef.current = videoId;
      lastHeartbeatRef.current = 0;
      setViewerCount(0);
      setLiveCounts({});
    }
  }, [videoId]);

  // Surface shared connection errors to onError once per error transition
  useEffect(() => {
    if (!isSubscribed) {
      prevStatusRef.current = undefined;
      return;
    }

    if (connectionStatus === 'error' && prevStatusRef.current !== 'error' && onErrorRef.current) {
      onErrorRef.current(new Error('WebSocket connection error'));
    }
    prevStatusRef.current = connectionStatus;
  }, [isSubscribed, connectionStatus]);

  /**
   * Send viewing heartbeat to report active viewing
   * Only sends if subscribed, connected, and playing
   */
  const sendViewingHeartbeat = useCallback(() => {
    if (!isConnectedRef.current || !isPlayingRef.current || !sendMessageRef.current) {
      return;
    }

    const now = Date.now();
    const HEARTBEAT_THROTTLE = 25000; // 25s throttle to prevent spam

    if (now - lastHeartbeatRef.current < HEARTBEAT_THROTTLE) {
      return;
    }

    try {
      sendMessageRef.current('viewing', {
        videoId,
        userId,
        timestamp: now,
        isPlaying: isPlayingRef.current
      });
      lastHeartbeatRef.current = now;
      if (process.env.NODE_ENV !== 'production') {
        logger.debug('[useVideoWebSocket] Sent viewing heartbeat');
      }
    } catch (error) {
      logger.error('[useVideoWebSocket] Error sending heartbeat:', error);
      if (onErrorRef.current) {
        onErrorRef.current(error instanceof Error ? error : new Error('Failed to send heartbeat'));
      }
    }
  }, [videoId, userId]);

  /**
   * Handle incoming messages from video channel
   * Wrapped in useCallback with no dependencies to prevent re-subscription
   */
  const handleVideoUpdate = useCallback((eventData: unknown) => {
    // Type guard to ensure eventData is a valid object
    if (!eventData || typeof eventData !== 'object' || !('type' in eventData)) {
      return;
    }

    // Ignore events explicitly addressed to another video (e.g. broadcast presence_update)
    if (
      'videoId' in eventData &&
      typeof (eventData as { videoId?: unknown }).videoId === 'string' &&
      (eventData as { videoId: string }).videoId !== videoIdRef.current
    ) {
      return;
    }

    const data = eventData as PresenceEvent | { type: 'viewer_count'; viewerCount: number };

    if (process.env.NODE_ENV !== 'production') {
      logger.debug('[useVideoWebSocket] Received update:', data);
    }

    if (data.type === 'presence_update' && 'viewerCount' in data && typeof data.viewerCount === 'number') {
      setViewerCount(data.viewerCount);
    } else if (data.type === 'user_joined' && 'viewerCount' in data && typeof data.viewerCount === 'number') {
      setViewerCount(data.viewerCount);
    } else if (data.type === 'user_left' && 'viewerCount' in data && typeof data.viewerCount === 'number') {
      setViewerCount(data.viewerCount);
    } else if (data.type === 'viewer_count' && 'viewerCount' in data && typeof data.viewerCount === 'number') {
      setViewerCount(data.viewerCount);
    } else {
      const counters = eventData as { type: string; viewCount?: unknown; likesCount?: unknown };
      if (counters.type === 'view_count_updated' && typeof counters.viewCount === 'number') {
        const viewCount = counters.viewCount;
        setLiveCounts(prev => ({ ...prev, viewCount }));
      } else if ((counters.type === 'video_liked' || counters.type === 'video_unliked') && typeof counters.likesCount === 'number') {
        const likesCount = counters.likesCount;
        setLiveCounts(prev => ({ ...prev, likesCount }));
      } else if (counters.type === 'comment_added') {
        setLiveCounts(prev => ({ ...prev, commentsAdded: (prev.commentsAdded || 0) + 1 }));
      }
    }
  }, []); // Empty deps - state setters and refs are stable

  /**
   * Unsubscribe THIS hook from the video channel and stop its heartbeat timers.
   * Does not disconnect the shared WebSocketProvider connection.
   */
  const disconnect = useCallback(() => {
    if (heartbeatInterval.current) {
      clearInterval(heartbeatInterval.current);
      heartbeatInterval.current = null;
    }

    if (initialHeartbeatTimeout.current) {
      clearTimeout(initialHeartbeatTimeout.current);
      initialHeartbeatTimeout.current = null;
    }

    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }

    isConnectedRef.current = false;
    setDisconnectedKey(subscriptionKeyRef.current);
  }, []);

  // Subscribe to `video:<id>` on the shared WebSocketProvider connection
  useEffect(() => {
    if (!isSubscribed || !subscribe) {
      return undefined;
    }

    if (process.env.NODE_ENV !== 'production') {
      logger.debug('[useVideoWebSocket] Subscribing to video channel:', videoId);
    }

    const unsubscribe = subscribe(`video:${videoId}`, handleVideoUpdate);
    unsubscribeRef.current = unsubscribe;

    return () => {
      if (process.env.NODE_ENV !== 'production') {
        logger.debug('[useVideoWebSocket] Cleaning up');
      }

      if (heartbeatInterval.current) {
        clearInterval(heartbeatInterval.current);
        heartbeatInterval.current = null;
      }

      if (initialHeartbeatTimeout.current) {
        clearTimeout(initialHeartbeatTimeout.current);
        initialHeartbeatTimeout.current = null;
      }

      if (unsubscribeRef.current === unsubscribe) {
        unsubscribeRef.current = null;
        unsubscribe?.();
      }
    };
  }, [isSubscribed, subscribe, videoId, handleVideoUpdate]);

  // Manage heartbeat interval - only run when playing and connected
  useEffect(() => {
    if (heartbeatInterval.current) {
      clearInterval(heartbeatInterval.current);
      heartbeatInterval.current = null;
    }

    if (initialHeartbeatTimeout.current) {
      clearTimeout(initialHeartbeatTimeout.current);
      initialHeartbeatTimeout.current = null;
    }

    if (isPlaying && isConnected) {
      // Send initial heartbeat immediately
      sendViewingHeartbeat();

      // Start interval for subsequent heartbeats (30s)
      heartbeatInterval.current = setInterval(() => {
        sendViewingHeartbeat();
      }, 30000);
    }

    // Cleanup on unmount or when dependencies change
    return () => {
      if (heartbeatInterval.current) {
        clearInterval(heartbeatInterval.current);
        heartbeatInterval.current = null;
      }
      if (initialHeartbeatTimeout.current) {
        clearTimeout(initialHeartbeatTimeout.current);
        initialHeartbeatTimeout.current = null;
      }
    };
  }, [isPlaying, isConnected, sendViewingHeartbeat]);

  return {
    viewerCount,
    liveCounts,
    isConnected,
    sendViewingHeartbeat,
    disconnect
  };
}
