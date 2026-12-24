import { logger } from '../logger';
import { callVideos, type VideosClientEnv } from './videosClient';

export interface StoredPicture {
  id: string;
  thumbnailUrl: string;
}

/**
 * The stored picture URLs as ones that load, by video: Bunny answers 403 without a token, and only api-videos can sign
 * one. When it can't be asked the map is empty and the caller keeps the stored URL: pictures on our own storage need no
 * token. Never ask for a video held for possible child abuse: its picture is not shown in the admin.
 */
export async function signThumbnails(env: VideosClientEnv, items: StoredPicture[], actorId: string): Promise<Map<string, string>> {
  if (!items.length) return new Map();
  try {
    const signed = await callVideos<StoredPicture[]>(env, '/thumbnails', { method: 'POST', base: '/internal/kids-check', json: { items }, actorId });
    return new Map(signed.map((s) => [s.id, s.thumbnailUrl]));
  } catch (error) {
    logger.warn('[Thumbnails] api-videos did not sign the pictures', { count: items.length, error: error instanceof Error ? error.message : String(error) });
    return new Map();
  }
}
