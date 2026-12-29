/**
 * SEARCH_DB.collaborations (AUN-958): the statements that write a collaboration and the ones that read them
 * for a list. Schema and triggers: apps/api-videos/migrations/search/0190_collaborations.sql.
 *
 * Every change of state is one guarded statement, so two at once cannot both win and none needs a lock.
 * Every list read names the literals of its partial index (LISTED), or SQLite would not use it.
 */
import { COLLABORATION_INVITE_DAYS, MAX_COLLABORATION_DECLINES, type COLLABORATION_ITEM_EVENTS, type CollaborationItemKind, type CollaborationState } from '../collaborations';
import { LIVE_METADATA_TABLE } from './live-metadata';
import { OWNERSHIP_TABLE } from './ownership';
import type { SearchDb, SearchStatement } from './store';

export const COLLABORATIONS_TABLE = 'collaborations';
export const COLLABORATION_EVENTS_TABLE = 'collaboration_events';
export const COLLABORATION_REFUSALS_TABLE = 'collaboration_refusals';

/** A credit everyone may see in a list, on a video or recording everyone can find. */
const LISTED = "state = 'accepted' AND item_listed = 1";

export interface CollaborationRow {
  id: string;
  item_kind: CollaborationItemKind;
  item_id: string;
  owner_channel_id: string | null;
  channel_id: string;
  state: CollaborationState;
  position: number;
  analytics: number;
  invited_by: string;
  invited_at: number;
  expires_at: number;
  answered_by: string | null;
  answered_at: number | null;
  ended_by: string | null;
  ended_at: number | null;
  end_reason: string | null;
  item_at: number | null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * The item as its index has it, able to carry a credit: on this channel and not deleted; a recording: ended,
 * with an address. `where` takes the SQL for the item's id and its channel's, so an invitation and its
 * acceptance ask the same thing.
 */
const ITEM_SOURCE: Record<CollaborationItemKind, { columns: string; from: string; where: (id: string, channel: string) => string }> = {
  video: {
    columns: `COALESCE(o.created_at, 0), o.views, o.is_short,
      (o.is_public = 1 AND o.is_hidden = 0 AND (o.upload_status IS NULL OR o.upload_status = 'ready') AND (o.schedule_status IS NULL OR o.schedule_status NOT IN ('scheduled', 'publishing')))`,
    from: `${OWNERSHIP_TABLE} o`,
    where: (id, channel) => `o.kind = 'video' AND o.id = ${id} AND o.channel_id = ${channel} AND o.is_deleted = 0`,
  },
  stream: {
    columns: "COALESCE(o.ended_at, o.started_at, o.created_at, 0), 0, 0, (o.visibility = 'public' AND o.recording_withheld = 0)",
    from: `${LIVE_METADATA_TABLE} o`,
    where: (id, channel) => `o.stream_id = ${id} AND o.channel_id = ${channel} AND o.status = 'ended' AND o.has_recording = 1 AND o.kind = 'live' AND o.visibility <> 'deleted' AND o.purge_pending = 0`,
  },
};

/**
 * Neither channel is being given to another person: what waits is cancelled by that move, so nothing may be
 * sent or answered while it runs. In the statement itself, for a move that starts after the check.
 * `channels`: with their table's name, or they would be the lock's own columns and every lock would match.
 * `over`: SQL for a JSON list of the locks found to be over (api-videos transferLocks).
 */
const NOT_MOVING = (channels: string, over: string) =>
  `NOT EXISTS (SELECT 1 FROM channel_transfer_locks l WHERE l.channel_id IN (${channels}) AND l.channel_id || ':' || l.job_id || ':' || l.created_at NOT IN (SELECT value FROM json_each(${over})))`;

const BOTH_CHANNELS = `${COLLABORATIONS_TABLE}.channel_id, ${COLLABORATIONS_TABLE}.owner_channel_id`;

export interface CollaborationInvite {
  id: string;
  itemKind: CollaborationItemKind;
  itemId: string;
  ownerChannelId: string;
  channelId: string;
  position: number;
  analytics: boolean;
  invitedBy: string;
  /** The inviter owns both channels: sent and accepted in one step */
  accepted?: boolean;
  limit: number;
}

/**
 * Invites a channel. Writes nothing (`changes` 0) when the item is not on the owner channel, is full, or
 * the channel declined it too often; a second open row for the channel throws on the unique index.
 */
export function inviteCollaboratorStatement(db: SearchDb, invite: CollaborationInvite, now: number, locksOver: string[] = []): SearchStatement {
  const { columns, from, where } = ITEM_SOURCE[invite.itemKind];
  return db
    .prepare(
      `INSERT INTO ${COLLABORATIONS_TABLE} (id, item_kind, item_id, owner_channel_id, channel_id, state, position, analytics, invited_by, invited_at, expires_at, answered_by, answered_at,
         item_at, item_views, item_short, item_listed)
       SELECT ?1, '${invite.itemKind}', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ${columns}
       FROM ${from} WHERE ${where('?2', '?3')} AND ?3 <> ?4 AND ${NOT_MOVING('?3, ?4', '?14')}
         AND (SELECT COUNT(*) FROM ${COLLABORATIONS_TABLE} n WHERE n.item_kind = '${invite.itemKind}' AND n.item_id = ?2 AND (n.state = 'accepted' OR (n.state = 'waiting' AND n.expires_at > ?9))) < ?13
         AND (SELECT COUNT(*) FROM ${COLLABORATIONS_TABLE} d WHERE d.item_kind = '${invite.itemKind}' AND d.item_id = ?2 AND d.state = 'declined' AND d.channel_id = ?4) < ${MAX_COLLABORATION_DECLINES}`,
    )
    .bind(
      invite.id, invite.itemId, invite.ownerChannelId, invite.channelId, invite.accepted ? 'accepted' : 'waiting', invite.position, invite.analytics ? 1 : 0, invite.invitedBy, now,
      now + COLLABORATION_INVITE_DAYS * 86_400_000, invite.accepted ? invite.invitedBy : null, invite.accepted ? now : null, invite.limit, JSON.stringify(locksOver),
    );
}

/**
 * Accepts an invitation still waiting, on an item it could be sent for now: still on the channel that sent
 * it, and a recording not on air again. `changes` 0: something of that changed a moment before.
 */
export function acceptCollaborationStatement(db: SearchDb, id: string, userId: string, now: number, locksOver: string[] = []): SearchStatement {
  const there = (Object.keys(ITEM_SOURCE) as CollaborationItemKind[])
    .map((kind) => `(item_kind = '${kind}' AND EXISTS (SELECT 1 FROM ${ITEM_SOURCE[kind].from} WHERE ${ITEM_SOURCE[kind].where(`${COLLABORATIONS_TABLE}.item_id`, `${COLLABORATIONS_TABLE}.owner_channel_id`)}))`)
    .join(' OR ');
  return db
    .prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'accepted', answered_by = ?2, answered_at = ?3 WHERE id = ?1 AND state = 'waiting' AND expires_at > ?3 AND (${there}) AND ${NOT_MOVING(BOTH_CHANNELS, '?4')}`)
    .bind(id, userId, now, JSON.stringify(locksOver));
}

export function declineCollaborationStatement(db: SearchDb, id: string, userId: string, now: number, locksOver: string[] = []): SearchStatement {
  return db
    .prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'declined', answered_by = ?2, answered_at = ?3 WHERE id = ?1 AND state = 'waiting' AND expires_at > ?3 AND ${NOT_MOVING(BOTH_CHANNELS, '?4')}`)
    .bind(id, userId, now, JSON.stringify(locksOver));
}

