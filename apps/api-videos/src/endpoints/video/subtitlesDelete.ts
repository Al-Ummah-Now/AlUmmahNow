/**
 * Take down the captions viewers see in a language
 */

import { RecordId, SubtitleLanguage, SubtitleTrackParam } from '../../validation/identifiers';
import { canOnVideo } from "../../lib/channelAccess";
import { AuthenticatedRoute, AppContext } from '../../base';
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { addAuthToSchema } from '../../lib/openapi-auth';
import R2Repository, { rethrowBusy } from '../../lib/r2Repo';
import { ensureVersions } from '../../lib/captions/versionAdopt';
import { unpublishVersion } from '../../lib/captions/versions';
import { readTracks } from '../../lib/subtitles/tracks';
import { captionsEnv } from '../captions/captionDrafts';
import Queue, { MessageType } from '../../lib/queue';
import { publishedSubtitleTrack, subtitleTrackSource, type VideoObject } from '@al-ummah/shared-types';
import { logger } from '../../lib/logger';

export class SubtitlesDelete extends AuthenticatedRoute {
  schema = addAuthToSchema(
    {
      tags: ['Subtitles'],
      summary: 'Delete subtitle track',
      description: 'Takes down the captions viewers see in a language. They stay as a caption version (GET /captions/versions) that can be published again or deleted. With `track`, only when the published ones are of that source.',
      request: {
        headers: z.object({
          channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
        }),
        params: z.object({
          videoId: RecordId.describe('Video ID'),
          language: SubtitleLanguage.describe('ISO 639-1 language code (e.g., en, ar, ur)'),
        }),
        query: z.object({ track: SubtitleTrackParam }),
      },
      responses: {
        '200': {
          description: 'Subtitle deleted successfully',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean(),
                message: z.string(),
              }),
            },
          },
        },
        '401': {
          description: 'Unauthorized',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean(),
                error: z.string(),
              }),
            },
          },
        },
        '403': {
          description: 'Forbidden - not video owner',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean(),
                error: z.string(),
              }),
            },
          },
        },
        '404': {
          description: 'Video or subtitle not found',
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
    },
    'required'
  );

  async handle(c: AppContext) {
    try {
      const userId = this.getUserId(c);

      // Get validated data
      const request = await this.getValidatedData<typeof this.schema>();
      const { videoId, language } = request.params;
      const { track: source } = request.query;

      // Initialize services
      const videoRepo = new R2Repository<VideoObject>(c.env.videos);

      // Get video
      const video = await videoRepo.getObject(videoId);
      if (!video) {
        return c.json(
          {
            success: false,
            error: 'Video not found',
          },
          404
        );
      }

      // Check ownership
      if (!(await canOnVideo(c.env as never, video, userId, 'video.edit'))) {
        return c.json(
          {
            success: false,
            error: 'You do not have permission to modify this video',
          },
          403
        );
      }

      // The version stays the channel's: it can be published again (lib/captions/versions.ts)
      const env = captionsEnv(c);
      const rows = await ensureVersions(env, videoId);
      const live = rows.find((r) => Number(r.published) === 1 && r.language.toLowerCase() === language.toLowerCase());
      const track = publishedSubtitleTrack(await readTracks(env.subtitles, videoId), language);
      if (!live || (source && track && subtitleTrackSource(track) !== source)) {
        return c.json({ success: false, error: `No subtitle found for language: ${language}` }, 404);
      }
      await unpublishVersion(env, videoId, live.id);

      // Send queue message for subtitle deletion
      const queue = new Queue(c.env.queue);
      await queue.send(MessageType.VideoEdit, {
        videoId,
        userId,
        channelId: video.channelId,
        timestamp: new Date().toISOString(),
        action: 'subtitle_delete',
        language,
      });

      return c.json({
        success: true,
        message: `Subtitle for language ${language} deleted successfully`,
      });
    } catch (error: any) {
      rethrowBusy(error);
      logger.error('Failed to delete subtitle:', error);
      return c.json(
        {
          success: false,
          error: error.message || 'Failed to delete subtitle',
        },
        500
      );
    }
  }
}
