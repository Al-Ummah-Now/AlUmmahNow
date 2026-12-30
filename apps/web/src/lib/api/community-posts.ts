'use server';

import {
  CommunityPost,
  ListCommunityPostsParams,
  ListCommunityPostsResponse,
  VoteOnPollRequest,
  VoteOnPollResponse,
  LikePostResponse,
  CreateCommunityPostRequest,
  UpdateCommunityPostRequest,
  type PostMedia,
  type CommunityFileTooLargeBody,
  COMMUNITY_FILE_TOO_LARGE,
} from "@al-ummah/shared-types";
import { apiRequestServer, apiRequestServerResult, buildApiUrl, buildQueryParams } from "./api-client";
import { apiSegment } from "@/lib/security/safe-input";
import { getServerAuthContext } from "./server-auth";
import { logger } from "@/lib/logger-server";
import { ApiHeaders, TooOften } from "./types";

/**
 * List community posts for a channel
 * GET /api/community/channels/{channelId}/posts?page={page}&limit={limit}&type={type}
 */
export async function listCommunityPosts(
  params: ListCommunityPostsParams,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<ListCommunityPostsResponse | null> {
  const queryString = buildQueryParams({
    page: params.page || 1,
    limit: params.limit || 20,
    type: params.type,
    status: params.status,
  });

  return apiRequestServer<ListCommunityPostsResponse>({
    method: 'GET',
    url: buildApiUrl(`/api/community/channels/${apiSegment(params.channelId)}/posts${queryString}`),
    functionName: 'listCommunityPosts'
  }, async () => ({
    channelId: headers?.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), false);
}

/**
 * Get a single community post by ID
 * GET /api/community/channels/{channelId}/posts/{postId}
 */
export async function getCommunityPost(
  channelId: string,
  postId: string,
  headers?: Pick<ApiHeaders, 'channelId'>,
  /** `waiting`: those who manage the channel's posts go on from their edit that waits for its check */
  version?: 'waiting'
): Promise<CommunityPost | null> {
  return apiRequestServer<CommunityPost>({
    method: 'GET',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}${version ? `?version=${version}` : ''}`),
    functionName: 'getCommunityPost'
  }, async () => ({
    channelId: headers?.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), false);
}

/**
 * Create a new community post
 * POST /api/community/channels/{channelId}/posts
 */
export async function createCommunityPost(
  channelId: string,
  data: CreateCommunityPostRequest,
  headers: Required<Pick<ApiHeaders, 'channelId'>>,
  /** Turnstile token (hooks/useHumanCheck) when the account's first post needs one */
  turnstileToken?: string
): Promise<{ success: boolean; post: CommunityPost } | TooOften | null> {
  const answer = await apiRequestServerResult<{ success: boolean; post: CommunityPost }>({
    method: 'POST',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts`),
    body: data,
    ...(turnstileToken ? { headers: { 'X-Turnstile-Token': turnstileToken } } : {}),
    functionName: 'createCommunityPost'
  }, async () => ({
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
  return answer.data ?? (answer.status === 429 ? { success: false, error: 'rate_limited' } : null);
}

/**
 * Update a community post
 * PUT /api/community/channels/{channelId}/posts/{postId}
 */
export async function updateCommunityPost(
  channelId: string,
  postId: string,
  data: UpdateCommunityPostRequest,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean; post: CommunityPost } | null> {
  return apiRequestServer<{ success: boolean; post: CommunityPost }>({
    method: 'PUT',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}`),
    body: data,
    functionName: 'updateCommunityPost'
  }, async () => ({

    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Delete a community post
 * DELETE /api/community/channels/{channelId}/posts/{postId}
 */
export async function deleteCommunityPost(
  channelId: string,
  postId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean } | null> {
  return apiRequestServer<{ success: boolean }>({
    method: 'DELETE',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}`),
    functionName: 'deleteCommunityPost'
  }, async () => ({

    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Undo a post delete (the delete is a 30-day soft delete)
 * POST /api/community/channels/{channelId}/posts/{postId}/restore
 */
export async function restoreCommunityPost(
  channelId: string,
  postId: string,
  headers: Required<Pick<ApiHeaders, 'channelId'>>
): Promise<{ success: boolean } | null> {
  return apiRequestServer<{ success: boolean }>({
    method: 'POST',
    url: buildApiUrl(`/api/community/channels/${channelId}/posts/${postId}/restore`),
    functionName: 'restoreCommunityPost'
  }, async () => ({
    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Like a community post
 * POST /api/community/channels/{channelId}/posts/{postId}/like
 */
export async function likeCommunityPost(
  channelId: string,
  postId: string,
  headers: Pick<ApiHeaders, 'channelId'>
): Promise<LikePostResponse | null> {
  return apiRequestServer<LikePostResponse>({
    method: 'POST',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}/like`),
    functionName: 'likeCommunityPost'
  }, async () => ({

    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Unlike a community post
 * DELETE /api/community/channels/{channelId}/posts/{postId}/like
 */
export async function unlikeCommunityPost(
  channelId: string,
  postId: string,
  headers: Pick<ApiHeaders, 'channelId'>
): Promise<LikePostResponse | null> {
  return apiRequestServer<LikePostResponse>({
    method: 'DELETE',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}/like`),
    functionName: 'unlikeCommunityPost'
  }, async () => ({

    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Vote on a poll post
 * POST /api/community/channels/{channelId}/posts/{postId}/vote
 */
export async function voteOnPoll(
  channelId: string,
  postId: string,
  data: VoteOnPollRequest,
  headers: Pick<ApiHeaders, 'channelId'>
): Promise<VoteOnPollResponse | null> {
  return apiRequestServer<VoteOnPollResponse>({
    method: 'POST',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}/vote`),
    body: data,
    functionName: 'voteOnPoll'
  }, async () => ({

    channelId: headers.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), true);
}

/**
 * Get poll results
 * GET /api/community/channels/{channelId}/posts/{postId}/results
 */
export async function getPollResults(
  channelId: string,
  postId: string,
  headers?: Pick<ApiHeaders, 'channelId'>
): Promise<VoteOnPollResponse | null> {
  return apiRequestServer<VoteOnPollResponse>({
    method: 'GET',
    url: buildApiUrl(`/api/community/channels/${apiSegment(channelId)}/posts/${apiSegment(postId)}/results`),
    functionName: 'getPollResults'
  }, async () => ({
    channelId: headers?.channelId,
    accessToken: (await getServerAuthContext())?.accessToken || '',
  }), false);
}

/** One uploaded community image (POST /api/community/media/upload/images). */
export interface UploadedCommunityImage {
  url: string;
  width: number;
  height: number;
  size: number;
  mimeType: string;
}

/** The answer of an image upload: the stored images, or why it failed (`tooLarge` when the API refused a file's size). */
export type CommunityImageUploadResult =
  | { ok: true; images: UploadedCommunityImage[] }
  | { ok: false; tooLarge: { fileName: string; size: number; maxBytes: number } | null };

/**
 * Upload images for a post (covers, cards, image posts). `formData` carries the files under
 * `images`. A file over the API's size limit comes back as `tooLarge` (413, code file_too_large)
 * so the composer can name the file and the limit; any other failure has `tooLarge: null`.
 */
export async function uploadCommunityImages(
  channelId: string,
  formData: FormData
): Promise<CommunityImageUploadResult> {
  const authContext = await getServerAuthContext();
  try {
    const response = await fetch(buildApiUrl('/api/community/media/upload/images'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authContext?.accessToken || ''}`,
        channelId,
      },
      body: formData,
    });
    if (!response.ok) {
      logger.warn('[uploadCommunityImages] upload refused', { channelId, status: response.status });
      if (response.status === 413) {
        const body = (await response.json().catch(() => null)) as Partial<CommunityFileTooLargeBody> | null;
        if (body?.code === COMMUNITY_FILE_TOO_LARGE && typeof body.maxBytes === 'number') {
          return { ok: false, tooLarge: { fileName: String(body.fileName ?? ''), size: Number(body.size ?? 0), maxBytes: body.maxBytes } };
        }
      }
      return { ok: false, tooLarge: null };
    }
    const body = (await response.json()) as { images?: UploadedCommunityImage[] };
    return Array.isArray(body.images) ? { ok: true, images: body.images } : { ok: false, tooLarge: null };
  } catch (error) {
    logger.error('[uploadCommunityImages] upload failed', { channelId, error });
    return { ok: false, tooLarge: null };
  }
}

/** An uploaded post GIF (POST /api/community/media/upload/gif). */
export interface UploadedCommunityGif {
  url: string;
  width: number;
  height: number;
  duration: number;
}

export type CommunityGifUploadResult =
  | { ok: true; gif: UploadedCommunityGif }
  | { ok: false; tooLarge: { fileName: string; size: number; maxBytes: number } | null };

/**
 * Upload a GIF post's file (AlUmmahNow#2272): the post stores the returned URL, never the
 * browser's preview. `formData` carries the file under `gif`; a file over the API's limit comes
 * back as `tooLarge` (413, code file_too_large).
 */
export async function uploadCommunityGif(channelId: string, formData: FormData): Promise<CommunityGifUploadResult> {
  const authContext = await getServerAuthContext();
  try {
    const response = await fetch(buildApiUrl('/api/community/media/upload/gif'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authContext?.accessToken || ''}`,
        channelId,
      },
      body: formData,
    });
    if (!response.ok) {
      logger.warn('[uploadCommunityGif] upload refused', { channelId, status: response.status });
      if (response.status === 413) {
        const body = (await response.json().catch(() => null)) as Partial<CommunityFileTooLargeBody> | null;
        if (body?.code === COMMUNITY_FILE_TOO_LARGE && typeof body.maxBytes === 'number') {
          return { ok: false, tooLarge: { fileName: String(body.fileName ?? ''), size: Number(body.size ?? 0), maxBytes: body.maxBytes } };
        }
      }
      return { ok: false, tooLarge: null };
    }
    const body = (await response.json()) as { gif?: Partial<UploadedCommunityGif> };
    const gif = body.gif;
    if (!gif || typeof gif.url !== 'string') return { ok: false, tooLarge: null };
    return { ok: true, gif: { url: gif.url, width: Number(gif.width ?? 0), height: Number(gif.height ?? 0), duration: Number(gif.duration ?? 0) } };
  } catch (error) {
    logger.error('[uploadCommunityGif] upload failed', { channelId, error });
    return { ok: false, tooLarge: null };
  }
}

/** A link post preview (POST /api/community/media/link-preview, SS14). */
export interface LinkPreview {
  url: string;
  title: string | null;
  description: string | null;
  siteName: string | null;
  image: PostMedia | null;
}

/**
 * Reads an outside page's title, site name, description and preview image for the link post
 * composer (the image is copied to our storage). Null when the page could not be previewed.
 */
export async function fetchLinkPreview(channelId: string, url: string): Promise<LinkPreview | null> {
  const authContext = await getServerAuthContext();
  try {
    const response = await fetch(buildApiUrl('/api/community/media/link-preview'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authContext?.accessToken || ''}`,
        channelId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url }),
    });
    if (!response.ok) {
      logger.debug('[fetchLinkPreview] no preview', { channelId, status: response.status });
      return null;
    }
    const body = (await response.json()) as { preview?: LinkPreview };
    return body.preview ?? null;
  } catch (error) {
    logger.error('[fetchLinkPreview] request failed', { channelId, error });
    return null;
  }
}
