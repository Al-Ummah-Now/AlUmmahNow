/**
 * The admin queues' shared contract (docs/admin/QUEUES.md): every queue the
 * videos admin works through (AI moderation flags, contact messages, errors;
 * reports follow the same shape) has an "Action needed" tab, the items that
 * still need a decision, oldest first, and a "History" tab, the handled items
 * with who did what and when. Both tabs take the same query parameters and
 * answer the same page shape, with the count of each tab for its badge.
 */
import type { AdminSuggestKind } from './admin-content';
import type { ModerationCategory, ModerationDecision, ModerationReviewStatus, ModerationSkipReason, ModerationSubjectType, ModerationSurface, WrittenField } from './ai-moderation';

export const ADMIN_QUEUE_TABS = ['action', 'history'] as const;
export type AdminQueueTab = (typeof ADMIN_QUEUE_TABS)[number];

/**
 * Sorts every queue offers. `oldest` / `newest` order by the tab's date: when
 * the item came in on "Action needed" (default `oldest`), when it was handled
 * on "History" (default `newest`). Queues add their own (AI: `priority`;
 * errors: `count`, `users`).
 */
export const ADMIN_QUEUE_BASE_SORTS = ['oldest', 'newest'] as const;
export type AdminQueueBaseSort = (typeof ADMIN_QUEUE_BASE_SORTS)[number];

export const ADMIN_QUEUE_DEFAULT_LIMIT = 25;
export const ADMIN_QUEUE_MAX_LIMIT = 100;
/** Longest `q` a queue accepts. */
export const ADMIN_QUEUE_MAX_QUERY = 200;

/**
 * Query parameters every queue reads (GET …/queue). Each is optional; the
 * names mean the same thing on every queue:
 * - `q`: search (live autocomplete and the list use the same parameter)
 * - `tab`: `action` (default) or `history`
 * - `from` / `to`: UTC days (YYYY-MM-DD, inclusive) on the tab's date
 * - `actor`: who handled it (a user id, or `me`); History only
 * - `outcome`: what was done (the queue's outcomes); History only
 * - `type`: the kind of item (AI: surface; errors: error kind)
 * - `category`: the reason (AI: signal category; contact: topic)
 * - `assignee`: `me`, `unassigned` or a user id (contact, errors)
 * - `sort`, `limit`, `offset`: order and page (offset pagination)
 */
export interface AdminQueueQuery {
  q?: string;
  tab?: AdminQueueTab;
  from?: string;
  to?: string;
  actor?: string;
  outcome?: string;
  type?: string;
  category?: string;
  assignee?: string;
  sort?: string;
  limit?: number;
  offset?: number;
}

/** Items in each tab under the same filters (tab badges). */
export interface AdminQueueCounts {
  action: number;
  history: number;
}

/**
 * A person shown on a row (author, assignee, who acted). `name` is the display
 * name, else the handle or email; null only when nothing but the id is known
 * (the UI then says "Unknown"). `id` is for links and the actor filter.
 */
export interface AdminQueuePerson {
  id: string | null;
  name: string | null;
}

/** Where a row leads: the UI turns kind + id (+ parentId) into a page link. */
export interface AdminQueueLink {
  kind: AdminSuggestKind;
  id: string;
  /** The video of a comment, the channel of a post */
  parentId?: string | null;
}

/** Who did what and when (History rows; null on "Action needed"). */
export interface AdminQueueHandled<Outcome extends string = string> {
  outcome: Outcome;
  by: AdminQueuePerson | null;
  at: string;
}

