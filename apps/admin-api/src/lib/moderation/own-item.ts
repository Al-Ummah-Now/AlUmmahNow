/**
 * Someone else decides about an item than the person who owns it: reviews, reports, trusted channels and the check
 * of videos for kids. A super admin may decide about their own; the record then says so (`ownItem`).
 */
import { isSuperAdmin } from '@al-ummah/shared-types';

export const OWN_ITEM = 'own_item';
export const OWN_ITEM_MESSAGE = 'This is your own item; someone else has to decide about it';

export interface OwnItem {
  /** The owner is asking and may not decide: answer 403 `own_item`. */
  refused: boolean;
  /** For the audit details: says when a super admin decided about their own item. */
  details: { ownItem?: true };
}

export function ownItem(actor: { id: string; roles: readonly unknown[] | undefined }, ownerId: unknown): OwnItem {
  const own = typeof ownerId === 'string' && ownerId !== '' && ownerId === actor.id;
  return { refused: own && !isSuperAdmin(actor.roles), details: own ? { ownItem: true } : {} };
}
