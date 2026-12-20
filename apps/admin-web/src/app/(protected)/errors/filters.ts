import { DEFAULT_PAGE_SIZE } from '@/lib/list/page-size';
import { CLIENT_SURFACES, ERROR_APPS, ERROR_STATUSES, parseErrorRef, type ClientSurface, type ErrorApp, type ErrorStatus } from '@al-ummah/shared-types';
import type { ErrorSort } from '@/lib/api/error-groups-types';

export const ERROR_SORTS: ErrorSort[] = ['last_seen', 'count', 'users'];
export const ERRORS_PAGE_SIZE = DEFAULT_PAGE_SIZE;
export const DEAD_LETTERS_PAGE_SIZE = DEFAULT_PAGE_SIZE;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ENVIRONMENT = /^[a-z0-9-]{1,30}$/;
const RELEASE = /^[A-Za-z0-9._-]{1,80}$/;

export interface ErrorListFilters {
  app?: ErrorApp;
  environment?: string;
  release?: string;
  status?: ErrorStatus;
  /** Where the failing requests came from (request-origin surface) */
  origin?: ClientSurface;
  from?: string;
  to?: string;
  q?: string;
  sort: ErrorSort;
  /** The "Needs action" tab: groups with open needs-action items */
  needsAction: boolean;
  page: number;
  deadLetterPage: number;
  /** Rows per page of the list on screen and of the dead letters (resolved by the page: URL, remembered, 10). */
  pageSize?: number;
  deadLetterPageSize?: number;
}

/** Untrusted query string → filters admin-api accepts (unknown values are dropped). */
export function parseErrorFilters(params: Record<string, string | string[] | undefined>): ErrorListFilters {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const app = first(params.app);
  const environment = first(params.environment);
  const release = first(params.release);
  const status = first(params.status);
  const origin = first(params.origin);
  const from = first(params.from);
  const to = first(params.to);
  const q = first(params.q)?.trim().slice(0, 200);
  const sort = first(params.sort);
  const page = Number.parseInt(first(params.page) ?? '1', 10);
  const deadLetterPage = Number(first(params.deadLetterPage) ?? '1');
  return {
    app: (ERROR_APPS as readonly string[]).includes(app ?? '') ? (app as ErrorApp) : undefined,
    environment: environment && ENVIRONMENT.test(environment) ? environment : undefined,
    release: release && RELEASE.test(release) ? release : undefined,
    status: (ERROR_STATUSES as readonly string[]).includes(status ?? '') ? (status as ErrorStatus) : undefined,
    origin: (CLIENT_SURFACES as readonly string[]).includes(origin ?? '') ? (origin as ClientSurface) : undefined,
    from: from && DAY.test(from) ? from : undefined,
    to: to && DAY.test(to) ? to : undefined,
    q: q || undefined,
    sort: ERROR_SORTS.includes(sort as ErrorSort) ? (sort as ErrorSort) : 'last_seen',
    needsAction: first(params.tab) === 'needs-action',
    page: Number.isFinite(page) && page >= 1 ? page : 1,
    deadLetterPage: Number.isSafeInteger(deadLetterPage) && deadLetterPage >= 1 && deadLetterPage <= 4001 ? deadLetterPage : 1,
  };
}

/** The admin-api GET /api/errors/groups query string for these filters. */
export function errorGroupsQuery(f: ErrorListFilters, pageSize = f.pageSize ?? ERRORS_PAGE_SIZE): string {
  const search = new URLSearchParams();
  for (const key of ['app', 'environment', 'release', 'status', 'origin', 'from', 'to', 'q'] as const) {
    const value = f[key];
    if (value) search.set(key, value);
  }
  if (f.needsAction) search.set('needsAction', '1');
  search.set('sort', f.sort);
  search.set('limit', String(pageSize));
  search.set('offset', String((f.page - 1) * pageSize));
  return search.toString();
}

/** A shareable /errors URL (the page's own query string). */
export function errorsHref(f: Partial<ErrorListFilters>): string {
  const search = new URLSearchParams();
  if (f.needsAction) search.set('tab', 'needs-action');
  for (const key of ['app', 'environment', 'release', 'status', 'origin', 'from', 'to', 'q'] as const) {
    const value = f[key];
    if (value) search.set(key, value);
  }
  if (f.sort && f.sort !== 'last_seen') search.set('sort', f.sort);
  if (f.page && f.page > 1) search.set('page', String(f.page));
  if (f.deadLetterPage && f.deadLetterPage > 1) search.set('deadLetterPage', String(f.deadLetterPage));
  const query = search.toString();
  return query ? `/errors?${query}` : '/errors';
}

export const hasErrorFilters = (f: ErrorListFilters) =>
  !!(f.app || f.environment || f.from || f.to || f.q || (!f.needsAction && (f.release || f.status || f.origin)));

/** A search that is a reference (also typed loosely: "err 3k9f 2b7q") jumps to its group. */
export function searchedRef(f: ErrorListFilters): string | null {
  return f.q ? parseErrorRef(f.q) : null;
}

