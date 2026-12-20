/**
 * Rows per page for every admin table (owner 2026-12-20: "add page size to tables, default 10,
 * expanding to 100"). One rule for every list, numbered, offset or cursor paged:
 *
 * - The sizes are 10, 25, 50 and 100; a table opens on 10.
 * - The chosen size is in the URL (`?pageSize=`), so a copied link opens the same page, and it is
 *   remembered per table for the signed-in admin on this device (a cookie the server reads, so the
 *   first render already has it: no flash of ten rows, no second request).
 * - Changing the size keeps the first row on screen in view: the new page is the one that holds it.
 *   A cursor list keeps its cursor (it already points at that row).
 *
 * Pure (no React, no Next): the server pages, TablePager, the remember route and the unit tests
 * all use it. admin-api and api-videos refuse a size above MAX_PAGE_SIZE with a 400.
 */

export const PAGE_SIZES = [10, 25, 50, 100] as const;
export type PageSize = (typeof PAGE_SIZES)[number];
/** The sizes as URL values, for a list's URL codec (lib/list/params ListSpec). */
export const PAGE_SIZE_VALUES: readonly string[] = PAGE_SIZES.map(String);
export const DEFAULT_PAGE_SIZE: PageSize = 10;
export const MAX_PAGE_SIZE: PageSize = 100;
/** The URL parameter every admin table reads its size from. */
export const PAGE_SIZE_PARAM = 'pageSize';

/** A table's id for the remembered size: lowercase words, dashes and dots ("users", "errors.items"). */
const TABLE_ID = /^[a-z][a-z0-9.-]{0,39}$/;
export function isTableId(table: string): boolean {
  return TABLE_ID.test(table);
}

/** One of PAGE_SIZES, or undefined for anything else (a missing, odd or out-of-range value). */
export function parsePageSize(raw: string | string[] | number | null | undefined): PageSize | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return (PAGE_SIZES as readonly number[]).includes(n) ? (n as PageSize) : undefined;
}

/** The 1-based page that holds the row that was first on `page` at `from` rows a page, at `to` rows a page. */
export function pageAfterResize(page: number, from: number, to: number): number {
  const firstRow = (Math.max(1, Math.floor(page)) - 1) * Math.max(1, from);
  return Math.floor(firstRow / Math.max(1, to)) + 1;
}

/** An offset list's new offset: the start of the page that holds the row at `offset`. */
export function offsetAfterResize(offset: number, to: number): number {
  const size = Math.max(1, to);
  return Math.floor(Math.max(0, offset) / size) * size;
}

/** The rows on screen, 1-based ("11–20"); from is 0 when the page is empty. */
export function pageRange(firstRowIndex: number, shown: number): { from: number; to: number } {
  if (shown <= 0) return { from: 0, to: 0 };
  return { from: firstRowIndex + 1, to: firstRowIndex + shown };
}

// --- The remembered sizes -------------------------------------------------------------------

/** The cookie that remembers each table's size, for one admin (written by /api/list/page-size). */
export const PAGE_SIZE_COOKIE = 'aun_admin_page_sizes';
/** At most this many tables are remembered (the oldest choice goes first): the cookie stays small. */
export const REMEMBERED_TABLES_MAX = 60;

export interface RememberedSizes {
  /** The admin these sizes belong to: another admin signing in on this device starts on 10. */
  user: string;
  sizes: Record<string, PageSize>;
}

/** The cookie's value: `user|table:size,table:size` (no JSON, so nothing to escape). */
export function encodeRemembered(value: RememberedSizes): string {
  const pairs = Object.entries(value.sizes)
    .filter(([table, size]) => isTableId(table) && parsePageSize(size) !== undefined)
    .slice(-REMEMBERED_TABLES_MAX)
    .map(([table, size]) => `${table}:${size}`);
  return `${encodeURIComponent(value.user)}|${pairs.join(',')}`;
}

export function decodeRemembered(raw: string | null | undefined): RememberedSizes | null {
  if (!raw) return null;
  const bar = raw.indexOf('|');
  if (bar <= 0) return null;
  let user: string;
  try {
    user = decodeURIComponent(raw.slice(0, bar));
  } catch {
    return null;
  }
  const sizes: Record<string, PageSize> = {};
  for (const pair of raw.slice(bar + 1).split(',')) {
    const [table, size] = pair.split(':');
    const parsed = parsePageSize(size);
    if (table && isTableId(table) && parsed !== undefined) sizes[table] = parsed;
  }
  return { user, sizes };
}

/** The remembered sizes after `table` is set to `size` for `user` (another admin's sizes are dropped). */
export function rememberSize(current: RememberedSizes | null, user: string, table: string, size: PageSize): RememberedSizes {
  const sizes = current && current.user === user ? { ...current.sizes } : {};
  delete sizes[table];
  sizes[table] = size;
  return { user, sizes };
}