/** The collaborator leaves. */
export function withdrawCollaborationStatement(db: SearchDb, id: string, userId: string, now: number): SearchStatement {
  return db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'withdrawn', ended_by = ?2, ended_at = ?3 WHERE id = ?1 AND state = 'accepted'`).bind(id, userId, now);
}

/** `end_reason` of an invitation the team cancelled: both sides are told (one the owner side cancels just leaves the list). */
export const CANCELLED_BY_TEAM = 'cancelled_by_team';

/** The owner side takes a channel off: a waiting invitation is cancelled, a credit removed. */
export function removeCollaborationStatement(db: SearchDb, id: string, userId: string, now: number, reason: string | null = null): SearchStatement {
  return db
    .prepare(
      `UPDATE ${COLLABORATIONS_TABLE} SET state = CASE state WHEN 'waiting' THEN 'cancelled' ELSE 'removed' END, ended_by = ?2, ended_at = ?3, end_reason = ?4
       WHERE id = ?1 AND state IN ('waiting', 'accepted')`,
    )
    .bind(id, userId, now, reason);
}

/** The team takes a credit off (with the reason both channels read) or cancels a waiting invitation (null): only what the admin saw. */
export function endCollaborationByTeamStatement(db: SearchDb, id: string, actorId: string, now: number, reason: string | null): SearchStatement {
  return db
    .prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = ?4, ended_by = ?2, ended_at = ?3, end_reason = ?5 WHERE id = ?1 AND ${reason ? "state = 'accepted'" : "state = 'waiting' AND expires_at > ?3"}`)
    .bind(id, actorId, now, reason ? 'removed' : 'cancelled', reason ?? CANCELLED_BY_TEAM);
}

