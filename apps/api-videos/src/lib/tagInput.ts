/**
 * Tags in request bodies (docs/features/25-tag-suggestions.md): every endpoint that takes tags
 * applies the shared rules here, so a record holds only clean tags whichever app sent them.
 */
import { z } from 'zod';
import { cleanTagList, MAX_TAG_LENGTH, MAX_TAGS } from '@al-ummah/shared-types';

const RULES = `Trimmed, duplicates dropped; a tag over ${MAX_TAG_LENGTH} characters is shortened at its last whole word`;
/** Far above any real request; keeps one body from holding thousands of tags */
const MAX_SENT = 500;

/** New videos and streams: never refused for a tag, the first 30 are kept. */
export const newTags = (description = 'Tags for search') =>
	z.array(z.string()).transform((tags) => cleanTagList(tags)).describe(`${description}. ${RULES}; the first ${MAX_TAGS} are kept`);

/** The comma-separated field of the upload endpoints. */
export const newTagsText = () =>
	z.string().transform((text) => cleanTagList(text).join(',')).describe(`Comma-separated tags. ${RULES}; the first ${MAX_TAGS} are kept`);

/** Edits: the tags follow the rules, but more than 30 of them is refused, so none is lost unseen. */
export const editedTags = (description: string) =>
	z.array(z.string()).max(MAX_SENT).transform((tags, ctx) => {
		const clean = cleanTagList(tags, { maxTags: Infinity });
		if (clean.length > MAX_TAGS) ctx.addIssue({ code: 'custom', message: `At most ${MAX_TAGS} tags` });
		return clean;
	}).describe(`${description}. ${RULES}; at most ${MAX_TAGS}`);
