/**
 * Watch history helpers shared by the /api/watch-history endpoints.
 *
 * - Pause: `watchHistoryPaused` lives on the user's profile (profiles/{userId}),
 *   next to privacyConsent, so it is exported and erased with the profile and
 *   is never swept by the watch-history retention job.
 * - Events: WatchHistory messages use the standard QueueMessage envelope
 *   ({ id, type, payload, timestamp }). The endpoints used to send
 *   { type: "WatchHistory", data }, which the processor rejects as an invalid
 *   message structure.
 */
import { hasKidsProtections, type WatchHistoryEvent } from '@al-ummah/shared-types';
import { accountEmailField } from './account-email';
import R2Repository from './r2Repo';
import Queue, { MessageType } from './queue';
import { logger } from './logger';
import type { VideoType } from './playlists';
import { videoViewer } from './videoViewer';
import { channelNamesByIds } from './channelNames';

interface ProfileWithHistorySettings {
	id: string;
	watchHistoryPaused?: boolean;
	dateModified?: string;
	[key: string]: unknown;
}

export async function isWatchHistoryPaused(profiles: R2Bucket | undefined, userId: string): Promise<boolean> {
	if (!profiles) return false;
	const profile = await new R2Repository<ProfileWithHistorySettings>(profiles).getObject(userId);
	return profile?.watchHistoryPaused === true;
}

export async function setWatchHistoryPaused(
	profiles: R2Bucket,
	userId: string,
	email: string | undefined,
	paused: boolean,
): Promise<boolean> {
	const now = new Date().toISOString();
	const updated = await new R2Repository<ProfileWithHistorySettings>(profiles).updateObject(
		userId,
		(profile) => {
			if (profile.watchHistoryPaused === paused) return false;
			profile.watchHistoryPaused = paused;
			profile.dateModified = now;
			return true;
		},
		{
			initial: () => ({
				id: userId,
				...accountEmailField(email),
				dateCreated: now,
				dateModified: now,
				channels: [],
				subscribedTo: [],
			}),
		},
	);
	return updated?.watchHistoryPaused === true;
}

/** Ratio watched as a 0..100 integer; 0 when the duration is unknown. */
export function percentageOf(progress: number, duration: number): number {
	if (!Number.isFinite(progress) || !Number.isFinite(duration) || duration <= 0) return 0;
	return Math.max(0, Math.min(Math.round((progress / duration) * 100), 100));
}

export async function queueWatchHistoryEvent(queue: unknown, event: WatchHistoryEvent): Promise<void> {
	await new Queue(queue).send(MessageType.WatchHistory, event);
}

/** Stored when no channel name could be found; the web app shows its own localized fallback. */
export const UNKNOWN_CHANNEL_NAME = "Unknown Channel";

/** Channel name by id from the channels bucket, or null (missing bucket, object or name). */
export async function channelNameById(channels: R2Bucket | undefined, channelId: string | null | undefined): Promise<string | null> {
  if (!channels || !channelId) return null;
  try {
    const object = await channels.get(channelId);
    if (!object) return null;
    const channel = await object.json<{ name?: unknown }>();
    return typeof channel?.name === "string" && channel.name.trim() ? channel.name : null;
  } catch (error) {
    logger.warn("[WatchHistory] Channel lookup failed", { channelId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * Display name of a video's channel. Channel uploads carry only `channelId`
 * (#294); legacy imports carry the name in `channel`.
 */
export async function resolveVideoChannelName(
  channels: R2Bucket | undefined,
  video: { channelName?: unknown; channel?: unknown; channelId?: unknown },
): Promise<string> {
  if (typeof video.channelName === "string" && video.channelName) return video.channelName;
  if (typeof video.channel === "string" && video.channel) return video.channel;
  const name = await channelNameById(channels, typeof video.channelId === "string" ? video.channelId : null);
  return name ?? UNKNOWN_CHANNEL_NAME;
}

/**
 * Each entry with its channel's names: `channelName` and, per language,
 * `channelNameLocalized` (lib/channelName.ts), so the history and "continue
 * watching" show the name in the page's language. Entries stored without a name
 * (recorded before #294 was fixed) get one too. One read per distinct channel;
 * a channel that cannot be read keeps the stored name. Entries are not rewritten.
 */
export async function withChannelNames<T extends { channelId?: string; channelName?: string }>(
  channels: R2Bucket | undefined,
  entries: T[],
): Promise<Array<T & { channelNameLocalized?: Record<string, string> }>> {
  const names = await channelNamesByIds(channels, entries.map(e => e.channelId));
  return entries.map(e => {
    const named = e.channelId ? names.get(e.channelId) : undefined;
    return named ? { ...e, ...named } : e;
  });
}

/**
 * Show each entry with its video's current thumbnail and title. The stored `videoThumbnail` and
 * `videoTitle` are snapshots from the first watch: the thumbnail empty when the video was not
 * encoded yet, both stale once the video changes, and the title only in the uploader's default
 * language. The live record adds `videoTitleLocalized`, so an Arabic page shows the Arabic title
 * (the home page's Continue watching showed English titles on /ar). The snapshots stay as the
 * fallback for a video that is gone or no longer viewable. Entries are not rewritten, and signing
 * stays in the response middleware, so a URL is signed once. The page reads each video once
 * (as it did for the thumbnail): no extra reads. `opens` holds the videos this viewer may still open:
 * what is not on the entry itself (who is credited now, lib/credits.ts) is shown for those only.
 */
export async function withLiveVideoFields<T extends { videoId: string; videoThumbnail?: string; videoTitle?: string }>(
  env: { videos?: R2Bucket; channels?: R2Bucket },
  userId: string,
  entries: T[],
): Promise<{ entries: Array<T & { videoTitleLocalized?: Record<string, string>; madeForKids?: true }>; opens: ReadonlySet<string> }> {
  const opens = new Set<string>();
  if (!env.videos) return { entries, opens };
  const repo = new R2Repository<VideoType>(env.videos);
  const sees = videoViewer({ channels: env.channels }, userId);
  const live = await Promise.all(
    entries.map(async (entry) => {
      const video = (await repo.getObject(entry.videoId).catch(() => null)) as (VideoType & { thumbnail?: string; titleLocalized?: Record<string, string> }) | null;
      if (!video || !(await sees(video as never))) return entry;
      opens.add(entry.videoId);
      const live = video.thumbnailUrl || video.thumbnail;
      const localized = video.titleLocalized && Object.values(video.titleLocalized).some(Boolean) ? video.titleLocalized : undefined;
      return {
        ...entry,
        ...(live ? { videoThumbnail: live } : {}),
        ...(video.title ? { videoTitle: video.title } : {}),
        ...(localized ? { videoTitleLocalized: localized } : {}),
        ...(hasKidsProtections(video as never) ? { madeForKids: true as const } : {}),
      };
    }),
  );
  return { entries: live, opens };
}
