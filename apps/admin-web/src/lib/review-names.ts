/**
 * The names on a review (admin-api /api/review: `<field>`, `<field>_en`, `<field>_ar`) in the admin's language, and
 * the 409 answers that say who has a review or how it was decided (docs/specs/VIDEO-REVIEW.md §6).
 */
import type { Locale } from '@/i18n/config';

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The name in the page's language, else the plain one; null when the review carries none. */
export function reviewName(row: object, field: 'title' | 'channel_name' | 'assigned_to_name' | 'decided_by_name' | 'answered_by_name', locale: Locale): string | null {
  const names = row as Record<string, unknown>;
  return text(names[`${field}_${locale}`]) ?? text(names[field]);
}

type PersonName = { name: string | null; en: string | null; ar: string | null };

export type ReviewConflict =
  | { code: 'claimed'; by: PersonName; until: string | null }
  | { code: 'already_decided'; decision: string | null; by: PersonName; at: string | null }
  /** The post was edited meanwhile and this review is closed. `waits`: its new version is being checked */
  | { code: 'edited_since'; waits: boolean };

/** A refused claim or decision; null for any other error. */
export function reviewConflictOf(body: Record<string, unknown> | undefined): ReviewConflict | null {
  const person = (key: string): PersonName => ({ name: text(body?.[key]), en: text(body?.[`${key}En`]), ar: text(body?.[`${key}Ar`]) });
  if (body?.code === 'claimed') return { code: 'claimed', by: person('assignedToName'), until: text(body.claimExpiresAt) };
  if (body?.code === 'already_decided') return { code: 'already_decided', decision: text(body.decision), by: person('decidedByName'), at: text(body.decidedAt) };
  if (body?.code === 'edited_since') return { code: 'edited_since', waits: body.problem !== 'nothing_waits' };
  return null;
}

export const personIn = (by: PersonName, locale: Locale): string | null => by[locale] ?? by.name;

/** Who else has the review now, from the row itself; null when it is free, or the reviewer's own. */
export function heldByAnother(row: { assigned_to: string | null; assigned_to_me?: boolean; claim_expires_at?: string | null }, locale: Locale): { name: string | null; until: string } | null {
  if (!row.assigned_to || row.assigned_to_me || !row.claim_expires_at) return null;
  return { name: reviewName(row, 'assigned_to_name', locale), until: row.claim_expires_at };
}
