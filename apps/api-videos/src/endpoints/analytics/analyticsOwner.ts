import { can, channelRoleOf } from "@al-ummah/shared-types";
import { canOnVideo, loadChannelRecord, requestChannels } from "../../lib/channelAccess";
import { Bool, Num, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { AuthenticatedRoute, AppContext } from "../../base";
import { addAuthToSchema } from "../../lib/openapi-auth";
import { logger } from "../../lib/logger";
import { waitUntilOf } from "../../lib/search/ownership";
import { loadChannelVideos } from "../../lib/videoTallies";
import {
  attachSubscriberStats,
  type DateRange,
  daysInRange,
  lifetimeViewsByEntity,
  AnalyticsChannel,
  AnalyticsVideo,
  buildDailySeries,
  buildRetentionCurve,
  buildSummary,
  buildTraffic,
  MIN_AUDIENCE_GROUP,
  engagementRate,
  loadOwnedChannels,
  loadOwnedVideos,
  OwnershipLookup,
  loadLifetimeRollupViews,
  loadRetention,
  loadRollups,
  parseRange,
  rankTopVideos,
  reconcileLifetimeViews,
  sumSeries,
  videoAnalytics,
  totalsUpdatedAt,
} from "../../lib/analytics";
import { isInternalVideoKey } from '@al-ummah/shared-types';

const ErrorSchema = z.object({ success: z.boolean(), error: z.string() });

const SMALL_GROUPS = `Groups under ${MIN_AUDIENCE_GROUP} views in the range are counted together as other`;

const TrafficSchema = z.object({
  totalViews: z.number(),
  sources: z.record(z.string(), z.number()),
  externalHosts: z.array(z.object({ host: z.string(), views: z.number() })),
  surfaces: z.record(z.string(), z.number()).describe(`Views per client surface (web, ios, android, embed, …). ${SMALL_GROUPS}`),
  devices: z.record(z.string(), z.number()).describe(`Views per device class (phone, tablet, desktop, tv). ${SMALL_GROUPS}`),
  countries: z.record(z.string(), z.number()).describe(`Views per country (ISO code; top 50 plus other). ${SMALL_GROUPS}`),
  languages: z.record(z.string(), z.number()).describe(`Views per interface language (en, ar). ${SMALL_GROUPS}`),
  campaigns: z.record(z.string(), z.number()).describe("Views per utm_source"),
});

const RetentionSchema = z.object({
  starts: z.number(),
  points: z.array(z.object({ bucket: z.number(), share: z.number() })).nullable(),
});

const VideoAnalyticsSchema = z.object({
  videoId: z.string(),
  title: z.string(),
  titleLocalized: z.record(z.string(), z.string()).optional(),
  views: z.number(),
  likes: z.number(),
  dislikes: z.number(),
  comments: z.number(),
  shares: z.number(),
  watchTime: z.number().describe("Seconds watched in the requested range"),
  avgViewDuration: z.number().describe("Seconds"),
  clickThroughRate: z.number().describe("Impressions are not tracked; always 0"),
  engagementRate: z.number().describe("(likes + comments) / views, percent"),
  dateCreated: z.string(),
  thumbnailUrl: z.string().optional(),
});

const MetricSchema = z.object({
  date: z.string(),
  views: z.number(),
  likes: z.number(),
  comments: z.number(),
  shares: z.number(),
  subscribers: z.number().describe("New subscribers that day"),
  watchTime: z.number().describe("Seconds"),
});

const RangeQuery = {
  dateFrom: Str({ description: "ISO start date (default: 28 days ago)" }).optional(),
  dateTo: Str({ description: "ISO end date (default: now)" }).optional(),
  tz: Str({ description: "The viewer's IANA time zone (e.g. America/New_York): the default end date and the days likes, comments and subscribers fall on follow it. Unknown or absent = UTC" }).optional(),
};

const errorResponses = {
  "401": { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
  "403": { description: "Not the owner", content: { "application/json": { schema: ErrorSchema } } },
  "404": { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  "500": { description: "Internal error", content: { "application/json": { schema: ErrorSchema } } },
  "503": { description: "index_rebuilding: the ownership index is healing and the totals would be incomplete; try again shortly", content: { "application/json": { schema: ErrorSchema } } },
};

interface Scope {
  ok: boolean;
  status?: 403 | 404 | 503;
  error?: string;
  channels: AnalyticsChannel[];
  videos: AnalyticsVideo[];
}

const refused = (status: 403 | 404 | 503, error: string): Scope => ({ ok: false, status, error, channels: [], videos: [] });

/**
 * Resolve the channels (and their videos) the user may see analytics for: with `channelId` that one,
 * if they own it or are a channel admin of it; otherwise all the channels they own.
 */
async function loadScope(c: AppContext, userId: string, channelId?: string, range: DateRange = parseRange()): Promise<Scope> {
  const lookup: OwnershipLookup = { env: c.env as never, waitUntil: waitUntilOf(c as never) };
  let channels: AnalyticsChannel[];
  let videos: AnalyticsVideo[] = [];
  let incomplete = false;
  const onIncomplete = () => { incomplete = true; };
  if (channelId) {
    // The live record decides, on every request and before anything kept is looked up
    const read = () => loadChannelRecord(requestChannels(c as never), channelId);
    const record = await read().catch(read);
    if (!record || record.isDeleted || record.id !== channelId) return refused(404, "Channel not found");
    // The overview stays owned channels only; one channel's analytics also show to its channel admins
    if (!can(channelRoleOf(record, userId), 'analytics.view') || !record.userId) {
      return refused(403, "You can only view analytics for channels you own");
    }
    channels = [record as AnalyticsChannel];
    videos = await loadChannelVideos({ bucket: c.env.videos, requestUrl: c.req.url, channelId, ownerId: record.userId, lookup, onIncomplete });
  } else {
    channels = await loadOwnedChannels(c.env.channels, userId, lookup);
    if (channels.length) {
      videos = await loadOwnedVideos(c.env.videos, userId, new Set(channels.map(ch => ch.id)), undefined, lookup, onIncomplete);
    }
  }
  // While the ownership index heals, a bounded scan can miss videos: totals would be silently low
  // (QA 2026-11-11: 1 of 7 videos, 1,987 of 6,379 views). Answer like Top content does, so clients retry.
  // Without an index at all (local dev, previews) the bounded scan is the designed behaviour
  if (incomplete && (c.env as { SEARCH_DB?: unknown }).SEARCH_DB) return refused(503, "index_rebuilding");
  // Subscribers (members and channels) from the subscription store, per day in range + current totals
  return { ok: true, channels: await attachSubscriberStats(c.env as never, channels, range), videos };
}

/**
 * GET /api/analytics/summary
 */
export class AnalyticsSummaryGet extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ["Analytics"],
    summary: "Analytics summary",
    description: "🔒 Lifetime totals across the caller's channels (or one owned channel via `channelId`).",
    request: {
      query: z.object({ channelId: Str({ description: "Limit to one owned channel" }).optional(), ...RangeQuery }),
    },
    responses: {
      "200": {
        description: "Summary",
        content: {
          "application/json": {
            schema: z.object({
              totalViews: z.number(),
              totalLikes: z.number(),
              totalComments: z.number(),
              totalSubscribers: z.number(),
              totalVideos: z.number(),
              avgViewsPerVideo: z.number(),
              engagementRate: z.number(),
              topVideo: VideoAnalyticsSchema.nullable(),
            }),
          },
        },
      },
      ...errorResponses,
    },
  });

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<typeof this.schema>();
    const userId = this.getUserId(c);
    try {
      const range = parseRange(query.dateFrom, query.dateTo, undefined, query.tz);
      const scope = await loadScope(c, userId, query.channelId, range);
      if (!scope.ok) return c.json({ success: false, error: scope.error }, scope.status);
      const summary = buildSummary(scope.videos, scope.channels);
      const channelIds = scope.channels.map(ch => ch.id);
      const [rollups, rollupLifetime] = await Promise.all([
        loadRollups(c.env, "channel", channelIds, range),
        lifetimeViewsByEntity(c.env, "channel", channelIds),
      ]);
      const counters = new Map<string, number>();
      let unassignedViews = 0;
      for (const video of scope.videos) {
        // Channel-less views have no channel rollup. Keep them separate in the owner-wide summary.
        const id = video.channelId || query.channelId;
        if (id) counters.set(id, (counters.get(id) ?? 0) + (video.views || 0));
        else unassignedViews += video.views || 0;
      }
      const days = new Set(daysInRange(range));
      const rangeViews = new Map<string, number>();
      for (const rollup of rollups) {
        let views = rangeViews.get(rollup.entityId) ?? 0;
        for (const [day, entry] of Object.entries(rollup.days || {})) {
          if (days.has(day)) views += entry.views || 0;
        }
        rangeViews.set(rollup.entityId, views);
      }
      const totalViews = channelIds.reduce((sum, id) => sum + reconcileLifetimeViews(
        counters.get(id) ?? 0, rollupLifetime.get(id) ?? 0, rangeViews.get(id) ?? 0,
      ), unassignedViews);
      const reconciled = {
        ...summary,
        totalViews,
        avgViewsPerVideo: summary.totalVideos ? Math.round(totalViews / summary.totalVideos) : 0,
        engagementRate: engagementRate(totalViews, summary.totalLikes, summary.totalComments),
      };
      logger.debug("[Analytics] Summary served", { userId, channelId: query.channelId, videos: scope.videos.length });
      return c.json(reconciled);
    } catch (error) {
      logger.error("[Analytics] Summary failed", { userId, error });
      return c.json({ success: false, error: "Failed to load analytics summary" }, 500);
    }
  }
}

