/**
 * Notices about collaborations (AUN-958, docs/features/collaborations.md): in the app and as push, to the
 * owner and admins of the channel on the other side, never to the person who acted.
 *
 * Every change writes an event in the same transaction (collaboration_events, by trigger). A request sends
 * its own right after answering; the 5-minute sweep sends whatever is left. `notified_at` closes an event,
 * and the event's id is the notice's dedupe key, so sending one twice stores it once.
 */
import {
	CANCELLED_BY_TEAM,
	COLLABORATION_EVENTS_TABLE,
	COLLABORATIONS_TABLE,
	featureGate,
	MessageType,
	reportNeedsAction,
	tellCollaboratorsStatement,
	type COLLABORATION_ITEM_EVENTS,
	type CollaborationEvent,
	type CollaborationItemKind,
	type CollaborationState,
	type ErrorReporterEnv,
	type ExecutionContextLike,
	type NotificationCreatePayload,
	type NotificationKey,
	type SearchDb,
} from '@al-ummah/shared-types';
import { channelParams } from './channelName';
import { cachedBan } from './admin/bans';
import { cachedPendingUserDeletion } from './admin/pendingUserDeletion';
import { forgetChange, keepChange, readChange } from './collaborationChanges';
import { channelReader, isShownToInvited, loadCollaborationItem, readItemRecord, stateNow, titleOf, type ItemTitle, type CollaborationChannelRecord, type CollaborationsEnv } from './collaborationRows';
import { logger } from './logger';

export type CollaborationNoticesEnv = CollaborationsEnv & { global_settings?: unknown; queue?: { send(message: unknown): Promise<unknown> } };

/** Events one run sends at most; the next run goes on. */
const BATCH = 25;
/** Tries before an event is an item on the admin Errors page. */
export const MAX_NOTICE_ATTEMPTS = 5;
/** Older news is dropped (the feature was off for a while). */
const MAX_AGE_MS = 7 * 86_400_000;
/** The sweep leaves events this young to the request that made them. */
const SWEEP_AFTER_MS = 60_000;
/** Reasons the system ends a collaboration for; nobody is told, the move itself is announced. */
const QUIET_REASONS = new Set(['video_moved', 'channel_moved']);

interface EventRow {
	id: string;
	event: CollaborationEvent;
	actor_id: string | null;
	reason: string | null;
	/** JSON ItemTitle: what a removed channel last saw */
	title: string | null;
	at: number;
	attempts: number;
	collaboration_id: string;
	item_kind: CollaborationItemKind;
	item_id: string;
	owner_channel_id: string | null;
	channel_id: string;
	state: CollaborationState;
	expires_at: number;
}

type Side = 'owner' | 'invited';
interface Notice {
	key: NotificationKey;
	to: Side[];
	/** Sent only while the collaboration is still in this state */
	while?: CollaborationState;
}

function noticeOf(row: EventRow): Notice | null {
	switch (row.event) {
		case 'waiting':
			return { key: 'collaborationInvited', to: ['invited'], while: 'waiting' };
		case 'accepted':
			return { key: 'collaborationAccepted', to: ['owner'], while: 'accepted' };
		case 'declined':
			return { key: 'collaborationDeclined', to: ['owner'] };
		case 'withdrawn':
			return { key: 'collaborationWithdrawn', to: ['owner'] };
		case 'removed':
			if (!row.reason) return { key: 'collaborationRemoved', to: ['invited'] };
			return QUIET_REASONS.has(row.reason) ? null : { key: 'collaborationRemovedByTeam', to: ['owner', 'invited'] };
		case 'file_replaced':
			return { key: 'collaborationFileReplaced', to: ['invited'], while: 'accepted' };
		case 'audience_changed':
			return { key: 'collaborationAudienceChanged', to: ['invited'], while: 'accepted' };
		case 'taken_down':
			return { key: 'collaborationTakenDown', to: ['invited'], while: 'accepted' };
		case 'cancelled':
			return row.reason === CANCELLED_BY_TEAM ? { key: 'collaborationCancelledByTeam', to: ['owner', 'invited'] } : null;
		// An expired invitation simply leaves the list
		default:
			return null;
	}
}

