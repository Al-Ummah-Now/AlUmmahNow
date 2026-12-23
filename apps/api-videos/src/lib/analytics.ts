/**
 * Owner-scoped analytics built from data the platform actually stores.
 *
 * Sources:
 * - Video objects (videos bucket): lifetime `views` counter, `likes[]`,
 *   `dislikes[]` and `comments[]` records (each with `dateCreated`).
 * - Channel subscriptions (NOTIFICATIONS_DB channel_subscriptions, or the legacy
 *   R2 `subscriptions[]` of channels not imported yet): one per subscriber
 *   identity, a member subscribing as themselves or as one of their channels
 *   (attachSubscriberStats). `subscribers[]` records are the older test shape.
 * - Daily view/watch-time rollups written by the processor for every tracked view
 *   (analytics bucket, `analytics/rollups/{video|channel}/<id>/<YYYY-MM>.json`).
 *
 * Nothing is estimated or randomized. Metrics the platform does not record
 * (shares, impressions/click-through) are reported as 0.
 */

import { logger } from './logger';
import { OwnershipEnv, ownedVideoIds, ownerContentIds, scheduleOwnershipHeal } from './search/ownership';
import { FALLBACK_SCAN_OBJECTS } from './scanBudget';
import { RETENTION_BUCKET_COUNT } from '@al-ummah/shared-types';
import { SLOT_MS, subscriberDailyStats } from './subscription-store';
import { localDayEnd, localDayKey, localDayStart, validTimeZone } from './local-day';
import { isInternalVideoKey } from '@al-ummah/shared-types';
import { TOTALS_KEEP_DAYS } from './analytics/lake-rebuild';

/**
 * A video's reactions as numbers: how many there are, and when they were made, without who made them
 * or what they wrote. The times are pairs of a 15-minute slot (epoch ms / SLOT_MS) and a count.
 */
export interface VideoTally {
  likes: number;
  dislikes: number;
  /** Comments that are not deleted */
  comments: number;
  likeSlots: number[];
  commentSlots: number[];
}

export interface AnalyticsVideo {
  id: string;
  title?: string;
  titleLocalized?: Record<string, string>;
  userId?: string;
  channelId?: string;
  thumbnailUrl?: string;
  dateCreated?: string;
  views?: number;
  duration?: number;
  likes?: Array<{ dateCreated?: string }>;
  dislikes?: Array<{ dateCreated?: string }>;
  comments?: Array<{ dateCreated?: string; isDeleted?: boolean }>;
  /** Set instead of the three lists above on a video kept between requests (videoTallies.ts) */
  tally?: VideoTally;
  isDeleted?: boolean;
}

export interface AnalyticsChannel {
  id: string;
  name?: string;
  userId?: string;
  subscribers?: Array<{ dateCreated?: string }>;
  /** Legacy R2 subscriptions (channels not imported into D1 yet) */
  subscriptions?: Array<{ channelId?: string; userId?: string; dateCreated?: string }> | null;
  /** New subscribers per day (the range's time zone), from the subscription store (attachSubscriberStats) */
  subscribersByDay?: Record<string, number>;
  /** Current subscriber count, from the subscription store (attachSubscriberStats) */
  subscriberTotal?: number;
  isDeleted?: boolean;
}

export interface DailyRollupEntry {
  views: number;
  watchTime: number;
  traffic?: Record<string, number>;
  externalHosts?: Record<string, number>;
  /** Request-origin breakdowns (processor originIncrements) */
  surfaces?: Record<string, number>;
  devices?: Record<string, number>;
  countries?: Record<string, number>;
  /** Views per interface language (en, ar) */
  languages?: Record<string, number>;
  campaigns?: Record<string, number>;
}

export interface MonthlyRollup {
  days: Record<string, DailyRollupEntry>;
  /**
   * Set on the document that carries the analytics lake's totals (ANALYTICS_SOURCE=lake): when
   * the hourly rebuild last replaced them (wiki AUN-ANALYTICS-LAKE, L3).
   */
  totalsUpdatedAt?: string;
}

type EntityRollup = MonthlyRollup & { entityId: string };

export interface DailyMetric {
  date: string;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  subscribers: number;
  watchTime: number;
}

