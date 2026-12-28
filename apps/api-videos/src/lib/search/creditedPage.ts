/**
 * The videos and recordings a channel is credited on, on its own tabs (AUN-958, R14): read beside each index page
 * of its own ones and merged by the list's order, so one keyset cursor runs through both.
 *
 * One bounded read per index page (at most limit + 1 credits for each part of the position, each with its
 * owner's public row). The index does not know a review, so every record is checked again once loaded, always
 * as anyone would see it: a credit gives the channel's team no right to somebody else's private video.
 */
import { creditedPageQuery, type CreditPageRow, type ListPart, type SearchChannelPayload, type SearchDb } from '@al-ummah/shared-types';
import type { KeysetPage, KeysetPosition, OwnershipSort } from './ownership';

/** The channel each credited item belongs to, by item id; null when that channel is not shown to everyone. */
export type CreditOwners = Map<string, SearchChannelPayload | null>;

export async function readCredits(db: SearchDb, arms: ListPart[]): Promise<CreditPageRow[]> {
	const { sql, params } = creditedPageQuery(arms);
	return (await db.prepare(sql).bind(...params).all<CreditPageRow>()).results ?? [];
}

/** Whether a credited record still belongs to the channel its card would name. */
export const isOwnersRecord = (record: { channelId?: string } | null, owner: SearchChannelPayload | null | undefined): boolean => !!record && !!owner && record.channelId === owner.id;

const ascending = (sort: OwnershipSort) => sort === 'oldest' || sort === 'channel-live';

function comparePositions(a: KeysetPosition, b: KeysetPosition): number {
	for (let i = 0; i < a.values.length; i++) if (a.values[i] !== b.values[i]) return (a.values[i] < b.values[i] ? -1 : 1) * (ascending(a.sort) ? 1 : -1);
	return 0;
}

/**
 * One page of `limit` rows from a page of own rows and the credits read after the same position (limit + 1 of
 * them, so it is known if more follow). `values`: a credit's place in the list's order. Own rows past the page
 * are not needed: it never reaches beyond the last own row read.
 */
export function mergeCredits<P extends KeysetPage>(own: P, credits: CreditPageRow[], sort: OwnershipSort, limit: number, values: (row: CreditPageRow) => KeysetPosition['values']): P & { owners: CreditOwners } {
	const owners: CreditOwners = new Map(credits.map((row) => [row.k1, row.payload ? (JSON.parse(row.payload) as SearchChannelPayload) : null]));
	const all = [...own.positions, ...credits.map((row): KeysetPosition => ({ sort, values: values(row) }))].sort(comparePositions);
	const positions = all.slice(0, limit);
	return { ...own, owners, positions, ids: positions.map((p) => String(p.values[p.values.length - 1])), last: positions[positions.length - 1] ?? null, hasMore: own.hasMore || all.length > limit };
}
