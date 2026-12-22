import { logger } from '@/lib/logger-client';
/**
 * Video Analytics API Route
 *
 * Receives analytics events from the CustomVideoPlayer component and forwards
 * them to the API Videos service for processing.
 *
 * Architecture:
 * - Web App (VideoAnalytics) → POST /api/analytics/video → API Videos /api/videos/{id}/view → Queue → Processor
 */

import { NextRequest, NextResponse } from 'next/server';
import * as v from 'valibot';
import { watchTimeReports, type WatchTimeEvent } from '@/lib/video/watch-time';
import { retentionReports, type RetentionEvent } from '@/lib/video/retention';
import { viewContextFromBatch } from '@/lib/embed/view-context';
import { internalApiKey } from '@/lib/internal-api-key';
import { trafficFromBatch } from '@/lib/analytics/traffic-source';
import { visitOrigin } from '@/lib/analytics/site-visit';
import { uiLanguageOf } from '@al-ummah/shared-types';
import { isValidContentId } from '@/lib/embed/params';
import { videoAnalyticsBatchSchema } from '@/lib/security/safe-input';

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.json();
    const parsed = v.safeParse(videoAnalyticsBatchSchema, rawBody);
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: 'Invalid analytics payload' }, { status: 400 });
    }
    const body = parsed.output;
    const events = body.events;
    // Embed frames tag their views (docs/embeds §6); anything invalid counts as a watch-page view
    const viewContext = viewContextFromBatch(body.context);
    const traffic = trafficFromBatch(body.context);
    // The player sends a traffic source only with analytics consent; without it nothing about the viewer goes on
    const audience = traffic.trafficSource ? audienceOf(request, body.context) : {};
    // An autoplayed view (up next, playlist advance) is counted apart (docs/specs/PLAYLIST-PLAYBACK.md)
    const autoplay = (body.context as { autoplay?: unknown } | undefined)?.autoplay === true ? { autoplay: true } : {};

    // Log analytics event in development with detailed error information
    if (process.env.NODE_ENV === 'development') {
      const errorEvents = events.filter((e: { eventType: string }) => e.eventType === 'error');

      logger.debug('[Analytics] Video event batch:', {
        timestamp: new Date().toISOString(),
        eventCount: events.length,
        events: events.map((e: { eventType: string }) => e.eventType)
      });

      // Log detailed error information
      if (errorEvents.length > 0) {
        errorEvents.forEach((event: { data?: unknown }) => {
          logger.error('[Analytics] ERROR DETAILS:', JSON.stringify(event.data, null, 2));
        });
      }
    }

    // Forward 'ready' events to API Videos as video views
    // Only track 'ready' to count each video load as one view (not every play/pause)
    const readyEvents = events.filter((e: { eventType: string }) => e.eventType === 'ready');

    if (readyEvents.length > 0) {
      const apiUrl = process.env.API_URL || '';

      // Process each ready event (though there should typically be only one per batch)
      for (const event of readyEvents) {
        const videoId = event.videoId;

        // The id comes from the request body: only an opaque id may reach the
        // API path, so '../', '?', '#', '@' or a full URL can't redirect the
        // server-side request (CodeQL js/request-forgery).
        if (typeof videoId !== 'string' || !isValidContentId(videoId)) {
          logger.debug('[Analytics] Ready event without a valid videoId');
          continue;
        }

        try {
          // The API believes these facts about the viewer only from this server
          const key = 'viewer' in audience ? await internalApiKey() : '';
          const viewEndpoint = `${apiUrl}/api/videos/${encodeURIComponent(videoId)}/view`;

          const response = await fetch(viewEndpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(key ? { 'X-API-Key': key } : {}),
            },
            body: JSON.stringify({
              watchTime: 0, // Initial view, no watch time yet
              referrer: viewContext.source === 'embed' ? 'embed' : 'direct',
              deviceType: 'desktop',
              ...viewContext,
              ...traffic,
              ...audience,
              ...autoplay,
            }),
          });

          if (!response.ok) {
            logger.error(`[Analytics] Failed to forward view to API: ${response.status} ${response.statusText}`);
          } else if (process.env.NODE_ENV === 'development') {
            const result = await response.json();
            logger.debug('[Analytics] View tracked successfully:', result);
          }
        } catch (forwardError) {
          logger.error('[Analytics] Error forwarding to API:', forwardError);
          // Don't fail the request if forwarding fails
        }
      }
    }

    // #235: played-seconds reports (with the flush's retention buckets) → POST /api/videos/:id/watch-time
    const { watchTime, retention } = await forwardPlayback(events);

    return NextResponse.json({
      success: true,
      message: 'Analytics event received',
      processed: {
        total: events.length,
        views: readyEvents.length,
        watchTime,
        retention,
      }
    });
  } catch (error) {
    logger.error('[Analytics] Error processing video event:', error);

    return NextResponse.json(
      {
        success: false,
        error: 'Failed to process analytics event'
      },
      { status: 500 }
    );
  }
}