export interface DateRange {
  from: Date;
  to: Date;
  /** The viewer's IANA zone (Studio's `tz`): `from`/`to` are its calendar days and events fall on its local day. Absent = UTC. */
  timeZone?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_RANGE_DAYS = 366;
export const DEFAULT_RANGE_DAYS = 28;

export function dayKey(date: Date, timeZone = 'UTC'): string {
  return localDayKey(date.getTime(), timeZone);
}

/**
 * Parse `dateFrom`/`dateTo` (ISO dates). Defaults to the last 28 days and clamps
 * the range to one year so a single request stays bounded.
 */
export function parseRange(dateFrom?: string, dateTo?: string, now: Date = new Date(), tz?: string): DateRange {
  const timeZone = validTimeZone(tz);
  // Without dateTo the range ends on the viewer's today, not the UTC one (after 7 pm in New York
  // UTC is already tomorrow)
  const today = timeZone === 'UTC' ? now : new Date(`${localDayKey(now.getTime(), timeZone)}T00:00:00Z`);
  const toCandidate = dateTo ? new Date(dateTo) : today;
  const to = Number.isFinite(toCandidate.getTime()) ? toCandidate : today;
  const fromCandidate = dateFrom ? new Date(dateFrom) : new Date(to.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS);
  let from = Number.isFinite(fromCandidate.getTime()) ? fromCandidate : new Date(to.getTime() - (DEFAULT_RANGE_DAYS - 1) * DAY_MS);
  if (from > to) from = to;
  if ((to.getTime() - from.getTime()) / DAY_MS > MAX_RANGE_DAYS) {
    from = new Date(to.getTime() - MAX_RANGE_DAYS * DAY_MS);
  }
  return timeZone === 'UTC' ? { from, to } : { from, to, timeZone };
}

export function daysInRange(range: DateRange): string[] {
  const days: string[] = [];
  const start = Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), range.from.getUTCDate());
  const end = Date.UTC(range.to.getUTCFullYear(), range.to.getUTCMonth(), range.to.getUTCDate());
  for (let t = start; t <= end; t += DAY_MS) days.push(dayKey(new Date(t)));
  return days;
}

export function monthsInRange(range: DateRange): string[] {
  return [...new Set(daysInRange(range).map(day => day.slice(0, 7)))];
}

/** The equally long period immediately before `range`. */
export function previousRange(range: DateRange): DateRange {
  const length = range.to.getTime() - range.from.getTime();
  const to = new Date(range.from.getTime() - DAY_MS);
  return { from: new Date(to.getTime() - length), to, ...(range.timeZone ? { timeZone: range.timeZone } : {}) };
}

function emptySeries(days: string[]): Map<string, DailyMetric> {
  return new Map(days.map(date => [date, { date, views: 0, likes: 0, comments: 0, shares: 0, subscribers: 0, watchTime: 0 }]));
}

type DatedEvents = Array<{ dateCreated?: string; isDeleted?: boolean }>;

/** When the events that are not deleted were made (epoch ms); an event without a readable date has no day. */
function eventTimes(events: DatedEvents | undefined): number[] {
  const times: number[] = [];
  for (const event of events || []) {
    if (!event?.dateCreated || event.isDeleted) continue;
    const time = new Date(event.dateCreated).getTime();
    if (Number.isFinite(time)) times.push(time);
  }
  return times;
}

function countByDay(
  series: Map<string, DailyMetric>,
  events: DatedEvents | undefined,
  field: 'likes' | 'comments' | 'subscribers',
  timeZone = 'UTC'
): void {
  for (const time of eventTimes(events)) {
    const entry = series.get(localDayKey(time, timeZone));
    if (entry) entry[field] += 1;
  }
}

function slotsOf(events: DatedEvents | undefined): number[] {
  const slots = new Map<number, number>();
  for (const time of eventTimes(events)) {
    const slot = Math.floor(time / SLOT_MS);
    slots.set(slot, (slots.get(slot) ?? 0) + 1);
  }
  return [...slots].flat();
}

/** As countByDay, from a tally: every zone's midnight falls between two slots, so a slot is on one day. */
function countSlotsByDay(series: Map<string, DailyMetric>, slots: number[], field: 'likes' | 'comments', timeZone = 'UTC'): void {
  for (let i = 0; i + 1 < slots.length; i += 2) {
    const entry = series.get(localDayKey(slots[i] * SLOT_MS, timeZone));
    if (entry) entry[field] += slots[i + 1];
  }
}

/** The video's reactions as numbers (VideoTally). */
export function tallyOf(video: AnalyticsVideo): VideoTally {
  return {
    likes: likeCount(video),
    dislikes: dislikeCount(video),
    comments: activeComments(video),
    likeSlots: slotsOf(video.likes),
    commentSlots: slotsOf(video.comments),
  };
}

/**
 * Pure: build a daily series from videos, channels and view rollups. Likes, comments and
 * subscribers fall on their day in `range.timeZone`; view and watch-time counters are stored per
 * UTC day and keep their date (local-day.ts).
 */
export function buildDailySeries(
  range: DateRange,
  videos: AnalyticsVideo[],
  channels: AnalyticsChannel[],
  rollups: MonthlyRollup[]
): DailyMetric[] {
  const days = daysInRange(range);
  const series = emptySeries(days);
  for (const video of videos) {
    if (video.tally) {
      countSlotsByDay(series, video.tally.likeSlots, 'likes', range.timeZone);
      countSlotsByDay(series, video.tally.commentSlots, 'comments', range.timeZone);
      continue;
    }
    countByDay(series, video.likes, 'likes', range.timeZone);
    countByDay(series, video.comments, 'comments', range.timeZone);
  }
  for (const channel of channels) {
    if (channel.subscribersByDay) {
      for (const [date, n] of Object.entries(channel.subscribersByDay)) {
        const entry = series.get(date);
        if (entry) entry.subscribers += n;
      }
    } else {
      countByDay(series, channel.subscribers, 'subscribers', range.timeZone);
    }
  }
  for (const rollup of rollups) {
    for (const [date, entry] of Object.entries(rollup?.days || {})) {
      const target = series.get(date);
      if (!target) continue;
      target.views += entry.views || 0;
      target.watchTime += entry.watchTime || 0;
    }
  }
  return days.map(date => {
    const entry = series.get(date)!;
    return { ...entry, watchTime: Math.round(entry.watchTime) };
  });
}

