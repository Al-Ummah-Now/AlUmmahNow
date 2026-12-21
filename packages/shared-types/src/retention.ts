/**
 * Retention (#1432; videos admin → Platform settings → Retention): how long deleted items stay
 * restorable and how long the Errors page keeps its events. One document in R2 `global_settings`
 * (`ops/retention.json`), written by admin-api (audited) and read by api-videos, admin-api and the
 * status Worker through a 30 s per-isolate cache. Nothing stored means the defaults (30 and 30 days).
 *
 * One window for every soft delete: admin deletions (channels, videos, comments, playlists, posts,
 * users), the admin "Recently deleted" items (contact messages, themes, creator tiers), revoked
 * scholar sites, Islamic seasons, featured pins, status incidents and webhooks, and a creator's
 * deleted videos in Studio. Revoked invites are not in it: Auth deletes them after a fixed 30 days.
 */
import { perTenant } from './per-tenant.ts';

/** Days a soft-deleted item stays restorable when nothing is set (owner rule 2026-11-10). */
export const SOFT_DELETE_RETENTION_DAYS = 30;
/** Days the Errors page keeps events, samples and hourly counts when nothing is set. */
export const DEFAULT_ERROR_RETENTION_DAYS = 30;

export const RETENTION_SETTINGS_KEY = 'ops/retention.json';
export const RETENTION_AUDIT_KEY = 'platform:retention';
export const RETENTION_CACHE_MS = 30_000;
/** Both windows, in whole days. 90 is the hard ceiling: deleted items and error samples hold personal data, so neither is ever kept longer. */
export const RETENTION_RANGE = { min: 7, max: 90 } as const;

export interface RetentionSettings {
  softDeleteDays: number;
  errorDays: number;
}

export const RETENTION_DEFAULTS: Readonly<RetentionSettings> = Object.freeze({
  softDeleteDays: SOFT_DELETE_RETENTION_DAYS,
  errorDays: DEFAULT_ERROR_RETENTION_DAYS,
});

/**
 * Items deleted before `before` keep `days` (the window in force when they were deleted). Shortening
 * never takes a promise back: each item keeps the window it was deleted under; lengthening applies to
 * every item at once.
 */
export interface RetentionPromise {
  before: string;
  days: number;
}

/**
 * One window: `days` for everything deleted (or, for the Errors page, recorded) from now on, and the
 * promises made before the last shortenings, oldest first. Each promise is longer than the ones after it
 * and than `days`; a promise every item of which is past its window is dropped.
 */
export interface RetentionWindow {
  days: number;
  promises: RetentionPromise[];
}

export interface RetentionDoc {
  softDelete: RetentionWindow;
  errors: RetentionWindow;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** Items deleted before `deletedBefore` stay restorable for `days`, the last of them until `until`. */
export interface RetentionKept {
  deletedBefore: string;
  days: number;
  until: string;
}

export interface RetentionView extends RetentionSettings {
  /** The Errors page's window in force now: its longest promise while one lasts (events are pruned by age, all alike). */
  effectiveErrorDays: number;
  /** Deleted items that keep a longer window than `softDeleteDays` (deleted before a shortening), oldest first. */
  softDeleteKept: RetentionKept[];
  /** During a transition after the Errors window was shortened: the old window and when it stops applying. */
  errorOldWindow: { days: number; until: string } | null;
  isDefault: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  defaults: RetentionSettings;
  range: { min: number; max: number };
  /** Set by admin-api: super admins (ops:manage) change retention */
  canEdit?: boolean;
}

const DAY_MS = 86_400_000;

const wholeDays = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= RETENTION_RANGE.min && v <= RETENTION_RANGE.max;

const isTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/** The first field out of range, or null. */
export function retentionProblem(raw: unknown): { field: keyof RetentionSettings } | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!wholeDays(r.softDeleteDays)) return { field: 'softDeleteDays' };
  if (!wholeDays(r.errorDays)) return { field: 'errorDays' };
  return null;
}

const plainWindow = (days: number): RetentionWindow => ({ days, promises: [] });

/** Promises in order, each longer than the ones after it and than `days` (what nextRetentionWindow keeps). */
function orderedPromises(days: number, raw: RetentionPromise[]): RetentionPromise[] {
  // One promise per moment, the longest: two shortenings in the same millisecond (60→30→14) must not
  // leave two entries, nor let the second (30) take back the first's promise (60)
  const byTime = new Map<number, RetentionPromise>();
  for (const p of raw) {
    const t = Date.parse(p.before);
    const seen = byTime.get(t);
    if (!seen || p.days > seen.days) byTime.set(t, p);
  }
  const sorted = [...byTime.values()].sort((a, b) => Date.parse(a.before) - Date.parse(b.before));
  const out: RetentionPromise[] = [];
  // From the newest back: an older promise counts only when it is longer than every later one
  let floor = days;
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (sorted[i].days > floor) {
      out.unshift(sorted[i]);
      floor = sorted[i].days;
    }
  }
  return out;
}

