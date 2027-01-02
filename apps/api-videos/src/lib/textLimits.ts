/**
 * How long the names, bios and descriptions people write may be (shared-types text-limits.ts). Over the cap a text is
 * refused with its own code, never cut. What is stored already can always be saved again: an edit of something else sends
 * the whole record back, so a text is refused only when it is also longer than the stored one.
 */
import { ABOUT_TEXT_MAX, DESCRIPTION_TOO_LONG, LANGUAGE_TAG_MAX, longerThan, NAME_MAX, NAME_TOO_LONG, TEXT_LANGUAGES_MAX, TOO_MANY_LANGUAGES } from '@al-ummah/shared-types';
import { z } from 'zod';
import { cappedText } from './videoTitle';

/** For something new, in the request's schema. */
export const nameText = (description?: string) => cappedText(NAME_MAX, NAME_TOO_LONG, description);
export const aboutText = (description?: string) => cappedText(ABOUT_TEXT_MAX, DESCRIPTION_TOO_LONG, description);
/** One text per language. */
export const perLanguage = <T extends z.ZodTypeAny>(text: T) =>
	z.record(z.string().max(LANGUAGE_TAG_MAX, { error: TOO_MANY_LANGUAGES }), text).refine((texts) => Object.keys(texts).length <= TEXT_LANGUAGES_MAX, { error: TOO_MANY_LANGUAGES });

const NAMES = ['name', 'userName', 'displayName', 'firstName', 'lastName'];
const ABOUT = ['description', 'bio'];
type Texts = Record<string, unknown>;
const textsOf = (value: unknown): Texts => (value && typeof value === 'object' ? (value as Texts) : {});

/** The code an edit is refused with, else null. `stored`: the record as it is. */
export function textProblem(input: object, stored: object | null | undefined): typeof NAME_TOO_LONG | typeof DESCRIPTION_TOO_LONG | typeof TOO_MANY_LANGUAGES | null {
	const [next, before] = [input as Texts, textsOf(stored)];
	const over = (value: unknown, was: unknown, max: number) => typeof value === 'string' && longerThan(value, Math.max(max, typeof was === 'string' ? [...was].length : 0));
	for (const [fields, max, code] of [[NAMES, NAME_MAX, NAME_TOO_LONG], [ABOUT, ABOUT_TEXT_MAX, DESCRIPTION_TOO_LONG]] as const) {
		for (const field of fields) {
			if (over(next[field], before[field], max)) return code;
			const [texts, had] = [textsOf(next[`${field}Localized`]), textsOf(before[`${field}Localized`])];
			if (Object.entries(texts).some(([language, text]) => over(text, had[language], max))) return code;
		}
	}
	for (const [field, value] of Object.entries(next)) {
		if (!field.endsWith('Localized')) continue;
		const had = textsOf(before[field]);
		const added = Object.keys(textsOf(value)).filter((language) => !(language in had));
		if (added.some((language) => language.length > LANGUAGE_TAG_MAX) || (added.length && Object.keys(textsOf(value)).length > TEXT_LANGUAGES_MAX)) return TOO_MANY_LANGUAGES;
	}
	return null;
}
