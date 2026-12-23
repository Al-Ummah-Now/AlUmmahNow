import { CATEGORY_SLUG_PATTERN, mayBeKidsCategory } from "@al-ummah/shared-types";
import { PublicRoute, AppContext } from "../../base";
import { publicVideoFields } from '../../lib/transformations';
import { isVideoPubliclyVisible } from "../../lib/visibility";
import { Num, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { VideoObject, VideoCategory } from "@al-ummah/shared-types";
import R2Repository from "../../lib/r2Repo";
import { IndexManager, INDEX_STALENESS_THRESHOLD } from "../../lib/indexManager";
import { processTrendingVideos, processTimeWindowTrendingVideos, processCategoryTrendingVideos } from "../../lib/trendingAlgorithm";
import { logger } from "../../lib/logger";
import { emptyShelf } from "../../lib/shelf";
import { sectionFromIndex, decodeOffset, encodeOffset } from "../../lib/sections/sectionIndex";
import { FeedVideoFields, RailInfoSchema, feedItem, railItems, readRail } from "../../lib/ranking/sectionResponse";
import { railLabelFields, railScope } from "../../lib/ranking/serve";

const TrendingMetadataSchema = z.object({
  rank: z.number(),
  score: z.number(),
  viewsVelocity: z.number(),
  percentageIncrease: z.number(),
  peakTime: z.string().optional(),
});

const TrendingVideoResponseSchema = z.object({
  ...FeedVideoFields,
  trendingMetadata: TrendingMetadataSchema.optional(),
});

const TrendingVideosResponseSchema = z.object({
  success: z.boolean(),
  data: z.array(TrendingVideoResponseSchema),
  cursor: z.string().optional(),
  metadata: z.object({
    algorithmVersion: z.string(),
    lastCalculated: z.string(),
    nextUpdate: z.string(),
    fromIndex: z.boolean(),
    rail: RailInfoSchema.optional(),
  }),
});

export class TrendingVideosSection extends PublicRoute {
  schema = {
    tags: ["Video Sections"],
    summary: "Get Trending Videos",
    description: "Get trending videos based on velocity, engagement, and recency algorithms.",
    request: {
      query: z.object({
        limit: Num({
          description: "Number of videos to return (1-50)",
          default: 12,
        }),
        cursor: Str({
          description: "Pagination cursor from previous response",
        }).optional(),
        algorithm: z.enum(['velocity', 'engagement', 'hybrid']).optional().default('hybrid').describe("Trending algorithm to use"),
        window: z.enum(['day', 'week', 'month']).optional().describe("Trending window (discovery ranking): today, this week or this month. Overrides timeWindow"),
        timeWindow: z.enum(['6h', '12h', '24h', '48h']).optional().default('24h').describe("Older clients: any value means the day window"),
        language: z.enum(['ar', 'en']).optional().describe("Viewer's language: its videos rank higher (others stay)"),
        category: z.string().regex(CATEGORY_SLUG_PATTERN).optional().describe("Filter by video category"),
        region: Str({
          description: "Geographic region for trending (future enhancement)",
        }).optional(),
      }),
    },
    responses: {
      "200": {
        description: "Returns trending videos with metadata",
        content: {
          "application/json": {
            schema: TrendingVideosResponseSchema,
          },
        },
      },
      "400": {
        description: "Bad request - invalid parameters",
        content: {
          "application/json": {
            schema: z.object({
              success: z.boolean(),
              error: z.string(),
            }),
          },
        },
      },
      "500": {
        description: "Internal server error",
        content: {
          "application/json": {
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
    // Validation stays outside the try: invalid input is a 400 from chanfana
    const data = await this.getValidatedData<typeof this.schema>();
    try {
      const { limit, cursor, algorithm = 'hybrid', timeWindow = '24h', category, region, window, language } = data.query;

      // Ranked rails (wiki E07 "Discovery ranking"): the whole library, keyset pages, relabelled when signal is thin
      const ranked = await readRail(c, { rail: `trending:${window ?? 'day'}`, scope: railScope({ category, language }), limit, cursor });
      if (ranked) {
        return c.json({
          success: true,
          data: railItems(ranked, (entry) => ({
            trendingMetadata: { rank: entry.position, score: entry.score, viewsVelocity: 0, percentageIncrease: 0, peakTime: undefined },
          })),
          cursor: ranked.nextCursor,
          metadata: {
            algorithmVersion: "2.0.0",
            lastCalculated: ranked.meta.computedAt,
            nextUpdate: new Date(Date.parse(ranked.meta.computedAt) + 60 * 60 * 1000).toISOString(),
            fromIndex: true,
            rail: railLabelFields(ranked.meta),
          },
        });
      }

      // Parse time window to hours
      const timeWindowHours = parseTimeWindow(timeWindow);

      // Initialize managers
      const videoBucket = c.env.videos;
      const indexManager = new IndexManager(videoBucket);
      const videoRepo = new R2Repository<VideoObject>(videoBucket);

      // From the D1 search index when it is bound (SCALABILITY-AUDIT AV-15)
      const page = await sectionFromIndex(c.env, {
        sort: 'trending',
        algorithm,
        limit,
        offset: decodeOffset(cursor),
        category,
        since: timeWindow !== '24h' ? Date.now() - timeWindowHours * 60 * 60 * 1000 : undefined,
      });
      if (page) {
        return c.json({
          success: true,
          data: page.videos.map((video) => {
            const t = page.trending?.get(video.id);
            return transformTrendingVideoForResponse({
              ...publicVideoFields(video),
              trendingMetadata: t && {
                rank: t.rank,
                score: t.score,
                viewsVelocity: t.viewsVelocity,
                percentageIncrease: t.viewsVelocity > 0 ? Math.min(100, Math.round(t.viewsVelocity * 10)) : 0,
                peakTime: undefined,
              },
            });
          }),
          cursor: page.nextOffset !== undefined ? encodeOffset(page.nextOffset) : undefined,
          metadata: {
            algorithmVersion: "1.0.0",
            lastCalculated: new Date().toISOString(),
            nextUpdate: new Date(Date.now() + INDEX_STALENESS_THRESHOLD.trending * 60 * 1000).toISOString(),
            fromIndex: true,
          },
        });
      }

      // The fallbacks below read records, which do not say what is suitable for kids: a kids category stays empty
      if (mayBeKidsCategory(category)) {
        const now = new Date();
        return c.json({
          success: true,
          data: [],
          cursor: undefined,
          metadata: { algorithmVersion: "1.0.0", lastCalculated: now.toISOString(), nextUpdate: new Date(now.getTime() + INDEX_STALENESS_THRESHOLD.trending * 60 * 1000).toISOString(), fromIndex: false },
        });
      }

      // Without it: the stored R2 index even when stale, else one page of the bucket;
      // never a rebuild on the request path
      const trendingIndex = await indexManager.getTrendingVideosIndex();
      let trendingVideos: any[] = [];
      let fromIndex = false;

      if (trendingIndex) {
        // Use index data
        logger.debug("Using trending videos index", { algorithm: trendingIndex.algorithm, indexVideos: trendingIndex.videos.length });
        fromIndex = true;

        // Handle cursor-based pagination
        let startIndex = 0;
        if (cursor) {
          try {
            const decodedCursor = JSON.parse(atob(cursor));
            startIndex = decodedCursor.offset || 0;
          } catch (e) {
            logger.debug("Invalid cursor provided", { cursor });
          }
        }

        const endIndex = startIndex + limit;
        const pageVideos = trendingIndex.videos.slice(startIndex, endIndex);

        // Fetch full video objects and merge with trending metadata
        trendingVideos = await Promise.all(
          pageVideos.map(async (trendingVideo, index) => {
            const video = await videoRepo.getObject(trendingVideo.videoId);
            if (!isVideoPubliclyVisible(video)) return null;

            // Apply category filter
            if (category && video.category !== category) return null;

            return {
              ...publicVideoFields(video),
              trendingMetadata: {
                rank: startIndex + index + 1,
                score: trendingVideo.trendingScore,
                viewsVelocity: trendingVideo.viewsVelocity,
                percentageIncrease: Math.round(trendingVideo.viewsVelocity * 10), // Estimated
                peakTime: undefined, // Would need historical data
              },
            };
          })
        ).then(results => results.filter(v => isVideoPubliclyVisible(v)));

        // Create next cursor if there are more results
        const nextCursor = endIndex < trendingIndex.videos.length
          ? btoa(JSON.stringify({ offset: endIndex }))
          : undefined;

        const nextUpdateTime = new Date(Date.now() + INDEX_STALENESS_THRESHOLD.trending * 60 * 1000).toISOString();

        return c.json({
          success: true,
          data: trendingVideos.map(transformTrendingVideoForResponse),
          cursor: nextCursor,
          metadata: {
            algorithmVersion: "1.0.0",
            lastCalculated: trendingIndex.lastUpdated,
            nextUpdate: nextUpdateTime,
            fromIndex: true,
          },
        });
      } else {
        // Fall back to direct calculation
        logger.debug("Index stale or not found, calculating trending videos", { algorithm, timeWindow });
        fromIndex = false;

        // Fetch videos for trending calculation
        const allVideos: VideoObject[] = [];
        let fetchCursor: string | undefined;
        let iterations = 0;

        while (iterations < 1) { // One page: a bounded fallback while the search index is unavailable
          const result = await videoRepo.listObjects(100, fetchCursor);
          allVideos.push(...(result.items || []));

          if (!result.cursor) break;
          fetchCursor = result.cursor;
          iterations++;
        }

        // Calculate trending based on parameters
        let trendingData;
        if (category) {
          trendingData = processCategoryTrendingVideos(allVideos, category, algorithm, limit);
        } else if (timeWindow !== '24h') {
          trendingData = processTimeWindowTrendingVideos(allVideos, timeWindowHours, algorithm, limit);
        } else {
          trendingData = processTrendingVideos(allVideos, algorithm, limit);
        }

        // Map trending data to full video objects
        trendingVideos = await Promise.all(
          trendingData.map(async (trending) => {
            const video = allVideos.find(v => v.id === trending.videoId);
            if (!isVideoPubliclyVisible(video)) return null;

            return {
              ...publicVideoFields(video),
              trendingMetadata: {
                rank: trending.rank || 0,
                score: trending.trendingScore,
                viewsVelocity: trending.viewsVelocity,
                percentageIncrease: trending.percentageIncrease,
                peakTime: undefined,
              },
            };
          })
        ).then(results => results.filter(v => isVideoPubliclyVisible(v)));


        const nextUpdateTime = new Date(Date.now() + INDEX_STALENESS_THRESHOLD.trending * 60 * 1000).toISOString();

        return c.json({
          success: true,
          data: trendingVideos.map(transformTrendingVideoForResponse),
          cursor: undefined, // No cursor for calculated results
          metadata: {
            algorithmVersion: "1.0.0",
            lastCalculated: new Date().toISOString(),
            nextUpdate: nextUpdateTime,
            fromIndex: false,
          },
        });
      }
    } catch (error) {
      return emptyShelf(c, "trending", error);
    }
  }
}

/**
 * Parse time window string to hours
 */
function parseTimeWindow(timeWindow: string): number {
  switch (timeWindow) {
    case '6h': return 6;
    case '12h': return 12;
    case '24h': return 24;
    case '48h': return 48;
    default: return 24;
  }
}

/**
 * Transform trending video for response
 */
function transformTrendingVideoForResponse(video: any) {
  return { ...feedItem(video), trendingMetadata: video.trendingMetadata };
}