/** A stored window, or null when it is not one. */
export function parseRetentionWindow(raw: unknown): RetentionWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!wholeDays(r.days)) return null;
  const listed = Array.isArray(r.promises)
    ? r.promises.filter((p): p is RetentionPromise => !!p && typeof p === 'object' && isTime((p as RetentionPromise).before) && wholeDays((p as RetentionPromise).days))
    : [];
  // The shape of an earlier draft: one transition (previousDays from changedAt)
  if (wholeDays(r.previousDays) && isTime(r.changedAt)) listed.push({ before: r.changedAt, days: r.previousDays });
  return { days: r.days, promises: orderedPromises(r.days, listed.map((p) => ({ before: new Date(Date.parse(p.before)).toISOString(), days: p.days }))) };
}

/** Promises some item of which may still be inside its window at `now`. */
function livePromises(w: RetentionWindow, now: number): RetentionPromise[] {
  return w.promises.filter((p) => Date.parse(p.before) + p.days * DAY_MS > now);
}

/** The days an item deleted (or recorded) at `at` keeps: the window in force then, or `days` when that is longer. */
export function windowDaysFor(w: RetentionWindow, at: string | number): number {
  const t = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(t)) return w.days;
  const kept = w.promises.find((p) => t < Date.parse(p.before));
  return kept ? Math.max(kept.days, w.days) : w.days;
}

/** The longest window any item may still have at `now` (the Errors page prunes all events by this). */
export function effectiveDays(w: RetentionWindow, now: number = Date.now()): number {
  return Math.max(w.days, ...livePromises(w, now).map((p) => p.days));
}

/** A range of deleted_at values due for the purge: from `from` (inclusive; null: from the start) to before `before`. */
export interface DueRange {
  from: string | null;
  before: string;
}

/**
 * The deleted_at ranges due at `now`: each item past its own window (windowDaysFor). One range when no promise
 * lasts; with promises, one per promise at most, so a purge query stays a few indexed ranges (dueRangesSql).
 */
export function dueRanges(w: RetentionWindow, now: number = Date.now()): DueRange[] {
  const segments: Array<{ from: number; to: number; days: number }> = [];
  let from = -Infinity;
  for (const p of livePromises(w, now)) {
    const to = Date.parse(p.before);
    segments.push({ from, to, days: Math.max(p.days, w.days) });
    from = to;
  }
  segments.push({ from, to: Infinity, days: w.days });
  const ranges: Array<{ from: number; to: number }> = [];
  for (const seg of segments) {
    // Due at its deadline (deletedAt + days <= now): the range ends 1 ms after the latest deletedAt due
    const to = Math.min(seg.to, now - seg.days * DAY_MS + 1);
    if (!(to > seg.from)) continue;
    const last = ranges.at(-1);
    if (last && last.to === seg.from) last.to = to;
    else ranges.push({ from: seg.from, to });
  }
  return ranges.map((r) => ({ from: Number.isFinite(r.from) ? new Date(r.from).toISOString() : null, before: new Date(r.to).toISOString() }));
}

/** `(col < ?) OR (col >= ? AND col < ?) …` for dueRanges; never true when nothing is due. Each range is an index range on `column`. */
export function dueRangesSql(column: string, ranges: readonly DueRange[]): { sql: string; binds: string[] } {
  if (!ranges.length) return { sql: '0', binds: [] };
  const parts: string[] = [];
  const binds: string[] = [];
  for (const r of ranges) {
    if (r.from === null) {
      // IS NOT NULL bounds the index range: in an OR, SQLite would otherwise walk the NULL (live) rows first
      parts.push(`(${column} IS NOT NULL AND ${column} < ?)`);
      binds.push(r.before);
    } else {
      parts.push(`(${column} >= ? AND ${column} < ?)`);
      binds.push(r.from, r.before);
    }
  }
  return { sql: `(${parts.join(' OR ')})`, binds };
}

/**
 * What a purge takes: a cutoff (deleted at or before it: a fixed window, e.g. revoked invites) or the due ranges
 * of the soft-delete window (dueRanges). `dueClause` makes the SQL for either.
 */
export type PurgeDue = string | readonly DueRange[];

export function dueClause(column: string, due: PurgeDue): { sql: string; binds: string[] } {
  return typeof due === 'string' ? { sql: `${column} <= ?`, binds: [due] } : dueRangesSql(column, due);
}