/** One page of a queue tab. */
export interface AdminQueuePage<Item> {
  tab: AdminQueueTab;
  items: Item[];
  /** Items in this tab under the filters (= counts[tab]) */
  total: number;
  counts: AdminQueueCounts;
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------------------
// AI moderation flags (GET /api/moderation/ai/queue)
// ---------------------------------------------------------------------------

/**
 * The AI queue has a third tab, `all`: every check that was stored, also the ones that found nothing and
 * the ones that did not run (dated by the check). Live chat messages that passed are not stored at all.
 */
export const AI_QUEUE_TABS = [...ADMIN_QUEUE_TABS, 'all'] as const;
export type AiQueueTab = (typeof AI_QUEUE_TABS)[number];
export type AiQueueCounts = Record<AiQueueTab, number>;

export const AI_QUEUE_OUTCOMES = ['agree', 'disagree', 'hide', 'restore', 'missed'] as const;
export type AiQueueOutcome = (typeof AI_QUEUE_OUTCOMES)[number];
/**
 * `priority`: the most urgent first, then the oldest. The column sorts name the column and the direction:
 * confidence by the score, reason by AI_REASON_ORDER, where by AI_WHERE_ORDER, state by AI_ITEM_STATES
 * (`_asc` is the order of the list). Equal rows are newest first, then by id. Rows without a score or a
 * reason come last in both directions.
 */
export const AI_QUEUE_SORTS = [
  ...ADMIN_QUEUE_BASE_SORTS, 'priority', 'confidence_desc', 'confidence_asc', 'reason_asc', 'reason_desc', 'where_asc', 'where_desc', 'state_asc', 'state_desc',
] as const;
export type AiQueueSort = (typeof AI_QUEUE_SORTS)[number];

/** What the check itself said, as a filter: nothing wrong, for a person, hidden, only recorded, or it did not run. */
export const AI_CHECK_RESULTS = ['passed', 'flagged', 'hidden', 'recorded', 'not_checked'] as const;
export type AiCheckResult = (typeof AI_CHECK_RESULTS)[number];

/**
 * How an item stands now, the ones that need the most attention first: left up and waiting for a person,
 * not checked, left up because the checks only record, left up after a person looked, hidden (by the AI or
 * a person), shown again, or nothing wrong found.
 */
export const AI_ITEM_STATES = ['waiting', 'not_checked', 'recorded', 'left_up', 'hidden', 'restored', 'passed'] as const;
export type AiItemState = (typeof AI_ITEM_STATES)[number];

/** Reasons from the most serious down: the order of the reason sort. */
export const AI_REASON_ORDER: readonly ModerationCategory[] = [
  'S4', 'S3', 'violent_extremism', 'S1', 'S9', 'S11', 'S10', 'sectarian_hate', 'harassment', 'S12', 'sexual', 'S2', 'charity_scam',
  'impersonation', 'S7', 'S5', 'misinfo_health', 'religious_authenticity', 'S6', 'spam', 'S8', 'S13', 'S14',
];

/** Places, the order of the where sort. */
export const AI_WHERE_ORDER: readonly ModerationSurface[] = ['video_comment', 'live_chat', 'community_post', 'post_comment', 'video_metadata'];

/** What an item is on: the video of a comment, the post of a post comment, the channel of a post or a chat message. */
export interface AiQueuePlace {
  kind: 'video' | 'post' | 'channel';
  id: string;
  /** The title, the start of the post or the channel's name; null when it is gone or not indexed */
  name: string | null;
  link: AdminQueueLink;
}

export interface AiQueueItem {
  /** Signal id (GET /api/moderation/ai/signals/:id has the detail) */
  id: string;
  surface: ModerationSurface;
  subjectType: ModerationSubjectType;
  subjectId: string;
  /** The checked item's title or text (clipped); null when it is gone or not indexed */
  subjectLabel: string | null;
  /** `subjectLabel` is only the beginning of it */
  subjectLabelClipped?: boolean;
  /** The words the flag is about, which part of a video's text they are in, and why; null on older checks */
  quote?: string | null;
  field?: WrittenField | null;
  rationale?: string | null;
  /** The text the flag was made on; null once deleted, and on older checks */
  checkedText?: string | null;
  link: AdminQueueLink | null;
  /** Where it was written; for a video's title and description, the video itself */
  place: AiQueuePlace | null;
  author: AdminQueuePerson | null;
  channel: { id: string; name: string | null } | null;
  /** Top category (S1–S14 or an extension category) and its score */
  category: string | null;
  score: number | null;
  decision: ModerationDecision;
  /** Why the check did not run (decision `skipped`) */
  skipReason: ModerationSkipReason | null;
  /** It passed because a person already called the same text fine */
  answeredBefore: boolean;
  /** What a person says the AI missed (decision `none`) */
  missedCategory: string | null;
  reviewStatus: ModerationReviewStatus;
  state: AiItemState;
  /** Who hid it (state `hidden`) */
  hiddenBy: 'ai' | 'person' | null;
  /** Hide and restore work on it (video comments and live chat messages) */
  canHide: boolean;
  priority: number;
  language: string | null;
  createdAt: string;
  handled: AdminQueueHandled<AiQueueOutcome> | null;
}

// ---------------------------------------------------------------------------
// Appeals against a text decision (GET /api/moderation/appeals)
// ---------------------------------------------------------------------------

/** `upheld`: it stays hidden. `overturned`: it is shown again. */
export const APPEAL_OUTCOMES = ['upheld', 'overturned'] as const;
export type AppealOutcome = (typeof APPEAL_OUTCOMES)[number];

export interface AppealQueueItem {
  id: string;
  /** What the author wrote; null when nothing, or after their account was deleted */
  message: string | null;
  author: AdminQueuePerson | null;
  createdAt: string;
  /** The hidden item with its check; null once the check is gone (kept for a year) */
  item: AiQueueItem | null;
  handled: AdminQueueHandled<AppealOutcome> | null;
}

/** A tab is counted up to this many checks: every check is kept for a year, and counting them all would slow each page. */
export const AI_QUEUE_COUNT_LIMIT = 10_000;

export interface AiQueuePage extends Omit<AdminQueuePage<AiQueueItem>, 'tab' | 'counts' | 'total'> {
  tab: AiQueueTab;
  /** Never above AI_QUEUE_COUNT_LIMIT; a tab in `more` has more than its number says */
  counts: AiQueueCounts;
  more: AiQueueTab[];
  /** Null when the open tab has more than is counted */
  total: number | null;
}

/** Days the summary of the checks looks back. */
export const AI_SUMMARY_DAYS = 7;

/** GET /api/moderation/ai/summary: how much was checked lately, for the page's state line and its empty states. */
export interface AiQueueSummary {
  days: number;
  /** Checks that ran, and how many of them found nothing or something */
  checked: number;
  passed: number;
  found: number;
  /** Checks that could not run */
  notChecked: number;
  /** When a check last ran, ever */
  lastCheckedAt: string | null;
}

// ---------------------------------------------------------------------------
// Contact messages (GET /api/contact/queue)
// ---------------------------------------------------------------------------

export const CONTACT_QUEUE_OUTCOMES = ['replied', 'closed', 'spam'] as const;
export type ContactQueueOutcome = (typeof CONTACT_QUEUE_OUTCOMES)[number];
export const CONTACT_QUEUE_SORTS = ADMIN_QUEUE_BASE_SORTS;
export type ContactQueueSort = AdminQueueBaseSort;

export interface ContactQueueItem {
  id: string;
  status: 'open' | 'in_progress' | 'replied' | 'closed' | 'spam';
  topic: string;
  name: string;
  email: string;
  /** The start of the message, one line */
  excerpt: string;
  locale: 'en' | 'ar';
  /** A delivery (notification, acknowledgement or reply) finally failed */
  sendFailed: boolean;
  assignee: AdminQueuePerson | null;
  link: AdminQueueLink;
  createdAt: string;
  updatedAt: string;
  handled: AdminQueueHandled<ContactQueueOutcome> | null;
}

// ---------------------------------------------------------------------------
// Errors (GET /api/errors/queue)
// ---------------------------------------------------------------------------

export const ERROR_QUEUE_OUTCOMES = ['resolved', 'ignored'] as const;
export type ErrorQueueOutcome = (typeof ERROR_QUEUE_OUTCOMES)[number];
export const ERROR_QUEUE_SORTS = [...ADMIN_QUEUE_BASE_SORTS, 'count', 'users'] as const;
export type ErrorQueueSort = (typeof ERROR_QUEUE_SORTS)[number];

export interface ErrorQueueItem {
  id: string;
  app: string;
  environment: string;
  kind: string;
  name: string | null;
  message: string;
  route: string | null;
  status: 'new' | 'acknowledged' | 'resolved' | 'ignored';
  occurrences: number;
  users: number;
  /** Open needs-action items in the group */
  openActions: number;
  firstSeen: string;
  lastSeen: string;
  assignee: AdminQueuePerson | null;
  link: AdminQueueLink;
  handled: AdminQueueHandled<ErrorQueueOutcome> | null;
}

// ---------------------------------------------------------------------------
// Labels (en + ar) for the tabs and outcomes
// ---------------------------------------------------------------------------

export const ADMIN_QUEUE_LABELS: Record<'en' | 'ar', Record<AiQueueTab | AiQueueOutcome | ContactQueueOutcome | ErrorQueueOutcome | 'unknownPerson', string>> = {
  en: {
    action: 'Action needed',
    history: 'History',
    all: 'Everything checked',
    agree: 'The AI is right',
    disagree: 'The AI is wrong',
    hide: 'Hidden',
    restore: 'Restored',
    missed: 'The AI missed it',
    replied: 'Replied',
    closed: 'Closed',
    spam: 'Spam',
    resolved: 'Resolved',
    ignored: 'Ignored',
    unknownPerson: 'Unknown',
  },
  ar: {
    action: 'بحاجة إلى إجراء',
    history: 'السجل',
    all: 'كل ما فُحص',
    agree: 'الذكاء الاصطناعي على صواب',
    disagree: 'الذكاء الاصطناعي على خطأ',
    hide: 'مخفي',
    restore: 'مُستعاد',
    missed: 'فات الذكاء الاصطناعي',
    replied: 'تم الرد',
    closed: 'مغلق',
    spam: 'رسالة مزعجة',
    resolved: 'تم الحل',
    ignored: 'متجاهَل',
    unknownPerson: 'غير معروف',
  },
};
