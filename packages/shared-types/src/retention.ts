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
 * One window. Shortening never takes a promise back: until `changedAt` + `previousDays` the longer
 * old window still applies (to everything, so nothing deleted before the change is purged or loses
 * its restore early). Lengthening applies at once and ends any transition.
 */
export interface RetentionWindow {
  days: number;
  /** The window before the last shortening, while it still applies; null otherwise. */
  previousDays: number | null;
  /** When that shortening was saved (ISO); null when there is no transition. */
  changedAt: string | null;
}

export interface RetentionDoc {
  softDelete: RetentionWindow;
  errors: RetentionWindow;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface RetentionView extends RetentionSettings {
  /** The windows in force now (the longer old one during a transition): every restore check and purge uses these. */
  effectiveSoftDeleteDays: number;
  effectiveErrorDays: number;
  /** During a transition after a shortening: the old window and when it stops applying. */
  softDeleteOldWindow: { days: number; until: string } | null;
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

/** The first field out of range, or null. */
export function retentionProblem(raw: unknown): { field: keyof RetentionSettings } | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!wholeDays(r.softDeleteDays)) return { field: 'softDeleteDays' };
  if (!wholeDays(r.errorDays)) return { field: 'errorDays' };
  return null;
}

const plainWindow = (days: number): RetentionWindow => ({ days, previousDays: null, changedAt: null });

/** A stored window, or null when it is not one. */
export function parseRetentionWindow(raw: unknown): RetentionWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!wholeDays(r.days)) return null;
  const transition = wholeDays(r.previousDays) && typeof r.changedAt === 'string' && Number.isFinite(Date.parse(r.changedAt));
  return transition ? { days: r.days, previousDays: r.previousDays as number, changedAt: r.changedAt as string } : plainWindow(r.days);
}

/** When the old window stops applying (ms), or null without a transition. */
function transitionEnd(w: RetentionWindow): number | null {
  if (w.previousDays === null || w.changedAt === null || w.previousDays <= w.days) return null;
  return Date.parse(w.changedAt) + w.previousDays * DAY_MS;
}

/** The days in force at `now`: the longer old window until its transition ends, then `days`. */
export function effectiveDays(w: RetentionWindow, now: number = Date.now()): number {
  const end = transitionEnd(w);
  return end !== null && now < end ? Math.max(w.days, w.previousDays as number) : w.days;
}

/** The old window still in force at `now`, if any. */
function oldWindow(w: RetentionWindow, now: number): { days: number; until: string } | null {
  const end = transitionEnd(w);
  return end !== null && now < end ? { days: w.previousDays as number, until: new Date(end).toISOString() } : null;
}

/**
 * The window after an admin sets `days`. The same days: unchanged. At least the window in force:
 * at once, no transition. Shorter: the window in force keeps applying for as long as it promised.
 */
export function nextRetentionWindow(current: RetentionWindow, days: number, now: number = Date.now()): RetentionWindow {
  if (days === current.days) return current;
  const inForce = effectiveDays(current, now);
  if (days >= inForce) return plainWindow(days);
  return { days, previousDays: inForce, changedAt: new Date(now).toISOString() };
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
  return {
    softDeleteDays: softDelete.days,
    errorDays: errors.days,
    effectiveSoftDeleteDays: effectiveDays(softDelete, now),
    effectiveErrorDays: effectiveDays(errors, now),
    softDeleteOldWindow: oldWindow(softDelete, now),
    errorOldWindow: oldWindow(errors, now),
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

let cached: { at: number; doc: RetentionDoc | null } | null = null;

export class RetentionError extends Error {
  constructor(readonly field: keyof RetentionSettings) {
    super(`Retention refused: ${field} out of range`);
    this.name = 'RetentionError';
  }
}

/** The stored document; throws when there is no bucket or it cannot be read (the settings page answers 503). */
export async function readRetentionStrict(bucket: RetentionBucket | undefined, now = Date.now()): Promise<RetentionDoc | null> {
  if (!bucket) throw new Error('The settings bucket is not bound here');
  const obj = await bucket.get(RETENTION_SETTINGS_KEY);
  const doc = obj ? parseRetentionDoc(await obj.json()) : null;
  cached = { at: now, doc };
  return doc;
}

/**
 * The current settings, read at most every 30 s per isolate (`fresh` reads now: scheduled cleanups
 * pass it). A missing bucket or a bad document gives the defaults; a read error keeps the last
 * value read here (else the defaults) without caching it, so the next call reads again. Retention
 * never blocks a request or a cleanup.
 */
export async function loadRetention(bucket: RetentionBucket | undefined, now = Date.now(), fresh = false): Promise<RetentionView> {
  if (!fresh && cached && now - cached.at < RETENTION_CACHE_MS) return retentionView(cached.doc, now);
  if (!bucket) {
    cached = { at: now, doc: null };
    return retentionView(null, now);
  }
  try {
    return retentionView(await readRetentionStrict(bucket, now), now);
  } catch {
    return retentionView(cached?.doc ?? null, now);
  }
}

/** Days a soft-deleted item stays restorable now (the longer old window during a transition), from the last value read here. */
export function effectiveSoftDeleteDays(now: number = Date.now()): number {
  return effectiveDays(cached?.doc?.softDelete ?? plainWindow(RETENTION_DEFAULTS.softDeleteDays), now);
}

/** Days the Errors page keeps its data now (the longer old window during a transition), from the last value read here. */
export function effectiveErrorDays(now: number = Date.now()): number {
  return effectiveDays(cached?.doc?.errors ?? plainWindow(RETENTION_DEFAULTS.errorDays), now);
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
  cached = { at: now, doc };
  return { doc, view: retentionView(doc, now) };
}

/** The status Worker's copy of the soft-delete window (STATUS_DB status_settings; admin-api writes it). */
export const STATUS_RETENTION_KEY = 'retention-soft-delete';

/** Tests only. */
export function clearRetentionCache(): void {
  cached = null;
}

/** deletedAt + the restore window, as an ISO string. */
export function restorableUntil(deletedAt: string, days = effectiveSoftDeleteDays()): string {
  const at = Date.parse(deletedAt);
  return new Date((Number.isFinite(at) ? at : 0) + days * 86_400_000).toISOString();
}

/** Whole days left until `until` (0 when past). */
export function daysUntil(until: string, now: number = Date.now()): number {
  const left = Date.parse(until) - now;
  return Number.isFinite(left) && left > 0 ? Math.ceil(left / 86_400_000) : 0;
}
