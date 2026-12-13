/**
 * Delete subtitle track
 */

import { RecordId, SubtitleLanguage, SubtitleTrackParam } from '../../validation/identifiers';
import { canOnVideo } from "../../lib/channelAccess";
import { AuthenticatedRoute, AppContext } from '../../base';
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { addAuthToSchema } from '../../lib/openapi-auth';
import R2Repository, { rethrowBusy } from '../../lib/r2Repo';
import { patchVideo } from '../../lib/videoWrites';
import { SubtitleService } from '../../lib/subtitles';
import { apiError } from '../../lib/api-error';
import Queue, { MessageType } from '../../lib/queue';
import { findSubtitleTrack, subtitleTrackKey, subtitleTrackSource, subtitleVideoFields, VideoObject, SubtitleMetadata, type SubtitleTrack } from '@al-ummah/shared-types';
import { logger } from '../../lib/logger';

export class SubtitlesDelete extends AuthenticatedRoute {
  schema = addAuthToSchema(
    {
      tags: ['Subtitles'],
      summary: 'Delete subtitle track',
      description: 'Delete a subtitle track of a language. When the language has both the creator\'s track and a machine one, `track` must say which: 409 `subtitle_track_required` otherwise. The other track stays.',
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
        '409': {
          description: 'The language has two tracks and `track` was not given (code subtitle_track_required)',
          content: { 'application/json': { schema: z.object({ success: z.boolean(), code: z.string() }) } },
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
      const subtitleService = new SubtitleService();
      const videoRepo = new R2Repository<VideoObject>(c.env.videos);
      const subtitleBucket = c.env.subtitles;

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

      // Remove the track with a conditional write (SCALABILITY-AUDIT AV-3). An
      // emptied metadata file is kept (with no tracks), not deleted, so a
      // concurrent upload of another language cannot be lost; the list
      // endpoint answers the same for both.
      let removed: SubtitleTrack | undefined;
      const metadataKey = `${videoId}/metadata.json`;
      const { data: metadata, rejected } = await new R2Repository<SubtitleMetadata>(subtitleBucket).updateObjectOrReject<'none' | 'which'>(metadataKey, (current) => {
        const found = (['creator', 'machine'] as const).flatMap((s) => (!source || s === source ? findSubtitleTrack(current.tracks, language, s) ?? [] : []));
        if (!found.length) return { reject: 'none' };
        if (found.length > 1) return { reject: 'which' };
        removed = found[0];
        Object.assign(current, subtitleService.removeTrack(current, language, subtitleTrackSource(removed!)));
        return true;
      });
      if (!metadata) {
        return c.json({ success: false, error: 'No subtitles found for this video' }, 404);
      }
      if (rejected === 'which') return apiError(c, 409, 'subtitle_track_required');
      if (rejected || !removed) {
        return c.json({ success: false, error: `No subtitle found for language: ${language}` }, 404);
      }

      // Delete subtitle files
      await subtitleBucket.delete(subtitleTrackKey(videoId, removed));

      // Try to delete original file (may not exist); it is the creator's
      const formats = subtitleTrackSource(removed) === 'creator' ? ['srt', 'vtt', 'sbv'] : [];
      for (const format of formats) {
        try {
          await subtitleBucket.delete(`${videoId}/original/${language}.${format}`);
        } catch (error) {
          // Ignore errors - file may not exist
        }
      }

      await patchVideo(videoRepo, videoId, {
        ...subtitleVideoFields(metadata.tracks),
        dateModified: new Date().toISOString(),
      }, { ownerId: video.userId });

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
