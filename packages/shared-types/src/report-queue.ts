/**
 * Reports queue for the videos admin (admin-api /api/moderation/queue/*).
 *
 * Owner decision (2026-11-11): "it should be action needed, history should be
 * a tab away, with good search on both".
 *
 *   GET  /api/moderation/queue                                     Action needed: open reports grouped per reported item
 *   GET  /api/moderation/queue/history                             History: closed reports, one row per report
 *   GET  /api/moderation/queue/items/:entityType/:entityId         One item: its group, open reports and history
 *   POST /api/moderation/queue/items/:entityType/:entityId/action  One decision for every open report of the item
 *   GET  /api/suggest/report?q=…                                   Live autocomplete; each suggestion is an item group
 *
 * Every response is `{ success: true, result: … }`, like the other admin lists.
 * Pages are 1-based `page` + `pageSize` (max 100), with `total`, like the
 * content lists (AdminPage). Both list responses carry `counts` for the tab
 * badges, computed with the shared filters (q, entityType, reason, from, to).
 *
 * Search (`q`) matches, case-insensitively, the item title or text excerpt,
 * channel name, uploader (owner) name, reporter name, reason and report text;
 * an exact item, channel, owner or reporter id matches too. History also
 * matches the moderator's name and notes. Names and titles are copies kept on
 * each report row (captured after the report is filed and refreshed while it
 * is open), so the search runs in D1 and a removed item keeps its title.
 */
import type { ModerationAction, ReportableEntityType, ReportReason, ReportStatus } from './moderation';
import type { ReportedAdView } from './ads-admin';
import type { ModerationDecision, ModerationReviewStatus } from './ai-moderation';

export const REPORT_ENTITY_TYPES: readonly ReportableEntityType[] = ['video', 'comment', 'channel', 'livestream', 'playlist', 'post', 'live_chat', 'ad'];

/**
 * Report outcomes. The first four are the values the report page has always
 * sent (and its E2E uses):
 *   warning   — flag the content with a warning, keep it visible
 *   removed   — hide the content (restorable)
 *   banned    — ban the content's owner (the same ban as Users → Ban: needs the
 *               users:manage permission, audited) and hide the content
 *   dismissed — no action
 * and `deleted` — remove the content permanently (what `banned` used to do).
 */
export const REPORT_OUTCOMES: readonly ModerationAction[] = ['warning', 'removed', 'banned', 'deleted', 'dismissed'];

/** Outcomes that need a content permission on top of the moderator role (an ad's need `ads:manage`, see reportOutcomeOptions). */
export const REPORT_OUTCOME_PERMISSION: Readonly<Partial<Record<ModerationAction, 'users:manage'>>> = { banned: 'users:manage' };

const ALL_OUTCOMES: readonly ModerationAction[] = ['warning', 'removed', 'banned', 'deleted', 'dismissed'];

/**
 * The outcomes each type of item really has. An outcome that would change nothing is not here, and is
 * refused (a report never closes as acted on when nothing happened):
 *   comment    removed holds it (as AI review's Hide does); deleted is the admin delete (video comments
 *              only, see reportOutcomeOptions). A warning is a notice to the person, sent from their page.
 *   post       deleted is the admin delete, restorable for 30 days; posts have no separate hide.
 *   live_chat  a message can be removed; it cannot carry a warning.
 *   ad         removed stops its campaign; banned refuses its sponsor and stops all the sponsor's campaigns (docs/features/ads.md).
 */
export const REPORT_OUTCOMES_BY_TYPE: Readonly<Record<ReportableEntityType, readonly ModerationAction[]>> = {
  video: ALL_OUTCOMES,
  channel: ALL_OUTCOMES,
  playlist: ALL_OUTCOMES,
  livestream: ALL_OUTCOMES,
  live_chat: ['removed', 'banned', 'deleted', 'dismissed'],
  comment: ['removed', 'banned', 'deleted', 'dismissed'],
  post: ['banned', 'deleted', 'dismissed'],
  ad: ['removed', 'banned', 'dismissed'],
};