/** The latest deleted_at every item of which is due under `due` (a cutoff an older server understands); null when none. */
export function safeCutoff(due: PurgeDue): string | null {
  if (typeof due === 'string') return due;
  const first = due[0];
  return first && first.from === null ? new Date(Date.parse(first.before) - 1).toISOString() : null;
}

/** Whether an item deleted at `deletedAt` is due at `now`: its window (the one it was deleted under) has ended. */
export function isPastWindow(w: RetentionWindow, deletedAt: string, now: number = Date.now()): boolean {
  const t = Date.parse(deletedAt);
  return Number.isFinite(t) && t + windowDaysFor(w, t) * DAY_MS <= now;
}

/**
 * The window after an admin sets `days` at `now`. The same days: unchanged. Longer: at once, for everything deleted
 * before too (promises it covers are dropped). Shorter: what was deleted until now keeps the days it was promised.
 */
export function nextRetentionWindow(current: RetentionWindow, days: number, now: number = Date.now()): RetentionWindow {
  if (days === current.days) return { days, promises: livePromises(current, now) };
  const promises = livePromises(current, now);
  if (days < current.days) promises.push({ before: new Date(now).toISOString(), days: current.days });
  return { days, promises: orderedPromises(days, promises) };
}

/** A stored document, or null when it is missing or broken (the defaults apply). */
export function parseRetentionDoc(raw: unknown): RetentionDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  // The first shape (#1432 before review) kept plain numbers
  const softDelete = parseRetentionWindow(r.softDelete) ?? (wholeDays(r.softDeleteDays) ? plainWindow(r.softDeleteDays) : null);
  const errors = parseRetentionWindow(r.errors) ?? (wholeDays(r.errorDays) ? plainWindow(r.errorDays) : null);
  if (!softDelete || !errors) return null;
  return {
    softDelete,
    errors,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
  };
}

const defaultWindows = () => ({ softDelete: plainWindow(RETENTION_DEFAULTS.softDeleteDays), errors: plainWindow(RETENTION_DEFAULTS.errorDays) });

export function retentionView(doc: RetentionDoc | null, now: number = Date.now()): RetentionView {
  const { softDelete, errors } = doc ?? defaultWindows();
  const errorDaysNow = effectiveDays(errors, now);
  // When the window in force stops applying: the end of the promise that gives it (after two shortenings a
  // later, shorter promise can end after it, and its end is not this window's)
  const errorEnd = Math.max(0, ...livePromises(errors, now).filter((p) => p.days === errorDaysNow).map((p) => Date.parse(p.before) + p.days * DAY_MS));
  return {
    softDeleteDays: softDelete.days,
    errorDays: errors.days,
    effectiveErrorDays: errorDaysNow,
    softDeleteKept: livePromises(softDelete, now).map((p) => ({
      deletedBefore: p.before,
      days: Math.max(p.days, softDelete.days),
      until: new Date(Date.parse(p.before) + Math.max(p.days, softDelete.days) * DAY_MS).toISOString(),
    })),
    errorOldWindow: errorDaysNow > errors.days ? { days: errorDaysNow, until: new Date(errorEnd).toISOString() } : null,
    isDefault: !doc,
    updatedAt: doc?.updatedAt ?? null,
    updatedBy: doc?.updatedBy ?? null,
    defaults: { ...RETENTION_DEFAULTS },
    range: { ...RETENTION_RANGE },
  };
}

// --- The isolate's current values --------------------------------------------

/** The part of an R2 bucket the settings need (R2Bucket fits). */
export interface RetentionBucket {
  get(key: string): Promise<{ json(): Promise<unknown> } | null>;
  put?(key: string, value: string, options?: unknown): Promise<unknown>;
}

const cached = perTenant<{ at: number; doc: RetentionDoc | null } | null>(() => null);
/** Bumped by every save here: a read that started before a save never caches over what the save wrote. */
const cacheVersion = perTenant(() => 0);

export class RetentionError extends Error {
  constructor(readonly field: keyof RetentionSettings) {
    super(`Retention refused: ${field} out of range`);
    this.name = 'RetentionError';
  }
}

/**
 * The stored document; throws when there is no bucket or it cannot be read (the settings page answers 503).
 * `platform` is the bucket the Errors window comes from: that window is one for all tenants, the other is the
 * tenant's own (wiki AUN-TENANTS 3.6). The same bucket for Al Ummah Now.
 */
