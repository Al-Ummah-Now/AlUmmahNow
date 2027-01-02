/**
 * Who may follow a video's channel, `video:<id>`: whoever may open the video (shared-types video-visibility.ts).
 * Anyone for a public or unlisted one that is out; else its channel's team; nobody for a removed one.
 *
 * A published public video is settled by one indexed read. Any other is decided by its record: the index does not
 * say "unlisted". Answers are kept for a moment, so a busy video costs one read per shard and CACHE_MS.
 * Anything unreadable is null: callers refuse.
 */
import { OWNERSHIP_TABLE, can, isInternalVideoKey, isVideoOpenToAnyone, isVideoRemoved, type ChannelRole, type VideoVisibilityFields } from '@al-ummah/shared-types';
import { logger } from './logger';

/** Everyone, or the people who may (none: an empty set). */
export type VideoAudience = 'anyone' | ReadonlySet<string>;

export const CACHE_MS = 30_000;
const MAX_CACHED = 2_000;

interface AccessEnv {
  SEARCH_DB?: D1Database;
  /** Read only */
  VIDEOS?: Pick<R2Bucket, 'get'>;
}

export class VideoAccess {
  private known = new Map<string, { audience: Promise<VideoAudience | null>; until: number }>();

  constructor(private readonly env: AccessEnv) {}

  /** Who may follow the video; null when it cannot be read now (not remembered). */
  audienceOf(videoId: string, now = Date.now()): Promise<VideoAudience | null> {
    const hit = this.known.get(videoId);
    if (hit && hit.until > now) return hit.audience;
    if (this.known.size >= MAX_CACHED) this.known.clear();
    const entry = { audience: this.read(videoId), until: now + CACHE_MS };
    this.known.set(videoId, entry);
    void entry.audience.then((audience) => {
      if (audience === null && this.known.get(videoId) === entry) this.known.delete(videoId);
    });
    return entry.audience;
  }

  private async read(videoId: string): Promise<VideoAudience | null> {
    if (!videoId || isInternalVideoKey(videoId)) return new Set();
    try {
      if (await this.isPublished(videoId)) return 'anyone';
      if (!this.env.VIDEOS) return null;
      const object = await this.env.VIDEOS.get(videoId);
      const video = object ? await object.json<VideoVisibilityFields & { channelId?: string | null }>() : null;
      if (isVideoRemoved(video)) return new Set();
      if (isVideoOpenToAnyone(video)) return 'anyone';
      return await this.teamOf(video!);
    } catch (error) {
      logger.warn('[VideoAccess] Video not read', { videoId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** The index says it is public and out. False when it says anything else, or cannot be asked. */
  private async isPublished(videoId: string): Promise<boolean> {
    if (!this.env.SEARCH_DB) return false;
    try {
      const row = await this.env.SEARCH_DB.prepare(
        `SELECT 1 AS x FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id = ? AND is_public = 1 AND is_hidden = 0 AND is_deleted = 0
           AND studio_status = 'published' AND (upload_status IS NULL OR upload_status = 'ready')`,
      ).bind(videoId).first();
      return row !== null;
    } catch (error) {
      logger.warn('[VideoAccess] Index not read; asking the record', { videoId, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** The channel's owner now and the members who see its private videos; the uploader of a video without a channel. */
  private async teamOf(video: { userId?: string; channelId?: string | null }): Promise<VideoAudience | null> {
    if (!this.env.SEARCH_DB) return null;
    // Banned on videos: like a visitor
    const { results } = await this.env.SEARCH_DB.prepare(
      video.channelId
        ? `SELECT user_id, role FROM (
             SELECT owner_id AS user_id, 'owner' AS role FROM ${OWNERSHIP_TABLE} WHERE kind = 'channel' AND id = ?1
             UNION ALL SELECT user_id, role FROM channel_access WHERE channel_id = ?1
           ) WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT user_id FROM videos_bans)`
        : `SELECT ?1 AS user_id, 'owner' AS role WHERE ?1 NOT IN (SELECT user_id FROM videos_bans)`,
    ).bind(video.channelId || video.userId || '').all<{ user_id: string; role: ChannelRole }>();
    return new Set(results.filter((r) => r.user_id && can(r.role, 'video.view_private')).map((r) => r.user_id));
  }
}