type BadgeCounts = { new?: number; openActions?: number; openCauses?: number; newRecent?: number; newRecentWithoutItems?: number };

/**
 * Nav badge (#2198): causes that need an admin plus new errors with events this week that have no
 * needs-action item (those are counted as their causes). One cause with 170 items counts once.
 * An older admin-api without cause counts: new groups plus open items, as before.
 */
export function errorsBadgeCount(counts: BadgeCounts | null | undefined): number {
  if (!counts) return 0;
  if (counts.openCauses !== undefined && counts.newRecentWithoutItems !== undefined) return Math.max(0, counts.openCauses + counts.newRecentWithoutItems);
  return Math.max(0, (counts.new ?? 0) + (counts.openActions ?? 0));
}

/** The All errors tab badge: new groups with events in the last week (quiet ones are listed, not counted). */
export const allErrorsBadgeCount = (counts: BadgeCounts | null | undefined): number => counts?.newRecent ?? counts?.new ?? 0;

/** The Needs action tab badge: causes, not items. */
export const needsActionBadgeCount = (counts: BadgeCounts | null | undefined): number => counts?.openCauses ?? counts?.openActions ?? 0;

/** Causes per page on the Needs action tab. */
export const CAUSES_PAGE_SIZE = DEFAULT_PAGE_SIZE;

/** The admin-api GET /api/errors/causes query string for these filters. */
export function errorCausesQuery(f: ErrorListFilters, pageSize = f.pageSize ?? CAUSES_PAGE_SIZE): string {
  const search = new URLSearchParams();
  for (const key of ['app', 'environment', 'from', 'to', 'q'] as const) {
    const value = f[key];
    if (value) search.set(key, value);
  }
  search.set('limit', String(pageSize));
  search.set('offset', String((f.page - 1) * pageSize));
  return search.toString();
}

/** Items per page on a group page. */
export const GROUP_ITEMS_PAGE_SIZE = DEFAULT_PAGE_SIZE;
const CAUSE = /^ec_[0-9a-f]{16}$/;

/** A group page's item view: one cause (or "none": items without a cause yet) and the page. */
export function parseGroupItemsView(params: Record<string, string | string[] | undefined>): { cause: string | null; itemsPage: number } {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const cause = first(params.cause);
  const page = Number.parseInt(first(params.itemsPage) ?? '1', 10);
  return { cause: cause && (CAUSE.test(cause) || cause === 'none') ? cause : null, itemsPage: Number.isFinite(page) && page >= 1 && page <= 4000 ? page : 1 };
}

/** The admin-api query of a group page's items. */
export function groupItemsQuery(view: { cause: string | null; itemsPage: number }, pageSize = GROUP_ITEMS_PAGE_SIZE): string {
  const search = new URLSearchParams();
  if (view.cause) search.set('cause', view.cause);
  search.set('itemsOffset', String((view.itemsPage - 1) * pageSize));
  search.set('itemsLimit', String(pageSize));
  return search.toString();
}

/** A group page link showing one cause's items (null: all of the group's), at a page. */
export function groupItemsHref(groupId: string, cause: string | null, itemsPage = 1): string {
  const search = new URLSearchParams();
  if (cause) search.set('cause', cause);
  if (itemsPage > 1) search.set('itemsPage', String(itemsPage));
  const query = search.toString();
  return `/errors/${encodeURIComponent(groupId)}${query ? `?${query}` : ''}#items`;
}

/** Days without events after which a new group is "quiet" (admin-api QUIET_DAYS). */
export const QUIET_DAYS = 7;
export const isQuiet = (g: { status: string; last_seen: string }, now = Date.now()): boolean => g.status === 'new' && now - Date.parse(g.last_seen) >= QUIET_DAYS * 86400_000;

/** Where an admin replaces a flagged thumbnail: the video's page (its Edit card has the thumbnail upload with crop). */
export function thumbnailFixHref(videoId: string): string {
  return `/videos/${encodeURIComponent(videoId)}`;
}

/** Admin page of an item an index pass skipped (Errors page, "Index out of sync"). */
export function indexItemHref(kind: 'video' | 'channel' | 'profile', id: string): string {
  const base = kind === 'video' ? '/videos' : kind === 'channel' ? '/channels' : '/users';
  return `${base}/${encodeURIComponent(id)}`;
}

/** Link to the admin page of an object in an index repair or search drift row (playlists and posts have none). */
export function repairHref(entity: string, id: string): string | null {
  if (entity === 'video' || entity === 'channel' || entity === 'profile') return indexItemHref(entity, id);
  return null;
}

/** Objects and pages walked so far by an index rebuild/reconcile job (its latest result, else its step params). */
export function jobProgress(job: { result: Record<string, unknown> | null; params: Record<string, unknown> }): { pages: number; scanned: number } {
  const source = job.result ?? job.params ?? {};
  return { pages: Number(source.pages) || 0, scanned: Number(source.scanned) || 0 };
}

/** A reporter's own Retry label is English only: other languages get the translated generic Retry (null). */
export function reporterLabel(label: string | null, locale: string): string | null {
  return locale === 'en' ? label : null;
}