export async function readRetentionStrict(bucket: RetentionBucket | undefined, now = Date.now(), platform = bucket): Promise<RetentionDoc | null> {
  if (!bucket) throw new Error('The settings bucket is not bound here');
  const version = cacheVersion.value;
  const obj = await bucket.get(RETENTION_SETTINGS_KEY);
  let doc = obj ? parseRetentionDoc(await obj.json()) : null;
  if (platform && platform !== bucket) {
    const theirs = await platform.get(RETENTION_SETTINGS_KEY);
    const errors = (theirs ? parseRetentionDoc(await theirs.json()) : null)?.errors;
    if (doc || errors) doc = { ...(doc ?? { ...defaultWindows(), updatedAt: null, updatedBy: null }), errors: errors ?? defaultWindows().errors };
  }
  if (version === cacheVersion.value) cached.value = { at: now, doc };
  return doc;
}

/**
 * The current settings, read at most every 30 s per isolate (`fresh` reads now: scheduled cleanups
 * pass it). A missing bucket or a bad document gives the defaults (a missing bucket is not cached); a read
 * error keeps the last value read here (else the defaults) without caching it, so the next call reads again.
 * Retention never blocks a request or a cleanup.
 */
export async function loadRetention(bucket: RetentionBucket | undefined, now = Date.now(), fresh = false, platform = bucket): Promise<RetentionView> {
  if (!fresh && cached.value && now - cached.value.at < RETENTION_CACHE_MS) return retentionView(cached.value.doc, now);
  if (!bucket) return retentionView(cached.value?.doc ?? null, now);
  try {
    return retentionView(await readRetentionStrict(bucket, now, platform), now);
  } catch {
    return retentionView(cached.value?.doc ?? null, now);
  }
}

/** The soft-delete window from the last value read here (the default 30 days before any read). */
export function softDeleteWindow(): RetentionWindow {
  return cached.value?.doc?.softDelete ?? plainWindow(RETENTION_DEFAULTS.softDeleteDays);
}

/** Days an item deleted now stays restorable: the configured window (from the last value read here). */
export function newDeletionDays(): number {
  return softDeleteWindow().days;
}

/** Days an item deleted at `deletedAt` stays restorable: the window in force then (from the last value read here). */
export function softDeleteDaysFor(deletedAt: string | number): number {
  return windowDaysFor(softDeleteWindow(), deletedAt);
}

/** The deleted_at ranges the soft-delete purges take at `now` (dueRangesSql), from the last value read here. */
export function softDeleteDueRanges(now: number = Date.now()): DueRange[] {
  return dueRanges(softDeleteWindow(), now);
}

/** Whether an item deleted at `deletedAt` is past its restore window at `now`. */
export function isSoftDeleteDue(deletedAt: string, now: number = Date.now()): boolean {
  return isPastWindow(softDeleteWindow(), deletedAt, now);
}

/** Days the Errors page keeps its data now (the longer old window during a transition), from the last value read here. */
export function effectiveErrorDays(now: number = Date.now()): number {
  return effectiveDays(cached.value?.doc?.errors ?? plainWindow(RETENTION_DEFAULTS.errorDays), now);
}

/**
 * Saves both windows from `current` (the stored document, read strictly) and makes them current in
 * this isolate at once; refused out of range.
 */
export async function saveRetention(
  bucket: RetentionBucket,
  value: Partial<RetentionSettings>,
  actorId: string,
  current: RetentionDoc | null,
  now = Date.now(),
): Promise<{ doc: RetentionDoc; view: RetentionView }> {
  const problem = retentionProblem(value);
  if (problem) throw new RetentionError(problem.field);
  if (!bucket.put) throw new Error('The settings bucket is read-only here');
  const base = current ?? { ...defaultWindows(), updatedAt: null, updatedBy: null };
  const doc: RetentionDoc = {
    softDelete: nextRetentionWindow(base.softDelete, value.softDeleteDays as number, now),
    errors: nextRetentionWindow(base.errors, value.errorDays as number, now),
    updatedAt: new Date(now).toISOString(),
    updatedBy: actorId,
  };
  await bucket.put(RETENTION_SETTINGS_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
  cacheVersion.value++;
  cached.value = { at: now, doc };
  return { doc, view: retentionView(doc, now) };
}

/** The status Worker's copy of the soft-delete window (STATUS_DB status_settings; admin-api writes it). */
export const STATUS_RETENTION_KEY = 'retention-soft-delete';

/** Tests only. */
export function clearRetentionCache(): void {
  cached.value = null;
  cacheVersion.value++;
}

/** deletedAt + its restore window (the one in force when it was deleted), as an ISO string. */
export function restorableUntil(deletedAt: string, days = softDeleteDaysFor(deletedAt)): string {
  const at = Date.parse(deletedAt);
  return new Date((Number.isFinite(at) ? at : 0) + days * 86_400_000).toISOString();
}

/** Whole days left until `until` (0 when past). */
export function daysUntil(until: string, now: number = Date.now()): number {
  const left = Date.parse(until) - now;
  return Number.isFinite(left) && left > 0 ? Math.ceil(left / 86_400_000) : 0;
}
