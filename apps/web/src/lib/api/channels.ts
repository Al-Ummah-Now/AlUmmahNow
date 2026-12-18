'use server';

import {
  ApiResponse,
  ApiHeaders,
  ListQueryParams,
  ChannelCreateRequest,
  ChannelUpdateRequest,
  SubscriptionRequest,
  PaginationResponse
} from "./types";
import { apiRequestServer, apiRequestServerResult, buildApiUrl, buildQueryParams, type ApiResult } from "./api-client";
import { apiSegment } from "@/lib/security/safe-input";
import { getServerAuthContext } from "./server-auth";
import { Channel, VideoObject, Playlist } from "@al-ummah/shared-types";
import { logger } from '@/lib/logger-server';


/**
 * List channels
 * GET /api/channels
 */
export async function listChannels(
  params?: ListQueryParams,
  _headers?: ApiHeaders
): Promise<PaginationResponse<Channel> | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor
  });

  return apiRequestServer<PaginationResponse<Channel>>({
    method: 'GET',
    url: buildApiUrl(`/api/channels${queryString}`),
    functionName: 'listChannels'
  }, getServerAuthContext, false);
}

/**
 * List all publicly visible channels (channel directory)
 * GET /api/channels?scope=all
 *
 * Unlike listChannels, this is not narrowed to the signed-in user's own channels.
 * The API returns a top-level `cursor` for the next page ('' when there are no more).
 */
export async function listDirectoryChannels(
  params?: ListQueryParams
): Promise<{ data: Channel[]; cursor: string } | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor,
    scope: 'all'
  });

  const response = await apiRequestServer<{ data?: Channel[]; cursor?: string }>({
    method: 'GET',
    url: buildApiUrl(`/api/channels${queryString}`),
    functionName: 'listDirectoryChannels'
  }, getServerAuthContext, false);

  if (!response) {
    logger.warn('[listDirectoryChannels] Empty response', { cursor: params?.cursor });
    return null;
  }

  return { data: response.data ?? [], cursor: response.cursor ?? '' };
}

/**
 * List channels for the authenticated user
 * GET /api/channels (userId extracted from JWT token)
 */
export async function listUserChannels(
  params?: ListQueryParams
): Promise<PaginationResponse<Channel> | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor
  });

  return apiRequestServer<PaginationResponse<Channel>>({
    method: 'GET',
    url: buildApiUrl(`/api/channels${queryString}`),
    functionName: 'listUserChannels'
  }, getServerAuthContext, false);
}

/**
 * Get a channel by id
 * GET /api/channels/{id}
 */
export async function getChannelById(
  id: string,
  _headers?: ApiHeaders
): Promise<Channel | null> {
  return apiRequestServer<Channel>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${apiSegment(id)}`),
    functionName: 'getChannelById',
    expectedStatuses: [404],
  }, getServerAuthContext, false);
}

/**
 * Get a channel with its private fields (owner or admin)
 * GET /api/channels/{id}/owner
 */
export async function getChannelForOwner(id: string): Promise<Channel | null> {
  return apiRequestServer<Channel>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${encodeURIComponent(id)}/owner`),
    functionName: 'getChannelForOwner',
    expectedStatuses: [404],
  }, getServerAuthContext, true);
}

/**
 * Create a new channel
 * POST /api/channels
 */
