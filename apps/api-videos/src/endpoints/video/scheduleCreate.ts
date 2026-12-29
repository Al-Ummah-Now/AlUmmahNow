import { apiError } from '../../lib/api-error';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from '../../lib/duplicates/leases';
import { canOnVideo } from "../../lib/channelAccess";
import { AuthenticatedRoute, AppContext } from '../../base';
import { Str, Bool } from '../../lib/chanfana-params';
import { z } from 'zod';
import { addAuthToSchema } from '../../lib/openapi-auth';
import { ResponseError } from '../../lib/types';
import R2Repository, { rethrowBusy } from '../../lib/r2Repo';
import { heldForPremiere } from '../../lib/live/premieres';
import { announceSchedule, applySchedule, formatLocalDate, isSameSchedule, scheduleDateProblem, schedulerHasEntry, type ScheduleDateProblem } from '../../lib/videoSchedule';
import type { VideoObject, VideoScheduleResponse } from '@al-ummah/shared-types';
import { logger } from '../../lib/logger';
import { enforceCreatorTerms } from '../../middleware/upload-limits';

const VideoScheduleResponseSchema = z.object({
  videoId: Str({ description: 'Video ID' }),
  scheduledPublishDate: Str({ description: 'Scheduled publish date (UTC)' }),
  localScheduledDate: Str({ description: 'Scheduled publish date (local timezone)' }),
  timezone: Str({ description: 'IANA timezone' }),
  status: z.enum(['scheduled', 'publishing', 'published', 'failed', 'cancelled']),
});

const DATE_REFUSED: Record<ScheduleDateProblem, string> = {
  invalid: 'Invalid scheduled date format',
  too_soon: 'Scheduled date must be at least 5 minutes in the future',
  too_far: 'Scheduled date cannot be more than 1 year in the future',
};

/**
 * Safe to repeat (AUN-959): on a bad line the request arrives and its answer is lost. The same person asking for the
 * same date and timezone again gets the first answer, and whatever that request left undone is done.
 */
