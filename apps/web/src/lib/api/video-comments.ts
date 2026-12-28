'use server';

/**
 * Video comment server actions for Story 29.2: sort, replies, held-for-review
 * approval and structured create errors (comments off). Edit, delete and
 * reactions stay in lib/api/videos.ts.
 */

import type { WaitingCommentText } from '@al-ummah/shared-types';
import type { Comments } from '@/interfaces';
import { apiRequestServer, apiRequestServerResult, buildApiUrl } from './api-client';
import { getServerAuthContext } from './server-auth';
import { logger } from '@/lib/logger-server';
import { encodePathSegment, sanitizeHeaderValue } from '@/lib/security/safe-input';

export type CommentSort = 'top' | 'newest';
export type CommentSettings = 'on' | 'held' | 'off';

export interface CommentPageResult {
  comments: Comments[];
  nextCursor: string | null;
  /** Comments everyone can see: the count shown, without the viewer's own waiting ones */
  publicTotal: number;
  sort: CommentSort;
  commentSettings: CommentSettings;
}

export interface ReplyPageResult {
  replies: Comments[];
  nextCursor: string | null;
  total: number;
}

export type CreateCommentResult =
  | { ok: true; comment: Comments }
  | { ok: false; error: 'comments_disabled' | 'not_found' | 'failed' | 'human_check' | 'rate_limited' };

async function viewerAuth() {
  const auth = await getServerAuthContext();
  // Anonymous viewers get a public listing without reaction flags
  return auth?.accessToken ? { channelId: auth.channelId || '', accessToken: auth.accessToken } : null;
}

/** GET /api/videos/:id/comments?sort= */
export async function listComments(
  videoId: string,
  params: { limit?: number; cursor?: string | null; sort?: CommentSort } = {},
): Promise<CommentPageResult | null> {
  const query = new URLSearchParams();
  if (params.limit) query.set('limit', String(params.limit));
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.sort) query.set('sort', params.sort);
  const qs = query.toString();
  const response = await apiRequestServer<{ success: boolean; result?: Partial<CommentPageResult> & { comments: Comments[] } }>({
    method: 'GET',
    url: buildApiUrl(`/api/videos/${encodeURIComponent(videoId)}/comments${qs ? `?${qs}` : ''}`),
    functionName: 'listComments',
  }, viewerAuth, false);
  if (!response?.success || !response.result) return null;
  return {
    comments: response.result.comments,
    nextCursor: response.result.nextCursor ?? null,
    publicTotal: response.result.publicTotal ?? response.result.comments.filter((c) => !c.isHeld).length,
    sort: response.result.sort ?? params.sort ?? 'newest',
    commentSettings: response.result.commentSettings ?? 'on',
  };
}

/** GET /api/videos/:id/comments/:cid/replies */
export async function listReplies(
  videoId: string,
  commentId: string,
  params: { limit?: number; cursor?: string | null } = {},
): Promise<ReplyPageResult | null> {
  const query = new URLSearchParams();
  if (params.limit) query.set('limit', String(params.limit));
  if (params.cursor) query.set('cursor', params.cursor);
  const qs = query.toString();
  const response = await apiRequestServer<{ success: boolean; result?: ReplyPageResult }>({
    method: 'GET',
    url: buildApiUrl(`/api/videos/${encodeURIComponent(videoId)}/comments/${encodeURIComponent(commentId)}/replies${qs ? `?${qs}` : ''}`),
    functionName: 'listReplies',
  }, viewerAuth, false);
  return response?.success && response.result ? response.result : null;
}

/** POST /api/videos/:id/comments (top-level, or a reply with parentCommentId) */
export async function createComment(
  videoId: string,
  text: string,
  channelId: string,
  parentCommentId?: string,
  /** Turnstile token (hooks/useHumanCheck) when the account's first comment needs one */
  turnstileToken?: string,
): Promise<CreateCommentResult> {
  const safeVideoId = encodePathSegment(videoId);
  if (!safeVideoId || typeof text !== 'string') return { ok: false, error: 'failed' };
  const auth = await getServerAuthContext();
  if (!auth?.accessToken) return { ok: false, error: 'failed' };
  const safeChannelId = sanitizeHeaderValue(auth.channelId || channelId, 128);
  const safeTurnstile = sanitizeHeaderValue(turnstileToken, 2048);
  try {
    const response = await fetch(buildApiUrl(`/api/videos/${safeVideoId}/comments`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        // No channel: no header, the member comments as themselves
        ...(safeChannelId ? { channelId: safeChannelId } : {}),
        ...(safeTurnstile ? { 'X-Turnstile-Token': safeTurnstile } : {}),
      },
      body: JSON.stringify({ text, ...(parentCommentId ? { parentCommentId } : {}) }),
    });
    const json = (await response.json().catch(() => ({}))) as { success?: boolean; error?: string; code?: string; result?: { comment?: Comments } };
    if (response.ok && json.result?.comment) {
      return { ok: true, comment: json.result.comment };
    }
    logger.warn('[createComment] Rejected', { videoId, status: response.status, error: json.error });
    if (response.status === 403 && json.error === 'comments_disabled') return { ok: false, error: 'comments_disabled' };
    // Bot protection (api-videos middleware/bot-protection.ts)
    if (response.status === 403 && json.code === 'human_check_required') return { ok: false, error: 'human_check' };
    if (response.status === 429 && json.code === 'rate_limited') return { ok: false, error: 'rate_limited' };
    if (response.status === 404) return { ok: false, error: 'not_found' };
    return { ok: false, error: 'failed' };
  } catch (error) {
    logger.error('[createComment] Failed', { videoId, error });
    return { ok: false, error: 'failed' };
  }
}

export type ApproveResult = { ok: true } | { ok: false; current?: WaitingCommentText };

/** POST /api/videos/:id/comments/:cid/approve (video owner). `textVersion`: the text that was read; `current`: the writer changed it since, and nothing was published. */
export async function approveComment(videoId: string, commentId: string, textVersion?: string): Promise<ApproveResult> {
  const { data, errorBody } = await apiRequestServerResult<{ success: boolean }>({
    method: 'POST',
    url: buildApiUrl(`/api/videos/${encodeURIComponent(videoId)}/comments/${encodeURIComponent(commentId)}/approve${textVersion ? `?textVersion=${encodeURIComponent(textVersion)}` : ''}`),
    functionName: 'approveComment',
  }, async () => {
    const auth = await getServerAuthContext();
    return auth?.accessToken ? { channelId: auth.channelId || '', accessToken: auth.accessToken } : null;
  }, true);
  if (data?.success) return { ok: true };
  const refusal = errorBody as { error?: string; current?: WaitingCommentText } | undefined;
  return { ok: false, ...(refusal?.error === 'text_changed' && refusal.current ? { current: refusal.current } : {}) };
}
