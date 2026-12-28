/**
 * A channel's live streams as its page shows them: the one rule its Live tab lists by and counts by, and its Home
 * section (`live_streams`) picks from.
 *
 *   1. live now, the newest start first
 *   2. upcoming, the soonest first (scheduled, and not more than PAST_SCHEDULED_GRACE_MS late: one that never
 *      started is not upcoming)
 *   3. past streams with a recording, the latest end first
 *
 * Never a cancelled stream. For the owner and members with live.manage only, as in GET /api/live-streams: private,
 * hidden and held streams, and scheduled premieres while premieres are off; and what a visitor could not watch, so it
 * is never missing without a word to them: a stream not started (no time, or long past it), after the upcoming ones,
 * and one that was on air and has no recording (an ended premiere is its video, on the Videos tab).
 *
 * Read from live_stream_metadata, written with every write of a stream's record; each record is loaded and checked
 * against the same rule again (`tabPosition`), so a stale row is never shown.
 */
import { LIVE_METADATA_TABLE, creditedStreamsQuery, featureGate, projectLiveMetadata, type LiveMetadataRow, type SearchChannelPayload, type SearchDb } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { NonVideoRepository } from '../r2Repo';
import { FALLBACK_SCAN_OBJECTS } from '../scanBudget';
import { PAST_SCHEDULED_GRACE_MS } from '../events/calendar';
import { isOwnersRecord, mergeCredits, readCredits, type CreditOwners } from '../search/creditedPage';
import { isIndexPageCursor, pageFromIndex } from '../search/indexPage';
import { IndexUnavailableError } from '../search/index-unavailable';
import { isOwnershipComplete, scheduleOwnershipHeal, type KeysetPage, type KeysetPosition, type OwnershipEnv } from '../search/ownership';
import type { LiveStreamRecord } from './streams';

export const LIVE_NOW = 0;
export const UPCOMING = 1;
export const PAST = 2;
/** `at` of a stream without a time to come: after every one that has it, the newest made first */
const NO_TIME = 4e15;
type LiveTabPlace = typeof LIVE_NOW | typeof UPCOMING | typeof PAST;

export interface LiveTabViewer {
	/** The channel's owner, or a member with live.manage */
	manages: boolean;
	/** The `livePremieres` switch */
	premieresOn: boolean;
}

const ANYONE: LiveTabViewer = { manages: false, premieresOn: false };

/** A past stream anyone may watch now, whoever asks: the only kind shown on a channel that is only credited on it. */
export const isListedRecording = (stream: LiveStreamRecord, now = Date.now()): boolean => tabPosition(projectLiveMetadata(stream.id, stream), ANYONE, now)?.place === PAST;

export type ChannelStreamsEnv = OwnershipEnv & { videos: R2Bucket };

/** The premieres switch; off while it cannot be read. */
export const premieresAreOn = async (env: object): Promise<boolean> => (await featureGate(env as never, 'livePremieres').catch(() => ({ on: false as const }))).on;

/** Made and not started: no time was set, or it is long past. */
export const notStarted = (row: Pick<LiveMetadataRow, 'status' | 'scheduledStartAt'>, now: number): boolean =>
	row.status === 'scheduled' && (row.scheduledStartAt === null || row.scheduledStartAt <= now - PAST_SCHEDULED_GRACE_MS);

/** Where a stream is on the tab for this viewer (`at` ascending inside a place), or null: not on it. */
export function tabPosition(row: LiveMetadataRow, viewer: LiveTabViewer, now: number): { place: LiveTabPlace; at: number } | null {
	if (row.visibility === 'deleted') return null;
	if (!viewer.manages && (row.visibility !== 'public' || row.recordingWithheld)) return null;
	if (row.status === 'live') return { place: LIVE_NOW, at: -(row.startedAt ?? row.createdAt) };
	if (row.status === 'scheduled') {
		if (notStarted(row, now)) return viewer.manages ? { place: UPCOMING, at: NO_TIME - row.createdAt } : null;
		if (row.kind === 'premiere' && !viewer.premieresOn && !viewer.manages) return null;
		return { place: UPCOMING, at: row.scheduledStartAt! };
	}
	if (row.status === 'ended' && (row.hasRecording || (viewer.manages && row.startedAt !== null && row.kind === 'live'))) return { place: PAST, at: -(row.endedAt ?? row.startedAt ?? row.createdAt) };
	return null;
}