/** Right after removeCollaborationStatement or endCollaborationByTeamStatement, in its batch: the title for the removed channel's notice, as it is now. */
export function keepRemovedTitleStatement(db: SearchDb, id: string, title: string): SearchStatement {
  return db.prepare(`UPDATE ${COLLABORATION_EVENTS_TABLE} SET title = ?2 WHERE collaboration_id = ?1 AND event = 'removed' AND notified_at IS NULL`).bind(id, title);
}

/** Saves a credited or invited channel's place in the owner's order and whether it may see the analytics. */
export function arrangeCollaborationStatement(db: SearchDb, id: string, position: number, analytics: boolean): SearchStatement {
  return db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET position = ?2, analytics = ?3 WHERE id = ?1 AND state IN ('waiting', 'accepted')`).bind(id, position, analytics ? 1 : 0);
}

/** Closes this item's invitations that ran out, before new ones: the daily job may not have, and their open row would refuse the channel. */
export function expireItemCollaborationsStatement(db: SearchDb, kind: CollaborationItemKind, itemId: string, now: number): SearchStatement {
  return db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'expired', ended_at = ?2 WHERE item_kind = '${kind}' AND item_id = ?1 AND state = 'waiting' AND expires_at <= ?2`).bind(itemId, now);
}

/** What an editor's save depends on: the item's open rows as one text, the same in SQL (assertOpenRowsStatement). */
export function openRowsText(rows: Array<Pick<CollaborationRow, 'id' | 'state' | 'position' | 'analytics' | 'expires_at'>>, now: number): string {
  return rows
    .filter((r) => r.state === 'accepted' || (r.state === 'waiting' && r.expires_at > now))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r) => `${r.id}:${r.state}:${r.position}:${r.analytics}`)
    .join(',');
}

/** In a save's batch before any change: fails the whole batch (NOT NULL on `id`) when the open rows are not `expected` any more, or the item went to another channel. */
export function assertOpenRowsStatement(db: SearchDb, kind: CollaborationItemKind, itemId: string, ownerChannelId: string, expected: string, now: number): SearchStatement {
  return db
    .prepare(
      `INSERT INTO ${COLLABORATIONS_TABLE} (id, item_kind, item_id, channel_id, state, invited_by, invited_at, expires_at)
       SELECT NULL, '${kind}', ?1, '', 'cancelled', '', 0, 0
       WHERE COALESCE((SELECT group_concat(line, ',') FROM (
         SELECT id || ':' || state || ':' || position || ':' || analytics AS line FROM ${COLLABORATIONS_TABLE}
         WHERE item_kind = '${kind}' AND item_id = ?1 AND (state = 'accepted' OR (state = 'waiting' AND expires_at > ?3)) ORDER BY id)), '') <> ?2
         OR EXISTS (SELECT 1 FROM ${COLLABORATIONS_TABLE} WHERE item_kind = '${kind}' AND item_id = ?1 AND state IN ('waiting', 'accepted') AND owner_channel_id IS NOT ?4)`,
    )
    .bind(itemId, expected, now, ownerChannelId);
}

