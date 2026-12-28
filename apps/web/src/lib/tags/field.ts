/**
 * State of a tag field (components/tags/TagField.tsx): the tags it holds and the text still in its
 * box. Pure, so the rules (packages/shared-types/src/tags.ts) are applied the same way in every
 * form, and a form's Save can settle the box without the field.
 */
import { joinTagText, parseTagText, splitTagDraft, tagKey } from '@al-ummah/shared-types';

export interface TagFieldValue {
  tags: string[];
  /** Text not made into tags yet, or that can't be one */
  draft: string;
}

export const EMPTY_TAGS: TagFieldValue = Object.freeze({ tags: Object.freeze([]) as unknown as string[], draft: '' });

export const tagsOf = (tags: readonly string[] | null | undefined): TagFieldValue => ({ tags: [...(tags ?? [])], draft: '' });

export type TagProblem = 'too_long' | 'too_many';

/** Why the text in the box can't be added as it is (null: it can, or there is none). */
export function tagProblem({ tags, draft }: TagFieldValue): TagProblem | null {
  const { tooLong, overLimit } = parseTagText(draft, { existing: tags });
  return tooLong.length ? 'too_long' : overLimit.length ? 'too_many' : null;
}

/** Everything in the box becomes tags (Enter, leaving the field, Save); what can't stays in it. */
export function commitTags(value: TagFieldValue): TagFieldValue {
  if (!value.draft) return value;
  const { tags, tooLong, overLimit } = parseTagText(value.draft, { existing: value.tags });
  const next = [...value.tags, ...tags];
  const draft = joinTagText([...tooLong, ...overLimit]);
  if (!draft) return { tags: next, draft };
  // The text ended with a separator or a tag that was added: what is typed next must not run into what stays
  const stillOpen = tagProblem({ tags: next, draft: splitTagDraft(value.draft).draft });
  return { tags: next, draft: stillOpen ? draft : `${draft}, ` };
}

/** The box's text while typing: finished tags are added, the one being written stays. */
export function typeTags(value: TagFieldValue, text: string): TagFieldValue {
  const { finished, draft } = splitTagDraft(text);
  if (!finished) return { ...value, draft: text };
  const { tags, tooLong, overLimit } = parseTagText(finished, { existing: value.tags });
  const kept = [...tooLong, ...overLimit];
  // Nothing was added: the text stays as typed, so the caret doesn't move
  if (!tags.length && kept.length) return { ...value, draft: text };
  return { tags: [...value.tags, ...tags], draft: kept.length ? `${joinTagText(kept)}, ${draft}` : draft };
}

/** Adds picked tags as they are, unless they are there already or don't fit. */
export function addTags(value: TagFieldValue, picked: readonly string[], maxTags = Infinity): TagFieldValue {
  const have = new Set(value.tags.map(tagKey));
  const tags = [...value.tags];
  for (const tag of picked) {
    if (have.has(tagKey(tag)) || tags.length >= maxTags) continue;
    have.add(tagKey(tag));
    tags.push(tag);
  }
  return { ...value, tags };
}
