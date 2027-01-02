'use server';

import { audioTracksOf } from '@/lib/video/audio-tracks';
import type { PlaybackFailureCaptureInput } from '@/lib/video/manifest-capture';
import { VideoObject, VideoInfo } from "@/interfaces";
import { parseLimitRefusal, type LimitRefusal } from '@/lib/studio/limits';
import { loadRelated, readLastGoodShelf, RELATED_LIMIT, saveLastGoodShelf, toVideoInfo } from "@/lib/video/related";
import { PlayerOptions } from "@/components/VideoPagePlayer/interface";
import { playbackSourcesOf } from "@/lib/video/delivery";
import type { BulkEditRequest } from "@/lib/bulk-edit/form";
import {
  ApiResponse,
  PaginationResponse,
  VideoCreateRequest,
  ApiHeaders,
  ListQueryParams,
  CommentCreateRequest,
  CommentUpdateRequest,
  SearchFilters,
  RecommendationRequest
} from "./types";
import { isShort, type BatchUploadInitiateResponse } from "@al-ummah/shared-types";
import { apiRequestServer, apiRequestServerResult, buildApiUrl } from "./api-client";
import { apiSegment } from "@/lib/security/safe-input";
import { getServerAuthContext } from "./server-auth";
import { logger } from '@/lib/logger-server';
import { guestBlockHeaders, viewerBlockHeaders } from '@/lib/viewer-blocks/server';

/**
 * List Videos
 * GET /api/videos
 */