/** `tabPosition` in SQL: the channel's rows on the tab, one range read of idx_live_stream_meta_channel_status. */
function tabRows(channelId: string, viewer: LiveTabViewer, now: number, places: readonly LiveTabPlace[]): { sql: string; params: unknown[] } {
	const cut = Math.floor(now - PAST_SCHEDULED_GRACE_MS);
	const arms: Record<LiveTabPlace, { sql: string; params: unknown[] }> = {
		[LIVE_NOW]: { sql: "status = 'live'", params: [] },
		[UPCOMING]: {
			sql: viewer.manages ? "status = 'scheduled'" : `status = 'scheduled' AND scheduled_start_at > ?${viewer.premieresOn ? '' : " AND kind <> 'premiere'"}`,
			params: viewer.manages ? [] : [cut],
		},
		[PAST]: { sql: `status = 'ended' AND ${viewer.manages ? "(has_recording = 1 OR (started_at IS NOT NULL AND kind = 'live'))" : 'has_recording = 1'}`, params: [] },
	};
	const picked = places.map((place) => arms[place]);
	const seen = viewer.manages ? "visibility <> 'deleted'" : "visibility = 'public' AND recording_withheld = 0";
	return {
		sql: `SELECT stream_id AS id,
		        CASE status WHEN 'live' THEN ${LIVE_NOW} WHEN 'scheduled' THEN ${UPCOMING} ELSE ${PAST} END AS place,
		        CASE status WHEN 'live' THEN -COALESCE(started_at, created_at) WHEN 'scheduled' THEN CASE WHEN scheduled_start_at > ${cut} THEN scheduled_start_at ELSE ${NO_TIME} - created_at END ELSE -COALESCE(ended_at, started_at, created_at) END AS at
		 FROM ${LIVE_METADATA_TABLE} WHERE channel_id = ? AND ${seen} AND purge_pending = 0 AND (${picked.map((arm) => `(${arm.sql})`).join(' OR ')})`,
		params: [channelId, ...picked.flatMap((arm) => arm.params)],
	};
}

const EVERY_PLACE = [LIVE_NOW, UPCOMING, PAST] as const;

/** How many streams the Live tab lists for this viewer. Throws when it cannot be read. */
export async function channelLiveCount(env: OwnershipEnv, channelId: string, viewer: LiveTabViewer, now = Date.now()): Promise<number> {
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (!db) throw new Error('SEARCH_DB is not bound');
	const { sql, params } = tabRows(channelId, viewer, now, EVERY_PLACE);
	const row = await db.prepare(`SELECT COUNT(*) AS n FROM (${sql})`).bind(...params).first<{ n: number }>();
	return Number(row?.n) || 0;
}

const SORT = 'channel-live' as const;

async function readPage(db: SearchDb, rows: { sql: string; params: unknown[] }, after: KeysetPosition | null, limit: number): Promise<KeysetPage> {
	const { results } = await db
		.prepare(`SELECT id, place, at FROM (${rows.sql}) ${after ? 'WHERE (place, at, id) > (?, ?, ?)' : ''} ORDER BY place, at, id LIMIT ?`)
		.bind(...rows.params, ...(after?.values ?? []), limit + 1)
		.all<{ id: string; place: number; at: number }>();
	const page = (results ?? []).slice(0, limit);
	const positions = page.map((r): KeysetPosition => ({ sort: SORT, values: [Number(r.place), Number(r.at), r.id] }));
	return { ids: page.map((r) => r.id), positions, last: positions.at(-1) ?? null, hasMore: (results?.length ?? 0) > limit };
}

export interface ChannelStreamsQuery {
	channelId: string;
	viewer: LiveTabViewer;
	limit: number;
	cursor?: string | null;
	places?: readonly LiveTabPlace[];
	/** Also the recordings the channel is credited on, among its past streams (R14) */
	withCredits?: boolean;
	now?: number;
	waitUntil?: ((work: Promise<unknown>) => void) | null;
}