/**
 * The interface language, and the device class, country and utm_source of the browser: the API only
 * sees this server's own request. The User-Agent is classified here and never passed on.
 */
function audienceOf(request: NextRequest, context: unknown): { uiLanguage?: string; viewer?: { device?: string; country?: string; campaign?: string } } {
  const uiLanguage = uiLanguageOf((context as { uiLanguage?: unknown } | undefined)?.uiLanguage);
  let page: URL;
  try {
    // The page the player is on: the beacon's Referer
    page = new URL(request.headers.get('referer') ?? request.url);
  } catch {
    page = new URL(request.url);
  }
  const { device, country, campaign } = visitOrigin(request, page);
  return {
    ...(uiLanguage ? { uiLanguage } : {}),
    viewer: { ...(device ? { device } : {}), ...(country ? { country } : {}), ...(campaign ? { campaign } : {}) },
  };
}

type WatchTimeReport = ReturnType<typeof watchTimeReports>[number];
type RetentionReport = ReturnType<typeof retentionReports>[number];

/**
 * Forward a flush's played seconds and retention buckets (docs/specs/CREATOR-STUDIO.md §8.4); returns
 * how many of each api-videos accepted. Never throws. The buckets go with the first watch-time report
 * of the same video and session, so a flush is one call and one queue message, not two (#864). They
 * are sent on their own when there is no such report, or when its answer does not say it took them
 * (refused, or an API from before it could).
 */
async function forwardPlayback(events: unknown[]): Promise<{ watchTime: number; retention: number }> {
  const waiting = retentionReports(events as RetentionEvent[]);
  const reports = watchTimeReports(events as WatchTimeEvent[]).map((report) => {
    const at = waiting.findIndex((r) => r.videoId === report.videoId && r.sessionId === report.sessionId);
    return { report, retention: at >= 0 ? waiting.splice(at, 1)[0] : undefined };
  });
  const [sent, alone] = await Promise.all([
    Promise.all(reports.map(({ report, retention }) => sendWatchTime(report, retention))),
    Promise.all(waiting.map(sendRetention)),
  ]);
  return {
    watchTime: sent.filter((s) => s.watchTime).length,
    retention: sent.filter((s) => s.retention).length + alone.filter(Boolean).length,
  };
}

async function sendWatchTime({ videoId, sessionId, seconds }: WatchTimeReport, retention?: RetentionReport): Promise<{ watchTime: boolean; retention: boolean }> {
  try {
    const response = await fetch(`${process.env.API_URL || ''}/api/videos/${encodeURIComponent(videoId)}/watch-time`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seconds, sessionId, ...(retention ? { buckets: retention.buckets } : {}) }),
    });
    if (!response.ok) logger.warn(`[Analytics] watch-time not accepted: ${response.status}`, { videoId });
    if (!retention) return { watchTime: response.ok, retention: false };
    const answer = response.ok ? ((await response.json().catch(() => null)) as { retention?: unknown } | null) : null;
    return { watchTime: response.ok, retention: answer?.retention === true || (await sendRetention(retention)) };
  } catch (error) {
    // Whether the API took it is unknown: the buckets are not sent again, so none is counted twice
    logger.error('[Analytics] Error forwarding watch time:', error);
    return { watchTime: false, retention: false };
  }
}

async function sendRetention({ videoId, sessionId, buckets }: RetentionReport): Promise<boolean> {
  try {
    const response = await fetch(`${process.env.API_URL || ''}/api/videos/${encodeURIComponent(videoId)}/retention`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ buckets, sessionId }),
    });
    if (!response.ok) logger.warn(`[Analytics] retention not accepted: ${response.status}`, { videoId });
    return response.ok;
  } catch (error) {
    logger.error('[Analytics] Error forwarding retention:', error);
    return false;
  }
}

export async function GET() {
  // Stub for fetching analytics data
  return NextResponse.json({
    success: true,
    message: 'Analytics endpoint available',
    note: 'Use POST to send analytics events'
  });
}