export function sumSeries(series: DailyMetric[]): Omit<DailyMetric, 'date'> {
  return series.reduce(
    (acc, d) => ({
      views: acc.views + d.views,
      likes: acc.likes + d.likes,
      comments: acc.comments + d.comments,
      shares: acc.shares + d.shares,
      subscribers: acc.subscribers + d.subscribers,
      watchTime: acc.watchTime + d.watchTime,
    }),
    { views: 0, likes: 0, comments: 0, shares: 0, subscribers: 0, watchTime: 0 }
  );
}

export function activeComments(video: AnalyticsVideo): number {
  return video.tally?.comments ?? (video.comments || []).filter(c => !c?.isDeleted).length;
}

function likeCount(video: AnalyticsVideo): number {
  return video.tally?.likes ?? (video.likes?.length || 0);
}

function dislikeCount(video: AnalyticsVideo): number {
  return video.tally?.dislikes ?? (video.dislikes?.length || 0);
}

/** (likes + comments) / views as a percentage, one decimal. */
export function engagementRate(views: number, likes: number, comments: number): number {
  if (!views) return 0;
  return Math.round(((likes + comments) / views) * 1000) / 10;
}

export interface VideoAnalyticsResult {
  videoId: string;
  title: string;
  titleLocalized?: Record<string, string>;
  views: number;
  likes: number;
  dislikes: number;
  comments: number;
  shares: number;
  watchTime: number;
  avgViewDuration: number;
  clickThroughRate: number;
  engagementRate: number;
  dateCreated: string;
  thumbnailUrl?: string;
}

/**
 * Lifetime counters for a video plus watch time from the rollups provided.
 * Average view duration is watch time over the views that reported it (rollup views).
 */
/**
 * Lifetime counters, plus watch time and average view duration for `range`.
 * Rollups are whole months (legacy documents), so days outside the range are skipped.
 */
export function videoAnalytics(video: AnalyticsVideo, rollups: MonthlyRollup[] = [], range?: DateRange): VideoAnalyticsResult {
  const views = video.views || 0;
  const likes = likeCount(video);
  const comments = activeComments(video);
  const inRange = range ? new Set(daysInRange(range)) : null;
  let rollupViews = 0;
  let watchTime = 0;
  for (const rollup of rollups) {
    for (const [day, entry] of Object.entries(rollup?.days || {})) {
      if (inRange && !inRange.has(day)) continue;
      rollupViews += entry.views || 0;
      watchTime += entry.watchTime || 0;
    }
  }
  return {
    videoId: video.id,
    title: video.title || '',
    titleLocalized: video.titleLocalized,
    views,
    likes,
    dislikes: dislikeCount(video),
    comments,
    shares: 0,
    watchTime: Math.round(watchTime),
    avgViewDuration: rollupViews ? Math.round(watchTime / rollupViews) : 0,
    clickThroughRate: 0,
    engagementRate: engagementRate(views, likes, comments),
    dateCreated: video.dateCreated || '',
    thumbnailUrl: video.thumbnailUrl,
  };
}

export function rankTopVideos(videos: AnalyticsVideo[], limit = 5): VideoAnalyticsResult[] {
  return videos
    .map(video => videoAnalytics(video))
    .sort((a, b) => b.views - a.views || b.likes - a.likes)
    .slice(0, limit);
}

export interface SummaryResult {
  totalViews: number;
  totalLikes: number;
  totalComments: number;
  totalSubscribers: number;
  totalVideos: number;
  avgViewsPerVideo: number;
  engagementRate: number;
  topVideo: VideoAnalyticsResult | null;
}

export function buildSummary(videos: AnalyticsVideo[], channels: AnalyticsChannel[]): SummaryResult {
  const totalViews = videos.reduce((n, v) => n + (v.views || 0), 0);
  const totalLikes = videos.reduce((n, v) => n + likeCount(v), 0);
  const totalComments = videos.reduce((n, v) => n + activeComments(v), 0);
  const totalSubscribers = channels.reduce((n, c) => n + (c.subscriberTotal ?? c.subscribers?.length ?? 0), 0);
  const top = rankTopVideos(videos, 1);
  return {
    totalViews,
    totalLikes,
    totalComments,
    totalSubscribers,
    totalVideos: videos.length,
    avgViewsPerVideo: videos.length ? Math.round(totalViews / videos.length) : 0,
    engagementRate: engagementRate(totalViews, totalLikes, totalComments),
    topVideo: top[0] || null,
  };
}

// ---------------------------------------------------------------------------
// R2 loaders
// ---------------------------------------------------------------------------