/** The outcomes that go through an admin delete of a content list page, and need its permission. */
const DELETES_THROUGH_ADMIN: ReadonlySet<ReportableEntityType> = new Set(['comment', 'post']);

/** The permissions an outcome can need. */
export type ReportOutcomePermission = 'users:manage' | 'content:delete' | 'ads:manage';

/** Why an outcome is not offered: the type has no such action, the item is not there, the admin's role, or the item (or ad) is their own. */
export type ReportOutcomeReason = 'not_for_type' | 'not_for_post_comment' | 'item_gone' | 'permission' | 'taken_down' | 'own_ad' | 'own_item';

export interface ReportOutcomeOption {
  action: ModerationAction;
  available: boolean;
  reason: ReportOutcomeReason | null;
}

/** What one admin may decide about one reported item, and why the rest is not offered. */
export function reportOutcomeOptions(input: {
  type: ReportableEntityType;
  /** The item as api-videos finds it now; null when it could not be read. */
  item: Pick<AdminLookupItem, 'found' | 'parentType'> | null;
  /** Who made it is known, from the item or from the copy on its reports: they can be banned though it is gone. */
  ownerKnown?: boolean;
  /** Under a takedown, and the reader is not a super admin (they can only dismiss the report). */
  takenDown?: boolean;
  /** An ad the reader wrote or approved, and they are not a super admin: someone else dismisses its reports. Stopping it is theirs too. */
  ownAd?: boolean;
  /** The reader owns the item and is not a super admin: someone else decides, whatever the outcome. */
  ownItem?: boolean;
  may: (permission: ReportOutcomePermission) => boolean;
}): ReportOutcomeOption[] {
  const { type, item, may, ownerKnown = false, takenDown = false, ownAd = false, ownItem = false } = input;
  const reasonFor = (action: ModerationAction): ReportOutcomeReason | null => {
    if (ownItem && (REPORT_OUTCOMES_BY_TYPE[type] ?? []).includes(action)) return 'own_item';
    if (action === 'dismissed') return ownAd ? 'own_ad' : null;
    if (takenDown) return 'taken_down';
    if (!(REPORT_OUTCOMES_BY_TYPE[type] ?? []).includes(action)) return 'not_for_type';
    if (type === 'comment' && action === 'deleted' && item?.parentType === 'post') return 'not_for_post_comment';
    if (item?.found === false && !(action === 'banned' && ownerKnown)) return 'item_gone';
    // A sponsor is no account: both outcomes of an ad are the ads page's own
    if (type === 'ad') return may('ads:manage') ? null : 'permission';
    const permissions: ReportOutcomePermission[] = [];
    if (action === 'banned') permissions.push('users:manage');
    // A post is hidden by its admin delete, so banning over one needs that too
    if (DELETES_THROUGH_ADMIN.has(type) && (action === 'deleted' || (action === 'banned' && type === 'post' && item?.found !== false))) permissions.push('content:delete');
    return permissions.every(may) ? null : 'permission';
  };
  return REPORT_OUTCOMES.map((action) => {
    const reason = reasonFor(action);
    return { action, available: reason === null, reason };
  });
}

export const REPORT_QUEUE_SORTS = ['oldest', 'newest', 'most_reports'] as const;
/** oldest: first reported first (default; nothing waits forever); newest: last reported first; most_reports: most open reports first. */
export type ReportQueueSort = (typeof REPORT_QUEUE_SORTS)[number];

export const REPORT_HISTORY_SORTS = ['newest', 'oldest'] as const;
/** By the time the report was closed. Default newest. */
export type ReportHistorySort = (typeof REPORT_HISTORY_SORTS)[number];

export const REPORT_QUEUE_DEFAULT_PAGE_SIZE = 20;
export const REPORT_QUEUE_MAX_PAGE_SIZE = 100;
/** Report texts shown per group (newest first). */
export const REPORT_GROUP_LATEST = 3;

