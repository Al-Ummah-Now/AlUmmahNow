/**
 * What a collaboration's rows, channel and video say (AUN-958): read by the credits on lists, the feed, the
 * notices and the admin as well as by lib/collaborations.ts, which changes them. The services those callers
 * stand under are imported by lib/collaborations.ts alone; imported here, they would load each other in a loop.
 */
import {
	COLLABORATION_AUDIENCES,
	isReviewCleared,
	isInternalVideoKey,
	withStorageRetry,
	type CollaborationAudience,
	type CollaborationItemKind,
	type CollaborationRow,
	type CollaborationState,
	type SearchDb,
} from '@al-ummah/shared-types';
import type { AccessChannel, ChannelAccessEnv } from './channelAccess';
import { streamIsRemoved, streamKey } from './live/streamRecord';
import { logger } from './logger';
import { isVideoRemoved } from './visibility';

/** The bindings read here; the worker's env has them all. */
export type CollaborationsEnv = { SEARCH_DB?: unknown; NOTIFICATIONS_DB?: D1Database; videos: R2Bucket; channels: R2Bucket; CORS_ORIGINS?: string;
	/** Called with the channels that got or lost a credit, for what is kept of their pages */
	creditsChanged?: (channelIds: string[]) => void;
};

type Raw = Record<string, any>;
export type CollaborationChannelRecord = AccessChannel & {
	id: string;
	userId: string;
	name?: string;
	nameLocalized?: Record<string, string>;
	handle?: string;
	avatarUrl?: string;
	isHidden?: boolean | null;
	isPrivate?: boolean | null;
	collaborationSettings?: Partial<StoredSettings>;
};
export interface StoredSettings {
	showInTabs: boolean;
	whoCanInvite: CollaborationAudience;
}

/** A refusal with its catalogue code (packages/shared-types/src/api-error.ts). */
export class CollaborationError extends Error {
	constructor(
		readonly status: 400 | 403 | 404 | 409 | 429 | 503,
		readonly code: string,
		/** changed_elsewhere: the list as it is now */
		readonly data?: unknown,
	) {
		super(code);
		this.name = 'CollaborationError';
	}
}

export const database = (env: CollaborationsEnv): SearchDb => {
	if (!env.SEARCH_DB) throw new CollaborationError(503, 'service_unavailable');
	return env.SEARCH_DB as SearchDb;
};
/** Whether a statement wrote anything. Never compare D1's `changes` with a row count: it includes the rows triggers wrote (here, each state's event). */
export const wroteOf = (result: unknown): boolean => Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0) > 0;
export const iso = (ms: number | null): string | undefined => (ms ? new Date(ms).toISOString() : undefined);

/** Reads each channel once, however many rows of one answer name it. */
export function channelReader(channels: ChannelAccessEnv) {
	const read = new Map<string, Promise<CollaborationChannelRecord | null>>();
	return (id: string | null | undefined): Promise<CollaborationChannelRecord | null> => {
		if (!id) return Promise.resolve(null);
		if (!read.has(id)) read.set(id, (async () => ((await (await channels.channels?.get(id))?.json()) as CollaborationChannelRecord | undefined) ?? null)());
		return read.get(id)!;
	};
}
export type ReadChannel = ReturnType<typeof channelReader>;

export function collaborationSettingsOf(channel: CollaborationChannelRecord): StoredSettings {
	const stored = channel.collaborationSettings;
	return {
		showInTabs: stored?.showInTabs !== false,
		whoCanInvite: COLLABORATION_AUDIENCES.includes(stored?.whoCanInvite as CollaborationAudience) ? (stored!.whoCanInvite as CollaborationAudience) : 'anyone',
	};
}

export interface CollaborationItem {
	kind: CollaborationItemKind;
	id: string;
	channelId: string;
	record: Raw;
}

/** The item's record; null only when it is not there. A failed read or a broken record throws: neither means the video is gone. */
export async function readItemRecord(env: CollaborationsEnv, kind: CollaborationItemKind, id: string): Promise<Raw | null> {
	if (kind === 'video' && isInternalVideoKey(id)) return null;
	const stored = await withStorageRetry('get', () => env.videos.get(kind === 'video' ? id : streamKey(id)), { retries: 2, baseDelayMs: 100 });
	return stored ? await stored.json<Raw>() : null;
}

/** The item with its channel; null when it is missing, in the trash, on no channel, or a stream that is a premiere (its video carries the credit). Throws when it can't be read. */
export async function loadCollaborationItem(env: CollaborationsEnv, kind: CollaborationItemKind, id: string): Promise<CollaborationItem | null> {
	const record = await readItemRecord(env, kind, id);
	if (!record || typeof record.channelId !== 'string' || !record.channelId) return null;
	if (kind === 'video' ? isVideoRemoved(record) : streamIsRemoved(record) || record.kind === 'premiere') return null;
	return { kind, id, channelId: record.channelId, record };
}

/**
 * The one rule for what the invited channel gets of an item (title, picture, playback, captions, notices):
 * it is still on the channel that invited, nothing of it is held or rejected by review (docs/specs/VIDEO-REVIEW.md
 * keeps that to the owner side, also after the channel accepted), and the invited channel itself is not
 * suspended or hidden. Everything that answers the invited side asks here.
 */
export function isShownToInvited(item: CollaborationItem | null, row: Pick<CollaborationRow, 'owner_channel_id'>, invited: CollaborationChannelRecord | null): item is CollaborationItem {
	return !!item && item.channelId === row.owner_channel_id && isReviewCleared(item.record.review) && !!invited && !invited.isDeleted && !invited.isHidden && !invited.isSuspended;
}

export interface ItemTitle {
	title: string;
	titleLocalized?: Record<string, string | null>;
}
export const titleOf = (record: Raw): ItemTitle => ({ title: typeof record.title === 'string' ? record.title : '', ...(record.titleLocalized ? { titleLocalized: record.titleLocalized } : {}) });

/** An invitation past its days is expired from that moment; the daily job only writes it down. */
export const stateNow = (row: Pick<CollaborationRow, 'state' | 'expires_at'>, now: number): CollaborationState => (row.state === 'waiting' && row.expires_at <= now ? 'expired' : row.state);

/** The item for a view: one broken record leaves its own line without a video, not the whole list unread. */
export async function shownItem(env: CollaborationsEnv, row: Pick<CollaborationRow, 'item_kind' | 'item_id'>): Promise<CollaborationItem | null> {
	try {
		return await loadCollaborationItem(env, row.item_kind, row.item_id);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		logger.error('[Collaborations] The record of a video is broken', { kind: row.item_kind, id: row.item_id, error: error.message });
		return null;
	}
}

export function parseCursor(cursor: string | undefined): [number, string] {
	const match = /^(\d{1,15}):([\w-]{1,100})$/.exec(cursor ?? '');
	// '~' sorts after every id
	return match ? [Number(match[1]), match[2]] : [Number.MAX_SAFE_INTEGER, '~'];
}
