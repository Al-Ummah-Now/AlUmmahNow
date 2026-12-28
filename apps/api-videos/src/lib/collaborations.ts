/**
 * Channel collaborations on a video (AUN-958, docs/features/collaborations.md): the owner side's one Save,
 * the invited channel's answers, and a channel's own settings. The rows and the statements that change them
 * are packages/shared-types/src/search/collaborations.ts.
 */
import {
	COLLABORATION_AUDIENCES,
	COLLABORATION_INVITE_DAYS,
	COLLABORATION_INVITE_RATE,
	COLLABORATION_REFUSALS_TABLE,
	COLLABORATIONS_TABLE,
	MAX_COLLABORATION_DECLINES,
	OWNERSHIP_TABLE,
	acceptCollaborationStatement,
	arrangeCollaborationStatement,
	assertNotMovingStatement,
	assertOpenRowsStatement,
	can,
	channelRoleOf,
	collaborationInviteUse,
	declineCollaborationStatement,
	expireItemCollaborationsStatement,
	inviteCollaboratorStatement,
	keepRemovedTitleStatement,
	isReviewCleared,
	isInternalVideoKey,
	isMovingConflict,
	isOpenRowsConflict,
	isShort,
	openRowsText,
	projectLiveMetadata,
	r2Version,
	removeCollaborationStatement,
	videoVisibility,
	withStorageRetry,
	withdrawCollaborationStatement,
	type ChannelRole,
	type CollaborationAudience,
	type CollaborationItemKind,
	type CollaborationRow,
	type CollaborationState,
	type SearchDb,
	type SearchStatement,
} from '@al-ummah/shared-types';
import { transferLocks } from './admin/service';
import type { AccessChannel, ChannelAccessEnv } from './channelAccess';
import { streamIsRemoved, streamKey } from './live/streams';
import { logger } from './logger';
import { webOrigin } from './media/public-play';
import { maxCollaborators } from './platform/limits';
import R2Repository from './r2Repo';
import { repairOwnership } from './search/repairs';
import { isMemberSubscribedTo } from './subscription-store';
import { publicVideoFields } from './transformations';
import { bumpVideoListGenerationNow } from './videoListCache';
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
interface StoredSettings {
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
export const changesOf = (result: unknown): number => Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);
export const iso = (ms: number | null): string | undefined => (ms ? new Date(ms).toISOString() : undefined);

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

/** Reads each channel once, however many rows of one answer name it. */
export function channelReader(channels: ChannelAccessEnv) {
	const read = new Map<string, Promise<CollaborationChannelRecord | null>>();
	return (id: string | null | undefined): Promise<CollaborationChannelRecord | null> => {
		if (!id) return Promise.resolve(null);
		if (!read.has(id)) read.set(id, (async () => ((await (await channels.channels?.get(id))?.json()) as CollaborationChannelRecord | undefined) ?? null)());
		return read.get(id)!;
	};
}
type ReadChannel = ReturnType<typeof channelReader>;

/** Anyone can find the channel now: only such a channel invites, is invited, or is named to people outside it. */
const isOpenChannel = (channel: CollaborationChannelRecord | null): channel is CollaborationChannelRecord =>
	!!channel && !channel.isDeleted && !channel.isHidden && !channel.isPrivate && !channel.isSuspended;

export interface CollaborationChannelView {
	id: string;
	name: string;
	nameLocalized?: Record<string, string>;
	handle?: string;
	avatarUrl?: string;
}

/** A channel that is gone or hidden keeps its row, without a name: `name` is empty and the client says so. */
function channelView(id: string, channel: CollaborationChannelRecord | null): CollaborationChannelView {
	if (!isOpenChannel(channel)) return { id, name: '' };
	return {
		id,
		name: channel.name ?? '',
		...(channel.nameLocalized ? { nameLocalized: channel.nameLocalized } : {}),
		...(channel.handle ? { handle: channel.handle } : {}),
		...(channel.avatarUrl ? { avatarUrl: channel.avatarUrl } : {}),
	};
}

export function collaborationSettingsOf(channel: CollaborationChannelRecord): StoredSettings {
	const stored = channel.collaborationSettings;
	return {
		showInTabs: stored?.showInTabs !== false,
		whoCanInvite: COLLABORATION_AUDIENCES.includes(stored?.whoCanInvite as CollaborationAudience) ? (stored!.whoCanInvite as CollaborationAudience) : 'anyone',
	};
}