const teamOf = (channel: CollaborationChannelRecord | null): string[] =>
	!channel || channel.isDeleted ? [] : [channel.userId, ...((channel.members ?? []) as Array<{ userId?: string; role?: string }>).filter((m) => m?.role === 'admin' && m.userId).map((m) => m.userId!)];

/** The page the notice opens: the invitation or credit for the invited side, the video or recording for the owner's. */
const invitedLink = (id: string) => `/studio/collaborations/${id}`;
const videoLink = (id: string) => `/studio/video/${id}/edit`;
const recordingLink = (channelId: string, id: string) => `/studio/${channelId}/content/live/${id}`;

export type NoticeScope = { collaborationId: string } | { itemKind: CollaborationItemKind; itemId: string } | { eventId: string } | { changeId: string } | 'due';

const COLUMNS = `e.id, e.event, e.actor_id, e.reason, e.title, e.at, e.attempts, e.collaboration_id, c.item_kind, c.item_id, c.owner_channel_id, c.channel_id, c.state, c.expires_at`;
const JOINED = `${COLLABORATION_EVENTS_TABLE} e JOIN ${COLLABORATIONS_TABLE} c ON c.id = e.collaboration_id`;

function unsent(db: SearchDb, scope: NoticeScope, now: number) {
	if (scope === 'due') {
		return db
			.prepare(`SELECT ${COLUMNS} FROM ${JOINED} WHERE e.notified_at IS NULL AND e.at <= ? AND e.attempts < ${MAX_NOTICE_ATTEMPTS} ORDER BY e.at LIMIT ${BATCH}`)
			.bind(now - SWEEP_AFTER_MS);
	}
	if ('eventId' in scope) return db.prepare(`SELECT ${COLUMNS} FROM ${JOINED} WHERE e.id = ? AND e.notified_at IS NULL`).bind(scope.eventId);
	// The ids of one change's events begin with it and '_' (tellCollaboratorsStatement); char(96) comes after '_'
	if ('changeId' in scope) return db.prepare(`SELECT ${COLUMNS} FROM ${JOINED} WHERE e.id > ?1 || '_' AND e.id < ?1 || char(96) AND e.notified_at IS NULL LIMIT ${BATCH}`).bind(scope.changeId);
	if ('collaborationId' in scope) return db.prepare(`SELECT ${COLUMNS} FROM ${JOINED} WHERE e.collaboration_id = ? AND e.notified_at IS NULL ORDER BY e.at LIMIT ${BATCH}`).bind(scope.collaborationId);
	return db
		.prepare(`SELECT ${COLUMNS} FROM ${COLLABORATIONS_TABLE} c CROSS JOIN ${COLLABORATION_EVENTS_TABLE} e ON e.collaboration_id = c.id WHERE c.item_kind = ? AND c.item_id = ? AND e.notified_at IS NULL ORDER BY e.at LIMIT ${BATCH}`)
		.bind(scope.itemKind, scope.itemId);
}

