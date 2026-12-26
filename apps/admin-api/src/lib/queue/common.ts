/**
 * Shared pieces of the admin queues (docs/admin/QUEUES.md): the filters every
 * queue reads, SQL fragment helpers and the page/count query.
 *
 * Each queue builds one WHERE clause per tab from the same filters, and runs
 * the page query and every tab's count in one D1 batch, so the tab badges
 * always agree with the list under the same filters.
 */
import {
  ADMIN_QUEUE_DEFAULT_LIMIT,
  ADMIN_QUEUE_MAX_LIMIT,
  type AdminQueuePerson,
  type AdminQueueTab,
  containsPattern,
} from '@al-ummah/shared-types';
import type { D1Database } from '../types';

export interface QueueFilters {
  tab: AdminQueueTab;
  q?: string | undefined;
  /** UTC days (YYYY-MM-DD), inclusive */
  from?: string | undefined;
  to?: string | undefined;
  /** User id of who handled it ('me' already resolved) */
  actor?: string | undefined;
  outcome?: string | undefined;
  type?: string | undefined;
  category?: string | undefined;
  /** 'unassigned' or a user id ('me' already resolved) */
  assignee?: string | undefined;
  sort?: string | undefined;
  limit: number;
  offset: number;
}

/** A WHERE clause as a list of conditions (joined with AND) and their bound values. */
export interface Where {
  sql: string[];
  args: unknown[];
}

export const where = (): Where => ({ sql: [], args: [] });

export function add(w: Where, sql: string, ...args: unknown[]): Where {
  w.sql.push(sql);
  w.args.push(...args);
  return w;
}

export const clauseOf = (w: Where) => (w.sql.length ? `WHERE ${w.sql.join(' AND ')}` : '');

/** Start and end of a UTC day range on an ISO timestamp column. */
export function addDateRange(w: Where, column: string, from?: string, to?: string): Where {
  if (from) add(w, `${column} >= ?`, `${from}T00:00:00.000Z`);
  if (to) add(w, `${column} <= ?`, `${to}T23:59:59.999Z`);
  return w;
}

/** `%term%` for `LIKE ? ESCAPE '\'`, cut to what D1 takes: a pasted sentence finds what starts like it. */
export function likePattern(q: string): string {
  return containsPattern(q.trim().toLowerCase());
}

/** 'me' → the viewer; anything else as given. */
export const resolveMe = (value: string | undefined, viewerId: string): string | undefined => (value === 'me' ? viewerId : value || undefined);

export function clampPage(limit?: number, offset?: number): { limit: number; offset: number } {
  return {
    limit: Math.min(Math.max(Math.floor(Number(limit) || ADMIN_QUEUE_DEFAULT_LIMIT), 1), ADMIN_QUEUE_MAX_LIMIT),
    offset: Math.max(Math.floor(Number(offset) || 0), 0),
  };
}

/**
 * One D1 batch: the page of the requested tab and the count of every tab.
 * `select` is the SELECT … part; `order` the ORDER BY expression.
 * `countUpTo`: a tab is counted no further than this; `more` names the tabs that have more.
 */
export async function pageAndCounts<Row, Tab extends string = AdminQueueTab>(
  db: D1Database,
  q: { select: string; from: string; order: string; tab: Tab; tabs: Record<Tab, Where>; limit: number; offset: number; countUpTo?: number },
): Promise<{ rows: Row[]; counts: Record<Tab, number>; more: Tab[] }> {
  const current = q.tabs[q.tab];
  const names = Object.keys(q.tabs) as Tab[];
  const [rows, ...totals] = await db.batch([
    db.prepare(`${q.select} FROM ${q.from} ${clauseOf(current)} ORDER BY ${q.order} LIMIT ? OFFSET ?`).bind(...current.args, q.limit, q.offset),
    ...names.map((tab) => {
      const found = `FROM ${q.from} ${clauseOf(q.tabs[tab])}`;
      return q.countUpTo === undefined
        ? db.prepare(`SELECT COUNT(*) AS n ${found}`).bind(...q.tabs[tab].args)
        : db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 ${found} LIMIT ?)`).bind(...q.tabs[tab].args, q.countUpTo + 1);
    }),
  ]);
  const n = (r: unknown) => Number(((r as { results?: { n?: number }[] }).results?.[0]?.n) ?? 0);
  const most = q.countUpTo ?? Infinity;
  return {
    rows: ((rows as { results?: Row[] }).results ?? []) as Row[],
    counts: Object.fromEntries(names.map((tab, i) => [tab, Math.min(n(totals[i]), most)])) as Record<Tab, number>,
    more: names.filter((_, i) => n(totals[i]) > most),
  };
}

/** A person from an id and what is known of them: the profile name first, then the email. */
export function personOf(id: string | null | undefined, names: Map<string, string>, email?: string | null): AdminQueuePerson | null {
  if (!id && !email) return null;
  return { id: id ?? null, name: (id ? names.get(id) : undefined) ?? email ?? null };
}

/** One line of at most `max` characters. */
const CLIP_AT = 140;
/** Whether `clip` left something out. */
export const isClipped = (label: string | null): boolean => label?.length === CLIP_AT && label.endsWith('…');

export function clip(text: string | null | undefined, max = CLIP_AT): string | null {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