async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  try {
    const object = await bucket.get(key);
    return object ? await object.json<T>() : null;
  } catch (error) {
    logger.warn('[analytics] Unreadable object', { key, error });
    return null;
  }
}

/**
 * Where the loaders may read the ownership index instead of scanning a bucket:
 * the worker env (SEARCH_DB + buckets) and the request's waitUntil, used to
 * schedule a heal when the index cannot be trusted yet.
 */
export interface OwnershipLookup {
  env: OwnershipEnv;
  waitUntil: ((promise: Promise<unknown>) => void) | null;
}

/**
 * Ids the user owns from the ownership index, or null when the caller must
 * scan (no lookup given, index incomplete or unavailable; a heal is scheduled).
 */
async function indexedIds(
  lookup: OwnershipLookup | undefined,
  kind: 'video' | 'channel',
  userId: string,
  channelIds?: Set<string>
): Promise<string[] | null> {
  if (!lookup) return null;
  const ids = kind === 'video' ? await ownedVideoIds(lookup.env, userId, [...(channelIds ?? [])]) : await ownerContentIds(lookup.env, kind, userId);
  if (!ids) scheduleOwnershipHeal(lookup.env, lookup.waitUntil, kind);
  return ids;
}

/** All channels owned by the user. */
export async function loadOwnedChannels(bucket: R2Bucket, userId: string, lookup?: OwnershipLookup): Promise<AnalyticsChannel[]> {
  const isOwned = (channel: AnalyticsChannel | null): channel is AnalyticsChannel =>
    !!channel?.id && channel.userId === userId && !channel.isDeleted;
  const ids = await indexedIds(lookup, 'channel', userId);
  if (ids) {
    const channels = await Promise.all(ids.map(id => readJson<AnalyticsChannel>(bucket, id)));
    return channels.filter(isOwned);
  }
  // Fallback while the ownership index is incomplete: bounded (SCALABILITY-AUDIT AV-16)
  const owned: AnalyticsChannel[] = [];
  let cursor: string | undefined;
  let scanned = 0;
  do {
    const page = await bucket.list({ limit: 100, cursor });
    scanned += page.objects.length;
    const channels = await Promise.all(page.objects.map(o => readJson<AnalyticsChannel>(bucket, o.key)));
    owned.push(...channels.filter(isOwned));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && scanned < FALLBACK_SCAN_OBJECTS);
  return owned;
}

/** Not deleted, and on one of the channels, whoever the record names; a video without a channel is its own owner's. */
export function isOwnedVideo(video: AnalyticsVideo | null, userId: string, channelIds: Set<string>): video is AnalyticsVideo {
  return !!video?.id && !video.isDeleted && (video.channelId ? channelIds.has(video.channelId) : video.userId === userId);
}

/**
 * Videos (any visibility) of the given channels (the user's, or ones they may see), and the user's own without a channel.
 * Reads only those videos when the ownership index is complete; otherwise
 * scans at most `maxObjects` keys.
 */
export async function loadOwnedVideos(
  bucket: R2Bucket,
  userId: string,
  channelIds: Set<string>,
  maxObjects = FALLBACK_SCAN_OBJECTS,
  lookup?: OwnershipLookup,
  /** Called when the fallback scan stopped at its bound, so the list may miss videos. */
  onIncomplete?: () => void
): Promise<AnalyticsVideo[]> {
  const isOwned = (video: AnalyticsVideo | null): video is AnalyticsVideo => isOwnedVideo(video, userId, channelIds);
  const ids = await indexedIds(lookup, 'video', userId, channelIds);
  if (ids) {
    const videos = await Promise.all(ids.map(id => readJson<AnalyticsVideo>(bucket, id)));
    return videos.filter(isOwned);
  }
  const videos: AnalyticsVideo[] = [];
  let cursor: string | undefined;
  let scanned = 0;
  do {
    const page = await bucket.list({ limit: 100, cursor });
    const keys = page.objects
      .map(o => o.key)
      .filter(key => !isInternalVideoKey(key));
    scanned += keys.length;
    const items = await Promise.all(keys.map(key => readJson<AnalyticsVideo>(bucket, key)));
    videos.push(...items.filter(isOwned));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && scanned < maxObjects);
  if (cursor) onIncomplete?.();
  return videos;
}

export interface RollupSources {
  /** D1 daily counters written by the processor (table analytics_daily) */
  NOTIFICATIONS_DB?: D1Database;
  /** Legacy monthly documents, until the processor has imported them into D1 */
  analytics_rollups?: R2Bucket;
  /**
   * `lake`: views and watch time come from the analytics lake's hourly totals (lake_totals) for
   * every day the lake has rebuilt; other days and every breakdown stay on the counters. Anything
   * else (the default): the counters only. Wiki AUN-ANALYTICS-LAKE L3; switched once the
   * reconcile has been clean for 14 final days (decision AL-D3).
   */
  ANALYTICS_SOURCE?: string;
}

