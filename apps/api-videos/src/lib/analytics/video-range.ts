/**
 * One video's numbers for a range, for its own analytics page and for a channel they are shared with
 * (endpoints/analytics/analyticsOwner.ts, endpoints/collaboration/collaborationAnalytics.ts). Views, likes and
 * comments are lifetime; the rest is for the range.
 */
import {
  buildDailySeries,
  buildTraffic,
  engagementRate,
  loadLifetimeRollupViews,
  loadRollups,
  reconcileLifetimeViews,
  sumSeries,
  totalsUpdatedAt,
  videoAnalytics,
  type AnalyticsVideo,
  type DateRange,
} from "../analytics";

export async function videoAnalyticsInRange(env: Parameters<typeof loadRollups>[0], video: AnalyticsVideo, range: DateRange, withLifetime = true) {
  const [rollups, rollupLifetime] = await Promise.all([
    loadRollups(env, "video", [video.id], range),
    withLifetime ? loadLifetimeRollupViews(env, "video", [video.id]) : Promise.resolve(0),
  ]);
  const recentMetrics = buildDailySeries(range, [video], [], rollups);
  const inRange = sumSeries(recentMetrics);
  const stats = videoAnalytics(video, rollups, range);
  const views = reconcileLifetimeViews(stats.views, rollupLifetime, inRange.views);
  return {
    ...stats,
    views,
    engagementRate: engagementRate(views, stats.likes, stats.comments),
    rangeViews: inRange.views,
    rangeLikes: inRange.likes,
    rangeComments: inRange.comments,
    recentMetrics,
    traffic: buildTraffic(rollups, range),
    totalsUpdatedAt: totalsUpdatedAt(rollups),
  };
}