export async function createChannel(
  data: ChannelCreateRequest,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<ApiResponse<{ channel: Channel }> | null> {
  return (await createChannelResult(data, headers)).data;
}

export async function createChannelResult(
  data: ChannelCreateRequest,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<ApiResult<ApiResponse<{ channel: Channel }>>> {
  return apiRequestServerResult<ApiResponse<{ channel: Channel }>>({
    method: 'POST',
    url: buildApiUrl('/api/channels'),
    body: data,
    functionName: 'createChannel'
  }, async () => ({
    
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Update a channel
 * PUT /api/channels/{id}
 */
export async function updateChannel(
  id: string,
  data: ChannelUpdateRequest,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<ApiResponse<{ channel: Channel }> | null> {
  return apiRequestServer<ApiResponse<{ channel: Channel }>>({
    method: 'PUT',
    url: buildApiUrl(`/api/channels/${apiSegment(id)}`),
    body: data,
    functionName: 'updateChannel'
  }, async () => ({
    
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Delete a channel
 * DELETE /api/channels/{id}
 */
export async function deleteChannel(
  id: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean } | null> {
  return apiRequestServer<{ success: boolean }>({
    method: 'DELETE',
    url: buildApiUrl(`/api/channels/${apiSegment(id)}`),
    functionName: 'deleteChannel'
  }, async () => ({
    
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

export interface SubscriptionStatusResponse {
  success: boolean;
  result?: {
    channelId: string;
    isSubscribed: boolean;
    subscriberCount: number;
  };
  error?: string;
}

/**
 * Resolve the subscriber channel: the session's active channel wins over a
 * caller-supplied id (which may be stale), so the API's channel ownership
 * check passes.
 */
async function subscriberAuthContext(fallbackChannelId?: string) {
  const auth = await getServerAuthContext();
  return {
    channelId: auth?.channelId || fallbackChannelId || '',
    accessToken: auth?.accessToken || '',
  };
}

/**
 * Subscribe to a channel
 * POST /api/channels/{id}/subscriptions
 */
export async function subscribeToChannel(
  channelId: string,
  data: SubscriptionRequest,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<SubscriptionStatusResponse | null> {
  return apiRequestServer<SubscriptionStatusResponse>({
    method: 'POST',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/subscriptions`),
    body: data,
    functionName: 'subscribeToChannel'
  }, () => subscriberAuthContext(headers?.channelId), true);
}

/**
 * Unsubscribe from a channel
 * DELETE /api/channels/{id}/subscriptions
 */
export async function unsubscribeFromChannel(
  channelId: string,
  headers?: Pick<ApiHeaders, 'channelId'>,
  /** 'all': every subscription the member has to the channel (as themselves and as their channels) */
  scope: 'identity' | 'all' = 'identity'
): Promise<SubscriptionStatusResponse | null> {
  return apiRequestServer<SubscriptionStatusResponse>({
    method: 'DELETE',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/subscriptions${scope === 'all' ? '?scope=all' : ''}`),
    functionName: 'unsubscribeFromChannel'
  }, () => subscriberAuthContext(headers?.channelId), true);
}

/**
 * Subscription status of the active account for a channel
 * GET /api/channels/{id}/subscriptions/status
 */
export async function getChannelSubscriptionStatus(
  channelId: string
): Promise<SubscriptionStatusResponse | null> {
  return apiRequestServer<SubscriptionStatusResponse>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/subscriptions/status`),
    functionName: 'getChannelSubscriptionStatus'
  }, () => subscriberAuthContext(), false);
}

export interface SubscriptionFeedResponse {
  success: boolean;
  data: VideoObject[];
  cursor: string | null;
  total: number;
}

/**
 * Videos from channels the active account is subscribed to (newest first)
 * GET /api/profile/subscriptions/feed
 */
export async function getSubscriptionFeed(
  params?: { limit?: number; cursor?: string | null }
): Promise<SubscriptionFeedResponse | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor || undefined,
  });

  return apiRequestServer<SubscriptionFeedResponse>({
    method: 'GET',
    url: buildApiUrl(`/api/profile/subscriptions/feed${queryString}`),
    functionName: 'getSubscriptionFeed'
  }, getServerAuthContext, true);
}

/**
 * Update channel avatar
 * PUT /api/channels/{id}/avatar
 */
export async function updateChannelAvatar(
  channelId: string,
  file: File,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<Channel | null> {
  const formData = new FormData();
  formData.append('photo', file);

  const authContext = await getServerAuthContext();

  logger.debug('[updateChannelAvatar] Auth context', {
    hasToken: !!authContext?.accessToken,
    tokenLength: authContext?.accessToken?.length,

    channelId: authContext?.channelId,
    headersChannelId: headers.channelId,
  });

  const requestHeaders = {
    'Authorization': `Bearer ${authContext?.accessToken || ''}`,
    'channelId': headers.channelId,
  };

  logger.debug('[updateChannelAvatar] Request headers', {
    hasAuth: requestHeaders.Authorization.length > 10,
    channelId: requestHeaders.channelId,
    
  });

  const response = await fetch(buildApiUrl(`/api/channels/${apiSegment(channelId)}/avatar`), {
    method: 'PUT',
    headers: requestHeaders,
    body: formData,
  });

  logger.debug('[updateChannelAvatar] Response', {
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
  });

  if (!response.ok) {
    const errorText = await response.text();
    logger.error('[updateChannelAvatar] Failed', {
      status: response.status,
      statusText: response.statusText,
      errorBody: errorText,
    });
    return null;
  }

  return response.json();
}

/**
 * Update channel cover
 * PUT /api/channels/{id}/cover
 */
export async function updateChannelCover(
  channelId: string,
  file: File,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<Channel | null> {
  const formData = new FormData();
  formData.append('photo', file);

  const authContext = await getServerAuthContext();

  logger.debug('[updateChannelCover] Auth context', {
    hasToken: !!authContext?.accessToken,
    tokenLength: authContext?.accessToken?.length,

    channelId: authContext?.channelId,
    headersChannelId: headers.channelId,
  });

  const requestHeaders = {
    'Authorization': `Bearer ${authContext?.accessToken || ''}`,
    'channelId': headers.channelId,
  };

  logger.debug('[updateChannelCover] Request headers', {
    hasAuth: requestHeaders.Authorization.length > 10,
    channelId: requestHeaders.channelId,
    
  });

  const response = await fetch(buildApiUrl(`/api/channels/${apiSegment(channelId)}/cover`), {
    method: 'PUT',
    headers: requestHeaders,
    body: formData,
  });

  logger.debug('[updateChannelCover] Response', {
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
  });

  if (!response.ok) {
    const errorText = await response.text();
    logger.error('[updateChannelCover] Failed', {
      status: response.status,
      statusText: response.statusText,
      errorBody: errorText,
    });
    return null;
  }

  return response.json();
}

/**
 * Get channel videos
 * GET /api/channels/{id}/videos
 */
export async function getChannelVideos(
  channelId: string,
  params?: ListQueryParams & { sort?: 'latest' | 'popular' | 'oldest' }
): Promise<PaginationResponse<VideoObject> | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor,
    sort: params?.sort
  });

  return apiRequestServer<PaginationResponse<VideoObject>>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/videos${queryString}`),
    functionName: 'getChannelVideos',
    expectedStatuses: [404],
  }, getServerAuthContext, false);
}

/**
 * Get channel shorts
 * GET /api/channels/{id}/shorts
 */
export async function getChannelShorts(
  channelId: string,
  params?: ListQueryParams
): Promise<PaginationResponse<VideoObject> | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor
  });

  return apiRequestServer<PaginationResponse<VideoObject>>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/shorts${queryString}`),
    functionName: 'getChannelShorts',
    expectedStatuses: [404],
  }, getServerAuthContext, false);
}

/**
 * Get channel live streams
 * GET /api/channels/{id}/live
 */
export async function getChannelLiveStreams(
  channelId: string,
  params?: ListQueryParams & { active?: boolean }
): Promise<PaginationResponse<VideoObject> | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor,
    active: params?.active
  });

  return apiRequestServer<PaginationResponse<VideoObject>>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/live${queryString}`),
    functionName: 'getChannelLiveStreams'
  }, getServerAuthContext, false);
}

/**
 * Get channel playlists
 * GET /api/channels/{id}/playlists
 */
export async function getChannelPlaylists(
  channelId: string,
  params?: ListQueryParams
): Promise<PaginationResponse<Playlist> | null> {
  const queryString = buildQueryParams({
    limit: params?.limit,
    cursor: params?.cursor
  });

  return apiRequestServer<PaginationResponse<Playlist>>({
    method: 'GET',
    url: buildApiUrl(`/api/channels/${apiSegment(channelId)}/playlists${queryString}`),
    functionName: 'getChannelPlaylists'
  }, getServerAuthContext, false);
}

/**
 * Get user's subscriptions (channels they're subscribed to)
 * GET /api/profile/subscriptions
 */
export async function getUserSubscriptions(
  params?: { page?: number; pageSize?: number }
): Promise<{
  success: boolean;
  data: Channel[];
  total: number;
  page: number;
  pageSize: number;
} | null> {
  const queryString = buildQueryParams({
    page: params?.page,
    pageSize: params?.pageSize
  });

  return apiRequestServer<{
    success: boolean;
    data: Channel[];
    total: number;
    page: number;
    pageSize: number;
  }>({
    method: 'GET',
    url: buildApiUrl(`/api/profile/subscriptions${queryString}`),
    functionName: 'getUserSubscriptions'
  }, getServerAuthContext, true);
}