/** Sends the notices of the events not sent yet. A failed one is tried again by the sweep, then reported. Nothing while the feature is off. */
export async function sendCollaborationNotices(env: CollaborationNoticesEnv, scope: NoticeScope, ctx?: ExecutionContextLike, now = Date.now()): Promise<{ sent: number; failed: number }> {
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (!db || !(await featureGate(env as never, 'collaborations')).on) return { sent: 0, failed: 0 };
	if (scope === 'due') {
		// Ends nobody is told about, however many ran out today
		await db.prepare(`UPDATE ${COLLABORATION_EVENTS_TABLE} SET notified_at = ?1 WHERE notified_at IS NULL AND event IN ('expired', 'cancelled') AND reason IS NOT '${CANCELLED_BY_TEAM}'`).bind(now).run();
	}
	const { results } = await unsent(db, scope, now).all<EventRow>();
	const readChannel = channelReader({ channels: env.channels } as never);
	const totals = { sent: 0, failed: 0 };
	for (const row of results ?? []) {
		try {
			// A person who asks for it again wants it sent, however old it is; whether it still holds is asked every time
			const asked = typeof scope === 'object' && ('eventId' in scope || 'changeId' in scope);
			for (const payload of await payloadsOf(env, row, readChannel, now, asked)) {
				if (!env.queue) throw new Error('the message queue is not bound');
				await env.queue.send({ id: crypto.randomUUID(), type: MessageType.NotificationCreate, payload, timestamp: now });
				totals.sent++;
			}
			await db.prepare(`UPDATE ${COLLABORATION_EVENTS_TABLE} SET notified_at = ?2, title = NULL WHERE id = ?1`).bind(row.id, now).run();
		} catch (error) {
			totals.failed++;
			const message = error instanceof Error ? error.message : String(error);
			logger.warn('[Collaborations] Notice not sent', { eventId: row.id, event: row.event, attempt: row.attempts + 1, error: message });
			await db.prepare(`UPDATE ${COLLABORATION_EVENTS_TABLE} SET attempts = attempts + 1 WHERE id = ?`).bind(row.id).run();
			if (row.attempts + 1 === MAX_NOTICE_ATTEMPTS) {
				report(env, ctx, `collaboration-notice:${row.id}`, message, row.item_id, { eventId: row.id });
			}
		}
	}
	return totals;
}

function report(env: object, ctx: ExecutionContextLike | undefined, key: string, message: string, itemId: string, body: Record<string, unknown>): void {
	reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
		key,
		source: 'queue',
		title: 'Collaboration notice not sent',
		message,
		itemType: 'collaboration',
		itemId,
		retry: { kind: 'service', service: 'api-videos', path: '/internal/collaborations/notices/retry', body },
		retryLabel: 'Send again',
	});
}

/** In place of a title the invited channel may not read; the notice itself still matters. */
const NO_TITLE: ItemTitle = { title: 'Title not shown', titleLocalized: { en: 'Title not shown', ar: 'العنوان غير معروض' } };

/** The title for the invited channel: the one it last saw when it was removed, else today's while it may see the video. */
function invitedTitle(row: EventRow, record: Record<string, any> | null, invited: CollaborationChannelRecord | null): ItemTitle {
	if (row.event === 'removed') return row.title ? (JSON.parse(row.title) as ItemTitle) : NO_TITLE;
	const item = record && { kind: row.item_kind, id: row.item_id, channelId: String(record.channelId), record };
	return isShownToInvited(item, row, invited) ? titleOf(item.record) : NO_TITLE;
}

async function payloadsOf(env: CollaborationNoticesEnv, row: EventRow, readChannel: ReturnType<typeof channelReader>, now: number, anyAge: boolean): Promise<NotificationCreatePayload[]> {
	const notice = noticeOf(row);
	if (!notice || (!anyAge && now - row.at > MAX_AGE_MS) || (notice.while && notice.while !== stateNow(row, now))) return [];
	const [owner, invited, item] = await Promise.all([readChannel(row.owner_channel_id), readChannel(row.channel_id), loadCollaborationItem(env, row.item_kind, row.item_id)]);
	// A deleted video's collaborations are over for everyone; one the team took down is the news itself
	if (!item && row.event !== 'taken_down') return [];
	const record = item?.record ?? (await readItemRecord(env, row.item_kind, row.item_id));
	// Decided: nobody is told anything of an item under a case, whatever was still waiting to be sent
	if (record?.csamTakedown) return [];
	const params = (side: Side) => {
		const title = side === 'owner' ? titleOf(record ?? {}) : invitedTitle(row, record, invited);
		return {
			...channelParams('ownerChannel', owner),
			...channelParams('channel', invited),
			videoTitle: title.title,
			...Object.fromEntries(Object.entries(title.titleLocalized ?? {}).flatMap(([lang, text]) => (text ? [[`videoTitle_${lang}`, text]] : []))),
			...(notice.key === 'collaborationRemovedByTeam' ? { reason: row.reason ?? '' } : {}),
		};
	};
	const recipients = new Map<string, Side>();
	for (const side of notice.to) for (const userId of teamOf(side === 'owner' ? owner : invited)) if (userId !== row.actor_id && !recipients.has(userId)) recipients.set(userId, side);
	// They can't open what it is about either (COLLABORATION_READS)
	const db = env.SEARCH_DB as SearchDb;
	await Promise.all([...recipients.keys()].map(async (userId) => {
		if ((await cachedBan(db, userId)) || (await cachedPendingUserDeletion(db, userId))) recipients.delete(userId);
	}));
	const common = (userId: string) => ({
		notificationId: crypto.randomUUID(),
		recipientUserId: userId,
		notificationKey: notice.key,
		params: params(recipients.get(userId)!),
		// Notices about a video hide with it; that it was taken down must stay readable
		...(row.event === 'taken_down' ? {} : { entityId: row.item_id }),
		dedupeKey: `collab:${row.id}`,
		createdAt: row.at,
	});
	return [...recipients].map(([userId, side]) => {
		if (side === 'invited') return { ...common(userId), actionUrl: invitedLink(row.collaboration_id) };
		if (row.item_kind === 'stream') return { ...common(userId), actionUrl: recordingLink(row.owner_channel_id ?? '', row.item_id) };
		return { ...common(userId), actionUrl: videoLink(row.item_id) };
	});
}