/** One page of the channel's streams in the tab's order. Throws IndexUnavailableError when D1 fails. */
export async function channelLiveStreams(env: ChannelStreamsEnv, query: ChannelStreamsQuery): Promise<{ streams: LiveStreamRecord[]; cursor: string; owners: Map<string, SearchChannelPayload> }> {
	const { channelId, viewer, limit, cursor, places = EVERY_PLACE, now = Date.now() } = query;
	const repo = new NonVideoRepository<LiveStreamRecord>(env.videos);
	/** The channel each credited recording belongs to */
	const owners: CreditOwners = new Map();
	const credited = !!query.withCredits && places.includes(PAST);
	const positionOf = (stream: LiveStreamRecord | null) => {
		const row = stream && stream.channelId === channelId ? projectLiveMetadata(stream.id, stream) : null;
		const position = row && tabPosition(row, viewer, now);
		return position && places.includes(position.place) ? position : null;
	};
	/** Somebody else's recording: only what anyone may watch, whoever asks. */
	const isListedCredit = (stream: LiveStreamRecord): boolean => isOwnersRecord(stream, owners.get(stream.id)) && isListedRecording(stream, now);
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (db) {
		const rows = tabRows(channelId, viewer, now, places);
		try {
			const [page, complete] = await Promise.all([
				pageFromIndex<LiveStreamRecord>({
					// Only this list's own cursors: an old numeric one belongs to the list of videos it used to be
					cursor: cursor && !cursor.startsWith('ks:') ? 'ks:' : cursor,
					sort: SORT,
					limit,
					fetch: async (after, pageLimit) => {
						const own = readPage(db, rows, after, pageLimit);
						if (!credited) return own;
						// Past streams come last: until the position is among them, the credits are read from their top
						const [place, at, id] = after?.values ?? [];
						const query = creditedStreamsQuery(channelId, pageLimit + 1, place === PAST ? { value: -Number(at), id: String(id) } : null);
						const [page, credits] = await Promise.all([own, readCredits(db, [query])]);
						const merged = mergeCredits(page, credits, SORT, pageLimit, (row) => [PAST, -Number(row.k0), row.k1]);
						for (const [item, owner] of merged.owners) owners.set(item, owner);
						return merged;
					},
					load: async (id) => (owners.get(id) === null ? null : repo.getObject(`livestream:${id}`)),
					isListed: (stream): stream is LiveStreamRecord => !!stream && (owners.has(stream.id) ? isListedCredit(stream) : positionOf(stream) !== null),
				}),
				cursor ? true : isOwnershipComplete(db, 'stream'),
			]);
			if (!complete) scheduleOwnershipHeal(env, query.waitUntil ?? null, 'stream');
			const listed = page!.items.flatMap((stream): Array<[string, SearchChannelPayload]> => {
				const owner = owners.get(stream.id);
				return owner ? [[stream.id, owner]] : [];
			});
			return { streams: page!.items, cursor: page!.cursor, owners: new Map(listed) };
		} catch (error) {
			logger.error('[Live] The streams of a channel cannot be read', { channelId, error: error instanceof Error ? error.message : String(error) });
			throw new IndexUnavailableError();
		}
	}
	// Without an index (a local run): one bounded read of the bucket, answered in one page
	if (isIndexPageCursor(cursor)) return { streams: [], cursor: '', owners: new Map() };
	const listed = await env.videos.list({ prefix: 'livestream:', limit: FALLBACK_SCAN_OBJECTS });
	const loaded = await Promise.all(listed.objects.map((o) => repo.getObject(o.key).catch(() => null)));
	const streams = loaded
		.flatMap((stream) => {
			const position = positionOf(stream);
			return position ? [{ stream: stream!, ...position }] : [];
		})
		.sort((a, b) => a.place - b.place || a.at - b.at || (a.stream.id < b.stream.id ? -1 : 1));
	return { streams: streams.slice(0, limit).map((s) => s.stream), cursor: '', owners: new Map() };
}
