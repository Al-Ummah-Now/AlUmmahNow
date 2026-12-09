/**
 * Retention (#1432; videos admin → Platform settings → Retention): how long deleted items stay
 * restorable and how long the Errors page keeps its events. One document in R2 `global_settings`
 * (`ops/retention.json`), written by admin-api (audited) and read by api-videos, admin-api and the
 * status Worker through a 30 s per-isolate cache. Nothing stored means the defaults (30 and 30 days).
 *
 * One window for every soft delete: admin deletions (channels, videos, comments, playlists, posts,
 * users), the admin "Recently deleted" items (contact messages, themes, creator tiers, invites),
 * revoked scholar sites, status incidents and webhooks, and a creator's deleted videos in Studio.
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

export interface RetentionDoc extends RetentionSettings {
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface RetentionView extends RetentionSettings {
  isDefault: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  defaults: RetentionSettings;
  range: { min: number; max: number };
  /** Set by admin-api: super admins (ops:manage) change retention */
  canEdit?: boolean;
}

const wholeDays = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= RETENTION_RANGE.min && v <= RETENTION_RANGE.max;

/** The first field out of range, or null. */
export function retentionProblem(raw: unknown): { field: keyof RetentionSettings } | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!wholeDays(r.softDeleteDays)) return { field: 'softDeleteDays' };
  if (!wholeDays(r.errorDays)) return { field: 'errorDays' };
  return null;
}

/** A stored document, or null when it is missing or out of range (the defaults apply). */
export function parseRetentionDoc(raw: unknown): RetentionDoc | null {
  if (!raw || typeof raw !== 'object' || retentionProblem(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    softDeleteDays: r.softDeleteDays as number,
    errorDays: r.errorDays as number,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : null,
  };
}

export function retentionView(doc: RetentionDoc | null): RetentionView {
  return {
    softDeleteDays: doc?.softDeleteDays ?? RETENTION_DEFAULTS.softDeleteDays,
    errorDays: doc?.errorDays ?? RETENTION_DEFAULTS.errorDays,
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

/**
 * The current settings, read at most every 30 s per isolate. A missing bucket, a read error or a
 * bad document gives the defaults, so retention never blocks a request or a cleanup.
 */
export async function loadRetention(bucket: RetentionBucket | undefined, now = Date.now(), fresh = false): Promise<RetentionView> {
  if (!fresh && cached && now - cached.at < RETENTION_CACHE_MS) return retentionView(cached.doc);
  let doc: RetentionDoc | null = null;
  try {
    const obj = await bucket?.get(RETENTION_SETTINGS_KEY);
    doc = obj ? parseRetentionDoc(await obj.json()) : null;
  } catch {
    doc = cached?.doc ?? null;
  }
  cached = { at: now, doc };
  return retentionView(doc);
}

/** Days a soft-deleted item stays restorable: the last value loadRetention read here, else the default. */
export function softDeleteDays(): number {
  return cached?.doc?.softDeleteDays ?? RETENTION_DEFAULTS.softDeleteDays;
}

/** Days the Errors page keeps its data: the last value loadRetention read here, else the default. */
export function errorRetentionDays(): number {
  return cached?.doc?.errorDays ?? RETENTION_DEFAULTS.errorDays;
}

/** Saves both windows (refused out of range) and makes them current in this isolate at once. */
export async function saveRetention(bucket: RetentionBucket, value: Partial<RetentionSettings>, actorId: string, now = Date.now()): Promise<RetentionView> {
  const problem = retentionProblem(value);
  if (problem) throw new RetentionError(problem.field);
  if (!bucket.put) throw new Error('The settings bucket is read-only here');
  const doc: RetentionDoc = {
    softDeleteDays: value.softDeleteDays as number,
    errorDays: value.errorDays as number,
    updatedAt: new Date(now).toISOString(),
    updatedBy: actorId,
  };
  await bucket.put(RETENTION_SETTINGS_KEY, JSON.stringify(doc), { httpMetadata: { contentType: 'application/json' } });
  cached = { at: now, doc };
  return retentionView(doc);
}

/** Tests only. */
export function clearRetentionCache(): void {
  cached = null;
}

/** deletedAt + the restore window, as an ISO string. */
export function restorableUntil(deletedAt: string, days = softDeleteDays()): string {
  const at = Date.parse(deletedAt);
  return new Date((Number.isFinite(at) ? at : 0) + days * 86_400_000).toISOString();
}

/** Whole days left until `until` (0 when past). */
export function daysUntil(until: string, now: number = Date.now()): number {
  const left = Date.parse(until) - now;
  return Number.isFinite(left) && left > 0 ? Math.ceil(left / 86_400_000) : 0;
}