/** When the lake totals in `rollups` were last rebuilt, or null when they all come from the counters. */
export function totalsUpdatedAt(rollups: MonthlyRollup[]): string | null {
  let latest: string | null = null;
  for (const rollup of rollups) {
    if (rollup?.totalsUpdatedAt && (!latest || rollup.totalsUpdatedAt > latest)) latest = rollup.totalsUpdatedAt;
  }
  return latest;
}

/**
 * Replaces the counters' views and watch time with the lake's for the days the lake has rebuilt.
 * Reads lake_days by its key (one row per day) and lake_totals of each day's active generation through idx_lake_totals_entity.
 * Any failure keeps the counters' numbers.
 */
async function applyLakeTotals(
  db: D1Database,
  out: EntityRollup[],
  entityType: 'video' | 'channel',
  entityIds: string[],
  fromDay: string,
  toDay: string
): Promise<void> {
  try {
    const dayRows = await db
      .prepare('SELECT day, checked_at FROM lake_days WHERE day >= ? AND day <= ?')
      .bind(fromDay, toDay)
      .all<{ day: string; checked_at: string }>();
    const covered = new Set<string>();
    let updatedAt = '';
    for (const row of dayRows.results ?? []) {
      covered.add(row.day);
      if (row.checked_at > updatedAt) updatedAt = row.checked_at;
    }
    if (covered.size === 0) return;
    const days = [...covered].sort();
    const lake = new Map<string, EntityRollup>();
    for (let i = 0; i < entityIds.length; i += 50) {
      const ids = entityIds.slice(i, i + 50);
      const result = await db
        .prepare(
          // Each day's active generation only (lake_days.gen): one statement, so a day switching
          // meanwhile is read whole from one generation or the other, never a mix
          `SELECT t.entity_id, t.day, t.metric, t.value FROM lake_totals AS t
           JOIN lake_days AS d ON d.day = t.day AND d.gen = t.gen
           WHERE t.entity_type = ? AND t.entity_id IN (${ids.map(() => '?').join(', ')}) AND t.day >= ? AND t.day <= ? AND t.metric IN ('views', 'watch_time')`
        )
        .bind(entityType, ...ids, days[0], days[days.length - 1])
        .all<CounterRow>();
      for (const row of result.results ?? []) {
        if (!covered.has(row.day)) continue;
        const doc = lake.get(row.entity_id) ?? { entityId: row.entity_id, days: {}, totalsUpdatedAt: updatedAt };
        lake.set(row.entity_id, doc);
        const entry = (doc.days[row.day] ??= { views: 0, watchTime: 0 });
        if (row.metric === 'views') entry.views += row.value;
        else entry.watchTime += row.value;
      }
    }
    for (const doc of out) {
      for (const [day, entry] of Object.entries(doc.days || {})) {
        if (!covered.has(day)) continue;
        entry.views = 0;
        entry.watchTime = 0;
      }
    }
    // A covered day with zero events is still a refreshed total.
    if (!lake.size) out.push({ entityId: entityIds[0], days: {}, totalsUpdatedAt: updatedAt });
    out.push(...lake.values());
  } catch (error) {
    logger.warn('[analytics] lake totals unavailable, using the counters', { entityType, error: String(error) });
  }
}

interface CounterRow {
  entity_id: string;
  day: string;
  metric: string;
  dim?: string;
  value: number;
}

/**
 * Daily views / watch time of some videos or channels over `range`, as
 * monthly rollups (one per entity and month; callers sum them).
 *
 * Source of truth is the processor's D1 counters (SCALABILITY-AUDIT PR-1).
 * Legacy R2 documents (analytics/rollups/...) that the processor has not
 * imported yet are added; imported ones are listed in
 * analytics_rollup_imports and skipped, so nothing is counted twice.
 */