/**
 * GET /api/analytics/channels/:channelId
 */
export class AnalyticsChannelGet extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ["Analytics"],
    summary: "Channel analytics",
    description: "🔒 Owner only. Lifetime totals, top videos and the daily series for the range.",
    request: {
      params: z.object({ channelId: Str() }),
      query: z.object({
        ...RangeQuery,
        includeLifetime: Bool({ description: "Reconcile lifetime views against D1 rollups (default: true). Pass false on range-only requests that do not read totalViews." }).optional(),
      }),
    },
    responses: {
      "200": {
        description: "Channel analytics",
        content: {
          "application/json": {
            schema: z.object({
              channelId: z.string(),
              channelName: z.string().optional(),
              totalViews: z.number(),
              totalVideos: z.number(),
              totalSubscribers: z.number(),
              totalLikes: z.number(),
              totalComments: z.number(),
              avgViewsPerVideo: z.number(),
              avgEngagementRate: z.number(),
              topPerformingVideos: z.array(VideoAnalyticsSchema),
              recentMetrics: z.array(MetricSchema),
              traffic: TrafficSchema,
              totalsUpdatedAt: z.string().nullable().describe("When the hourly analytics rebuild last refreshed views and watch time (ISO time); null while they come from the live counters"),
            }),
          },
        },
      },
      ...errorResponses,
    },
  });

  async handle(c: AppContext) {
    const { params, query } = await this.getValidatedData<typeof this.schema>();
    const userId = this.getUserId(c);
    try {
      const range = parseRange(query.dateFrom, query.dateTo, undefined, query.tz);
      const scope = await loadScope(c, userId, params.channelId, range);
      if (!scope.ok) return c.json({ success: false, error: scope.error }, scope.status);
      const wantLifetime = query.includeLifetime !== false;
      const [rollups, rollupLifetime] = await Promise.all([
        loadRollups(c.env, "channel", [params.channelId], range),
        wantLifetime ? loadLifetimeRollupViews(c.env, "channel", [params.channelId]) : Promise.resolve(0),
      ]);
      const summary = buildSummary(scope.videos, scope.channels);
      const recentMetrics = buildDailySeries(range, scope.videos, scope.channels, rollups);
      const totalViews = reconcileLifetimeViews(summary.totalViews, rollupLifetime, sumSeries(recentMetrics).views);
      return c.json({
        channelId: params.channelId,
        channelName: scope.channels[0]?.name,
        totalViews,
        totalVideos: summary.totalVideos,
        totalSubscribers: summary.totalSubscribers,
        totalLikes: summary.totalLikes,
        totalComments: summary.totalComments,
        avgViewsPerVideo: summary.totalVideos ? Math.round(totalViews / summary.totalVideos) : 0,
        avgEngagementRate: engagementRate(totalViews, summary.totalLikes, summary.totalComments),
        topPerformingVideos: rankTopVideos(scope.videos, 10),
        recentMetrics,
        traffic: buildTraffic(rollups, range),
        totalsUpdatedAt: totalsUpdatedAt(rollups),
      });
    } catch (error) {
      logger.error("[Analytics] Channel analytics failed", { userId, channelId: params.channelId, error });
      return c.json({ success: false, error: "Failed to load channel analytics" }, 500);
    }
  }
}

