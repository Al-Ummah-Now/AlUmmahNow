/**
 * Bulk edit form → POST /api/videos/bulk-update changes (Epic 5.3).
 */

import { tagKey } from '@al-ummah/shared-types';
import { commitTags, EMPTY_TAGS, type TagFieldValue } from '@/lib/tags/field';

export type VisibilityChoice = '' | 'public' | 'unlisted' | 'private';
/** '' no change, '__clear__' remove the category, otherwise a VideoCategory value */
export type CategoryChoice = string;
export const CLEAR_CATEGORY = '__clear__';

export interface BulkEditForm {
  visibility: VisibilityChoice;
  category: CategoryChoice;
  addTags: TagFieldValue;
  removeTags: TagFieldValue;
}

export interface BulkVideoChanges {
  isPublic?: boolean;
  /** public | unlisted | private (D-SEO-5) */
  visibility?: 'public' | 'unlisted' | 'private';
  category?: string | null;
  addTags?: string[];
  removeTags?: string[];
}

export const EMPTY_BULK_EDIT: BulkEditForm = { visibility: '', category: '', addTags: EMPTY_TAGS, removeTags: EMPTY_TAGS };

/** The API changes for the form, or null when nothing would change. */
export function buildBulkChanges(form: BulkEditForm): BulkVideoChanges | null {
  const changes: BulkVideoChanges = {};
  if (form.visibility) {
    changes.isPublic = form.visibility === 'public';
    changes.visibility = form.visibility;
  }
  if (form.category) changes.category = form.category === CLEAR_CATEGORY ? null : form.category;
  const add = commitTags(form.addTags).tags;
  const remove = commitTags(form.removeTags).tags;
  if (add.length) changes.addTags = add;
  if (remove.length) changes.removeTags = remove;
  return Object.keys(changes).length ? changes : null;
}

/** Applies successful changes to the dashboard's local copy of a video. */
export function applyChangesLocally<T extends { isPublic?: boolean; isUnlisted?: boolean; category?: string; tags?: string[] }>(video: T, changes: BulkVideoChanges): T {
  const next = { ...video };
  if (changes.isPublic !== undefined) next.isPublic = changes.isPublic;
  if (changes.visibility !== undefined) next.isUnlisted = changes.visibility === 'unlisted';
  if (changes.category !== undefined) next.category = changes.category ?? undefined;
  if (changes.addTags || changes.removeTags) {
    const remove = new Set((changes.removeTags ?? []).map(tagKey));
    const kept = (video.tags ?? []).filter((t) => !remove.has(tagKey(t)));
    const seen = new Set(kept.map(tagKey));
    next.tags = [...kept, ...(changes.addTags ?? []).filter((t) => !seen.has(tagKey(t)))];
  }
  return next;
}