/** Whether a batch failed because assertOpenRowsStatement found other rows. */
export const isOpenRowsConflict = (error: unknown): boolean => /NOT NULL constraint failed: collaborations\.id/i.test(error instanceof Error ? error.message : String(error));

/** In a save's batch before any change: fails the whole batch (NOT NULL on `item_kind`) while the channel is being given to another person. */
export function assertNotMovingStatement(db: SearchDb, channelId: string, locksOver: string[]): SearchStatement {
  return db
    .prepare(
      `INSERT INTO ${COLLABORATIONS_TABLE} (id, item_kind, item_id, channel_id, state, invited_by, invited_at, expires_at)
       SELECT 'moving', NULL, '', '', 'cancelled', '', 0, 0 WHERE NOT (${NOT_MOVING('?1', '?2')})`,
    )
    .bind(channelId, JSON.stringify(locksOver));
}

/** Whether a batch failed because assertNotMovingStatement found a move. */
export const isMovingConflict = (error: unknown): boolean => /NOT NULL constraint failed: collaborations\.item_kind/i.test(error instanceof Error ? error.message : String(error));

/** One change to a video or recording: its id stays the same however often telling the collaborators is tried. */
export interface CollaborationItemChange {
  id: string;
  /** Who made it; they are not told */
  actorId: string | null;
  at: number;
  reason?: string | null;
}

/**
 * Notes for every channel credited on the item when something about it changed (`change.at`), for the notices
 * (R10, R24); one that joined after that agreed to the item as it is, however late this runs.
 * One note per change and collaboration: the same change written again adds nothing. `changes`: how many.
 */
export function tellCollaboratorsStatement(db: SearchDb, kind: CollaborationItemKind, itemId: string, event: (typeof COLLABORATION_ITEM_EVENTS)[number], change: CollaborationItemChange): SearchStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO ${COLLABORATION_EVENTS_TABLE} (id, collaboration_id, event, actor_id, reason, at)
       SELECT ?5 || '_' || id, id, '${event}', ?2, ?3, ?4 FROM ${COLLABORATIONS_TABLE} WHERE item_kind = '${kind}' AND item_id = ?1 AND state = 'accepted' AND answered_at <= ?4`,
    )
    .bind(itemId, change.actorId, change.reason ?? null, change.at, change.id);
}

/** Closes invitations that ran out, the oldest first, and answers their ids; readers already treat them as closed. */
export function expireCollaborationsStatement(db: SearchDb, now: number, limit = 500): SearchStatement {
  return db
    .prepare(
      `UPDATE ${COLLABORATIONS_TABLE} SET state = 'expired', ended_at = ?1
       WHERE id IN (SELECT id FROM ${COLLABORATIONS_TABLE} WHERE state = 'waiting' AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2) AND state = 'waiting' RETURNING id`,
    )
    .bind(now, limit);
}

/** Invitations this person sent in the last hour and this channel in the last day, counted up to the limits. */
export async function collaborationInviteUse(db: SearchDb, userId: string, ownerChannelId: string, limits: { perInviterHour: number; perChannelDay: number }, now: number): Promise<{ inviterHour: number; channelDay: number }> {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM ${COLLABORATIONS_TABLE} WHERE invited_by = ?1 AND invited_at > ?3 LIMIT ?5)) AS person,
              (SELECT COUNT(*) FROM (SELECT 1 FROM ${COLLABORATIONS_TABLE} WHERE owner_channel_id = ?2 AND invited_at > ?4 LIMIT ?6)) AS channel`,
    )
    .bind(userId, ownerChannelId, now - 3_600_000, now - 86_400_000, limits.perInviterHour, limits.perChannelDay)
    .first<{ person: number; channel: number }>();
  return { inviterHour: Number(row?.person ?? 0), channelDay: Number(row?.channel ?? 0) };
}

// ---------------------------------------------------------------------------
// List reads
// ---------------------------------------------------------------------------

export interface ListPart {
  sql: string;
  params: unknown[];
}