/** Either side blocked the other, person or channel: ?1 the invited channel, ?2 the owner channel, ?3 and ?4 their owners. */
const BLOCKED_SQL = `(EXISTS (SELECT 1 FROM viewer_blocks WHERE (user_id = ?3 AND ((kind = 'channel' AND target_id = ?2) OR (kind = 'user' AND target_id = ?4)))
    OR (user_id = ?4 AND ((kind = 'channel' AND target_id = ?1) OR (kind = 'user' AND target_id = ?3))))
  OR EXISTS (SELECT 1 FROM channel_blocks WHERE (channel_id = ?1 AND user_id = ?4) OR (channel_id = ?2 AND user_id = ?3)))`;

/**
 * Whether the owner channel may invite this one (rules 25 and 26). The inviter is told the same thing in
 * every case; the cause is for the log alone.
 */
async function refusalOf(env: CollaborationsEnv, item: CollaborationItem, owner: CollaborationChannelRecord, invited: CollaborationChannelRecord | null): Promise<string | null> {
	const db = database(env);
	if (!isOpenChannel(owner)) return 'owner_channel_closed';
	if (!isOpenChannel(invited)) return 'channel_closed';
	// One person runs both: their own settings do not stand in their way
	if (invited.userId === owner.userId) return null;
	const { whoCanInvite } = collaborationSettingsOf(invited);
	if (whoCanInvite === 'nobody') return 'takes_none';
	const row = await db
		.prepare(
			`SELECT EXISTS (SELECT 1 FROM ${COLLABORATION_REFUSALS_TABLE} WHERE channel_id = ?1 AND refused_channel_id = ?2) AS refused, ${BLOCKED_SQL} AS blocked,
			  (SELECT COUNT(*) FROM ${COLLABORATIONS_TABLE} WHERE item_kind = ?5 AND item_id = ?6 AND state = 'declined' AND channel_id = ?1) AS declines`,
		)
		.bind(invited.id, owner.id, invited.userId, owner.userId, item.kind, item.id)
		.first<{ refused: number; blocked: number; declines: number }>();
	if (row?.refused) return 'refused_channel';
	if (row?.blocked) return 'blocked';
	if (Number(row?.declines ?? 0) >= MAX_COLLABORATION_DECLINES) return 'declined_twice';
	if (whoCanInvite === 'subscribed' && !(await isMemberSubscribedTo(env.NOTIFICATIONS_DB, owner as never, invited.userId))) return 'not_subscribed';
	return null;
}

// ---------------------------------------------------------------------------
// The video or recording
// ---------------------------------------------------------------------------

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

export interface CollaborationItemView {
	kind: CollaborationItemKind;
	id: string;
	title: string;
	titleLocalized?: Record<string, string>;
	thumbnailUrl?: string;
	visibility: 'public' | 'unlisted' | 'private';
	isShort: boolean;
	/** Goes public then, on its own */
	scheduledFor?: string;
}

export function itemView(item: CollaborationItem): CollaborationItemView {
	const { record, kind, id } = item;
	const shown: Raw = kind === 'video' ? publicVideoFields(record) : record;
	return {
		kind,
		id,
		...(titleOf(record) as { title: string; titleLocalized?: Record<string, string> }),
		...(shown.thumbnailUrl ? { thumbnailUrl: shown.thumbnailUrl } : {}),
		visibility: kind === 'video' ? videoVisibility(record) : record.isPrivate ? 'private' : 'public',
		isShort: kind === 'video' && isShort(record),
		...(kind === 'video' && record.scheduledPublishStatus === 'scheduled' && record.scheduledPublishDate ? { scheduledFor: String(record.scheduledPublishDate) } : {}),
	};
}

/** A stream carries a credit by its recording: once it ended, and not while it is on air again. */
function isRecorded(item: CollaborationItem): boolean {
	if (item.kind === 'video') return true;
	const stream = projectLiveMetadata(item.id, item.record);
	return stream?.status === 'ended' && !!stream.hasRecording;
}

/**
 * The item's index row, which an invitation is written from. Every write of a video or a stream writes it
 * before it answers, so it is normally there from the upload's first request; where that write failed and
 * its repair has not run, it is written now. Throws 503 when it cannot be, so no invitation is lost unsaid.
 */
