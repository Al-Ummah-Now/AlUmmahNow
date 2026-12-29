/**
 * What happens to collaborations (AUN-958, docs/features/collaborations.md) when something else ends: an
 * invitation nobody answered, a channel given to another person, a video, recording or channel deleted for
 * good, and an account's export and erasure.
 *
 * A ban, a trashed video or a deleted channel that can still be restored write nothing here: reads ask
 * whether the channel and the item are visible, so the credit goes and comes back with them.
 */
import { COLLABORATION_EVENTS_TABLE, COLLABORATION_REFUSALS_TABLE, COLLABORATIONS_TABLE, expireCollaborationsStatement, featureGate, type CollaborationItemKind, type SearchDb, type SearchStatement } from '@al-ummah/shared-types';

const BATCH = 500;
/** Invitations one daily run closes at most; the rest wait a day, and reads already treat them as closed. */
const EXPIRY_ROUNDS = 10;
export const COLLABORATION_EXPORT_PAGE = 500;

const changesOf = (result: unknown): number => Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);

/** Closes invitations past their date. The daily cron; not while the feature is off: reads treat them as closed by their date anyway. */
export async function expireCollaborations(env: { SEARCH_DB?: unknown }, now = Date.now()): Promise<number> {
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (!db || !(await featureGate(env as never, 'collaborations')).on) return 0;
	let expired = 0;
	for (let round = 0; round < EXPIRY_ROUNDS; round++) {
		const closed = (await expireCollaborationsStatement(db, now, BATCH).all()).results?.length ?? 0;
		expired += closed;
		if (closed < BATCH) break;
	}
	return expired;
}

/**
 * A channel went to another person: invitations it sent or received before that are cancelled, credits
 * stay. `before`: when it changed hands, so a retry of the move leaves what the new owner sent since.
 */