/** Which of a channel's credits: long videos, Shorts, or both. */
export type CreditFormat = 'long' | 'short' | 'all';
const SHORT_VALUES: Record<CreditFormat, number[]> = { long: [0], short: [1], all: [0, 1] };

/**
 * One page of the videos a channel is credited on, as arms of a UNION ALL: `k0`, `k1` are the list's order
 * and the id, as in the channel's own arm (ownership.ts keysetPage). Each arm is one range of the list's
 * index, so it reads at most `limit` rows however many credits the channel has and however deep the page.
 */
export function creditedVideoArms(query: {
  channelId: string;
  sort: 'latest' | 'oldest' | 'popular';
  format: CreditFormat;
  limit: number;
  after?: { value: number; id: string } | null;
  /** One more condition on `item_id` (from ` AND`); what it passes over is read too */
  filter?: ListPart;
}): ListPart[] {
  const column = query.sort === 'popular' ? 'item_views' : 'item_at';
  const [direction, past] = query.sort === 'oldest' ? ['ASC', '>'] : ['DESC', '<'];
  const base = `SELECT ${column} AS k0, item_id AS k1, owner_channel_id AS owner FROM ${COLLABORATIONS_TABLE} WHERE channel_id = ? AND item_kind = 'video' AND item_short = ? AND ${LISTED}`;
  const order = `${column} ${direction}, item_id ${direction}`;
  return SHORT_VALUES[query.format].flatMap((short) => {
    const arm = (extra: string, params: unknown[]): ListPart => ({ sql: `SELECT * FROM (${base}${extra}${query.filter?.sql ?? ''} ORDER BY ${order} LIMIT ?)`, params: [query.channelId, short, ...params, ...(query.filter?.params ?? []), query.limit] });
    if (!query.after) return [arm('', [])];
    const { value, id } = query.after;
    // Two ranges, as keysetArms: one row-value comparison would walk everything before the position
    return [arm(` AND ${column} = ? AND item_id ${past} ?`, [value, id]), arm(` AND ${column} ${past} ?`, [value])];
  });
}

export interface CreditPageRow {
  /** The value the list is ordered by */
  k0: number;
  /** The video or recording */
  k1: string;
  owner: string | null;
  /** The owner's public row (SearchChannelPayload); null when its channel is not shown to everyone */
  payload: string | null;
}

/**
 * The rows of these arms with the channel each item belongs to, whose name its card shows. In no order: an
 * ORDER BY here makes D1 read the rows a second time.
 */
export function creditedPageQuery(arms: ListPart[]): ListPart {
  return {
    sql: `SELECT a.k0, a.k1, a.owner, c.payload FROM (${arms.map((arm) => `SELECT * FROM (${arm.sql})`).join(' UNION ALL ')}) a LEFT JOIN search_channels c ON c.id = a.owner AND c.visible = 1`,
    params: arms.flatMap((arm) => arm.params),
  };
}

/** Whether a channel has any credit on each of its tabs: three seeks, whatever the number of credits. */
export function creditTabsQuery(channelId: string): ListPart {
  const any = (kind: CollaborationItemKind, short: number) => `EXISTS (SELECT 1 FROM ${COLLABORATIONS_TABLE} WHERE channel_id = ?1 AND item_kind = '${kind}' AND item_short = ${short} AND ${LISTED})`;
  return { sql: `SELECT ${any('video', 0)} AS videos, ${any('video', 1)} AS shorts, ${any('stream', 0)} AS live`, params: [channelId] };
}

/** The recordings a channel is credited on, the latest end first. */
export function creditedStreamsQuery(channelId: string, limit: number, after?: { value: number; id: string } | null): ListPart {
  const base = `SELECT item_at AS k0, item_id AS k1, owner_channel_id AS owner FROM ${COLLABORATIONS_TABLE} WHERE channel_id = ? AND item_kind = 'stream' AND item_short = 0 AND ${LISTED}`;
  if (!after) return { sql: `${base} ORDER BY item_at DESC, item_id LIMIT ?`, params: [channelId, limit] };
  return {
    sql: `SELECT * FROM (${base} AND item_at = ? AND item_id > ? ORDER BY item_id LIMIT ?) UNION ALL SELECT * FROM (${base} AND item_at < ? ORDER BY item_at DESC, item_id LIMIT ?)`,
    params: [channelId, after.value, after.id, limit, channelId, after.value, limit],
  };
}