async function ensureIndexed(env: CollaborationsEnv, db: SearchDb, item: CollaborationItem, now: number): Promise<void> {
	const indexed = () =>
		(item.kind === 'video'
			? db.prepare(`SELECT channel_id, is_deleted FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id = ?`)
			: db.prepare("SELECT channel_id, visibility = 'deleted' OR status <> 'ended' OR has_recording = 0 AS is_deleted FROM live_stream_metadata WHERE stream_id = ?")
		)
			.bind(item.id)
			.first<{ channel_id: string | null; is_deleted: number }>();
	const inStep = (row: { channel_id: string | null; is_deleted: number } | null) => !!row && row.channel_id === item.channelId && !row.is_deleted;
	if (inStep(await indexed())) return;
	const key = item.kind === 'video' ? item.id : streamKey(item.id);
	try {
		const stored = await env.videos.get(key);
		if (stored) await repairOwnership(db, item.kind, item.id, await stored.json<Raw>(), r2Version(stored) ?? now, now);
	} catch (error) {
		logger.warn('[Collaborations] The index row of an item could not be repaired', { kind: item.kind, id: item.id, error: error instanceof Error ? error.message : String(error) });
	}
	if (inStep(await indexed())) return;
	logger.warn('[Collaborations] Invitations not sent: the item has no index row yet', { kind: item.kind, id: item.id });
	throw new CollaborationError(503, 'service_unavailable');
}

// ---------------------------------------------------------------------------
// Owner side
// ---------------------------------------------------------------------------

export interface CollaboratorView {
	id: string;
	channel: CollaborationChannelView;
	state: CollaborationState;
	analytics: boolean;
	invitedAt: string;
	/** Waiting only */
	expiresAt?: string;
	link?: string;
	/** Closed only */
	endedAt?: string;
}
export interface CollaboratorsView {
	revision: string;
	limit: number;
	collaborators: CollaboratorView[];
}

/** Closed rows shown beside the open ones: what became of an invitation, not who was taken off. */
const SHOWN_CLOSED: ReadonlySet<CollaborationState> = new Set(['declined', 'expired', 'withdrawn']);

/** An invitation past its days is expired from that moment; the daily job only writes it down. */
export const stateNow = (row: Pick<CollaborationRow, 'state' | 'expires_at'>, now: number): CollaborationState => (row.state === 'waiting' && row.expires_at <= now ? 'expired' : row.state);
const isOpenState = (state: CollaborationState): boolean => state === 'waiting' || state === 'accepted';

async function itemRows(db: SearchDb, item: CollaborationItem): Promise<CollaborationRow[]> {
	const { results } = await db.prepare(`SELECT * FROM ${COLLABORATIONS_TABLE} WHERE item_kind = ? AND item_id = ? ORDER BY position, invited_at, id`).bind(item.kind, item.id).all<CollaborationRow>();
	return results ?? [];
}

async function revisionOf(rows: CollaborationRow[], now: number): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(openRowsText(rows, now)));
	return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function collaboratorsView(env: CollaborationsEnv, rows: CollaborationRow[], limit: number, readChannel: ReadChannel, now: number): Promise<CollaboratorsView> {
	const open = rows.filter((r) => isOpenState(stateNow(r, now)));
	const seen = new Set(open.map((r) => r.channel_id));
	// The latest end of each channel that has no open row
	const closed = rows
		.filter((r) => !isOpenState(stateNow(r, now)))
		.sort((a, b) => b.invited_at - a.invited_at)
		.filter((r) => !seen.has(r.channel_id) && !!seen.add(r.channel_id))
		.filter((r) => SHOWN_CLOSED.has(stateNow(r, now)));
	const collaborators = await Promise.all(
		[...open, ...closed].map(async (row): Promise<CollaboratorView> => {
			const state = stateNow(row, now);
			return {
				id: row.id,
				channel: channelView(row.channel_id, await readChannel(row.channel_id)),
				state,
				analytics: row.analytics === 1,
				invitedAt: new Date(row.invited_at).toISOString(),
				...(state === 'waiting' ? { expiresAt: new Date(row.expires_at).toISOString(), link: `${webOrigin(env)}/studio/collaborations/${row.id}` } : {}),
				...(isOpenState(state) ? {} : { endedAt: iso(row.ended_at ?? row.answered_at ?? row.expires_at) }),
			};
		}),
	);
	return { revision: await revisionOf(rows, now), limit, collaborators };
}

/** The item when this person may edit it (its channel's owner, admins and editors); otherwise the refusal. */
async function editableItem(env: CollaborationsEnv, readChannel: ReadChannel, kind: CollaborationItemKind, id: string, userId: string): Promise<{ item: CollaborationItem; owner: CollaborationChannelRecord; role: ChannelRole }> {
	const item = await loadCollaborationItem(env, kind, id);
	const owner = item ? await readChannel(item.channelId) : null;
	const role = owner ? channelRoleOf(owner, userId) : null;
	if (!item || !owner || !role) throw new CollaborationError(404, 'not_found');
	if (!can(role, 'video.edit')) throw new CollaborationError(403, 'forbidden');
	return { item, owner, role };
}