/** Filters both tabs share. Dates are ISO dates or timestamps, compared with the report's created_at. */
export interface ReportQueueFilters {
  q?: string;
  entityType?: ReportableEntityType;
  reason?: ReportReason;
  /** Reported on or after (inclusive). */
  from?: string;
  /** Reported before (exclusive; a bare date means the end of that day). */
  to?: string;
  page?: number;
  pageSize?: number;
}

/** GET /api/moderation/queue */
export interface ReportQueueQuery extends ReportQueueFilters {
  sort?: ReportQueueSort;
}

/** GET /api/moderation/queue/history */
export interface ReportHistoryQuery extends ReportQueueFilters {
  /** The outcome taken. */
  action?: ModerationAction;
  /** The moderator who closed the report (a user id, picked with /api/suggest/user). */
  moderatorId?: string;
  sort?: ReportHistorySort;
}

/** Tab badges: how many rows each tab has under the shared filters. */
export interface ReportQueueCounts {
  /** Reported items with open reports. */
  actionNeeded: number;
  /** Open reports (across those items). */
  openReports: number;
  /** Open child safety reports among them. */
  openChildSafety: number;
  /** Closed reports. */
  history: number;
  /** Each is counted up to 1000; true: there are more than one of them says. */
  capped?: boolean;
}

export interface ReportPerson {
  id: string;
  /** Display name; null when the user could not be found (deleted). */
  name: string | null;
}

/** The reported item as the moderator needs to judge it, without further calls. */
export interface ReportedItemSummary {
  type: ReportableEntityType;
  id: string;
  /** Under a takedown, and the reader is not a super admin: nothing else about it is shown. */
  takenDown?: boolean;
  /** Title, or a text excerpt for comments and posts; an ad's headline and sponsor; null when unknown. */
  title: string | null;
  /** Video (or post) id of a reported comment, stream id of a reported chat message, campaign id of a reported ad (for its link). */
  parentId: string | null;
  /** comment: what `parentId` is; null when it could not be read now. */
  parentType: 'video' | 'post' | null;
  channel: { id: string; name: string | null } | null;
  owner: (ReportPerson & { isBanned: boolean | null }) | null;
  /**
   * True: live data from api-videos. False: api-videos no longer has the item
   * (title etc. are the copies kept on the reports). Null: api-videos could not
   * be reached (copies shown).
   */
  found: boolean | null;
  isHidden: boolean | null;
  /** comment, on the page of one item: moderation hid it, so it can be shown again (POST …/items/comment/:id/restore). */
  hiddenByModeration?: boolean;
  isDeleted: boolean | null;
}

/** The latest AI moderation signal for the item (moderation_signals), if any. */
export interface ReportAiSummary {
  signalId: string;
  decision: ModerationDecision;
  topCategory: string | null;
  topScore: number | null;
  reviewStatus: ModerationReviewStatus;
  createdAt: string;
}

export interface ReportExcerpt {
  reportId: string;
  reason: ReportReason;
  description: string | null;
  reporter: ReportPerson;
  createdAt: string;
}

/** One reported item with its open reports (Action needed row). */
export interface ReportGroup {
  /** `${type}:${id}`: the row key and what a `report` suggestion resolves to. */
  key: string;
  item: ReportedItemSummary;
  reportCount: number;
  /** reason → open reports with that reason. */
  reasons: Partial<Record<ReportReason, number>>;
  firstReportedAt: string;
  lastReportedAt: string;
  /** The newest REPORT_GROUP_LATEST reports. */
  latest: ReportExcerpt[];
  ai: ReportAiSummary | null;
}

/** One closed report (History row). History is per report: each report carries its own decision. */
export interface ReportHistoryRow {
  reportId: string;
  key: string;
  item: ReportedItemSummary;
  reason: ReportReason;
  description: string | null;
  reporter: ReportPerson;
  status: Extract<ReportStatus, 'resolved' | 'dismissed'>;
  action: ModerationAction | null;
  notes: string | null;
  moderator: ReportPerson | null;
  /** The user the `banned` outcome banned (the item's owner at the time). */
  bannedUserId: string | null;
  reportedAt: string;
  closedAt: string | null;
}