export async function cancelInvitationsOfMovedChannel(db: SearchDb, channelId: string, before: number, now = Date.now()): Promise<number> {
	const results = await db.batch(
		['channel_id', 'owner_channel_id'].map((side) =>
			db
				.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'cancelled', ended_at = ?3, end_reason = 'channel_moved' WHERE ${side} = ?1 AND state = 'waiting' AND invited_at <= ?2 RETURNING id`)
				.bind(channelId, before, now),
		),
	);
	return results.reduce<number>((n, r) => n + ((r as { results?: unknown[] }).results?.length ?? 0), 0);
}

/**
 * A video or recording deleted for good: its collaborations and their history go. One transaction, so run
 * them in a batch, with the item's own index row when that marks the work as still to do. `onlyIf`: SQL
 * that must hold, `?1` being the item.
 */
export function purgeItemCollaborationsStatements(db: SearchDb, kind: CollaborationItemKind, itemId: string, onlyIf = '1'): SearchStatement[] {
	const rows = `item_kind = '${kind}' AND item_id = ?1 AND ${onlyIf}`;
	return [
		db.prepare(`DELETE FROM ${COLLABORATION_EVENTS_TABLE} WHERE collaboration_id IN (SELECT id FROM ${COLLABORATIONS_TABLE} WHERE ${rows})`).bind(itemId),
		db.prepare(`DELETE FROM ${COLLABORATIONS_TABLE} WHERE ${rows}`).bind(itemId),
	];
}

/** A channel deleted for good: its credits, its invitations both ways and the refusals both ways. `spend` counts the calls. */
export async function purgeChannelCollaborations(db: SearchDb, channelId: string, spend: (calls: number) => void = () => {}): Promise<number> {
	let removed = 0;
	for (const side of ['channel_id', 'owner_channel_id']) {
		for (let found = BATCH; found === BATCH; ) {
			spend(2);
			const { results } = await db.prepare(`SELECT id FROM ${COLLABORATIONS_TABLE} WHERE ${side} = ? LIMIT ${BATCH}`).bind(channelId).all<{ id: string }>();
			found = results?.length ?? 0;
			if (!found) break;
			const ids = JSON.stringify(results!.map((r) => r.id));
			await db.batch([
				db.prepare(`DELETE FROM ${COLLABORATION_EVENTS_TABLE} WHERE collaboration_id IN (SELECT value FROM json_each(?))`).bind(ids),
				db.prepare(`DELETE FROM ${COLLABORATIONS_TABLE} WHERE id IN (SELECT value FROM json_each(?))`).bind(ids),
			]);
			removed += found;
		}
	}
	spend(1);
	await db.batch(['channel_id', 'refused_channel_id'].map((side) => db.prepare(`DELETE FROM ${COLLABORATION_REFUSALS_TABLE} WHERE ${side} = ?`).bind(channelId)));
	return removed;
}

/**
 * The account's id leaves every collaboration; the credits are the channels' and stay. Who answered or
 * ended one is found through the history, which therefore goes last, in the same transaction.
 */
export async function anonymizeCollaborations(db: SearchDb, userId: string, deletedId: string): Promise<number> {
	const named = (column: string) =>
		db
			.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET ${column} = ?2 WHERE id IN (SELECT collaboration_id FROM ${COLLABORATION_EVENTS_TABLE} WHERE actor_id = ?1) AND ${column} = ?1`)
			.bind(userId, deletedId);
	const results = await db.batch([
		db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET invited_by = ?2 WHERE invited_by = ?1`).bind(userId, deletedId),
		named('answered_by'),
		named('ended_by'),
		db.prepare(`UPDATE ${COLLABORATION_REFUSALS_TABLE} SET created_by = ?2 WHERE created_by = ?1`).bind(userId, deletedId),
		db.prepare(`UPDATE ${COLLABORATION_EVENTS_TABLE} SET actor_id = ?2 WHERE actor_id = ?1`).bind(userId, deletedId),
	]);
	return changesOf(results[4]);
}

const REFUSALS_CURSOR = 'refusals:';
/** The channels this person refused for one of theirs, after the last page's pair of channels. */
async function exportRefusals(db: SearchDb, userId: string, cursor: string): Promise<{ rows: Record<string, unknown>[]; cursor: string | null }> {
	const [channel, refused] = cursor === REFUSALS_CURSOR ? ['', ''] : (JSON.parse(cursor.slice(REFUSALS_CURSOR.length)) as [string, string]);
	const { results } = await db
		.prepare(
			`SELECT channel_id, refused_channel_id, created_at FROM ${COLLABORATION_REFUSALS_TABLE}
			 WHERE created_by = ?1 AND channel_id >= ?2 AND (channel_id, refused_channel_id) > (?2, ?3) ORDER BY channel_id, refused_channel_id LIMIT ${COLLABORATION_EXPORT_PAGE}`,
		)
		.bind(userId, channel, refused)
		.all<{ channel_id: string; refused_channel_id: string; created_at: number }>();
	const page = results ?? [];
	const last = page.at(-1);
	return {
		rows: page.map((r) => ({ action: 'refused_channel', channelId: r.channel_id, refusedChannelId: r.refused_channel_id, at: new Date(r.created_at).toISOString() })),
		cursor: last && page.length === COLLABORATION_EXPORT_PAGE ? REFUSALS_CURSOR + JSON.stringify([last.channel_id, last.refused_channel_id]) : null,
	};
}

/**
 * A page of what the account did with collaborations (sent, answered, ended), oldest first, after `cursor`
 * ("<at>:<id>"), and then the channels it refused.
 */
export async function exportCollaborations(db: SearchDb, userId: string, cursor: string | null): Promise<{ rows: Record<string, unknown>[]; cursor: string | null }> {
	if (cursor?.startsWith(REFUSALS_CURSOR)) return exportRefusals(db, userId, cursor);
	const cut = cursor?.indexOf(':') ?? -1;
	const [at, id] = cursor && cut > 0 ? [Number(cursor.slice(0, cut)), cursor.slice(cut + 1)] : [-1, ''];
	const { results } = await db
		.prepare(
			`SELECT e.id, e.at, e.event, e.reason, c.id AS collaboration_id, c.item_kind, c.item_id, c.channel_id, c.owner_channel_id
			 FROM ${COLLABORATION_EVENTS_TABLE} e LEFT JOIN ${COLLABORATIONS_TABLE} c ON c.id = e.collaboration_id
			 WHERE e.actor_id = ?1 AND e.at >= ?2 AND (e.at, e.id) > (?2, ?3) ORDER BY e.at, e.id LIMIT ${COLLABORATION_EXPORT_PAGE}`,
		)
		.bind(userId, at, id)
		.all<{ id: string; at: number; event: string; reason: string | null; collaboration_id: string | null; item_kind: string | null; item_id: string | null; channel_id: string | null; owner_channel_id: string | null }>();
	const page = results ?? [];
	const last = page.at(-1);
	return {
		rows: page.map((r) => ({
			collaborationId: r.collaboration_id,
			// 'waiting': the invitation this person sent
			action: r.event === 'waiting' ? 'invited' : r.event,
			itemKind: r.item_kind,
			itemId: r.item_id,
			ownerChannelId: r.owner_channel_id,
			channelId: r.channel_id,
			...(r.reason ? { reason: r.reason } : {}),
			at: new Date(r.at).toISOString(),
		})),
		cursor: last && page.length === COLLABORATION_EXPORT_PAGE ? `${last.at}:${last.id}` : REFUSALS_CURSOR,
	};
}