export async function readCollaborators(env: CollaborationsEnv, channels: ChannelAccessEnv, kind: CollaborationItemKind, id: string, userId: string, now = Date.now()): Promise<CollaboratorsView> {
	const readChannel = channelReader(channels);
	const { item } = await editableItem(env, readChannel, kind, id, userId);
	return collaboratorsView(env, await itemRows(database(env), item), await maxCollaborators(env, now), readChannel, now);
}

export interface SaveCollaborators {
	revision: string;
	collaborators: Array<{ channelId: string; analytics?: boolean }>;
}

/**
 * The owner side's Save: the whole list as it should be. New channels are invited, missing ones removed,
 * order and analytics saved, in one batch that lands or fails as one, on the list the editor saw. A channel
 * that can't be invited is named in `refused`; the rest is saved.
 */
export async function saveCollaborators(
	env: CollaborationsEnv,
	channels: ChannelAccessEnv,
	kind: CollaborationItemKind,
	id: string,
	userId: string,
	input: SaveCollaborators,
	now = Date.now(),
): Promise<CollaboratorsView & { refused: Array<{ channelId: string; code: 'cannot_invite' }> }> {
	const db = database(env);
	const readChannel = channelReader(channels);
	const { item, owner, role } = await editableItem(env, readChannel, kind, id, userId);
	const limit = await maxCollaborators(env, now);
	const wanted = input.collaborators;
	if (wanted.some((w) => w.channelId === owner.id)) throw new CollaborationError(400, 'own_channel');
	if (new Set(wanted.map((w) => w.channelId)).size !== wanted.length) throw new CollaborationError(400, 'duplicate_channel');

	const rows = await itemRows(db, item);
	const changedElsewhere = async () => new CollaborationError(409, 'changed_elsewhere', await collaboratorsView(env, await itemRows(db, item), limit, channelReader(channels), now));
	if ((await revisionOf(rows, now)) !== input.revision) throw await changedElsewhere();

	const open = new Map(rows.filter((r) => isOpenState(stateNow(r, now))).map((r) => [r.channel_id, r]));
	const asked = wanted.filter((w) => !open.has(w.channelId));
	const refused: Array<{ channelId: string; code: 'cannot_invite' }> = [];
	const refuse = (channelId: string, cause: string) => {
		logger.info('[Collaborations] A channel was not invited', { kind, id, channelId, cause });
		refused.push({ channelId, code: 'cannot_invite' });
	};
	if (asked.length) {
		// A lowered limit takes nobody off; it only stops new ones
		if (wanted.length > limit) throw new CollaborationError(409, 'collaborator_limit');
		if (!isRecorded(item)) throw new CollaborationError(409, 'live_not_ended');
		const use = await collaborationInviteUse(db, userId, owner.id, COLLABORATION_INVITE_RATE, now);
		if (use.inviterHour + asked.length > COLLABORATION_INVITE_RATE.perInviterHour || use.channelDay + asked.length > COLLABORATION_INVITE_RATE.perChannelDay) throw new CollaborationError(429, 'rate_limited');
		await ensureIndexed(env, db, item, now);
	}

	// Also for a save that only removes or reorders: what waits belongs to the move until it is done
	const locks = await transferLocks({ SEARCH_DB: db as never }, [owner.id, ...asked.map((w) => w.channelId)]);
	if (locks.moving.has(owner.id)) throw new CollaborationError(409, 'channel_moving');
	const causes = await Promise.all(asked.map(async (w) => (locks.moving.has(w.channelId) ? 'channel_moving' : refusalOf(env, item, owner, await readChannel(w.channelId)))));
	const invited = asked.filter((w, i) => (causes[i] ? (refuse(w.channelId, causes[i]!), false) : true));

	const keep = new Set(wanted.map((w) => w.channelId));
	const checks: SearchStatement[] = [assertNotMovingStatement(db, owner.id, locks.over), assertOpenRowsStatement(db, kind, id, owner.id, openRowsText(rows, now), now), expireItemCollaborationsStatement(db, kind, id, now)];
	const statements = [...checks];
	let visible = false;
	const credits = new Set<string>();
	for (const row of open.values()) {
		if (keep.has(row.channel_id)) continue;
		statements.push(removeCollaborationStatement(db, row.id, userId, now));
		if (row.state === 'accepted' && isShownToInvited(item, row, await readChannel(row.channel_id))) statements.push(keepRemovedTitleStatement(db, row.id, JSON.stringify(titleOf(item.record))));
		visible ||= row.state === 'accepted';
		if (row.state === 'accepted') credits.add(row.channel_id);
	}
	const firstInvite = new Map<string, number>();
	for (const [position, w] of wanted.entries()) {
		const row = open.get(w.channelId);
		if (row) {
			const analytics = w.analytics ?? row.analytics === 1;
			if (row.position === position && (row.analytics === 1) === analytics) continue;
			statements.push(arrangeCollaborationStatement(db, row.id, position, analytics));
			visible ||= row.state === 'accepted' && row.position !== position;
		} else if (invited.includes(w)) {
			// Someone who owns both channels sends and accepts in one step
			const accepted = role === 'owner' && (await readChannel(w.channelId))?.userId === userId;
			firstInvite.set(w.channelId, statements.length);
			statements.push(
				inviteCollaboratorStatement(db, { id: crypto.randomUUID(), itemKind: kind, itemId: id, ownerChannelId: owner.id, channelId: w.channelId, position, analytics: w.analytics === true, invitedBy: userId, accepted, limit }, now, locks.over),
			);
			visible ||= accepted;
			if (accepted) credits.add(w.channelId);
		}
	}
	if (statements.length > checks.length) {
		let results: unknown[];
		try {
			results = (await db.batch(statements)) as unknown[];
		} catch (error) {
			if (isMovingConflict(error)) throw new CollaborationError(409, 'channel_moving');
			if (isOpenRowsConflict(error)) {
				// The item may have left the channel: then its list is not this person's to see
				await editableItem(env, channelReader(channels), kind, id, userId);
				throw await changedElsewhere();
			}
			throw error;
		}
		// The invited channel began a move, or the item was deleted, between the checks and the write: the rest is saved
		for (const [channelId, index] of firstInvite) if (changesOf(results[index]) !== 1) refuse(channelId, 'changed_during_save');
		if (visible) await bumpVideoListGenerationNow(env);
		if (credits.size) env.creditsChanged?.([...credits]);
	}
	return { ...(await collaboratorsView(env, await itemRows(db, item), limit, readChannel, now)), refused };
}

