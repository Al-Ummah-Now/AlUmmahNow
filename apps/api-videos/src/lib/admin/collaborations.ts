/**
 * Collaborations in the videos admin (AUN-958): who is or was credited on a video, what a channel takes part
 * in, and ending one. Reads and ends them whether the feature is on or off; while it is off the notices wait.
 */
import {
	ADMIN_COLLABORATIONS_PAGE,
	channelCollaborationQueries,
	closedCollaborationsQuery,
	COLLABORATIONS_TABLE,
	endCollaborationByTeamStatement,
	keepRemovedTitleStatement,
	openCollaborationsQuery,
	type AdminCollaboration,
	type AdminCollaborationChannel,
	type AdminCollaborationPage,
	type CollaborationItemKind,
	type CollaborationRow,
	type ListPart,
	type SearchDb,
} from '@al-ummah/shared-types';
import { creatorNames } from '../captions/versions';
import { changesOf, channelReader, database, iso, isShownToInvited, parseCursor, readItemRecord, shownItem, stateNow, titleOf, type CollaborationChannelRecord, type CollaborationsEnv } from '../collaborationRows';
import { logger } from '../logger';
import { bumpVideoListGenerationNow } from '../videoListCache';
import { AdminError } from './service';

type Env = CollaborationsEnv & { profiles?: R2Bucket };

const rowsOf = async (db: SearchDb, parts: ListPart[]): Promise<CollaborationRow[][]> =>
	((await db.batch(parts.map((p) => db.prepare(p.sql).bind(...p.params)))) as Array<{ results?: CollaborationRow[] }>).map((r) => r.results ?? []);

/** An admin reads the title and the names as they are, of a hidden channel or a video in the trash too. */
async function itemTitle(env: Env, row: CollaborationRow) {
	try {
		const record = await readItemRecord(env, row.item_kind, row.item_id);
		return record ? titleOf(record) : { title: '' };
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		logger.error('[Collaborations] The record of a video is broken', { kind: row.item_kind, id: row.item_id, error: error.message });
		return { title: '' };
	}
}
const channelOf = (id: string, channel: CollaborationChannelRecord | null): AdminCollaborationChannel => ({ id, name: channel?.name ?? '', ...(channel?.nameLocalized ? { nameLocalized: channel.nameLocalized } : {}) });

/** When the row reached its state, and who did it. */
function changeOf(row: CollaborationRow, now: number): { at: number; by: string | null } {
	const state = stateNow(row, now);
	if (state === 'waiting') return { at: row.invited_at, by: row.invited_by };
	if (state === 'accepted' || state === 'declined') return { at: row.answered_at ?? row.invited_at, by: row.answered_by };
	return { at: row.ended_at ?? row.expires_at, by: row.ended_by };
}

async function shown(env: Env, rows: CollaborationRow[], now: number): Promise<AdminCollaboration[]> {
	const readChannel = channelReader({ channels: env.channels } as never);
	const names = await creatorNames(env as never, rows.map((r) => changeOf(r, now).by));
	const titles = new Map<string, ReturnType<typeof itemTitle>>();
	const title = (row: CollaborationRow) => {
		const key = `${row.item_kind}:${row.item_id}`;
		if (!titles.has(key)) titles.set(key, itemTitle(env, row));
		return titles.get(key)!;
	};
	return Promise.all(
		rows.map(async (row) => {
			const owner = row.owner_channel_id ?? '';
			const [item, ownerRecord, invited] = await Promise.all([title(row), readChannel(owner), readChannel(row.channel_id)]);
			const { at, by } = changeOf(row, now);
			const name = by ? names.get(by) : undefined;
			return {
				id: row.id,
				state: stateNow(row, now),
				item: { kind: row.item_kind, id: row.item_id, ...item },
				ownerChannel: channelOf(owner, ownerRecord),
				channel: channelOf(row.channel_id, invited),
				analytics: row.analytics === 1,
				since: iso(at) ?? '',
				...(by ? { by: { id: by, ...(name ? { name } : {}) } } : {}),
			};
		}),
	);
}

const nextCursor = (page: CollaborationRow[], more: boolean): string | null => (more ? `${page[page.length - 1].invited_at}:${page[page.length - 1].id}` : null);

/** What is open on a video or recording, then what ended, newest first. Later pages: only what ended. */
export async function itemCollaborations(env: Env, kind: CollaborationItemKind, itemId: string, cursor?: string, now = Date.now()): Promise<AdminCollaborationPage> {
	const closedPart = closedCollaborationsQuery(kind, itemId, parseCursor(cursor));
	const [closed, open = []] = await rowsOf(database(env), cursor ? [closedPart] : [closedPart, openCollaborationsQuery(kind, itemId)]);
	const page = closed.slice(0, ADMIN_COLLABORATIONS_PAGE);
	return { items: await shown(env, [...open, ...page], now), cursor: nextCursor(page, closed.length > page.length) };
}

/** What a channel was invited to and what it invited others to, newest first. */
export async function channelCollaborationsForAdmin(env: Env, channelId: string, cursor?: string, now = Date.now()): Promise<AdminCollaborationPage> {
	const all = (await rowsOf(database(env), channelCollaborationQueries(channelId, parseCursor(cursor)))).flat().sort((a, b) => b.invited_at - a.invited_at || (a.id < b.id ? 1 : -1));
	const page = all.slice(0, ADMIN_COLLABORATIONS_PAGE);
	return { items: await shown(env, page, now), cursor: nextCursor(page, all.length > page.length) };
}

/**
 * Takes a channel off a video (`reason`: both channels read it) or cancels a waiting invitation (no reason).
 * Refused when it is in another state than the admin saw, so nobody loses a credit without a reason.
 */
export async function endCollaborationByTeam(env: Env, input: { kind: CollaborationItemKind; itemId: string; id: string; actorId: string; reason: string | null }, now = Date.now()): Promise<AdminCollaboration> {
	const db = database(env);
	const read = () => db.prepare(`SELECT * FROM ${COLLABORATIONS_TABLE} WHERE id = ?1 AND item_kind = ?2 AND item_id = ?3`).bind(input.id, input.kind, input.itemId).first<CollaborationRow>();
	const row = await read();
	if (!row) throw new AdminError(404, 'not_found');
	const state = stateNow(row, now);
	if (state === 'accepted' && !input.reason) throw new AdminError(400, 'invalid_reason');
	if (state !== (input.reason ? 'accepted' : 'waiting')) throw new AdminError(409, 'invitation_closed');
	const [item, invited] = input.reason ? await Promise.all([shownItem(env, row), channelReader({ channels: env.channels } as never)(row.channel_id)]) : [null, null];
	const [done] = (await db.batch([
		endCollaborationByTeamStatement(db, row.id, input.actorId, now, input.reason),
		...(input.reason && isShownToInvited(item, row, invited) ? [keepRemovedTitleStatement(db, row.id, JSON.stringify(titleOf(item.record)))] : []),
	])) as unknown[];
	if (changesOf(done) !== 1) throw new AdminError(409, 'invitation_closed');
	if (input.reason) await bumpVideoListGenerationNow(env);
	const [ended] = await shown(env, [(await read()) ?? row], now);
	return ended;
}
