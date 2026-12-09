/**
 * Soft delete for admin-managed configuration items (contact messages, custom
 * themes, creator tiers): an admin delete only marks the item deleted and
 * hides it everywhere. It can be restored for the retention window (retention.ts, 30 days by default); the admin-api cleanup
 * (hourly, on its existing 5-minute cron) is the only code that deletes it for
 * good, once the window is over or an admin asked for it to go now
 * ("Delete permanently now", which only queues it for the next cleanup).
 */

import { isSoftDeleteDue, softDeleteDaysFor, softDeleteDueRanges, type DueRange } from './retention';

/** The kinds the admin "Recently deleted" views and the cleanup handle. */
export const TRASH_KINDS = ['contact-message', 'theme', 'creator-tier', 'invite'] as const;
export type TrashKind = (typeof TRASH_KINDS)[number];

export const isTrashKind = (value: unknown): value is TrashKind => typeof value === 'string' && (TRASH_KINDS as readonly string[]).includes(value);

/** Longest reason an admin may give for a delete. */
export const TRASH_REASON_MAX = 500;

/** A deleted item as the "Recently deleted" view lists it. */
export interface TrashItem {
  kind: TrashKind;
  id: string;
  /** What the admin recognises it by (sender and topic, theme name, tier name) */
  title: string;
  /** The Arabic title, when the item has one (theme names) */
  titleAr?: string;
  deletedAt: string;
  deletedBy: string | null;
  reason: string | null;
  /** Set when an admin asked for it to be deleted permanently on the next cleanup */
  purgeRequestedAt: string | null;
  purgeRequestedBy: string | null;
  /** When the cleanup deletes it at the latest (deletedAt + the window it was deleted under) */
  purgeAfter: string;
}

const DAY_MS = 86_400_000;

/** deletedAt + its restore window (the one in force when it was deleted, retention.ts), as an ISO string. */
export function purgeAfter(deletedAt: string, days = softDeleteDaysFor(deletedAt)): string {
  return new Date(Date.parse(deletedAt) + days * DAY_MS).toISOString();
}

/** The latest deleted_at a fixed window of `days` purges at `now` (anything deleted at or before it is due): revoked invites. */
export function purgeCutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** The deleted_at ranges the cleanup purges at `now`: each item past the window it was deleted under (dueRangesSql). */
export function trashDueRanges(now: Date): DueRange[] {
  return softDeleteDueRanges(now.getTime());
}

/** Whole days left before the purge (0 when due). */
export function trashDaysLeft(deletedAt: string, now: Date, days = softDeleteDaysFor(deletedAt)): number {
  return Math.max(0, Math.ceil((Date.parse(deletedAt) + days * DAY_MS - now.getTime()) / DAY_MS));
}

/** True when the cleanup should purge the item now. */
export function isTrashPurgeDue(item: { deletedAt: string | null; purgeRequestedAt: string | null }, now: Date): boolean {
  if (!item.deletedAt) return false;
  return item.purgeRequestedAt !== null || isSoftDeleteDue(item.deletedAt, now.getTime());
}

/** A delete reason as stored: trimmed, at most TRASH_REASON_MAX characters, null when empty. */
export function cleanTrashReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, TRASH_REASON_MAX);
  return text || null;
}