// ---------------------------------------------------------------------------
// The invited channel
// ---------------------------------------------------------------------------

export interface CollaborationView {
	id: string;
	state: CollaborationState;
	/** The channel that was invited */
	channel: CollaborationChannelView;
	ownerChannel: CollaborationChannelView;
	/** Only while the invitation waits or is accepted, and the item may be shown (isShownToInvited) */
	item?: CollaborationItemView;
	analytics: boolean;
	/** This person may accept, decline and withdraw (the channel's owner and admins) */
	canAnswer: boolean;
	invitedAt: string;
	expiresAt?: string;
	answeredAt?: string;
	endedAt?: string;
}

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

async function collaborationView(env: CollaborationsEnv, row: CollaborationRow, invited: CollaborationChannelRecord, role: ChannelRole, readChannel: ReadChannel, now: number): Promise<CollaborationView> {
	const state = stateNow(row, now);
	const open = isOpenState(state);
	const [owner, item] = await Promise.all([readChannel(row.owner_channel_id), open ? shownItem(env, row) : null]);
	return {
		id: row.id,
		state,
		channel: { ...channelView(row.channel_id, invited), name: invited.name ?? '' },
		ownerChannel: channelView(row.owner_channel_id ?? '', owner),
		...(isShownToInvited(item, row, invited) ? { item: itemView(item) } : {}),
		analytics: row.analytics === 1,
		canAnswer: can(role, 'channel.edit'),
		invitedAt: new Date(row.invited_at).toISOString(),
		...(state === 'waiting' ? { expiresAt: new Date(row.expires_at).toISOString() } : {}),
		...(row.answered_at ? { answeredAt: iso(row.answered_at) } : {}),
		...(open || !(row.ended_at ?? row.answered_at) ? {} : { endedAt: iso(row.ended_at ?? row.answered_at) }),
	};
}