/** Where a feed goes on: the date and id of the last video looked at. Newest first; videos of one moment by id. */
export interface FeedPosition {
  at: number;
  id: string;
}

/** Earlier than any video, one dated before 1970 as well. */
export const BEFORE_EVERY_DATE = -9e15;

/**
 * The credited videos of a subscription feed's page: the newest `limit` after `after`. `floor` is the date of
 * the page's last own video (BEFORE_EVERY_DATE when the own videos end before the page does): older credits are not read.
 * Videos of a followed channel are the own part's, and a video credited to several followed channels comes
 * once. Only channels people can see count, on both sides.
 */
export function creditedFeedQuery(channelIds: string[], floor: number, limit: number, after: FeedPosition | null = null): ListPart {
  const past = after ? ' AND item_at <= ?4 AND (item_at < ?4 OR item_id > ?5)' : '';
  const arm = (short: number) => `SELECT * FROM (SELECT rowid FROM ${COLLABORATIONS_TABLE} WHERE channel_id = f.value AND item_kind = 'video' AND item_short = ${short} AND ${LISTED} AND item_at >= ?2${past}
      AND NOT EXISTS (SELECT 1 FROM search_channels o WHERE o.id = owner_channel_id AND o.visible = 0) ORDER BY item_at DESC, item_id LIMIT ?3)`;
  return {
    sql: `SELECT k.item_id AS id, MAX(k.item_at) AS created_at FROM json_each(?1) f
      CROSS JOIN ${COLLABORATIONS_TABLE} k ON k.rowid IN (${arm(0)} UNION ALL ${arm(1)}) AND k.owner_channel_id NOT IN (SELECT value FROM json_each(?1))
      CROSS JOIN search_channels c ON c.id = f.value AND c.visible = 1
      GROUP BY k.item_id ORDER BY created_at DESC, id LIMIT ?3`,
    params: [JSON.stringify(channelIds), floor, limit, ...(after ? [after.at, after.id] : [])],
  };
}

/** Newest credits newestCreditSql looks at to find one the viewer may see. */
const NEWEST_CREDITS = 5;

/**
 * The date of the newest video a followed channel is credited on that is new to its subscribers: accepted
 * before it was published, of a channel people can see and this viewer has not blocked, among the newest
 * few. An SQL expression; `channel` and `viewer` are expressions of the query it goes in. The index is
 * named: the planner prefers one that covers more and then reads every credit of the channel.
 */
export function newestCreditSql(channel: string, viewer: string): string {
  return `(SELECT n.item_at FROM (SELECT item_at, owner_channel_id AS owner FROM ${COLLABORATIONS_TABLE} INDEXED BY idx_collaborations_news
      WHERE channel_id = ${channel} AND item_kind = 'video' AND ${LISTED} AND answered_at <= item_at ORDER BY item_at DESC LIMIT ${NEWEST_CREDITS}) n
    WHERE EXISTS (SELECT 1 FROM search_channels o WHERE o.id = n.owner AND o.visible = 1)
      AND NOT EXISTS (SELECT 1 FROM viewer_blocks b WHERE b.user_id = ${viewer} AND b.kind = 'channel' AND b.target_id = n.owner)
    ORDER BY n.item_at DESC LIMIT 1)`;
}

/** Whether the video is credited to the channel, or to one of several (`IN (…)`), for a query that already has its items: one seek per item. */
export function creditedToSql(item: string, channel: string): string {
  return `EXISTS (SELECT 1 FROM ${COLLABORATIONS_TABLE} WHERE item_kind = 'video' AND item_id = ${item} AND state = 'accepted' AND channel_id ${channel.startsWith('IN ') ? channel : `= ${channel}`})`;
}