export async function listVideos(
  params?: ListQueryParams & {
    sortBy?: 'date' | 'views' | 'likes' | 'relevance';
    sortOrder?: 'asc' | 'desc';
    /** Only Shorts (`short`) or everything but Shorts (`video`) */
    format?: 'video' | 'short';
    /** Title contains this text (a page can come back short with a cursor: keep following it) */
    q?: string;
  },
  headers?: ApiHeaders
): Promise<PaginationResponse<VideoObject> | null> {
  const queryParams = new URLSearchParams();
  if (params?.limit) queryParams.append('limit', params.limit.toString());
  if (params?.cursor) queryParams.append('cursor', params.cursor);
  if (params?.channelId) queryParams.append('channelId', params.channelId);
  if (params?.format) queryParams.append('format', params.format);
  if (params?.q?.trim()) queryParams.append('q', params.q.trim());
  if (params?.sortBy) queryParams.append('sortBy', params.sortBy);
  if (params?.sortOrder) queryParams.append('sortOrder', params.sortOrder);

  return apiRequestServer<PaginationResponse<VideoObject>>({
    method: 'GET',
    url: buildApiUrl(`/api/videos?${queryParams.toString()}`),
    functionName: 'listVideos'
  }, async () => ({
    channelId: headers?.channelId || '',
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), false);
}

/**
 * Get a single video by id
 * GET /api/videos/{id}
 */
export async function getVideoById(
  id: string,
  headers?: ApiHeaders,
  /** edit: return the stored settings and the current thumbnail for the editor */
  purpose?: 'edit'
): Promise<VideoObject | null> {
  try {
    return await apiRequestServer<VideoObject>({
      method: 'GET',
      url: buildApiUrl(`/api/videos/${apiSegment(id)}${purpose === 'edit' ? '?for=edit' : ''}`),
      functionName: 'getVideoById',
      expectedStatuses: [404],
    }, async () => ({
      channelId: headers?.channelId || '',
      accessToken: (await getServerAuthContext())?.accessToken || '',
    }), false);
  } catch {
    return null;
  }
}

/**
 * Create a new Video
 * POST /api/videos
 */
export async function createVideo(
  data: VideoCreateRequest,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<ApiResponse<{ video: VideoObject }> | null> {
  try {
    logger.debug('[createVideo] Creating video', { data });

    return apiRequestServer<ApiResponse<{ video: VideoObject }>>(
      {
        method: 'POST',
        url: buildApiUrl('/api/videos'),
        body: data,
        functionName: 'createVideo',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
  } catch (error) {
    logger.error('createVideo error:', error);
    return null;
  }
}

/**
 * Update a Video
 * PUT /api/videos/{id}
 */
export async function updateVideo(
  videoId: string,
  data: Omit<Partial<VideoCreateRequest>, 'category'> & { category?: VideoCreateRequest['category'] | null; expectedPlaceholderTitle?: string },
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean; result?: { video: VideoObject }; error?: string; code?: string } | null> {
  try {
    logger.debug('[updateVideo] Updating video', { videoId, data });

    const response = await apiRequestServerResult<{ success: boolean; result?: { video: VideoObject }; error?: string }>(
      {
        method: 'PUT',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}`),
        body: data,
        functionName: 'updateVideo',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
    if (response.data) return response.data;
    // A refusal keeps its code (thumbnail_shape: the picked thumbnail isn't the video's shape)
    const body = (response.errorBody ?? null) as { error?: string; code?: string } | null;
    return body ? { success: false, error: body.error, code: body.code } : null;
  } catch (error) {
    logger.error('updateVideo error:', error);
    return null;
  }
}

/**
 * Delete a Video
 * DELETE /api/videos/{id}
 */
export async function deleteVideo(
  videoId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<ApiResponse<{ success: boolean }> | null> {
  try {
    logger.debug('[deleteVideo] Attempting to delete video:', { videoId });

    return apiRequestServer<ApiResponse<{ success: boolean }>>(
      {
        method: 'DELETE',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}`),
        functionName: 'deleteVideo',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
  } catch (error) {
    logger.error('deleteVideo error:', error);
    return null;
  }
}

/**
 * Bulk Delete Videos
 * POST /api/videos/bulk-delete
 */
export async function bulkDeleteVideos(
  videoIds: string[],
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{
  success: boolean;
  results: Array<{
    videoId: string;
    success: boolean;
    error?: string;
  }>;
  summary: {
    total: number;
    succeeded: number;
    failed: number;
  };
} | null> {
  try {
    logger.debug('[bulkDeleteVideos] Attempting to delete videos:', { count: videoIds.length, videoIds });

    return apiRequestServer<{
      success: boolean;
      results: Array<{ videoId: string; success: boolean; error?: string }>;
      summary: { total: number; succeeded: number; failed: number };
    }>(
      {
        method: 'POST',
        url: buildApiUrl('/api/videos/bulk-delete'),
        body: { videoIds },
        functionName: 'bulkDeleteVideos',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
  } catch (error) {
    logger.error('bulkDeleteVideos error:', error);
    return null;
  }
}

/** Per-video result of a bulk edit or its undo. */
export interface BulkEditOutcome {
  videoId: string;
  success: boolean;
  changed?: boolean;
  replayed?: boolean;
  code?: string;
  error?: string;
}

export interface BulkEditResponse {
  success: boolean;
  code?: string;
  operationId?: string;
  results: BulkEditOutcome[];
  summary: { total: number; succeeded: number; failed: number };
}

/**
 * Bulk edit of videos: PATCH /api/videos/bulk. `changes` apply to every
 * video; `perVideo` carries the values that differ (renamed titles). The
 * same `operationId` on every batch of one edit makes retries safe and lets
 * one undo cover them all.
 */
export async function bulkEditVideos(
  input: {
    ids: string[];
    operationId?: string;
    changes: Record<string, unknown>;
    perVideo?: Record<string, { title?: { en?: string; ar?: string }; description?: { en?: string; ar?: string }; translation?: BulkEditRequest['translation']; swap?: BulkEditRequest['swap'] }>;
  },
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<BulkEditResponse | null> {
  try {
    logger.debug('[bulkEditVideos] Editing videos', { count: input.ids.length, operationId: input.operationId, fields: Object.keys(input.changes), titles: Object.keys(input.perVideo ?? {}).length });
    const res = await apiRequestServerResult<BulkEditResponse>(
      {
        method: 'PATCH',
        url: buildApiUrl('/api/videos/bulk'),
        body: input,
        functionName: 'bulkEditVideos',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
    if (res.data) return res.data;
    const errCode = (res.errorBody as { code?: string } | undefined)?.code;
    if (errCode === 'terms_required') {
      return {
        success: false,
        code: 'terms_required',
        results: input.ids.map((videoId) => ({ videoId, success: false, code: 'terms_required' })),
        summary: { total: input.ids.length, succeeded: 0, failed: input.ids.length },
      };
    }
    return null;
  } catch (error) {
    logger.error('bulkEditVideos error:', error);
    return null;
  }
}

/** Undo of one bulk edit (24 hours): POST /api/videos/bulk/undo. */
export async function undoBulkEdit(
  operationId: string,
  ids: string[],
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<BulkEditResponse | null> {
  try {
    logger.debug('[undoBulkEdit] Undoing bulk edit', { operationId, count: ids.length });
    const res = await apiRequestServerResult<BulkEditResponse>(
      {
        method: 'POST',
        url: buildApiUrl('/api/videos/bulk/undo'),
        body: { operationId, ids },
        functionName: 'undoBulkEdit',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
    if (res.data) return res.data;
    const errCode = (res.errorBody as { code?: string } | undefined)?.code;
    if (errCode === 'terms_required') {
      return {
        success: false,
        code: 'terms_required',
        results: ids.map((videoId) => ({ videoId, success: false, code: 'terms_required' })),
        summary: { total: ids.length, succeeded: 0, failed: ids.length },
      };
    }
    return null;
  } catch (error) {
    logger.error('undoBulkEdit error:', error);
    return null;
  }
}

/** Older call shape (visibility, category, tags), kept for the existing bulk dialog. */
export async function bulkUpdateVideos(
  videoIds: string[],
  changes: { isPublic?: boolean; category?: string | null; addTags?: string[]; removeTags?: string[] },
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<BulkEditResponse | null> {
  return bulkEditVideos({ ids: videoIds, changes }, headers);
}

/**
 * Comment auth: the session's active channel wins over a caller-supplied id
 * (which may be a profile id), so api-videos' channel ownership check passes.
 */
async function commentAuthContext(fallbackChannelId?: string) {
  const auth = await getServerAuthContext();
  return {
    channelId: auth?.channelId || fallbackChannelId || '',
    accessToken: auth?.accessToken || '',
  };
}

/** api-videos comment create/update response: { success, result: { comment } } */
export interface CommentMutationResponse {
  success: boolean;
  result?: { comment: import('@/interfaces').Comments };
  error?: string;
}

export interface CommentReactionResponse {
  success: boolean;
  result?: {
    commentId: string;
    likesCount: number;
    /** Always 0: comment dislikes are hidden (2026-11-12) */
    dislikesCount: number;
    isLiked: boolean;
    /** Always false: comment dislikes are hidden (2026-11-12) */
    isDisliked: boolean;
  };
  error?: string;
}

export interface CommentListResponse {
  success: boolean;
  result?: {
    comments: import('@/interfaces').Comments[];
    nextCursor: string | null;
    total: number;
  };
  error?: string;
}

/**
 * List comments for a video (pinned first, then newest first)
 * GET /api/videos/{id}/comments
 */
export async function listVideoComments(
  videoId: string,
  params?: { limit?: number; cursor?: string | null }
): Promise<CommentListResponse | null> {
  const query = new URLSearchParams();
  if (params?.limit) query.set('limit', String(params.limit));
  if (params?.cursor) query.set('cursor', params.cursor);
  const qs = query.toString();

  return apiRequestServer<CommentListResponse>(
    {
      method: 'GET',
      url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/comments${qs ? `?${qs}` : ''}`),
      functionName: 'listVideoComments',
    },
    async () => {
      const auth = await getServerAuthContext();
      // Anonymous viewers get a public listing without reaction flags
      return auth?.accessToken ? { channelId: auth.channelId || '', accessToken: auth.accessToken } : null;
    },
    false
  );
}

/**
 * Create a new comment for a video
 * POST /api/videos/{id}/comments
 */
export async function createVideoComment(
  videoId: string,
  data: CommentCreateRequest,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<CommentMutationResponse | null> {
  try {
    logger.debug('[createVideoComment] Creating comment', { videoId });

    return apiRequestServer<CommentMutationResponse>(
      {
        method: 'POST',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/comments`),
        body: { text: data.content, content: data.content },
        functionName: 'createVideoComment',
      },
      () => commentAuthContext(headers?.channelId),
      true
    );
  } catch (error) {
    logger.error('createVideoComment error:', error);
    return null;
  }
}

/**
 * Update a comment for a video
 * PUT /api/videos/{id}/comments/{cid}
 */
export async function updateVideoComment(
  videoId: string,
  commentId: string,
  data: CommentUpdateRequest,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<CommentMutationResponse | null> {
  try {
    logger.debug('[updateVideoComment] Updating comment', { videoId, commentId });

    return apiRequestServer<CommentMutationResponse>(
      {
        method: 'PUT',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/comments/${apiSegment(commentId)}`),
        body: { text: data.content, content: data.content },
        functionName: 'updateVideoComment',
      },
      () => commentAuthContext(headers?.channelId),
      true
    );
  } catch (error) {
    logger.error('updateVideoComment error:', error);
    return null;
  }
}

/**
 * Delete a comment for a video
 * DELETE /api/videos/{id}/comments/{cid}
 */
export async function deleteVideoComment(
  videoId: string,
  commentId: string,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<{ success: boolean } | null> {
  try {
    logger.debug('[deleteVideoComment] Deleting comment', { videoId, commentId });

    return apiRequestServer<{ success: boolean }>(
      {
        method: 'DELETE',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/comments/${apiSegment(commentId)}`),
        functionName: 'deleteVideoComment',
      },
      () => commentAuthContext(headers?.channelId),
      true
    );
  } catch (error) {
    logger.error('deleteVideoComment error:', error);
    return null;
  }
}

/**
 * Like a video
 * POST /api/videos/{id}/likes
 */
export async function likeVideo(
  videoId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean } | null> {
  try {
    logger.debug('[likeVideo] Liking video', { videoId });

    return apiRequestServer<{ success: boolean }>(
      {
        method: 'POST',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/likes`),
        functionName: 'likeVideo',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
  } catch (error) {
    logger.error('likeVideo error:', error);
    return null;
  }
}

/**
 * Unlike a video
 * DELETE /api/videos/{id}/likes
 */
export async function unlikeVideo(
  videoId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean } | null> {
  try {
    logger.debug('[unlikeVideo] Unliking video', { videoId });

    return apiRequestServer<{ success: boolean }>(
      {
        method: 'DELETE',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/likes`),
        functionName: 'unlikeVideo',
      },
      async () => ({
        channelId: headers.channelId,
        accessToken: (await getServerAuthContext())?.accessToken || '',
      }),
      true
    );
  } catch (error) {
    logger.error('unlikeVideo error:', error);
    return null;
  }
}

/**
 * Like a comment
 * POST /api/videos/{id}/comments/{cid}/likes
 */
export async function likeVideoComment(
  videoId: string,
  commentId: string,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<CommentReactionResponse | null> {
  try {
    logger.debug('[likeVideoComment] Liking comment', { videoId, commentId });

    return apiRequestServer<CommentReactionResponse>(
      {
        method: 'POST',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/comments/${apiSegment(commentId)}/likes`),
        functionName: 'likeVideoComment',
      },
      () => commentAuthContext(headers?.channelId),
      true
    );
  } catch (error) {
    logger.error('likeVideoComment error:', error);
    return null;
  }
}

/**
 * Unlike a comment
 * DELETE /api/videos/{id}/comments/{cid}/likes
 */
export async function unlikeVideoComment(
  videoId: string,
  commentId: string,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<CommentReactionResponse | null> {
  try {
    logger.debug('[unlikeVideoComment] Unliking comment', { videoId, commentId });

    return apiRequestServer<CommentReactionResponse>(
      {
        method: 'DELETE',
        url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/comments/${apiSegment(commentId)}/likes`),
        functionName: 'unlikeVideoComment',
      },
      () => commentAuthContext(headers?.channelId),
      true
    );
  } catch (error) {
    logger.error('unlikeVideoComment error:', error);
    return null;
  }
}

/**
 * Advanced Search Videos
 * GET /api/videos with advanced filters
 */
export async function searchVideos(
  query: string,
  filters?: SearchFilters & {
    channelIds?: string[];
    durationFilter?: 'all' | 'short' | 'standard' | 'live';
    scheduleFilter?: 'all' | 'scheduled' | 'published';
    isOwner?: boolean;
  },
  params?: ListQueryParams,
  headers?: ApiHeaders
): Promise<PaginationResponse<VideoObject> | null> {
  try {
    const queryParams = new URLSearchParams();

    // Basic search
    if (query.trim()) {
      queryParams.append('q', query);
    }

    // Pagination
    if (params?.limit) queryParams.append('limit', params.limit.toString());
    if (params?.cursor) queryParams.append('cursor', params.cursor);

    // Advanced filters
    if (filters) {
      if (filters.category) queryParams.append('category', filters.category);
      if (filters.language && filters.language !== 'all') {
        queryParams.append('language', filters.language);
      }
      if (filters.dateFrom) queryParams.append('dateFrom', filters.dateFrom);
      if (filters.dateTo) queryParams.append('dateTo', filters.dateTo);
      if (filters.duration && filters.duration !== 'all') {
        queryParams.append('duration', filters.duration);
      }
      if (filters.sortBy) queryParams.append('sortBy', filters.sortBy);
      if (filters.sortOrder) queryParams.append('sortOrder', filters.sortOrder);

      // New filter parameters
      if (filters.channelIds && filters.channelIds.length > 0) {
        queryParams.append('channelIds', filters.channelIds.join(','));
      }
      if (filters.durationFilter && filters.durationFilter !== 'all') {
        queryParams.append('durationFilter', filters.durationFilter);
      }
      if (filters.scheduleFilter && filters.scheduleFilter !== 'all') {
        queryParams.append('scheduleFilter', filters.scheduleFilter);
      }
      if (filters.isOwner !== undefined) {
        queryParams.append('isOwner', filters.isOwner.toString());
      }
    }

    const fullUrl = buildApiUrl(`/api/videos/search?${queryParams.toString()}`);

    // Get auth token for authenticated searches (e.g., isOwner filter)
    const authContext = await getServerAuthContext();
    const accessToken = authContext?.accessToken;

    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(headers?.channelId && { 'channelId': headers.channelId }),
      ...(accessToken ? { 'Authorization': `Bearer ${accessToken}` } : await guestBlockHeaders()),
    };

    logger.debug('[searchVideos] Making request:', {
      url: fullUrl,
      queryParams: queryParams.toString(),
      headers: requestHeaders,
      filters
    });

    const response = await fetch(fullUrl, {
      method: 'GET',
      headers: requestHeaders,
    });

    logger.debug('[searchVideos] Response status:', response.status);

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('[searchVideos] Error response:', errorText);
      throw new Error(`Error searching videos: ${response.statusText}`);
    }

    const result = await response.json();
    logger.debug('[searchVideos] Response data:', {
      dataLength: result?.data?.length || 0,
      cursor: result?.cursor,
      fullResult: result
    });

    return result;
  } catch (error) {
    logger.error('searchVideos error:', error);

    // Fallback to basic search for backward compatibility
    if (query.trim()) {
      return listVideos({ ...params }, headers);
    }

    return null;
  }
}

async function discoveryHeaders(): Promise<Record<string, string>> {
  // The token, or a guest's blocks: api-videos leaves blocked channels out (wiki AUN-VIEWER-BLOCKS)
  return { 'Content-Type': 'application/json', ...(await viewerBlockHeaders()) };
}

/**
 * Get Trending Content
 * GET /api/trending
 * Returns an empty list when there is no trending activity or the API is unavailable.
 */
export async function getTrendingVideos(
  period: 'hour' | 'day' | 'week' | 'month' = 'day',
  category?: string,
  limit: number = 20,
  language?: string
): Promise<VideoObject[]> {
  return (await requestTrendingVideos(period, category, limit, language)) ?? [];
}

/** GET /api/trending: the list (empty when nothing is trending), or undefined when the request failed. */
async function requestTrendingVideos(
  period: 'hour' | 'day' | 'week' | 'month',
  category: string | undefined,
  limit: number,
  language?: string
): Promise<VideoObject[] | undefined> {
  try {
    const queryParams = new URLSearchParams({
      period,
      limit: limit.toString()
    });

    if (category) {
      queryParams.append('category', category);
    }
    if (language) {
      queryParams.append('language', language);
    }

    const response = await fetch(
      buildApiUrl(`/api/trending?${queryParams.toString()}`),
      { method: 'GET', headers: await discoveryHeaders() }
    );

    if (!response.ok) {
      logger.warn('[getTrendingVideos] API error', { status: response.status });
      return undefined;
    }

    const data = await response.json() as { videos?: VideoObject[], data?: VideoObject[] };
    return data.data || data.videos || [];
  } catch (error) {
    logger.error('[getTrendingVideos] Request failed', { error });
    return undefined;
  }
}

/**
 * Trending with what the list is right now (wiki E07 "Discovery ranking"): `label` is the ranking's
 * heading key (with no viewer signal yet it reads new_this_week), null from an API without it.
 * `language` filters to videos in that language (Explore's content language).
 */
export async function getTrendingRail(
  period: 'day' | 'week' | 'month',
  language?: string,
  limit = 12,
): Promise<{ videos: VideoObject[]; label: string | null }> {
  try {
    const query = new URLSearchParams({ period, limit: String(limit) });
    if (language) query.append('language', language);
    const response = await fetch(buildApiUrl(`/api/trending?${query.toString()}`), { method: 'GET', headers: await discoveryHeaders() });
    if (!response.ok) {
      logger.warn('[getTrendingRail] API error', { status: response.status });
      return { videos: [], label: null };
    }
    const data = (await response.json()) as { data?: VideoObject[]; rail?: { label?: unknown } };
    return { videos: data.data ?? [], label: typeof data.rail?.label === 'string' ? data.rail.label : null };
  } catch (error) {
    logger.error('[getTrendingRail] Request failed', { error });
    return { videos: [], label: null };
  }
}

/**
 * Get Recommended Videos
 * GET /api/recommendations
 * Sends the session token (when signed in) so the API can use watch history.
 */
export async function getRecommendedVideos(
  request: RecommendationRequest,
  headers?: ApiHeaders
): Promise<VideoObject[]> {
  return (await requestRecommendedVideos(request, headers)) ?? [];
}

/** GET /api/recommendations: the list (empty when there are none), or undefined when the request failed. */
async function requestRecommendedVideos(
  request: RecommendationRequest,
  headers?: ApiHeaders
): Promise<VideoObject[] | undefined> {
  try {
    const queryParams = new URLSearchParams();

    if (request.videoId) queryParams.append('videoId', request.videoId);
    if (request.limit) queryParams.append('limit', request.limit.toString());
    if (request.excludeWatched) queryParams.append('excludeWatched', 'true');

    const response = await fetch(
      buildApiUrl(`/api/recommendations?${queryParams.toString()}`),
      {
        method: 'GET',
        headers: {
          ...(await discoveryHeaders()),
          ...(headers?.channelId && { 'channelId': headers.channelId }),
        },
      }
    );

    if (!response.ok) {
      logger.warn('[getRecommendedVideos] API error', { status: response.status });
      return undefined;
    }

    const data = await response.json() as { videos?: VideoObject[], data?: VideoObject[] };
    return data.data || data.videos || [];
  } catch (error) {
    logger.error('[getRecommendedVideos] Request failed', { error });
    return undefined;
  }
}

/**
 * Initiate video upload - Create video record and get upload URL with TUS support
 * POST /api/videos/upload/initiate
 */
export async function initiateVideoUploadApi(
  metadata: {
    title: string;
    titleLocalized?: Record<string, string>;
    description?: string;
    descriptionLocalized?: Record<string, string>;
    isPublic?: boolean;
    isDraft?: boolean;
    tags?: string;
    /** Upload as Short / as video; 'auto' detects it */
    format?: 'auto' | 'short' | 'video';
    fileSize: number;
    mimeType: string;
  },
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{
  success: boolean;
  result?: {
    videoId: string;
    tusEndpoint: string;
    tusHeaders: {
      AuthorizationSignature: string;
      AuthorizationExpire: string;
      LibraryId: string;
      VideoId: string;
    };
    expiresAt: string;
    chunkSize: number;
    resumable: boolean;
    uploadUrl?: string;
    libraryId?: number;
    status?: string;
    message?: string;
  };
  error?: string;
  limit?: LimitRefusal;
} | null> {
  let refusal: LimitRefusal | null = null;
  const result = await apiRequestServer<{
    success: boolean;
    result?: {
      videoId: string;
      tusEndpoint: string;
      tusHeaders: {
        AuthorizationSignature: string;
        AuthorizationExpire: string;
        LibraryId: string;
        VideoId: string;
      };
      expiresAt: string;
      chunkSize: number;
      resumable: boolean;
      uploadUrl?: string;
      libraryId?: number;
      status?: string;
      message?: string;
    };
    error?: string;
  }>({
    method: 'POST',
    url: buildApiUrl('/api/videos/upload/initiate'),
    body: metadata,
    functionName: 'initiateVideoUploadApi',
    onFailure: (status, text) => { refusal = parseLimitRefusal(status, text); },
  }, async () => ({
    
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
  return result ?? (refusal ? { success: false, limit: refusal } : null);
}

/**
 * Complete video upload after file has been uploaded to Bunny.net
 * POST /api/videos/upload/complete
 */
export async function completeVideoUploadApi(
  videoId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>,
  fileSize?: number,
  duration?: number
): Promise<{
  success: boolean;
  result?: {
    videoId: string;
    status: string;
    message: string;
  };
  error?: string;
} | null> {
  return apiRequestServer<{
    success: boolean;
    result?: {
      videoId: string;
      status: string;
      message: string;
    };
    error?: string;
  }>({
    method: 'POST',
    url: buildApiUrl('/api/videos/upload/complete'),
    body: { videoId, fileSize, duration },
    functionName: 'completeVideoUploadApi'
  }, async () => ({
    
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Initiate batch video upload - Create multiple video records, each with a TUS proxy session
 * POST /api/videos/upload/batch/initiate
 */
export async function initiateBatchUploadApi(
  request: {
    videos: Array<{
      title: string;
      description?: string;
      fileSize: number;
      mimeType: string;
      isPublic: boolean;
      tags?: string;
    }>;
    sharedMetadata?: {
      channelId?: string;
      category?: string;
      isPublic?: boolean;
    };
  },
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<BatchUploadInitiateResponse | null> {
  return apiRequestServer<BatchUploadInitiateResponse>({
    method: 'POST',
    url: buildApiUrl('/api/videos/upload/batch/initiate'),
    body: request,
    functionName: 'initiateBatchUploadApi'
  }, async () => ({
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Get video upload status
 * GET /api/videos/{id}/upload-status
 */
export async function getVideoUploadStatusApi(
  videoId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{
  success: boolean;
  result?: {
    videoId: string;
    status: 'uploading' | 'processing' | 'ready' | 'failed' | 'deleted';
    progress: number;
    message?: string;
    encodingStatus?: {
      isProcessing: boolean;
      encodingProgress: number;
      availableResolutions: string[];
    };
  };
  error?: string;
} | null> {
  return apiRequestServer<{
    success: boolean;
    result?: {
      videoId: string;
      status: 'uploading' | 'processing' | 'ready' | 'failed' | 'deleted';
      progress: number;
      message?: string;
      encodingStatus?: {
        isProcessing: boolean;
        encodingProgress: number;
        availableResolutions: string[];
      };
    };
    error?: string;
  }>({
    method: 'GET',
    url: buildApiUrl(`/api/videos/${apiSegment(videoId)}/upload-status`),
    functionName: 'getVideoUploadStatusApi'
  }, async () => ({
    
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

// Helper functions that use the video API functions

export async function fetchVideoById(vid: string): Promise<PlayerOptions | undefined> {
    if (!vid) return undefined;

    try {
        logger.debug('[fetchVideoById] Fetching video:', vid);
        const video = await getVideoById(vid);
        logger.debug('[fetchVideoById] API response:', video);

        if (!video) {
            throw new Error('Video not found');
        }

        const playerOptions = {
            id: video.id,
            title: video.title,
            titleLocalized: video.titleLocalized,
            captionSources: video.captionSources,
            description: video.description || '',
            channel: video.channel,
            channelName: video.channelName,
            channelNameLocalized: video.channelNameLocalized,
            publishedAt: video.publishedAt,
            importedFrom: (video as { importedFrom?: PlayerOptions['importedFrom'] }).importedFrom ?? null,
            sourceVideo: (video as { sourceVideo?: PlayerOptions['sourceVideo'] }).sourceVideo ?? undefined,
            isLive: video.isLive === true,
            isPublic: video.isPublic,
            isUnlisted: video.isUnlisted === true,
            allowDownloads: video.allowDownloads,
            contentUrl: video.contentUrl,
            channelAvatar: video.channelAvatarUrl,
            channelVerified: video.channelIsVerified === true,
            collaborators: (video as { collaborators?: PlayerOptions['collaborators'] }).collaborators,
            madeForKids: (video as { madeForKids?: boolean }).madeForKids === true,
            adsAllowed: (video as { adsAllowed?: boolean }).adsAllowed === true,
            channelCover: video.channelCoverUrl,
            url: video.videoUrl,
            playUrl: video.playUrl,
            poster: video.thumbnailUrl,
            views: `${video.views || 0}`,
            dateCreated: new Date(video.dateCreated ?? ''),
            autoplay: false,
            type: "video/mp4",
            width: video.width,
            height: video.height,
            duration: video.duration,
            format: video.format,
            // The API computes it with the shared rule; derive it for older responses
            isShort: typeof video.isShort === 'boolean' ? video.isShort : isShort(video),
            availableResolutions: video.availableResolutions,
            likesCount: video.likesCount,
            commentsCount: video.commentsCount,
            userId: video.userId,
            channelId: video.channelId,
            likes: (video.likes || []).map(({ userId, channelId }) => ({ userId, channelId })),
            uploadStatus: (video as { uploadStatus?: PlayerOptions['uploadStatus'] }).uploadStatus,
            processingIssueKind: (video as { processingIssueKind?: PlayerOptions['processingIssueKind'] }).processingIssueKind,
            processingIssueCode: (video as { processingIssue?: { code?: string }; processingIssueCode?: string }).processingIssue?.code
                ?? (video as { processingIssueCode?: string }).processingIssueCode,
            delivery: (video as { delivery?: PlayerOptions['delivery'] }).delivery,
            sources: playbackSourcesOf((video as { sources?: unknown }).sources),
            hasChapters: (video as { hasChapters?: boolean }).hasChapters === true,
            ...(audioTracksOf((video as { audioTracks?: unknown }).audioTracks).length ? { audioTracks: audioTracksOf((video as { audioTracks?: unknown }).audioTracks) } : {}),
        };

        logger.debug('[fetchVideoById] Mapped to PlayerOptions:', playerOptions);
        return playerOptions;
    } catch (error) {
        logger.error('[fetchVideoById] Error:', error);
        return undefined;
    }
}

/**
 * Related videos for the watch page (Epic 7.3): recommendations for `videoId`,
 * topped up from the general feed, without the current video. If those stay
 * empty after a retry: trending, then the last shelf this tab loaded.
 *
 * Resolves an empty list when the API answered with nothing to show; rejects
 * with RelatedUnavailableError when no source could be reached (#1552).
 */
export async function fetchRelatedVideos(videoId: string): Promise<VideoInfo[]> {
    let recommendedCount = 0;
    // Each source resolves undefined when its request failed, so a failure is not mistaken for an empty answer
    const related = await loadRelated(videoId, {
        recommended: async () => {
            const recommended = await requestRecommendedVideos({ videoId, limit: RELATED_LIMIT });
            recommendedCount = recommended?.length ?? 0;
            return recommended?.map(v => toVideoInfo(v as never));
        },
        feed: () => fetchVideos(null),
        lastResort: [
            // The widest period: a quiet day must not leave the shelf empty.
            async () => (await requestTrendingVideos('month', undefined, RELATED_LIMIT))?.map(v => toVideoInfo(v as never)),
            // A remembered shelf is not an answer from the API: none remembered is no answer
            async () => {
                const saved = readLastGoodShelf();
                return saved.length > 0 ? saved : undefined;
            },
        ],
    });
    saveLastGoodShelf(related);
    logger.debug('[fetchRelatedVideos] Related shelf', { videoId, recommended: recommendedCount, total: related.length });
    return related;
}

export async function fetchVideos(cursor: string | null = null): Promise<VideoInfo[] | undefined> {
    try {
        const result = await listVideos({
            limit: 15,
            cursor: cursor || undefined
        }, undefined);

        if (!result) {
            throw new Error('Failed to fetch videos');
        }

        return result.data.map((video) => ({
            id: video.id,
            title: video.title,
            // Every language, so an Arabic page shows Arabic titles and channel names (the related
            // shelf tops up from this list; those rows read in English, #1513)
            ...(video.titleLocalized ? { titleLocalized: video.titleLocalized } : {}),
            description: video.description,
            channel: video.channel,
            channelId: video.channelId,
            channelName: video.channelName,
            ...(video.channelNameLocalized ? { channelNameLocalized: video.channelNameLocalized } : {}),
            ...(video.collaborators ? { collaborators: video.collaborators } : {}),
            ...(video.channelAvatarUrl ? { channelAvatarUrl: video.channelAvatarUrl } : {}),
            thumbnail: video.thumbnailUrl,
            duration: video.duration,
            video: video.videoUrl,
            views: `${video.views || 0}`,
            width: video.width,
            height: video.height,
            availableResolutions: video.availableResolutions,
            publishedAt: video.publishedAt,
            dateCreated: new Date(video.dateCreated ?? ''),
            dateModified: new Date(video.dateModified),
            likesCount: video.likesCount,
            dislikesCount: video.dislikesCount,
            commentsCount: video.commentsCount,
        }));

    } catch (error) {
        logger.error('[fetchVideos] Error:', error instanceof Error ? error.message : String(error));
        return undefined;
    }
}

/** `format: 'video'` leaves the Shorts out (Home, which has them in a row of their own) */
export async function fetchVideosWithPagination(cursor: string | null = null, format?: 'video'): Promise<PaginationResponse<VideoObject> | null> {
    try {
        const result = await listVideos({
            limit: 15,
            cursor: cursor || undefined,
            format: format === 'video' ? format : undefined
        }, undefined);
        return result;
    } catch (error) {
        logger.error('[fetchVideosWithPagination] Error:', error instanceof Error ? error.message : String(error));
        return null;
    }
}

/**
 * The player's fallback when the URL the API chose (R2) fails: the API decides again without R2,
 * logs and counts `reason`, and returns Bunny's URL (GET /api/videos/:id/playback, epic #687).
 * `anonymous`: embeds never act as the viewer (lib/embed/content.ts).
 */
export async function fetchFallbackPlayback(
  id: string,
  reason: string,
  anonymous = false,
  exclude: readonly string[] = ['r2'],
  /** The failed manifest request and the CDN's answer (lib/video/manifest-capture.ts); scrubbed again by the API */
  capture?: PlaybackFailureCaptureInput | null,
): Promise<{ playUrl?: string; thumbnailUrl?: string; delivery?: { source: string }; sources?: unknown } | null> {
  const failed = exclude.filter((p) => /^[a-z0-9]{1,16}$/.test(p)).slice(0, 8);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || !/^[a-z0-9_]{1,32}$/.test(reason) || !failed.length) return null;
  // The API sees this Worker, not the viewer: it is told the browser's user agent to know a viewer from a bot
  const viewer = await viewerHeaders();
  const status = capture?.response?.status;
  return apiRequestServer<{ playUrl?: string; thumbnailUrl?: string; delivery?: { source: string }; sources?: unknown }>({
    method: 'POST',
    url: buildApiUrl(`/api/videos/${encodeURIComponent(id)}/playback`),
    body: {
      exclude: failed.join(','),
      reason,
      ...(typeof status === 'number' && status >= 100 && status <= 599 ? { status } : {}),
      ...(capture && JSON.stringify(capture).length <= 12_000 ? { capture } : {}),
    },
    ...(Object.keys(viewer).length ? { headers: viewer } : {}),
    functionName: 'fetchFallbackPlayback',
    timeoutMs: 8000,
  }, async () => (anonymous ? null : { accessToken: (await getServerAuthContext())?.accessToken || '' }), false);
}

/**
 * Who called this Server Action, for the API's viewer/bot split: the browser's user agent (capped)
 * and Cloudflare's verified-bot category for that request (e.g. "Page Preview"), if any. No IP.
 */
async function viewerHeaders(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    const { headers } = await import('next/headers');
    const ua = (await headers()).get('user-agent');
    if (ua) out['X-AUN-Viewer-UA'] = ua.slice(0, 300);
  } catch {
    /* outside a request */
  }
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const category = (await getCloudflareContext({ async: true })).cf?.verifiedBotCategory;
    if (typeof category === 'string' && /^[A-Za-z0-9 &()/-]{1,60}$/.test(category)) out['X-AUN-Viewer-Bot'] = category;
  } catch {
    /* next dev without the Workers context */
  }
  return out;
}