/** The row with this person's role on the invited channel. Without a role it does not exist: a forwarded link says nothing. */
async function rowForInvited(env: CollaborationsEnv, readChannel: ReadChannel, id: string, userId: string): Promise<{ row: CollaborationRow; invited: CollaborationChannelRecord; role: ChannelRole }> {
	const row = await database(env).prepare(`SELECT * FROM ${COLLABORATIONS_TABLE} WHERE id = ?`).bind(id).first<CollaborationRow>();
	const invited = row ? await readChannel(row.channel_id) : null;
	const role = invited && !invited.isDeleted ? channelRoleOf(invited, userId) : null;
	if (!row || !invited || !role) throw new CollaborationError(404, 'not_found');
	return { row, invited, role };
}

/**
 * What the invited channel may watch before and after it answers (R6): the video, whatever its visibility,
 * for any role on the channel, while the invitation waits or is accepted and the video may be shown to it
 * (isShownToInvited). Watching and captions only: every other route keeps its own rule
 * (lib/videoReadAccess.ts), which knows nothing of collaborations. Anything else is a 404.
 */
export async function collaborationPreviewItem(env: CollaborationsEnv, channels: ChannelAccessEnv, id: string, userId: string, now = Date.now()): Promise<CollaborationItem> {
	const { row, invited } = await rowForInvited(env, channelReader(channels), id, userId);
	const item = isOpenState(stateNow(row, now)) ? await loadCollaborationItem(env, row.item_kind, row.item_id) : null;
	if (!isShownToInvited(item, row, invited)) throw new CollaborationError(404, 'not_found');
	return item;
}

export async function readCollaboration(env: CollaborationsEnv, channels: ChannelAccessEnv, id: string, userId: string, now = Date.now()): Promise<CollaborationView> {
	const readChannel = channelReader(channels);
	const { row, invited, role } = await rowForInvited(env, readChannel, id, userId);
	return collaborationView(env, row, invited, role, readChannel, now);
}

/**
 * What had to hold for the invitation to be sent has to hold when it is accepted: both channels open, no
 * block between them, the item able to carry a credit. The invited channel's own choices (who may invite,
 * refused channels) are not asked again: accepting is its choice too. A stream on air again, or an item that
 * review holds or rejected, keeps the invitation waiting.
 */
async function checkAccept(env: CollaborationsEnv, row: CollaborationRow, invited: CollaborationChannelRecord, readChannel: ReadChannel, now: number): Promise<void> {
	const closed = (cause: string) => {
		logger.info('[Collaborations] An invitation can not be accepted', { id: row.id, cause });
		return new CollaborationError(409, 'invitation_closed');
	};
	if (stateNow(row, now) !== 'waiting') throw closed('not_waiting');
	const [owner, item] = await Promise.all([readChannel(row.owner_channel_id), loadCollaborationItem(env, row.item_kind, row.item_id)]);
	if (!isOpenChannel(invited) || !isOpenChannel(owner)) throw closed('channel_closed');
	if (!item || item.channelId !== owner.id) throw closed('item_gone');
	if (invited.userId !== owner.userId) {
		const blocks = await database(env).prepare(`SELECT ${BLOCKED_SQL} AS blocked`).bind(invited.id, owner.id, invited.userId, owner.userId).first<{ blocked: number }>();
		if (blocks?.blocked) throw closed('blocked');
	}
	if (!isRecorded(item)) throw new CollaborationError(409, 'accept_after_live');
	// No channel lends its name to what it cannot see (isShownToInvited)
	if (!isReviewCleared(item.record.review)) throw new CollaborationError(409, 'item_not_ready');
	await ensureIndexed(env, database(env), item, now);
}

export type CollaborationAnswer = 'accept' | 'decline' | 'withdraw';

