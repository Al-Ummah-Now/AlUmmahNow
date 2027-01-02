/**
 * List all subtitle tracks for a video
 */

import { RecordId } from '../../validation/identifiers';
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { servedTracks, readSubtitleMetadata } from '../../lib/subtitles/tracks';
import { canOnVideo } from '../../lib/channelAccess';
import { pendingSubtitleFields } from '../../lib/answerFields';
import { logger } from '../../lib/logger';
import { OptionalAuthRoute, AppContext } from '../../base';
import { loadVideoRecord, videoReadAccess, VIDEO_NOT_FOUND } from '../../lib/videoReadAccess';

export class SubtitlesList extends OptionalAuthRoute {
  schema = {
    tags: ['Subtitles'],
    summary: 'List subtitle tracks for a video',
    description: 'Get all available subtitle tracks for a video. A language has at most one: the published caption version. A machine track\'s label says so ("English (auto-translated)"; `labelLocalized` in en and ar).',
    request: {
      headers: z.object({
          channelId: z.string().optional().nullable(),
        }),
        params: z.object({
        videoId: RecordId.describe('Video ID'),
      }),
    },
    responses: {
      '200': {
        description: 'List of subtitle tracks',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              data: z.object({
                tracks: z.array(z.any()), // SubtitleTrack[]
                defaultLanguage: z.string().optional(),
                pending: z.array(z.any()).optional().describe('For people who can edit the video: imported files that differ from the creator\'s own track, waiting for their decision (PendingSubtitle[])'),
                restricted: z.boolean().describe('True when the video is not open to anyone: each track must be fetched with the viewer\'s token'),
              }),
            }),
          },
        },
      },
      '404': {
        description: 'Video not found or no subtitles available',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              error: z.string(),
            }),
          },
        },
      },
      '500': {
        description: 'Internal server error',
        content: {
          'application/json': {
            schema: z.object({
              success: z.boolean(),
              error: z.string(),
            }),
          },
        },
      },
    },
  };

  async handle(c: AppContext) {
    try {
      // Get validated data
      const request = await this.getValidatedData<typeof this.schema>();
      const { videoId } = request.params;

      // The video's own read rule (GET /api/videos/:id): hidden from this viewer → the same 404
      const video = await loadVideoRecord(c.env as never, videoId);
      const access = await videoReadAccess(c.env, video as never, this.getUserId(c));
      if (!access) return c.json(VIDEO_NOT_FOUND, 404);
      // Not open to anyone: only this signed-in viewer may read the tracks, so players must fetch
      // each one with the viewer's token (a <track> URL alone gets the 404)
      const restricted = access === 'viewer';
      if (restricted) c.header('Cache-Control', 'private, no-store');

      const subtitleBucket = c.env.subtitles;

      // Load subtitle metadata
      const metadata = await readSubtitleMetadata(subtitleBucket, videoId);

      // No subtitles is a normal state for a video - return an empty list so
      // players can request this unconditionally without error noise.
      if (!metadata) {
        return c.json({
          success: true,
          data: {
            tracks: [],
            defaultLanguage: undefined,
            restricted,
          },
        });
      }

      // Find default language
      const tracks = servedTracks(metadata.tracks);
      const defaultTrack = tracks.find((t) => t.isDefault);
      const defaultLanguage = defaultTrack?.language;

      const userId = this.getUserId(c);
      const pending = metadata.pending?.length && userId && (await canOnVideo(c.env as never, video as never, userId, 'video.edit')) ? metadata.pending : undefined;

      return c.json({
        success: true,
        data: {
          tracks,
          defaultLanguage,
          ...(pending ? { pending: pending.map(pendingSubtitleFields) } : {}),
          restricted,
        },
      });
    } catch (error: any) {
      logger.error('Failed to list subtitles:', error);
      return c.json(
        {
          success: false,
          error: error.message || 'Failed to list subtitles',
        },
        500
      );
    }
  }
}