export async function loadRollups(
  sources: RollupSources,
  entityType: 'video' | 'channel',
  entityIds: string[],
  range: DateRange
): Promise<EntityRollup[]> {
  if (entityIds.length === 0) return [];
  const days = daysInRange(range);
  const fromDay = days[0];
  const toDay = days[days.length - 1];
  const out: EntityRollup[] = [];
  const db = sources.NOTIFICATIONS_DB;

  let imported = new Set<string>();
  if (db) {
    const byEntityMonth = new Map<string, EntityRollup>();
    for (let i = 0; i < entityIds.length; i += 50) {
      const ids = entityIds.slice(i, i + 50);
      const result = await db
        .prepare(
          `SELECT entity_id, day, metric, dim, value FROM analytics_daily
           WHERE entity_type = ? AND entity_id IN (${ids.map(() => '?').join(', ')}) AND day >= ? AND day <= ? AND metric IN ('views', 'watch_time', 'traffic', 'external_host', 'surface', 'device', 'country', 'language', 'campaign')`
        )
        .bind(entityType, ...ids, fromDay, toDay)
        .all<CounterRow>();
      for (const row of result.results ?? []) {
        const key = `${row.entity_id}/${row.day.slice(0, 7)}`;
        const doc = byEntityMonth.get(key) ?? { entityId: row.entity_id, days: {} };
        byEntityMonth.set(key, doc);
        const entry = (doc.days[row.day] ??= { views: 0, watchTime: 0 });
        const dim = row.dim || 'unknown';
        if (row.metric === 'views') entry.views += row.value;
        else if (row.metric === 'watch_time') entry.watchTime += row.value;
        else if (row.metric === 'traffic') (entry.traffic ??= {})[dim] = (entry.traffic[dim] ?? 0) + row.value;
        else if (row.metric === 'external_host') (entry.externalHosts ??= {})[dim] = (entry.externalHosts[dim] ?? 0) + row.value;
        else if (row.metric === 'surface') (entry.surfaces ??= {})[dim] = (entry.surfaces[dim] ?? 0) + row.value;
        else if (row.metric === 'device') (entry.devices ??= {})[dim] = (entry.devices[dim] ?? 0) + row.value;
        else if (row.metric === 'country') (entry.countries ??= {})[dim] = (entry.countries[dim] ?? 0) + row.value;
        else if (row.metric === 'language') (entry.languages ??= {})[dim] = (entry.languages[dim] ?? 0) + row.value;
        else if (row.metric === 'campaign') (entry.campaigns ??= {})[dim] = (entry.campaigns[dim] ?? 0) + row.value;
      }
    }
    out.push(...byEntityMonth.values());
  }

  const bucket = sources.analytics_rollups;
  if (bucket) {
    const months = monthsInRange(range);
    const files = entityIds.flatMap(id => months.map(month => ({ id, key: `analytics/rollups/${entityType}/${id}/${month}.json` })));
    if (db) {
      try {
        const keys = files.map(file => file.key);
        for (let i = 0; i < keys.length; i += 50) {
          const chunk = keys.slice(i, i + 50);
          const result = await db
            .prepare(`SELECT r2_key FROM analytics_rollup_imports WHERE r2_key IN (${chunk.map(() => '?').join(', ')})`)
            .bind(...chunk)
            .all<{ r2_key: string }>();
          for (const row of result.results ?? []) imported.add(row.r2_key);
        }
      } catch (error) {
        // Before the migration ran nothing is imported, so every document counts
        logger.warn('[analytics] could not read rollup imports', { error: String(error) });
        imported = new Set();
      }
    }
    const docs = await Promise.all(files.filter(file => !imported.has(file.key)).map(async ({ id, key }) => {
      const doc = await readJson<MonthlyRollup>(bucket, key);
      return doc && { ...doc, entityId: id };
    }));
    out.push(...docs.filter((doc): doc is EntityRollup => !!doc));
  }
  if (db && sources.ANALYTICS_SOURCE === 'lake') await applyLakeTotals(db, out, entityType, entityIds, fromDay, toDay);
  return out;
}

export function reconcileLifetimeViews(counterTotal: number, rollupLifetime: number, rangeViews = 0): number {
  const counter = Number.isFinite(counterTotal) && counterTotal > 0 ? Math.round(counterTotal) : 0;
  const rollup = Number.isFinite(rollupLifetime) && rollupLifetime > 0 ? Math.round(rollupLifetime) : 0;
  const inRange = Number.isFinite(rangeViews) && rangeViews > 0 ? Math.round(rangeViews) : 0;
  return Math.max(counter, rollup, inRange);
}

/**
 * Lifetime tracked views for one or more channels or videos from D1 (analytics_daily, plus
 * lake_totals on days the lake has rebuilt and still retains in lake_totals when
 * ANALYTICS_SOURCE=lake). Uses the covering partial index idx_analytics_daily_entity_views
 * (and idx_lake_totals_entity) and aggregates with SUM in SQL so dimension breakdown rows
 * and per-day rows are never streamed (issue #788).
 */