export class VideoScheduleCreate extends AuthenticatedRoute {
  schema = addAuthToSchema(
    {
      tags: ['Videos - Scheduling'],
      summary: 'Schedule a video for automatic publication',
      description:
        'Schedule a video to be automatically published at a specified date and time. Video must be in draft/private status.',
      request: {
        headers: z.object({
          channelId: z.string().optional().nullable(),
        }),
        params: z.object({
          id: Str({ description: 'Video ID' }),
        }),
        body: {
          content: {
            'application/json': {
              schema: z.object({
                scheduledPublishDate: Str({
                  description: 'Scheduled publish date and time (ISO 8601 format, UTC)',
                  example: '2025-01-25T10:00:00Z',
                }),
                timezone: Str({
                  description: 'IANA timezone (e.g., America/New_York, Europe/London)',
                  example: 'America/New_York',
                }),
                notifyOnPublish: Bool({
                  description: 'Send notification when video is published',
                  default: true,
                }).optional(),
              }),
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'Video scheduled successfully',
          content: {
            'application/json': {
              schema: z.object({
                success: z.boolean(),
                result: VideoScheduleResponseSchema,
              }),
            },
          },
        },
        '400': {
          description: 'Bad request - invalid input data',
          content: {
            'application/json': {
              schema: ResponseError,
            },
          },
        },
        '401': {
          description: 'Unauthorized - authentication required',
          content: {
            'application/json': {
              schema: ResponseError,
            },
          },
        },
        '403': {
          description: 'Forbidden - user does not own this video',
          content: {
            'application/json': {
              schema: ResponseError,
            },
          },
        },
        '404': {
          description: 'Video not found',
          content: {
            'application/json': {
              schema: ResponseError,
            },
          },
        },
        '409': {
          description: 'Conflict - video already scheduled or published',
          content: {
            'application/json': {
              schema: ResponseError,
            },
          },
        },
        '500': {
          description: 'Internal server error',
          content: {
            'application/json': {
              schema: ResponseError,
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
      const { id: videoId } = request.params;
      const { scheduledPublishDate, timezone, notifyOnPublish = true } = request.body;

      const scheduledDate = new Date(scheduledPublishDate);
      const now = new Date();
      const dateProblem = scheduleDateProblem(scheduledDate, now);
      const dateRefused = (problem: ScheduleDateProblem) => ({ status: 400 as const, error: DATE_REFUSED[problem], code: 'SCH001' });
      const refuse = ({ status, ...body }: { status: 400 | 403 | 404 | 409; error: string; code: string }) => c.json({ success: false, ...body }, status);
      if (dateProblem === 'invalid') return refuse(dateRefused(dateProblem));
      const asked = { date: scheduledDate, timezone, userId };

      // Check and schedule on the fresh video with a conditional write
      // (SCALABILITY-AUDIT AV-3): a concurrent edit, comment or view flush is
      // re-read, and two schedule requests cannot both pass the checks.
      type Refusal = { status: 400 | 403 | 404 | 409; error: string; code: string };
      const videoRepo = new R2Repository<VideoObject>(c.env.videos);
      // The owner, or a channel member allowed to schedule (lib/channelAccess.ts);
      // the write below re-checks the video still has the owner checked here
      const current = await videoRepo.getObject(videoId);
      // A repeat may come when its date is near or past: only a new schedule needs one that is ahead
      if (dateProblem && !(current && isSameSchedule(current, asked))) return refuse(dateRefused(dateProblem));
      if (current) await heldForPremiere(c.env as never, { ...current, id: videoId });
      const allowedOwner = current && (await canOnVideo(c.env as never, current, userId, 'video.schedule')) ? current.userId : null;
      if (allowedOwner) {
        const termsRefused = await enforceCreatorTerms(c, userId);
        if (termsRefused) return termsRefused;
      }
      let repeated = false;
      const mutate = () => videoRepo.updateObjectOrReject<Refusal>(videoId, (fresh) => {
        // Check the caller may schedule this video
        if (!allowedOwner || fresh.userId !== allowedOwner) {
          return { reject: { status: 403, error: 'Forbidden - you do not own this video', code: 'SCH003' } };
        }
        // The answer to this very request was lost, or two arrived at once: it is scheduled, once
        repeated = isSameSchedule(fresh, asked);
        if (repeated) return false;
        // Check if video is already published
        if (fresh.isPublic) {
          return { reject: { status: 409, error: 'Cannot schedule a video that is already published', code: 'SCH005' } };
        }
        // Waiting for its premiere (wiki E17): cancel that first
        if (fresh.premiereHold) {
          return { reject: { status: 409, error: 'This video is waiting for its premiere. Cancel the premiere first.', code: 'premiere_scheduled' } };
        }
        // Check if video is already scheduled
        if (fresh.scheduledPublishStatus === 'scheduled' || fresh.scheduledPublishStatus === 'publishing') {
          return { reject: { status: 409, error: 'Video is already scheduled for publication. Cancel existing schedule first.', code: 'SCH004' } };
        }
        if (dateProblem) return { reject: dateRefused(dateProblem) };
        applySchedule(fresh, { ...asked, now });
        return true;
      });
      const { data: video, rejected } = await (c.env.SEARCH_DB ? withDuplicateVideoLeases(c.env.SEARCH_DB, [videoId], mutate) : mutate());

      if (!video) {
        return c.json({ success: false, error: 'Video not found', code: 'SCH002' }, 404);
      }
      if (rejected) {
        return refuse(rejected);
      }

      if (!repeated) {
        await announceSchedule(c.env as never, video, { ...asked, notifyOnPublish });
        logger.debug(`Scheduled video ${videoId} for ${scheduledDate.toISOString()}`);
      } else if (video.scheduledPublishStatus === 'scheduled' && !(await schedulerHasEntry(c.env as never, videoId, scheduledDate, now))) {
        // The first request ended after it saved the video: what follows that write is done now. The same record is
        // written again for its index row; nothing of it changes
        let still = false;
        await videoRepo.refreshObject(videoId, (fresh) => (still = isSameSchedule(fresh, asked) && fresh.scheduledPublishStatus === 'scheduled'));
        // Canceled, moved or published in this moment: that has its own entry, or needs none
        if (still) await announceSchedule(c.env as never, video, { ...asked, notifyOnPublish, onlyIfMissing: true });
        logger.info('[VideoSchedule] A schedule the scheduler did not have was asked for again', { completed: still, videoId, scheduledPublishDate: scheduledDate.toISOString() });
      }

      // Return response
      const response: VideoScheduleResponse = {
        videoId: video.id,
        scheduledPublishDate: scheduledDate.toISOString(),
        localScheduledDate: formatLocalDate(scheduledDate, timezone),
        timezone,
        status: video.scheduledPublishStatus ?? 'scheduled',
      };

      return c.json({
        success: true,
        result: response,
      });
    } catch (error) {
      if (error instanceof DuplicateVideoBusy) return apiError(c, 409, 'job_in_progress');
      rethrowBusy(error);
      logger.error('Failed to schedule video:', error);
      return c.json(
        {
          success: false,
          error: 'Failed to schedule video',
          code: 'SCH006',
        },
        500
      );
    }
  }
}