/** The credited channels of up to a page of items, in the owner's order, with their public row. One seek per item. */
export function collaboratorsOfQuery(kind: CollaborationItemKind, itemIds: string[]): ListPart {
  return {
    sql: `SELECT k.item_id, k.channel_id, c.payload FROM json_each(?1) j
      CROSS JOIN ${COLLABORATIONS_TABLE} k ON k.item_kind = '${kind}' AND k.item_id = j.value AND k.state = 'accepted'
      CROSS JOIN search_channels c ON c.id = k.channel_id AND c.visible = 1
      ORDER BY j.key, k.position, k.channel_id`,
    params: [JSON.stringify(itemIds)],
  };
}

/** Only the ids of the channels credited on these videos, in no order, for a ranking. Same rule as collaboratorsOfQuery, without the rows it shows. */
export function creditedChannelIdsQuery(videoIds: string[]): ListPart {
  return {
    sql: `SELECT k.item_id, k.channel_id FROM json_each(?1) j
      CROSS JOIN ${COLLABORATIONS_TABLE} k ON k.item_kind = 'video' AND k.item_id = j.value AND k.state = 'accepted'
      WHERE EXISTS (SELECT 1 FROM search_channels c WHERE c.id = k.channel_id AND c.visible = 1)`,
    params: [JSON.stringify(videoIds)],
  };
}

/**
 * The channels a video named when it came out (`at`), in the owner's order, with their public row, for its
 * new-video notices: one that accepted later announces nothing (R15).
 */
export function creditedWhenPublishedQuery(videoId: string, at: number): ListPart {
  return {
    sql: `SELECT k.channel_id, c.payload FROM ${COLLABORATIONS_TABLE} k CROSS JOIN search_channels c ON c.id = k.channel_id AND c.visible = 1
      WHERE k.item_kind = 'video' AND k.item_id = ?1 AND k.state = 'accepted' AND k.answered_at <= ?2 ORDER BY k.position, k.channel_id`,
    params: [videoId, at],
  };
}

/** Who of the people with an id after `after`, up to `last`, blocked one of these channels: one seek per channel. */
export function blockersOfQuery(channelIds: string[], after: string, last: string): ListPart {
  return {
    sql: `SELECT DISTINCT b.user_id FROM json_each(?1) j CROSS JOIN viewer_blocks b INDEXED BY idx_viewer_blocks_target
      ON b.kind = 'channel' AND b.target_id = j.value AND b.user_id > ?2 AND b.user_id <= ?3`,
    params: [JSON.stringify(channelIds), after, last],
  };
}

/** Rows on one page of the videos admin's lists. */
export const ADMIN_COLLABORATIONS_PAGE = 20;
/** Open rows of one item an admin sees at most: the highest limit, and as many that ran out unwritten. */
const ADMIN_OPEN_ROWS = 40;

/** What is open on an item, credits first, in the owner's order. */
export function openCollaborationsQuery(kind: CollaborationItemKind, itemId: string): ListPart {
  return { sql: `SELECT * FROM ${COLLABORATIONS_TABLE} INDEXED BY idx_collaborations_item WHERE item_kind = '${kind}' AND item_id = ? AND state IN ('accepted', 'waiting') ORDER BY state, position, channel_id LIMIT ${ADMIN_OPEN_ROWS}`, params: [itemId] };
}

/** One page and one row more of a list of all states, the newest invitation first, after `(at, id)`. */
const newestInvitations = (index: string, where: string, params: unknown[], [at, id]: [number, string]): ListPart => ({
  sql: `SELECT * FROM ${COLLABORATIONS_TABLE} INDEXED BY ${index} WHERE ${where} AND invited_at <= ? AND (invited_at < ? OR id < ?) ORDER BY invited_at DESC, id DESC LIMIT ${ADMIN_COLLABORATIONS_PAGE + 1}`,
  params: [...params, at, at, id],
});
/** What ended on an item. It passes over the item's open rows. */
export const closedCollaborationsQuery = (kind: CollaborationItemKind, itemId: string, after: [number, string]): ListPart =>
  newestInvitations('idx_collaborations_item_at', `item_kind = '${kind}' AND item_id = ? AND state NOT IN ('accepted', 'waiting')`, [itemId], after);