/**
 * The size a table opens on: the URL's, else the one this admin chose for it on this device,
 * else 10.
 */
export function resolvePageSize(raw: string | string[] | undefined, remembered: RememberedSizes | null, user: string | null | undefined, table: string): PageSize {
  const fromUrl = parsePageSize(raw);
  if (fromUrl) return fromUrl;
  if (remembered && user && remembered.user === user) return remembered.sizes[table] ?? DEFAULT_PAGE_SIZE;
  return DEFAULT_PAGE_SIZE;
}

// --- Links ----------------------------------------------------------------------------------

/**
 * `pathname` with the current query and `changes` applied (a string sets, undefined removes):
 * the pager's Previous / Next / size links keep every filter on the page.
 */
export function hrefWithParams(pathname: string, search: string | URLSearchParams, changes: Record<string, string | undefined>): string {
  const params = new URLSearchParams(typeof search === 'string' ? (search.startsWith('?') ? search.slice(1) : search) : search);
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined || value === '') params.delete(key);
    else params.set(key, value);
  }
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** How a table moves between pages. `sizeParam`: the URL key of its size when a page has two pagers (default "pageSize"). */
export type PagerPosition = PagerPlace & { sizeParam?: string };
type PagerPlace =
  /** Numbered pages: `param` (default "page") is 1-based and left out on the first page. A total
   *  that is not known (null or negative: a list too big to count) means "more while the page is full". */
  | { kind: 'page'; page: number; total: number | null; param?: string; more?: boolean }
  /** An offset into the list: `param` (default "offset"), with the total. */
  | { kind: 'offset'; offset: number; total: number | null; param?: string; more?: boolean }
  /** Forward-only cursor pages: `param` (default "cursor"). */
  | { kind: 'cursor'; cursor: string | null; nextCursor: string | null; param?: string };

/** The query changes for a new size, keeping the first row on screen in view. */
export function resizeChanges(position: PagerPosition, from: number, to: PageSize): Record<string, string | undefined> {
  const sizeKey = position.sizeParam ?? PAGE_SIZE_PARAM;
  if (position.kind === 'page') {
    const page = pageAfterResize(position.page, from, to);
    return { [sizeKey]: String(to), [position.param ?? 'page']: page > 1 ? String(page) : undefined };
  }
  if (position.kind === 'offset') {
    const offset = offsetAfterResize(position.offset, to);
    return { [sizeKey]: String(to), [position.param ?? 'offset']: offset > 0 ? String(offset) : undefined };
  }
  return { [sizeKey]: String(to) };
}

/** The query changes that open another page of the same size. */
export function moveChanges(position: PagerPosition, pageSize: number, to: 'first' | 'previous' | 'next'): Record<string, string | undefined> {
  if (position.kind === 'page') {
    const page = to === 'first' ? 1 : to === 'previous' ? position.page - 1 : position.page + 1;
    return { [position.param ?? 'page']: page > 1 ? String(page) : undefined };
  }
  if (position.kind === 'offset') {
    const offset = to === 'first' ? 0 : Math.max(0, position.offset + (to === 'previous' ? -pageSize : pageSize));
    return { [position.param ?? 'offset']: offset > 0 ? String(offset) : undefined };
  }
  return { [position.param ?? 'cursor']: to === 'next' ? position.nextCursor ?? undefined : undefined };
}

/** What the pager shows: the rows on screen, the page count and which moves exist. */
export function pagerModel(position: PagerPosition, pageSize: number, shown: number) {
  if (position.kind === 'cursor') {
    return { range: null, total: null, page: null, pages: null, hasPrevious: !!position.cursor, hasNext: !!position.nextCursor, first: !!position.cursor };
  }
  const size = Math.max(1, pageSize);
  const firstIndex = position.kind === 'page' ? (Math.max(1, position.page) - 1) * size : Math.max(0, position.offset);
  const page = Math.floor(firstIndex / size) + 1;
  if (position.total === null || position.total < 0) {
    const more = position.more !== undefined ? position.more : shown >= size;
    return { range: pageRange(firstIndex, shown), total: null, page, pages: null, hasPrevious: firstIndex > 0, hasNext: more, first: false };
  }
  const total = position.total;
  const pages = Math.max(1, Math.ceil(total / size));
  return {
    range: pageRange(firstIndex, Math.min(shown, Math.max(0, total - firstIndex))),
    total,
    page,
    pages,
    hasPrevious: firstIndex > 0,
    hasNext: firstIndex + size < total,
    first: false,
  };
}

/** True when the pager has something to offer: another page, or more rows than the smallest size. */
export function pagerVisible(position: PagerPosition, pageSize: number, shown: number): boolean {
  const m = pagerModel(position, pageSize, shown);
  if (m.hasPrevious || m.hasNext) return true;
  if (pageSize !== DEFAULT_PAGE_SIZE) return true;
  return m.total !== null ? m.total > PAGE_SIZES[0] : shown >= PAGE_SIZES[0];
}