/** Accepts, declines or leaves, once: of two answers at the same moment the second is told it is closed. */
export async function answerCollaboration(env: CollaborationsEnv, channels: ChannelAccessEnv, id: string, userId: string, answer: CollaborationAnswer, options: { refuseChannel?: boolean } = {}, now = Date.now()): Promise<CollaborationView> {
	const db = database(env);
	const readChannel = channelReader(channels);
	const { row, invited, role } = await rowForInvited(env, readChannel, id, userId);
	if (!can(role, 'channel.edit')) throw new CollaborationError(403, 'forbidden');
	const check = async () => {
		// A collaborator may leave at any time; what waits belongs to the move until it is done
		const { moving, over } = answer === 'withdraw' ? { moving: null, over: [] } : await transferLocks({ SEARCH_DB: db as never }, [row.channel_id, row.owner_channel_id ?? '']);
		if (moving?.size) throw new CollaborationError(409, 'channel_moving');
		if (answer === 'accept') await checkAccept(env, row, invited, readChannel, now);
		return over;
	};
	const locksOver = await check();
	const statement: typeof acceptCollaborationStatement = answer === 'accept' ? acceptCollaborationStatement : answer === 'decline' ? declineCollaborationStatement : withdrawCollaborationStatement;
	const refusal =
		answer === 'decline' && options.refuseChannel && row.owner_channel_id
			? [
					// Only with the decline itself: a closed invitation refuses nobody
					db
						.prepare(`INSERT OR IGNORE INTO ${COLLABORATION_REFUSALS_TABLE} (channel_id, refused_channel_id, created_by, created_at) SELECT channel_id, owner_channel_id, ?2, ?3 FROM ${COLLABORATIONS_TABLE} WHERE id = ?1 AND state = 'declined' AND answered_by = ?2 AND answered_at = ?3`)
						.bind(id, userId, now),
				]
			: [];
	const [done] = (await db.batch([statement(db, id, userId, now, locksOver), ...refusal])) as unknown[];
	if (changesOf(done) !== 1) {
		// Closed, unless the stream went on air or a move began between the check and the write
		await check();
		throw new CollaborationError(409, 'invitation_closed');
	}
	if (answer !== 'decline') {
		await bumpVideoListGenerationNow(env);
		env.creditsChanged?.([row.channel_id]);
	}
	return readCollaboration(env, channels, id, userId, now);
}

export const COLLABORATIONS_PAGE = 20;
/** The badge counts up to this many waiting invitations. */
const MAX_WAITING_COUNTED = 100;