/** A channel's collaborations in every state: where it was invited, and where it invited. The page is the newest of both. */
export const channelCollaborationQueries = (channelId: string, after: [number, string]): ListPart[] => [
  newestInvitations('idx_collaborations_channel_at_all', 'channel_id = ?', [channelId], after),
  newestInvitations('idx_collaborations_owner', 'owner_channel_id = ?', [channelId], after),
];

// ---------------------------------------------------------------------------
// Repair
// ---------------------------------------------------------------------------

/** Rows one repair page checks. */
export const COLLABORATION_REPAIR_PAGE = 500;

/**
 * One page of the repair: brings the copies of `after`'s next rows back in line with the index they come
 * from, writing only what differs. The triggers keep them in step; this covers an index that was restored
 * or rewritten without them. Returns the last id checked, null when there are no more.
 */
export async function repairCollaborationsPage(db: SearchDb, after: string, limit = COLLABORATION_REPAIR_PAGE): Promise<{ last: string | null; repaired: number }> {
  const { results } = await db.prepare(`SELECT id FROM ${COLLABORATIONS_TABLE} WHERE id > ? ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string }>();
  const last = results?.[results.length - 1]?.id ?? null;
  if (!last) return { last: null, repaired: 0 };
  const differs = `(${COLLABORATIONS_TABLE}.item_at IS NOT n.at OR ${COLLABORATIONS_TABLE}.item_views IS NOT n.views OR ${COLLABORATIONS_TABLE}.item_short IS NOT n.short OR ${COLLABORATIONS_TABLE}.item_listed IS NOT n.listed OR ${COLLABORATIONS_TABLE}.owner_channel_id IS NOT n.owner)`;
  const set = 'item_at = n.at, item_views = n.views, item_short = n.short, item_listed = n.listed, owner_channel_id = n.owner';
  const video = `SELECT k.id, COALESCE(o.created_at, k.item_at, 0) AS at, COALESCE(o.views, k.item_views) AS views, COALESCE(o.is_short, k.item_short) AS short, COALESCE(o.channel_id, k.owner_channel_id) AS owner,
      COALESCE(o.is_public = 1 AND o.is_hidden = 0 AND o.is_deleted = 0 AND (o.upload_status IS NULL OR o.upload_status = 'ready') AND (o.schedule_status IS NULL OR o.schedule_status NOT IN ('scheduled', 'publishing')), 0) AS listed
    FROM ${COLLABORATIONS_TABLE} k LEFT JOIN ${OWNERSHIP_TABLE} o ON o.kind = 'video' AND o.id = k.item_id WHERE k.id > ?1 AND k.id <= ?2 AND k.item_kind = 'video'`;
  const stream = `SELECT k.id, COALESCE(s.ended_at, s.started_at, s.created_at, k.item_at, 0) AS at, k.item_views AS views, 0 AS short, COALESCE(s.channel_id, k.owner_channel_id) AS owner,
      COALESCE(s.status = 'ended' AND s.has_recording = 1 AND s.visibility = 'public' AND s.recording_withheld = 0 AND s.purge_pending = 0, 0) AS listed
    FROM ${COLLABORATIONS_TABLE} k LEFT JOIN ${LIVE_METADATA_TABLE} s ON s.stream_id = k.item_id WHERE k.id > ?1 AND k.id <= ?2 AND k.item_kind = 'stream'`;
  const done = (await db.batch([
    ...[video, stream].map((source) => db.prepare(`UPDATE ${COLLABORATIONS_TABLE} SET ${set} FROM (${source}) n WHERE ${COLLABORATIONS_TABLE}.id = n.id AND ${differs} RETURNING ${COLLABORATIONS_TABLE}.id`).bind(after, last)),
    // The channel the item moved to while the triggers were not there to end its credit
    db
      .prepare(`UPDATE ${COLLABORATIONS_TABLE} SET state = 'removed', ended_at = ?3, end_reason = 'video_moved' WHERE id > ?1 AND id <= ?2 AND state IN ('waiting', 'accepted') AND channel_id = owner_channel_id RETURNING id`)
      .bind(after, last, Date.now()),
  ])) as Array<{ results?: unknown[] }>;
  return { last, repaired: done.reduce((sum, r) => sum + (r.results?.length ?? 0), 0) };
}