export interface ReportQueuePage<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  counts: ReportQueueCounts;
}

/** GET /api/moderation/queue → result */
export type ReportQueueResult = ReportQueuePage<ReportGroup>;
/** GET /api/moderation/queue/history → result */
export type ReportHistoryResult = ReportQueuePage<ReportHistoryRow>;

/** GET /api/moderation/queue/items/:entityType/:entityId → result */
export interface ReportItemResult {
  /** Null when the item has no open reports. */
  group: ReportGroup | null;
  item: ReportedItemSummary;
  /** Every open report (oldest first, up to 200). */
  open: ReportExcerpt[];
  /** Its closed reports, newest first (up to 50). */
  history: ReportHistoryRow[];
  /** What the reader may decide about it. */
  outcomes: ReportOutcomeOption[];
  /** An ad: the version that was reported, as people saw it. Null when it can't be read. */
  ad?: ReportedAdView | null;
}

/** POST /api/moderation/queue/items/:entityType/:entityId/action (and the per-report action) body. */
export interface ReportDecisionInput {
  action: ModerationAction;
  notes?: string;
}

/** What the decision did to the content and its owner. */
export interface ReportDecisionEffect {
  performed: boolean;
  action: ModerationAction;
  notes: string;
  /** `banned`: the owner who was banned (null when the item or its owner was not found). */
  bannedUserId?: string | null;
}

/** POST …/items/comment/:entityId/restore → result: a comment that moderation hid, shown again. */
export interface ReportRestoreResult {
  /** False: moderation was not hiding it. */
  changed: boolean;
  /** It is still not public: its channel has to approve it. */
  waiting: boolean;
}

/** POST …/items/:entityType/:entityId/action → result */
export interface ReportDecisionResult {
  /** The reports this decision closed. */
  closed: string[];
  contentAction: ReportDecisionEffect;
}

// ---------------------------------------------------------------------------
// api-videos batch lookup (POST /internal/admin/lookup), used by admin-api to
// fill the item summaries of a page in one call.
// ---------------------------------------------------------------------------

export const ADMIN_LOOKUP_MAX_ITEMS = 200;
export const ADMIN_LOOKUP_MAX_USERS = 300;

export interface AdminLookupRequest {
  items: { type: ReportableEntityType; id: string }[];
  /** Users to name (reporters, moderators). The owners of found items are added automatically. */
  users: string[];
  /** Also the English and Arabic titles and names where the records hold them (reads the records: for one page of rows). */
  localized?: boolean;
}

/** A name or title per language, only the languages that have one. */
export type AdminLookupText = { en?: string; ar?: string };

export interface AdminLookupItem {
  type: ReportableEntityType;
  id: string;
  found: boolean;
  title: string | null;
  parentId: string | null;
  /** comment: what `parentId` is. Absent for every other type. */
  parentType?: 'video' | 'post';
  /** channel: the channel's id, when it was asked for by its @handle. */
  canonicalId?: string;
  /** live_chat: anyone may read the message now (a guest could have seen it). */
  openToAnyone?: boolean;
  channelId: string | null;
  channelName: string | null;
  ownerId: string | null;
  isHidden: boolean | null;
  isDeleted: boolean | null;
  /** With `localized`: absent when the record holds none. */
  titleLocalized?: AdminLookupText;
  channelNameLocalized?: AdminLookupText;
}

export interface AdminLookupUser {
  id: string;
  found: boolean;
  displayName: string | null;
  userName: string | null;
  /** The profile's email (admin pages show it next to the name). */
  email?: string | null;
  isBanned: boolean;
  /** With `localized`: absent when the profile holds none. */
  displayNameLocalized?: AdminLookupText;
}

export interface AdminLookupResult {
  items: AdminLookupItem[];
  users: AdminLookupUser[];
}

/**
 * What became of a report, as its reporter reads it in their own data export: `kept` is decided and nothing was done
 * to the item. Never who decided it, notes, or anything about the other party.
 */
export type ReportFiledOutcome = 'open' | 'kept' | 'action_taken' | 'dismissed';
