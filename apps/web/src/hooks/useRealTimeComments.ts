/**
 * Video comments with live updates (Story 29.2).
 *
 * - Top-level comments sorted by `top` or `newest` (API ?sort=), paginated
 * - Replies (one level) loaded per thread on demand
 * - Live updates from the `video:<id>` realtime channel: comment_added
 *   (top-level or reply, with author), comment_updated, comment_deleted
 * - Per-video comment settings (on / held / off) reported by the list API
 */

import { useHumanCheck } from './useHumanCheck';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Comments } from '@/interfaces';
import { COMMENT_REVIEWED_EVENT, type CommentReviewedEvent } from '@al-ummah/shared-types';
import { useWebSocketSubscription } from '@/lib/websocket/WebSocketProvider';
import { logger } from '@/lib/logger-client';
import {
  updateVideoComment,
  deleteVideoComment,
  likeVideoComment,
  unlikeVideoComment,
  CommentReactionResponse,
} from '@/lib/api/videos';
import {
  approveComment as approveCommentApi,
  createComment,
  listComments,
  listReplies,
  type CommentSettings,
  type CommentSort,
} from '@/lib/api/video-comments';

const COMMENTS_PAGE_SIZE = 20;
const REPLIES_PAGE_SIZE = 20;

export type { CommentSort, CommentSettings };

export interface ReplyThread {
  open: boolean;
  items: Comments[];
  nextCursor: string | null;
  loading: boolean;
  loaded: boolean;
}

export type AddCommentResult = { ok: true; held: boolean } | { ok: false; error: 'comments_disabled' | 'not_found' | 'failed' | 'human_check' | 'rate_limited' };

export interface UseRealTimeCommentsOptions {
  videoId: string;
  channelId: string;
  /** The signed-in viewer: their page follows what the channel decides about their waiting texts */
  viewerId?: string;
  onCommentAdded?: (comment: Comments) => void;
  onCommentUpdated?: (comment: Partial<Comments> & { id: string }) => void;
  onCommentDeleted?: (commentId: string) => void;
  /** Load the first page on mount (default true) */
  loadFromApi?: boolean;
}

export interface UseRealTimeCommentsReturn {
  comments: Comments[];
  replies: Record<string, ReplyThread>;
  sort: CommentSort;
  setSort: (sort: CommentSort) => void;
  commentSettings: CommentSettings;
  addComment: (text: string) => Promise<AddCommentResult>;
  /** The Turnstile check before a first comment is running */
  humanChecking: boolean;
  addReply: (parentId: string, text: string) => Promise<AddCommentResult>;
  updateComment: (commentId: string, text: string) => Promise<boolean>;
  deleteComment: (commentId: string) => Promise<boolean>;
  /** `changed`: the writer changed the text since it was read; it now shows the new one, still waiting */
  approveComment: (commentId: string) => Promise<'approved' | 'changed' | 'failed'>;
  /** Like or unlike (comment dislikes are turned off, 2026-11-12; liking clears an old one server-side) */
  toggleLike: (commentId: string) => Promise<boolean>;
  toggleReplies: (parentId: string) => Promise<void>;
  loadMoreReplies: (parentId: string) => Promise<void>;
  loadMore: () => Promise<void>;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  loadError: boolean;
  isConnected: boolean;
  commentsCount: number;
}

/** Realtime payload (api-videos websocket-notify `data`) */
interface CommentRealtimeEvent {
  type: 'comment_added' | 'comment_updated' | 'comment_deleted';
  videoId: string;
  commentId: string;
  parentCommentId?: string | null;
  comment?: Partial<Comments> & { id: string };
}

const EMPTY_THREAD: ReplyThread = { open: false, items: [], nextCursor: null, loading: false, loaded: false };

function isCommentEvent(data: unknown): data is CommentRealtimeEvent {
  if (!data || typeof data !== 'object') return false;
  const type = (data as { type?: unknown }).type;
  return type === 'comment_added' || type === 'comment_updated' || type === 'comment_deleted';
}

