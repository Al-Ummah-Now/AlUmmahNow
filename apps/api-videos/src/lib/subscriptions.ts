/**
 * Subscription helpers (pure functions)
 */

import type { FeedPosition } from '@al-ummah/shared-types';
import { feedCursor } from './feedIndex';
import { isVideoPubliclyVisible, VisibilityFields } from './visibility';

export interface StoredSubscription {
	id?: string;
	userId?: string;
	channelId?: string;
}

/**
 * Whether the viewer is subscribed to the channel. Subscriptions are stored
 * per subscriber channel; when no channel is active, any subscription by the
 * user counts.
 */
export function isSubscribed(
	subscriptions: StoredSubscription[] | null | undefined,
	viewer: { userId: string; channelId?: string | null },
): boolean {
	const subs = subscriptions || [];
	if (viewer.channelId) {
		return subs.some((s) => s.channelId === viewer.channelId);
	}
	return subs.some((s) => s.userId === viewer.userId);
}

/** Number of distinct subscriber channels. */
export function countSubscribers(subscriptions: StoredSubscription[] | null | undefined): number {
	return new Set((subscriptions || []).map((s) => s?.channelId).filter((id): id is string => Boolean(id))).size;
}

export interface FeedVideo extends VisibilityFields {
	id?: string;
	channelId?: string;
	dateCreated?: string;
	createdAt?: string;
	publishedAt?: string;
	scheduledPublishStatus?: string;
}

export interface FeedPage<T> {
	items: T[];
	nextCursor: string | null;
	total: number;
}

/** The date a feed is ordered by, as in the index, which lists no video without one. */
const feedDate = (v: FeedVideo): number | undefined => [v.publishedAt, v.dateCreated, v.createdAt].map((date) => new Date(date ?? '').getTime()).find(Number.isFinite);

function listedInFeed<T extends FeedVideo>(videos: T[], subscribedChannelIds: string[]): T[] {
	const channelSet = new Set(subscribedChannelIds);
	const seen = new Set<string>();
	return videos.filter((v) => {
		if (!v || seen.has(v.id)) return false;
		seen.add(v.id);
		if (!channelSet.has(v.channelId)) return false;
		// The shared rule already leaves out scheduled, draft and processing videos
		return isVideoPubliclyVisible(v);
	});
}

const pageSizeOf = (limit: number): number => Math.min(Math.max(1, Math.floor(limit) || 20), 100);

/**
 * Select videos from subscribed channels that are publicly visible and
 * already published, newest first, and return one page (offset cursor).
 */
export function buildSubscriptionFeed<T extends FeedVideo>(
	videos: T[],
	subscribedChannelIds: string[],
	limit: number,
	cursor?: string | null,
): FeedPage<T> {
	const parsed = cursor ? parseInt(cursor, 10) : 0;
	const offset = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
	const matching = listedInFeed(videos, subscribedChannelIds)
		.sort((a, b) => new Date(b.dateCreated || 0).getTime() - new Date(a.dateCreated || 0).getTime());

	const items = matching.slice(offset, offset + pageSizeOf(limit));
	const next = offset + items.length;
	return {
		items,
		nextCursor: next < matching.length ? String(next) : null,
		total: matching.length,
	};
}

/** The same after a position, in the index's order: a feed begun there goes on here while the index can't be read, and back. */
export function buildFeedAfter<T extends FeedVideo>(videos: T[], subscribedChannelIds: string[], limit: number, after: FeedPosition | null): Omit<FeedPage<T>, 'total'> {
	const matching = listedInFeed(videos, subscribedChannelIds)
		.flatMap((v) => { const at = feedDate(v); return at === undefined ? [] : [{ v, at, id: v.id ?? '' }]; })
		.filter((x) => !after || x.at < after.at || (x.at === after.at && x.id > after.id))
		.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
	const page = matching.slice(0, pageSizeOf(limit));
	return { items: page.map((x) => x.v), nextCursor: matching.length > page.length ? feedCursor(page[page.length - 1]) : null };
}