/**
 * GET /api/analytics/videos/:videoId
 */
export class AnalyticsVideoGet extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ["Analytics"],
    summary: "Video analytics",
    description: "🔒 Owner only. Lifetime counters; watch time, average view duration, range counts and the daily series for the range.",
    request: {
      params: z.object({ videoId: Str() }),
      query: z.object({
        ...RangeQuery,
        includeLifetime: Bool({ description: "Reconcile lifetime views against D1 rollups (default: true). Pass false on range-only requests that do not read lifetime views." }).optional(),
      }),
    },
    responses: {
      "200": { description: "Video analytics", content: { "application/json": { schema: VideoAnalyticsSchema.extend({
        rangeViews: z.number().describe("Tracked views in the requested range (views, likes and comments are lifetime)"),
        rangeLikes: z.number().describe("Likes given in the requested range"),
        rangeComments: z.number().describe("Comments posted in the requested range"),
        recentMetrics: z.array(MetricSchema).describe("One entry per UTC day of the range, zero-filled"),
        traffic: TrafficSchema,
        totalsUpdatedAt: z.string().nullable().describe("When the hourly analytics rebuild last refreshed views and watch time (ISO time); null while they come from the live counters"),
      }) } } },
      ...errorResponses,
    },
  });

  async handle(c: AppContext) {
    const { params, query } = await this.getValidatedData<typeof this.schema>();
    const userId = this.getUserId(c);
    try {
      const object = isInternalVideoKey(params.videoId) ? null : await c.env.videos.get(params.videoId);
      const video = object ? await object.json<AnalyticsVideo>() : null;
      if (!video || video.isDeleted) return c.json({ success: false, error: "Video not found" }, 404);
      if (!(await canOnVideo(c.env as never, video as never, userId, 'analytics.view'))) {
        return c.json({ success: false, error: "You can only view analytics for your own videos" }, 403);
      }
      const range = parseRange(query.dateFrom, query.dateTo, undefined, query.tz);
      const wantLifetime = query.includeLifetime !== false;
      const [rollups, rollupLifetime] = await Promise.all([
        loadRollups(c.env, "video", [video.id], range),
        wantLifetime ? loadLifetimeRollupViews(c.env, "video", [video.id]) : Promise.resolve(0),
      ]);
      const daily = buildDailySeries(range, [video], [], rollups);
      const inRange = sumSeries(daily);
      const stats = videoAnalytics(video, rollups, range);
      const views = reconcileLifetimeViews(stats.views, rollupLifetime, inRange.views);
      return c.json({
        ...stats,
        views,
        engagementRate: engagementRate(views, stats.likes, stats.comments),
        rangeViews: inRange.views,
        rangeLikes: inRange.likes,
        rangeComments: inRange.comments,
        recentMetrics: daily,
        traffic: buildTraffic(rollups, range),
        totalsUpdatedAt: totalsUpdatedAt(rollups),
      });
    } catch (error) {
      logger.error("[Analytics] Video analytics failed", { userId, videoId: params.videoId, error });
      return c.json({ success: false, error: "Failed to load video analytics" }, 500);
    }
  }
}