export async function lifetimeViewsByEntity(
  sources: RollupSources,
  entityType: 'video' | 'channel',
  entityIds: string[],
  now: Date = new Date(),
): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  const db = sources.NOTIFICATIONS_DB;
  if (!db || entityIds.length === 0) return totals;

  let minCovered = '';
  let maxCovered = '';
  if (sources.ANALYTICS_SOURCE === 'lake') {
    try {
      // lake_totals is pruned after TOTALS_KEEP_DAYS while lake_days keeps 91 days; bound to
      // days still retained in lake_totals (using the PK) so pruned days keep reading analytics_daily.
      const cutoff = new Date(now.getTime() - TOTALS_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
      const bounds = await db
        .prepare('SELECT MIN(day) AS minDay, MAX(day) AS maxDay FROM lake_days WHERE day >= ?')
        .bind(cutoff)
        .first<{ minDay: string | null; maxDay: string | null }>();
      if (bounds?.minDay && bounds?.maxDay) {
        minCovered = bounds.minDay;
        maxCovered = bounds.maxDay;
      }
    } catch (error) {
      logger.warn('[analytics] lake days unavailable for lifetime views, using counters', { entityType, error: String(error) });
    }
  }

  type EntityTotal = { entity_id: string; total: number };
  function add(rows: EntityTotal[]) {
    for (const row of rows) totals.set(row.entity_id, (totals.get(row.entity_id) ?? 0) + row.total);
  }
  for (let i = 0; i < entityIds.length; i += 50) {
    const ids = entityIds.slice(i, i + 50);
    const placeholders = ids.map(() => '?').join(', ');
    if (minCovered && maxCovered) {
      let lakeOk = true;
      try {
        const lakeRows = await db
          .prepare(
            `SELECT t.entity_id, COALESCE(SUM(t.value), 0) AS total FROM lake_totals AS t
             JOIN lake_days AS d ON d.day = t.day AND d.gen = t.gen
             WHERE t.entity_type = ? AND t.entity_id IN (${placeholders}) AND t.day >= ? AND t.day <= ? AND t.metric = 'views' GROUP BY t.entity_id`,
          )
          .bind(entityType, ...ids, minCovered, maxCovered)
          .all<EntityTotal>();
        add(lakeRows.results);
      } catch (error) {
        lakeOk = false;
        logger.warn('[analytics] lake lifetime views unavailable, using counters', { entityType, error: String(error) });
      }
      if (lakeOk) {
        const counterRow = await db
          .prepare(
            `SELECT entity_id, COALESCE(SUM(value), 0) AS total FROM analytics_daily
             WHERE entity_type = ? AND entity_id IN (${placeholders}) AND dim = '' AND metric = 'views'
               AND NOT EXISTS (
                 SELECT 1 FROM lake_days AS d
                 WHERE d.day = analytics_daily.day AND d.day >= ? AND d.day <= ?
               ) GROUP BY entity_id`,
          )
          .bind(entityType, ...ids, minCovered, maxCovered)
          .all<EntityTotal>();
        add(counterRow.results);
        continue;
      }
    }
    const row = await db
      .prepare(
        `SELECT entity_id, COALESCE(SUM(value), 0) AS total FROM analytics_daily
         WHERE entity_type = ? AND entity_id IN (${placeholders}) AND dim = '' AND metric = 'views' GROUP BY entity_id`,
      )
      .bind(entityType, ...ids)
      .all<EntityTotal>();
    add(row.results);
  }
  return totals;
}

export async function loadLifetimeRollupViews(
  sources: RollupSources,
  entityType: 'video' | 'channel',
  entityIds: string[],
  now?: Date,
): Promise<number> {
  const totals = await lifetimeViewsByEntity(sources, entityType, entityIds, now);
  return Math.round([...totals.values()].reduce((sum, views) => sum + views, 0));
}

/** Below this many starts a curve would be noise, and could point at individual viewers. */
export const MIN_RETENTION_STARTS = 10;
/** External sites returned with the traffic sources. */
const MAX_EXTERNAL_HOSTS_SHOWN = 10;

export interface RetentionDay {
  starts: number;
  buckets: number[];
}

export interface RetentionDocument {
  days: Record<string, RetentionDay>;
}

export interface RetentionCurve {
  starts: number;
  /** Share of starts that reached each bucket; null below MIN_RETENTION_STARTS */
  points: Array<{ bucket: number; share: number }> | null;
}

/** A video's retention counters (processor: 'retention_start', 'retention' per bucket) over `range`, by day. */
export async function loadRetention(sources: RollupSources, videoId: string, range: DateRange): Promise<RetentionDocument[]> {
  const db = sources.NOTIFICATIONS_DB;
  if (!db) return [];
  const days = daysInRange(range);
  const { results } = await db
    .prepare(
      `SELECT day, metric, dim, value FROM analytics_daily
       WHERE entity_type = 'video' AND entity_id = ? AND day >= ? AND day <= ? AND metric IN ('retention_start', 'retention')`,
    )
    .bind(videoId, days[0], days[days.length - 1])
    .all<{ day: string; metric: string; dim: string; value: number }>();
  const doc: RetentionDocument = { days: {} };
  for (const row of results ?? []) {
    const entry = (doc.days[row.day] ??= { starts: 0, buckets: new Array<number>(RETENTION_BUCKET_COUNT).fill(0) });
    if (row.metric === 'retention_start') entry.starts += row.value;
    else {
      const bucket = Number(row.dim);
      if (Number.isInteger(bucket) && bucket >= 0 && bucket < RETENTION_BUCKET_COUNT) entry.buckets[bucket] = (entry.buckets[bucket] ?? 0) + row.value;
    }
  }
  return [doc];
}

export function buildRetentionCurve(docs: RetentionDocument[], range: DateRange): RetentionCurve {
  const inRange = new Set(daysInRange(range));
  let starts = 0;
  const reached = new Array<number>(RETENTION_BUCKET_COUNT).fill(0);
  for (const doc of docs) {
    for (const [day, entry] of Object.entries(doc?.days || {})) {
      if (!inRange.has(day)) continue;
      starts += entry.starts || 0;
      entry.buckets?.forEach((count, bucket) => {
        if (bucket < RETENTION_BUCKET_COUNT) reached[bucket] = (reached[bucket] ?? 0) + (count || 0);
      });
    }
  }
  if (starts < MIN_RETENTION_STARTS) return { starts, points: null };
  return {
    starts,
    points: reached.map((count, bucket) => ({ bucket, share: Math.min(1, Math.round((count / starts) * 10000) / 10000) })),
  };
}