/** The Studio lists: invitations waiting for the channel, or the videos it joined, newest first. */
export async function channelCollaborations(
	env: CollaborationsEnv,
	channels: ChannelAccessEnv,
	channelId: string,
	userId: string,
	view: 'invitations' | 'joined',
	cursor: string | undefined,
	now = Date.now(),
): Promise<{ items: CollaborationView[]; cursor: string | null; waiting: number }> {
	const db = database(env);
	const readChannel = channelReader(channels);
	const channel = await readChannel(channelId);
	const role = channel && !channel.isDeleted ? channelRoleOf(channel, userId) : null;
	if (!channel || !role) throw new CollaborationError(404, 'not_found');
	const state = view === 'invitations' ? 'waiting' : 'accepted';
	// An invitation's days are fixed, so its age says whether it still waits: a range of the index
	const oldest = view === 'invitations' ? now - COLLABORATION_INVITE_DAYS * 86_400_000 : 0;
	const [at, after] = parseCursor(cursor);
	const [page, count] = (await db.batch([
		db
			.prepare(
				`SELECT * FROM ${COLLABORATIONS_TABLE} WHERE channel_id = ?1 AND state = ?2 AND invited_at > ?3 AND invited_at <= ?4 AND (invited_at < ?4 OR id < ?5)
				 ORDER BY invited_at DESC, id DESC LIMIT ?6`,
			)
			.bind(channelId, state, oldest, at, after, COLLABORATIONS_PAGE + 1),
		db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${COLLABORATIONS_TABLE} WHERE channel_id = ?1 AND state = 'waiting' AND invited_at > ?2 LIMIT ?3)`).bind(channelId, now - COLLABORATION_INVITE_DAYS * 86_400_000, MAX_WAITING_COUNTED),
	])) as Array<{ results?: unknown[] }>;
	const rows = (page.results ?? []) as CollaborationRow[];
	const shown = rows.slice(0, COLLABORATIONS_PAGE);
	const last = shown[shown.length - 1];
	return {
		items: await Promise.all(shown.map((row) => collaborationView(env, row, channel, role, readChannel, now))),
		cursor: rows.length > COLLABORATIONS_PAGE ? `${last.invited_at}:${last.id}` : null,
		waiting: Number((count.results?.[0] as { n?: number } | undefined)?.n ?? 0),
	};
}

export function parseCursor(cursor: string | undefined): [number, string] {
	const match = /^(\d{1,15}):([\w-]{1,100})$/.exec(cursor ?? '');
	// '~' sorts after every id
	return match ? [Number(match[1]), match[2]] : [Number.MAX_SAFE_INTEGER, '~'];
}

// ---------------------------------------------------------------------------
// The channel's settings
// ---------------------------------------------------------------------------

/** Refused channels on one page of the settings, and at most added or removed by one save. */
export const REFUSED_CHANNELS_PAGE = 50;

export interface CollaborationSettings extends StoredSettings {
	/** One page, the latest refused first */
	refusedChannels: CollaborationChannelView[];
	/** The next page; null: the end */
	refusedCursor: string | null;
}

async function settingsChannel(readChannel: ReadChannel, channelId: string, userId: string): Promise<CollaborationChannelRecord> {
	const channel = await readChannel(channelId);
	const role = channel && !channel.isDeleted ? channelRoleOf(channel, userId) : null;
	if (!channel || !role) throw new CollaborationError(404, 'not_found');
	if (!can(role, 'channel.edit')) throw new CollaborationError(403, 'forbidden');
	return channel;
}

export async function readCollaborationSettings(env: CollaborationsEnv, channels: ChannelAccessEnv, channelId: string, userId: string, refusedCursor?: string): Promise<CollaborationSettings> {
	const readChannel = channelReader(channels);
	const channel = await settingsChannel(readChannel, channelId, userId);
	const [at, after] = parseCursor(refusedCursor);
	const { results } = await database(env)
		.prepare(
			`SELECT refused_channel_id AS id, created_at FROM ${COLLABORATION_REFUSALS_TABLE} WHERE channel_id = ?1 AND created_at <= ?2 AND (created_at < ?2 OR refused_channel_id < ?3)
			 ORDER BY created_at DESC, refused_channel_id DESC LIMIT ?4`,
		)
		.bind(channelId, at, after, REFUSED_CHANNELS_PAGE + 1)
		.all<{ id: string; created_at: number }>();
	const shown = (results ?? []).slice(0, REFUSED_CHANNELS_PAGE);
	const last = shown[shown.length - 1];
	return {
		...collaborationSettingsOf(channel),
		refusedChannels: await Promise.all(shown.map(async ({ id }) => channelView(id, await readChannel(id)))),
		refusedCursor: (results?.length ?? 0) > REFUSED_CHANNELS_PAGE ? `${last.created_at}:${last.id}` : null,
	};
}

export interface SaveCollaborationSettings {
	showInTabs?: boolean;
	whoCanInvite?: CollaborationAudience;
	/** Channels to take no invitations from, by id, beside the ones refused already */
	refuseChannels?: string[];
	/** Refused channels that may invite again */
	allowChannels?: string[];
}

/** Saves what is given and leaves the rest. */
export async function saveCollaborationSettings(env: CollaborationsEnv, channels: ChannelAccessEnv, channelId: string, userId: string, input: SaveCollaborationSettings, now = Date.now()): Promise<CollaborationSettings> {
	const db = database(env);
	const readChannel = channelReader(channels);
	await settingsChannel(readChannel, channelId, userId);
	const { refuseChannels = [], allowChannels = [], ...stored } = input;
	const refuse = [...new Set(refuseChannels)].filter((id) => id !== channelId);
	if ((await Promise.all(refuse.map(readChannel))).some((channel) => !channel)) throw new CollaborationError(404, 'not_found');
	if (Object.values(stored).some((v) => v !== undefined)) {
		const { data, rejected } = await new R2Repository<CollaborationChannelRecord & { dateModified?: string }>(env.channels).updateObjectOrReject<CollaborationError>(channelId, (fresh) => {
			// The role as it is at the write
			if (fresh.isDeleted || !can(channelRoleOf(fresh, userId), 'channel.edit')) return { reject: new CollaborationError(403, 'forbidden') };
			const before = collaborationSettingsOf(fresh);
			fresh.collaborationSettings = { showInTabs: stored.showInTabs ?? before.showInTabs, whoCanInvite: stored.whoCanInvite ?? before.whoCanInvite };
			fresh.dateModified = new Date(now).toISOString();
			return true;
		});
		if (rejected) throw rejected;
		if (!data) throw new CollaborationError(404, 'not_found');
		await bumpVideoListGenerationNow(env);
	}
	if (refuse.length || allowChannels.length) {
		await db.batch([
			db.prepare(`DELETE FROM ${COLLABORATION_REFUSALS_TABLE} WHERE channel_id = ?1 AND refused_channel_id IN (SELECT value FROM json_each(?2))`).bind(channelId, JSON.stringify(allowChannels)),
			db.prepare(`INSERT OR IGNORE INTO ${COLLABORATION_REFUSALS_TABLE} (channel_id, refused_channel_id, created_by, created_at) SELECT ?1, value, ?3, ?4 FROM json_each(?2) WHERE 1`).bind(channelId, JSON.stringify(refuse), userId, now),
		]);
	}
	// Read again past this request's memory of the channel
	return readCollaborationSettings(env, { channels: env.channels }, channelId, userId);
}