/**
 * GET /api/analytics/videos/:videoId/retention
 */
export class AnalyticsRetentionGet extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ["Analytics"],
    summary: "Video retention curve",
    description: "🔒 Owner only. Share of viewers still watching at each 5% of the video. No curve below the minimum number of starts.",
    request: {
      params: z.object({ videoId: Str() }),
      query: z.object({
        ...RangeQuery,
        includeLifetime: Bool({ description: "Reconcile lifetime views against D1 rollups (default: true). Pass false on range-only requests that do not read lifetime views." }).optional(),
      }),
    },
    responses: {
      "200": { description: "Retention curve", content: { "application/json": { schema: RetentionSchema } } },
      ...errorResponses,
    },
  });

  async handle(c: AppContext) {
    const { params, query } = await this.getValidatedData<typeof this.schema>();
    const userId = this.getUserId(c);
    try {
      const object = isInternalVideoKey(params.videoId) ? null : await c.env.videos.get(params.videoId);
      const video = object ? await object.json<AnalyticsVideo>() : null;
      if (!video || video.isDeleted) return c.json({ success: false, error: "Video not found" }, 404);
      if (!(await canOnVideo(c.env as never, video as never, userId, 'analytics.view'))) {
        return c.json({ success: false, error: "You can only view analytics for your own videos" }, 403);
      }
      const range = parseRange(query.dateFrom, query.dateTo, undefined, query.tz);
      const docs = await loadRetention(c.env, video.id, range);
      return c.json(buildRetentionCurve(docs, range));
    } catch (error) {
      logger.error("[Analytics] Retention failed", { userId, videoId: params.videoId, error });
      return c.json({ success: false, error: "Failed to load retention" }, 500);
    }
  }
}