/**
 * Audience breakdowns (app or site, device, country, interface language) name a group only from this
 * many views in the requested range, the same minimum as the retention curve; smaller groups are
 * counted together as "other". Applied here, so every client and export gets the same rows.
 */
export const MIN_AUDIENCE_GROUP = 10;
/** The row small groups share; the processor's overflow row has the same key (OTHER_DIM). */
const OTHER_GROUP = 'other';

/**
 * Folds groups below MIN_AUDIENCE_GROUP into "other". When "other" is itself still below the
 * minimum (one small group alone, or a few tiny ones), the smallest named group joins it, so the
 * total minus the named rows never gives a small group's count. The sum of the rows is unchanged.
 */
export function foldSmallGroups(counts: Record<string, number>): Record<string, number> {
  const groups = Object.entries(counts)
    .filter(([key, views]) => key !== OTHER_GROUP && views > 0)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  let other = counts[OTHER_GROUP] ?? 0;
  let folded = 0;
  while (folded < groups.length && (groups[folded][1] < MIN_AUDIENCE_GROUP || (other > 0 && other < MIN_AUDIENCE_GROUP))) {
    other += groups[folded][1];
    folded++;
  }
  const named = Object.fromEntries(groups.slice(folded).reverse());
  return other > 0 ? { ...named, [OTHER_GROUP]: other } : named;
}

export interface TrafficBreakdown {
  totalViews: number;
  /** Views per source. Views from before collection began count as unknown, so the rows add up. */
  sources: Record<string, number>;
  externalHosts: Array<{ host: string; views: number }>;
  /**
   * Views per client surface, device class, country (top 50 + other), interface language and
   * utm_source, since collection began. Small audience groups are in "other" (foldSmallGroups).
   */
  surfaces: Record<string, number>;
  devices: Record<string, number>;
  countries: Record<string, number>;
  languages: Record<string, number>;
  campaigns: Record<string, number>;
}

export function buildTraffic(rollups: MonthlyRollup[], range: DateRange): TrafficBreakdown {
  const inRange = new Set(daysInRange(range));
  const sources: Record<string, number> = {};
  const hosts: Record<string, number> = {};
  const surfaces: Record<string, number> = {};
  const devices: Record<string, number> = {};
  const countries: Record<string, number> = {};
  const languages: Record<string, number> = {};
  const campaigns: Record<string, number> = {};
  let totalViews = 0;
  for (const rollup of rollups) {
    for (const [day, entry] of Object.entries(rollup?.days || {})) {
      if (!inRange.has(day)) continue;
      totalViews += entry.views || 0;
      let counted = 0;
      for (const [source, views] of Object.entries(entry.traffic || {})) {
        sources[source] = (sources[source] || 0) + views;
        counted += views;
      }
      const uncounted = (entry.views || 0) - counted;
      if (uncounted > 0) sources.unknown = (sources.unknown || 0) + uncounted;
      for (const [host, views] of Object.entries(entry.externalHosts || {})) {
        hosts[host] = (hosts[host] || 0) + views;
      }
      for (const [key, into] of [['surfaces', surfaces], ['devices', devices], ['countries', countries], ['languages', languages], ['campaigns', campaigns]] as const) {
        for (const [dim, views] of Object.entries(entry[key] || {})) into[dim] = (into[dim] || 0) + views;
      }
    }
  }
  const externalHosts = Object.entries(hosts)
    .map(([host, views]) => ({ host, views }))
    .sort((a, b) => b.views - a.views || a.host.localeCompare(b.host))
    .slice(0, MAX_EXTERNAL_HOSTS_SHOWN);
  return {
    totalViews,
    sources,
    externalHosts,
    surfaces: foldSmallGroups(surfaces),
    devices: foldSmallGroups(devices),
    countries: foldSmallGroups(countries),
    languages: foldSmallGroups(languages),
    campaigns,
  };
}

/**
 * Fills each channel's subscriber counts from the subscription store: new
 * subscribers per day in `range` and the current total. Members who subscribe
 * as themselves and channels both count, each identity once.
 */
export async function attachSubscriberStats(
  env: { NOTIFICATIONS_DB?: D1Database },
  channels: AnalyticsChannel[],
  range: DateRange,
): Promise<AnalyticsChannel[]> {
  if (channels.length === 0) return channels;
  const days = daysInRange(range);
  const timeZone = range.timeZone ?? 'UTC';
  // From the viewer's midnight on the first day to the end of their last day
  const from = localDayStart(days[0], timeZone);
  const to = localDayEnd(days[days.length - 1], timeZone);
  try {
    const stats = await subscriberDailyStats(env.NOTIFICATIONS_DB, channels as never, from, to, timeZone);
    return channels.map(channel => {
      const entry = stats.get(channel.id);
      return entry ? { ...channel, subscribersByDay: entry.byDay, subscriberTotal: entry.total } : channel;
    });
  } catch (error) {
    logger.warn('[Analytics] Subscriber stats unavailable', { channels: channels.length, error: error instanceof Error ? error.message : String(error) });
    return channels;
  }
}