/**
 * Tells every channel credited on the item that something about it changed (R10, R24); nothing while the
 * feature is off. `changeId`: the change's own id where it has one, so that telling of it twice tells once.
 * Never throws: the change itself stands, and a notice that could not be written is on the admin Errors page
 * with Retry, which carries the change's id alone: what it was and who made it are kept privately (lib/collaborationChanges.ts).
 */
export async function tellCollaborators(
	env: CollaborationNoticesEnv,
	kind: CollaborationItemKind,
	itemId: string,
	event: (typeof COLLABORATION_ITEM_EVENTS)[number],
	actorId: string | null,
	ctx?: ExecutionContextLike,
	changeId: string = crypto.randomUUID(),
): Promise<void> {
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (!db) return;
	const at = Date.now();
	try {
		if (!(await featureGate(env as never, 'collaborations')).on) return;
		const told = (await tellCollaboratorsStatement(db, kind, itemId, event, { id: changeId, actorId, at }).run()) as { meta?: { changes?: number } };
		if (!Number(told?.meta?.changes ?? 0)) return;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error('[Collaborations] Collaborators not told of a change', { kind, itemId, event, changeId, error: message });
		await keepChange(env, changeId, actorId, { itemKind: kind, itemId, event, at }).catch((failed: unknown) =>
			logger.error('[Collaborations] A change could not be kept for Retry either; its collaborators are not told', { kind, itemId, event, changeId, error: String(failed) }),
		);
		report(env, ctx, `collaboration-notice:${changeId}`, message, itemId, { changeId });
		return;
	}
	await sendCollaborationNotices(env, { changeId }, ctx).catch((error) => logger.warn('[Collaborations] Notices left to the sweep', { kind, itemId, error: String(error) }));
}

/**
 * The admin Errors page's Retry of one notice, or of a change nobody could be told of: from what was stored
 * when it happened, never from the request. 'missing': it is not kept any more.
 */
export async function retryCollaborationNotice(env: CollaborationNoticesEnv, scope: { eventId: string } | { changeId: string }): Promise<'sent' | 'failed' | 'missing'> {
	if ('eventId' in scope) return (await sendCollaborationNotices(env, scope)).failed ? 'failed' : 'sent';
	const { changeId } = scope;
	const db = env.SEARCH_DB as SearchDb;
	const change = await readChange(env, changeId);
	if (change) await tellCollaboratorsStatement(db, change.itemKind, change.itemId, change.event, { id: changeId, actorId: change.actorId, at: change.at }).run();
	// Its notes are written: from here on they are what is retried
	else if (!(await db.prepare(`SELECT 1 FROM ${COLLABORATION_EVENTS_TABLE} WHERE id > ?1 || '_' AND id < ?1 || char(96) LIMIT 1`).bind(changeId).first())) return 'missing';
	if (change) await forgetChange(env, changeId, change.actorId);
	return (await sendCollaborationNotices(env, { changeId })).failed ? 'failed' : 'sent';
}
