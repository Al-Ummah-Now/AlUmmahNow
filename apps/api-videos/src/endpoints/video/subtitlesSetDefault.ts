/**
 * Set the default subtitle track for a video (owner only)
 *
 * PUT /api/videos/:videoId/subtitles/:language/default
 */

import { subtitleTrackFields } from '../../lib/answerFields';
import { RecordId, SubtitleLanguage, SubtitleTrackParam } from '../../validation/identifiers';
import { canOnVideo } from "../../lib/channelAccess";
import { AuthenticatedRoute, AppContext } from '../../base';
import { Str } from '../../lib/chanfana-params';
import { z } from 'zod';
import { addAuthToSchema } from '../../lib/openapi-auth';
import R2Repository, { rethrowBusy } from '../../lib/r2Repo';
import { ensureVersions } from '../../lib/captions/versionAdopt';
import { makeDefaultTrack } from '../../lib/captions/versions';
import { captionsEnv } from '../captions/captionDrafts';
import Queue, { MessageType } from '../../lib/queue';
import type { VideoObject } from '@al-ummah/shared-types';
import { logger } from '../../lib/logger';

const ErrorSchema = z.object({ success: z.boolean(), error: z.string() });

export class SubtitlesSetDefault extends AuthenticatedRoute {
  schema = addAuthToSchema(
    {
      tags: ['Subtitles'],
      summary: 'Set default subtitle track',
      description: 'Mark one subtitle track as the default; all other tracks for the video are un-marked.',
      request: {
        headers: z.object({
          channelId: z.string().optional().nullable(),
        }),
        params: z.object({
          videoId: RecordId.describe('Video ID'),
          language: SubtitleLanguage.describe('ISO 639-1 language code of the track to make default'),
        }),
        query: z.object({ track: SubtitleTrackParam.describe('Ignored: a language has one published track') }),
      },
      responses: {
        '200': {
          description: 'Default track updated',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean(),
                data: z.object({
                  tracks: z.array(z.any()),
                  defaultLanguage: z.string(),
                }),
              }),
            },
          },
        },
        '403': { description: 'Not the video owner', content: { 'application/json': { schema: ErrorSchema } } },
        '404': { description: 'Video or subtitle track not found', content: { 'application/json': { schema: ErrorSchema } } },
        '500': { description: 'Internal server error', content: { 'application/json': { schema: ErrorSchema } } },
      },
    },
    'required'
  );

  async handle(c: AppContext) {
    const userId = this.getUserId(c);
    const request = await this.getValidatedData<typeof this.schema>();
    const { videoId, language } = request.params;

    try {
      const videoRepo = new R2Repository<VideoObject>(c.env.videos);

      const video = await videoRepo.getObject(videoId);
      if (!video) {
        return c.json({ success: false, error: 'Video not found' }, 404);
      }

      if (!(await canOnVideo(c.env as never, video, userId, 'video.edit'))) {
        return c.json({ success: false, error: 'You do not have permission to modify this video' }, 403);
      }

      const env = captionsEnv(c);
      const live = (await ensureVersions(env, videoId)).find((r) => Number(r.published) === 1 && r.language.toLowerCase() === language.toLowerCase());
      if (!live) {
        return c.json({ success: false, error: `No subtitle found for language: ${language}` }, 404);
      }
      const tracks = await makeDefaultTrack(env, live);

      const queue = new Queue(c.env.queue);
      await queue.send(MessageType.VideoEdit, {
        videoId,
        userId,
        channelId: video.channelId,
        timestamp: new Date().toISOString(),
        action: 'subtitle_set_default',
        language,
      });

      logger.debug('[SubtitlesSetDefault] Default subtitle updated', { videoId, language, userId });

      return c.json({
        success: true,
        data: {
          tracks: tracks.map((track) => subtitleTrackFields(track)),
          defaultLanguage: language,
        },
      });
    } catch (error) {
      rethrowBusy(error);
      logger.error('[SubtitlesSetDefault] Failed', {
        videoId,
        language,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ success: false, error: 'Failed to set default subtitle' }, 500);
    }
  }
}