/**
 * GET /api/analytics/metrics
 */
export class AnalyticsMetricsGet extends AuthenticatedRoute {
  schema = addAuthToSchema({
    tags: ["Analytics"],
    summary: "Daily analytics metrics",
    description: "🔒 Daily views, watch time (processor rollups), likes, comments and new subscribers for the caller's channels (or one owned channel).",
    request: {
      query: z.object({
        channelId: Str({ description: "Limit to one owned channel" }).optional().nullable(),
        limit: Num({ description: "Return only the most recent N days" }).optional(),
        ...RangeQuery,
      }),
    },
    responses: {
      "200": { description: "Daily metrics, oldest first", content: { "application/json": { schema: z.array(MetricSchema) } } },
      ...errorResponses,
    },
  });

  async handle(c: AppContext) {
    const { query } = await this.getValidatedData<typeof this.schema>();
    const userId = this.getUserId(c);
    try {
      const range = parseRange(query.dateFrom, query.dateTo, undefined, query.tz);
      const scope = await loadScope(c, userId, query.channelId, range);
      if (!scope.ok) return c.json({ success: false, error: scope.error }, scope.status);
      const rollups = await loadRollups(c.env, "channel", scope.channels.map(ch => ch.id), range);
      let series = buildDailySeries(range, scope.videos, scope.channels, rollups);
      if (query.limit && query.limit > 0) series = series.slice(-Math.floor(query.limit));
      return c.json(series);
    } catch (error) {
      logger.error("[Analytics] Metrics failed", { userId, error });
      return c.json({ success: false, error: "Failed to load analytics metrics" }, 500);
    }
  }
}

export { engagementRate };