export function useRealTimeComments(options: UseRealTimeCommentsOptions): UseRealTimeCommentsReturn {
  const { videoId, channelId, viewerId, onCommentAdded, onCommentUpdated, onCommentDeleted, loadFromApi = true } = options;
  const [comments, setComments] = useState<Comments[]>([]);
  const [replies, setReplies] = useState<Record<string, ReplyThread>>({});
  // Comments everyone can see: one that waits for approval joins it when it is approved
  const [publicTotal, setPublicTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [sort, setSortState] = useState<CommentSort>('newest');
  const [commentSettings, setCommentSettings] = useState<CommentSettings>('on');
  const { ensureHuman, checking: humanChecking } = useHumanCheck();
  const [isLoading, setIsLoading] = useState<boolean>(loadFromApi);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);

  // Latest state for callbacks that must not be re-created on every change
  const commentsRef = useRef(comments);
  const repliesRef = useRef(replies);
  // Realtime events that arrive while the initial/sort listComments request is in flight (#1021)
  const pendingRealtimeRef = useRef<CommentRealtimeEvent[] | null>(null);
  useEffect(() => { commentsRef.current = comments; }, [comments]);
  useEffect(() => { repliesRef.current = replies; }, [replies]);

  const callbacks = useRef({ onCommentAdded, onCommentUpdated, onCommentDeleted });
  useEffect(() => {
    callbacks.current = { onCommentAdded, onCommentUpdated, onCommentDeleted };
  }, [onCommentAdded, onCommentUpdated, onCommentDeleted]);

  const patchEverywhere = useCallback((commentId: string, patch: (c: Comments) => Comments) => {
    setComments((prev) => prev.map((c) => (c.id === commentId ? patch(c) : c)));
    setReplies((prev) => {
      let changed = false;
      const next: Record<string, ReplyThread> = {};
      for (const [parentId, thread] of Object.entries(prev)) {
        if (thread.items.some((r) => r.id === commentId)) {
          changed = true;
          next[parentId] = { ...thread, items: thread.items.map((r) => (r.id === commentId ? patch(r) : r)) };
        } else {
          next[parentId] = thread;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  /** A comment that waited is public now: counted once, whether this page approved it or heard of it live. */
  const showApproved = useCallback((commentId: string, text?: string) => {
    if (commentsRef.current.some((c) => c.id === commentId && c.isHeld)) {
      commentsRef.current = commentsRef.current.map((c) => (c.id === commentId ? { ...c, isHeld: false } : c));
      setPublicTotal((n) => n + 1);
    }
    patchEverywhere(commentId, (c) => (c.isHeld ? { ...c, isHeld: false, textVersion: undefined, text: text ?? c.text } : c));
  }, [patchEverywhere]);

  /** Insert a reply into its thread (if loaded) and bump the parent's count once. */
  const insertReply = useCallback((parentId: string, reply: Comments) => {
    const thread = repliesRef.current[parentId];
    if (thread?.items.some((r) => r.id === reply.id)) return false;
    setReplies((prev) => {
      const current = prev[parentId] || EMPTY_THREAD;
      if (current.items.some((r) => r.id === reply.id)) return prev;
      return { ...prev, [parentId]: { ...current, items: current.loaded || current.items.length > 0 ? [...current.items, reply] : [reply], loaded: current.loaded } };
    });
    setComments((prev) => prev.map((c) => (c.id === parentId ? { ...c, repliesCount: (c.repliesCount || 0) + 1 } : c)));
    return true;
  }, []);

  const removeEverywhere = useCallback((commentId: string, parentId?: string | null) => {
    const topLevel = commentsRef.current.find((c) => c.id === commentId);
    const owningParent = parentId
      || Object.entries(repliesRef.current).find(([, thread]) => thread.items.some((r) => r.id === commentId))?.[0]
      || null;
    if (topLevel) {
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      if (!topLevel.isHeld) setPublicTotal((n) => Math.max(0, n - 1));
      setReplies((prev) => {
        if (!prev[commentId]) return prev;
        const next = { ...prev };
        delete next[commentId];
        return next;
      });
    } else if (owningParent) {
      setReplies((prev) => {
        const thread = prev[owningParent];
        if (!thread) return prev;
        return { ...prev, [owningParent]: { ...thread, items: thread.items.filter((r) => r.id !== commentId) } };
      });
      setComments((prev) => prev.map((c) => (c.id === owningParent ? { ...c, repliesCount: Math.max(0, (c.repliesCount || 0) - 1) } : c)));
    }
  }, []);

  // Live updates for other viewers
  const handleRealtime = useCallback((data: unknown) => {
    if (!isCommentEvent(data) || data.videoId !== videoId) return;
    if (pendingRealtimeRef.current) pendingRealtimeRef.current.push(data);
    logger.debug('[useRealTimeComments] Realtime event', { type: data.type, commentId: data.commentId, parentCommentId: data.parentCommentId });

    if (data.type === 'comment_added' && data.comment) {
      const comment = data.comment as Comments;
      if (data.parentCommentId) {
        if (!insertReply(data.parentCommentId, comment)) showApproved(comment.id, comment.text);
      } else if (commentsRef.current.some((c) => c.id === comment.id)) {
        // The writer's own, or the channel's list of waiting ones: approved
        showApproved(comment.id, comment.text);
      } else {
        // Pinned comments stay on top
        setComments((prev) => {
          if (prev.some((c) => c.id === comment.id)) return prev;
          const pinned = prev.filter((c) => c.isPinned);
          const rest = prev.filter((c) => !c.isPinned);
          return [...pinned, comment, ...rest];
        });
        setPublicTotal((n) => n + 1);
      }
      callbacks.current.onCommentAdded?.(comment);
    } else if (data.type === 'comment_updated' && data.comment) {
      const update = data.comment;
      // The text everyone sees changed: a new text that waited was approved, or replaced
      patchEverywhere(data.commentId, (c) => ({ ...c, ...update, isEditHeld: false, author: c.author }));
      callbacks.current.onCommentUpdated?.(update);
    } else if (data.type === 'comment_deleted') {
      removeEverywhere(data.commentId, data.parentCommentId);
      callbacks.current.onCommentDeleted?.(data.commentId);
    }
  }, [videoId, insertReply, patchEverywhere, removeEverywhere, showApproved]);

  const isConnected = useWebSocketSubscription(`video:${videoId}`, handleRealtime, [videoId]);

  // The channel kept the current text of the viewer's comment: only they are told
  useWebSocketSubscription(viewerId ? `user:${viewerId}` : '', (data) => {
    const review = data as (Partial<CommentReviewedEvent> & { type?: string }) | null;
    if (review?.type !== COMMENT_REVIEWED_EVENT || review.kind !== 'video' || review.targetId !== videoId || !review.comment) return;
    handleRealtime({ type: 'comment_updated', videoId, commentId: review.commentId, parentCommentId: review.parentCommentId, comment: review.comment });
  }, [viewerId]);

  // First page (and again when the sort changes)
  useEffect(() => {
    if (!loadFromApi || !videoId) return;
    let cancelled = false;
    pendingRealtimeRef.current = [];
    (async () => {
      setIsLoading(true);
      setLoadError(false);
      try {
        const page = await listComments(videoId, { limit: COMMENTS_PAGE_SIZE, sort });
        if (cancelled) return;
        const buffered = pendingRealtimeRef.current ?? [];
        pendingRealtimeRef.current = null;
        if (!page) {
          logger.warn('[useRealTimeComments] Failed to load comments', { videoId, sort });
          setLoadError(true);
          return;
        }
        // Replay realtime events received while listComments was in flight so a stale
        // snapshot never wipes out a live comment that arrived first (#1021).
        let mergedComments = [...page.comments];
        let mergedTotal = page.publicTotal;
        const mergedReplies: Record<string, ReplyThread> = {};
        for (const event of buffered) {
          if (event.type === 'comment_added' && event.comment) {
            const incoming = event.comment as Comments;
            if (event.parentCommentId) {
              const current = mergedReplies[event.parentCommentId] || EMPTY_THREAD;
              if (!current.items.some((r) => r.id === incoming.id)) {
                mergedReplies[event.parentCommentId] = { ...current, items: [...current.items, incoming] };
              }
            } else if (!mergedComments.some((c) => c.id === incoming.id)) {
              const pinned = mergedComments.filter((c) => c.isPinned);
              const rest = mergedComments.filter((c) => !c.isPinned);
              mergedComments = [...pinned, incoming, ...rest];
              mergedTotal += 1;
            } else if (mergedComments.some((c) => c.id === incoming.id && c.isHeld)) {
              mergedComments = mergedComments.map((c) => (c.id === incoming.id ? { ...c, text: incoming.text, isHeld: false } : c));
              mergedTotal += 1;
            }
          } else if (event.type === 'comment_updated' && event.comment) {
            const update = event.comment;
            mergedComments = mergedComments.map((c) => (c.id === event.commentId ? { ...c, ...update, isEditHeld: false, author: c.author } : c));
            for (const [parentId, thread] of Object.entries(mergedReplies)) {
              if (thread.items.some((r) => r.id === event.commentId)) {
                mergedReplies[parentId] = {
                  ...thread,
                  items: thread.items.map((r) => (r.id === event.commentId ? { ...r, ...update, author: r.author } : r)),
                };
              }
            }
          } else if (event.type === 'comment_deleted') {
            const deleted = mergedComments.find((c) => c.id === event.commentId);
            mergedComments = mergedComments.filter((c) => c.id !== event.commentId);
            if (deleted) {
              if (!deleted.isHeld) mergedTotal = Math.max(0, mergedTotal - 1);
              delete mergedReplies[event.commentId];
            } else {
              const owningParent = event.parentCommentId
                || Object.entries(mergedReplies).find(([, thread]) => thread.items.some((r) => r.id === event.commentId))?.[0]
                || null;
              if (owningParent && mergedReplies[owningParent]) {
                const prevItems = mergedReplies[owningParent].items;
                const nextItems = prevItems.filter((r) => r.id !== event.commentId);
                if (nextItems.length < prevItems.length) {
                  mergedReplies[owningParent] = { ...mergedReplies[owningParent], items: nextItems };
                }
              }
            }
          }
        }
        // The resolved listComments snapshot may already count replayed replies in repliesCount,
        // so ensure each parent's count is at least the buffered reply items without double-counting.
        if (Object.keys(mergedReplies).length > 0) {
          mergedComments = mergedComments.map((c) => {
            const thread = mergedReplies[c.id];
            if (!thread) return c;
            return { ...c, repliesCount: Math.max(c.repliesCount || 0, thread.items.length) };
          });
        }
        setComments(mergedComments);
        setReplies(mergedReplies);
        setPublicTotal(mergedTotal);
        setNextCursor(page.nextCursor);
        setCommentSettings(page.commentSettings);
      } catch (error) {
        logger.error('[useRealTimeComments] Error loading comments', { videoId, error });
        if (!cancelled) setLoadError(true);
      } finally {
        if (!cancelled) {
          pendingRealtimeRef.current = null;
          setIsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      pendingRealtimeRef.current = null;
    };
  }, [videoId, loadFromApi, sort]);

  const setSort = useCallback((next: CommentSort) => {
    setSortState((prev) => (prev === next ? prev : next));
  }, []);

  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    setIsLoadingMore(true);
    try {
      const page = await listComments(videoId, { limit: COMMENTS_PAGE_SIZE, cursor: nextCursor, sort });
      if (!page) {
        setLoadError(true);
        return;
      }
      setComments((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        return [...prev, ...page.comments.filter((c) => !seen.has(c.id))];
      });
      setPublicTotal(page.publicTotal);
      setNextCursor(page.nextCursor);
    } catch (error) {
      logger.error('[useRealTimeComments] Error loading more comments', { videoId, error });
      setLoadError(true);
    } finally {
      setIsLoadingMore(false);
    }
  }, [videoId, nextCursor, sort]);

  const fetchReplies = useCallback(async (parentId: string, cursor: string | null) => {
    setReplies((prev) => ({ ...prev, [parentId]: { ...(prev[parentId] || EMPTY_THREAD), open: true, loading: true } }));
    try {
      const page = await listReplies(videoId, parentId, { limit: REPLIES_PAGE_SIZE, cursor });
      setReplies((prev) => {
        const current = prev[parentId] || EMPTY_THREAD;
        if (!page) return { ...prev, [parentId]: { ...current, loading: false } };
        // First page replaces the thread but keeps replies that arrived live meanwhile
        const merged = cursor ? [...current.items, ...page.replies] : [...page.replies, ...current.items];
        const seen = new Set<string>();
        const items = merged.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
        return {
          ...prev,
          [parentId]: { open: true, loading: false, loaded: true, nextCursor: page.nextCursor, items },
        };
      });
      if (page && !cursor) {
        setComments((prev) => prev.map((c) => (c.id === parentId ? { ...c, repliesCount: Math.max(page.total, c.repliesCount || 0) } : c)));
      }
    } catch (error) {
      logger.error('[useRealTimeComments] Error loading replies', { videoId, parentId, error });
      setReplies((prev) => ({ ...prev, [parentId]: { ...(prev[parentId] || EMPTY_THREAD), loading: false } }));
    }
  }, [videoId]);

  const toggleReplies = useCallback(async (parentId: string) => {
    const thread = repliesRef.current[parentId];
    if (thread?.open) {
      setReplies((prev) => ({ ...prev, [parentId]: { ...thread, open: false } }));
      return;
    }
    if (thread?.loaded) {
      setReplies((prev) => ({ ...prev, [parentId]: { ...thread, open: true } }));
      return;
    }
    await fetchReplies(parentId, null);
  }, [fetchReplies]);

  const loadMoreReplies = useCallback(async (parentId: string) => {
    const cursor = repliesRef.current[parentId]?.nextCursor;
    if (cursor) await fetchReplies(parentId, cursor);
  }, [fetchReplies]);

  const addComment = useCallback(async (text: string): Promise<AddCommentResult> => {
    // An account's first comment needs the Turnstile check (normally invisible)
    const human = await ensureHuman('comment');
    if (!human.ok) return { ok: false, error: 'human_check' };
    const result = await createComment(videoId, text, channelId, undefined, human.token);
    if (result.ok === false) {
      if (result.error === 'comments_disabled') setCommentSettings('off');
      return result;
    }
    const saved = result.comment;
    setComments((prev) => {
      if (prev.some((c) => c.id === saved.id)) return prev;
      const pinned = prev.filter((c) => c.isPinned);
      const rest = prev.filter((c) => !c.isPinned);
      return [...pinned, saved, ...rest];
    });
    if (!saved.isHeld && !commentsRef.current.some((c) => c.id === saved.id)) setPublicTotal((n) => n + 1);
    logger.debug('[useRealTimeComments] Comment added', { videoId, commentId: saved.id, held: !!saved.isHeld });
    return { ok: true, held: !!saved.isHeld };
  }, [videoId, channelId, ensureHuman]);

  const addReply = useCallback(async (parentId: string, text: string): Promise<AddCommentResult> => {
    const human = await ensureHuman('comment');
    if (!human.ok) return { ok: false, error: 'human_check' };
    const result = await createComment(videoId, text, channelId, parentId, human.token);
    if (result.ok === false) {
      if (result.error === 'comments_disabled') setCommentSettings('off');
      return result;
    }
    // Make sure the thread is open and shows the new reply
    const thread = repliesRef.current[parentId];
    if (!thread?.loaded) {
      // The stored reply is normally part of the first page (and its count);
      // keep it visible even if that read raced the write
      await fetchReplies(parentId, null);
      const saved = result.comment;
      setReplies((prev) => {
        const current = prev[parentId] || EMPTY_THREAD;
        if (current.items.some((r) => r.id === saved.id)) return prev;
        return { ...prev, [parentId]: { ...current, open: true, loaded: true, items: [...current.items, saved] } };
      });
    } else {
      insertReply(parentId, result.comment);
      setReplies((prev) => ({ ...prev, [parentId]: { ...(prev[parentId] || EMPTY_THREAD), open: true } }));
    }
    return { ok: true, held: !!result.comment.isHeld };
  }, [videoId, channelId, fetchReplies, insertReply, ensureHuman]);

  const findComment = useCallback((commentId: string): Comments | undefined => {
    const top = commentsRef.current.find((c) => c.id === commentId);
    if (top) return top;
    for (const thread of Object.values(repliesRef.current)) {
      const reply = thread.items.find((r) => r.id === commentId);
      if (reply) return reply;
    }
    return undefined;
  }, []);

  // Like toggle. Comment dislikes are turned off (owner decision 2026-11-12)
  const toggleLike = useCallback(async (commentId: string): Promise<boolean> => {
    const current = findComment(commentId);
    if (!current) return false;
    const liked = !!current.isLiked;

    let response: CommentReactionResponse | null = null;
    try {
      response = liked
        ? await unlikeVideoComment(videoId, commentId, { channelId })
        : await likeVideoComment(videoId, commentId, { channelId });
    } catch (error) {
      logger.error('[useRealTimeComments] Like failed', { videoId, commentId, liked, error });
      return false;
    }

    if (!response?.success || !response.result) {
      logger.warn('[useRealTimeComments] Like rejected', { videoId, commentId, liked, error: response?.error });
      return false;
    }

    const r = response.result;
    patchEverywhere(commentId, (c) => ({ ...c, likesCount: r.likesCount, isLiked: r.isLiked }));
    return true;
  }, [videoId, channelId, findComment, patchEverywhere]);

  const updateComment = useCallback(async (commentId: string, text: string): Promise<boolean> => {
    const original = findComment(commentId);
    if (!original) return false;
    patchEverywhere(commentId, (c) => ({ ...c, text, isEdited: c.text !== text ? true : c.isEdited, dateModified: new Date().toISOString() }));
    try {
      const result = await updateVideoComment(videoId, commentId, { content: text }, { channelId });
      if (result?.success) {
        // Where comments wait for approval, so does the new text: only its writer sees it
        const saved = result.result?.comment;
        if (saved) patchEverywhere(commentId, (c) => ({ ...c, isEdited: saved.isEdited ?? c.isEdited, isEditHeld: !!saved.isEditHeld }));
        return true;
      }
      logger.warn('[useRealTimeComments] Edit rejected', { videoId, commentId, error: result?.error });
    } catch (error) {
      logger.error('[useRealTimeComments] Edit failed', { videoId, commentId, error });
    }
    patchEverywhere(commentId, () => original);
    return false;
  }, [videoId, channelId, findComment, patchEverywhere]);

  const deleteComment = useCallback(async (commentId: string): Promise<boolean> => {
    try {
      const result = await deleteVideoComment(videoId, commentId, { channelId });
      if (result?.success) {
        removeEverywhere(commentId);
        return true;
      }
      logger.warn('[useRealTimeComments] Delete rejected', { videoId, commentId });
    } catch (error) {
      logger.error('[useRealTimeComments] Delete failed', { videoId, commentId, error });
    }
    return false;
  }, [videoId, channelId, removeEverywhere]);

  const approveComment = useCallback(async (commentId: string): Promise<'approved' | 'changed' | 'failed'> => {
    const result = await approveCommentApi(videoId, commentId, findComment(commentId)?.textVersion);
    if (result.ok) {
      showApproved(commentId);
      return 'approved';
    }
    const { current } = result as Extract<typeof result, { ok: false }>;
    if (!current) return 'failed';
    patchEverywhere(commentId, (c) => ({ ...c, text: current.text, textVersion: current.textVersion }));
    return 'changed';
  }, [videoId, findComment, patchEverywhere, showApproved]);

  return {
    comments,
    replies,
    sort,
    setSort,
    commentSettings,
    addComment,
    addReply,
    updateComment,
    deleteComment,
    approveComment,
    toggleLike,
    toggleReplies,
    loadMoreReplies,
    loadMore,
    hasMore: !!nextCursor,
    isLoading,
    isLoadingMore,
    loadError,
    isConnected,
    commentsCount: Math.max(publicTotal, comments.filter((c) => !c.isHeld).length),
    humanChecking,
  };
}
