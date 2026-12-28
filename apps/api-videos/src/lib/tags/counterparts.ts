/**
 * A tag in the other language (Arabic ↔ English), offered after it is added and never added by
 * itself. The shared glossary answers first; the rest goes through the existing translation of
 * short site texts (lib/translate/admin-fields.ts): its kill switch, budget, cache, Quran refusal
 * and wording rules. No answer is a normal answer: the tag field shows nothing.
 */
import { z } from 'zod';
import {
	findGlossaryTerm, MAX_TAGS, parseTagText, reportNeedsAction, shortenTag, tagKey, tagLanguage, type ErrorReporterEnv, type TagCounterpart, type TagLanguage,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { translateAdminFields, type AdminFieldPurpose } from '../translate/admin-fields';
import { TranslateHttpError, type InlineTranslateEnv } from '../translate/inline';
import { languageOf } from './suggest';

/** A creator's own daily allowance, apart from the Translate button's; cached answers are free */
export const TAG_TRANSLATE_DAILY_ITEMS = 300;
/** Staff importing whole folders (Admin Tools) */
export const STAFF_TAG_TRANSLATE_DAILY_ITEMS = 5000;
/** The offer is only useful while the creator is still at the field */
const TRANSLATE_WAIT_MS = 12_000;
/** Reasons for no answer that are not failures (the budget reports itself, in the processor) */
const QUIET = new Set(['translation_paused', 'daily_limit', 'budget_spent']);

const purpose = (dailyItems: number): AdminFieldPurpose => ({ usageKey: (userId) => `tags:${userId}`, dailyItems, auditPrefix: 'tags' });

/** Body of `POST …/tag-counterparts`. */
export const CounterpartsBody = z.object({ tags: z.array(z.string().min(1).max(200)).min(1).max(MAX_TAGS) });

/** A machine answer as a tag, or null when it isn't one tag in the language asked for. */
export function machineTag(text: string, language: TagLanguage, original: string): string | null {
	const { tags, tooLong, overLimit } = parseTagText(text.trim().replace(/[.。۔]+$/, ''));
	const [tag] = tags;
	if (tags.length !== 1 || tooLong.length || overLimit.length || !tag) return null;
	return tagLanguage(tag) === language && tagKey(tag) !== tagKey(original) ? tag : null;
}

async function translate(env: InlineTranslateEnv, userId: string, from: TagLanguage, to: TagLanguage, texts: string[], dailyItems: number, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Array<string | null>> {
	const none = texts.map(() => null);
	if (!texts.length || !env.PROCESSOR) return none;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const answer = await Promise.race([
			translateAdminFields(env, { userId, from, to, texts, field: 'tag' }, new Date(), purpose(dailyItems)),
			new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Tag translation took too long')), TRANSLATE_WAIT_MS); }),
		]);
		return texts.map((text, i) => {
			const item = answer.items[i];
			return item && !item.refused ? machineTag(item.text, to, text) : null;
		});
	} catch (error) {
		if (error instanceof TranslateHttpError && QUIET.has(error.code)) return none;
		logger.warn('[Tags] Could not translate tags', { from, to, count: texts.length, error });
		reportNeedsAction('api-videos', env as unknown as ErrorReporterEnv, ctx, {
			key: 'tag-counterparts',
			source: 'other',
			title: 'Tags in the other language could not be translated',
			message: 'The translation service failed while suggesting tags in the other language. Creators see no suggestion; the tag field keeps working.',
			itemUrl: '/captions-settings#caption-inline',
			error,
		});
		return none;
	} finally {
		clearTimeout(timer);
	}
}

/** Each tag's counterpart, in the order asked and under the text that was sent. */
export async function tagCounterparts(
	env: InlineTranslateEnv, userId: string, sent: readonly string[], ctx?: { waitUntil(p: Promise<unknown>): void }, dailyItems = TAG_TRANSLATE_DAILY_ITEMS,
): Promise<TagCounterpart[]> {
	// Matched as clean tags
	const tags = sent.map((text) => {
		const { tags: [tag], tooLong: [long] } = parseTagText(text);
		return tag ?? (long ? shortenTag(long) : text);
	});
	const other = (language: TagLanguage): TagLanguage => (language === 'ar' ? 'en' : 'ar');
	const answers = new Map<string, Pick<TagCounterpart, 'counterpart' | 'source'>>();
	const ask: Record<TagLanguage, string[]> = { ar: [], en: [] };
	for (const tag of new Set(tags)) {
		const language = tagLanguage(tag);
		// A number or a symbol has no language to translate from
		if (!language) continue;
		const term = findGlossaryTerm(tag);
		if (term) answers.set(tag, { counterpart: language === 'ar' ? term.en : term.ar, source: 'glossary' });
		else ask[language].push(tag);
	}
	await Promise.all((['ar', 'en'] as const).map(async (from) => {
		const found = await translate(env, userId, from, other(from), ask[from], dailyItems, ctx);
		ask[from].forEach((tag, i) => { if (found[i]) answers.set(tag, { counterpart: found[i], source: 'machine' }); });
	}));
	return tags.map((tag, i) => {
		const language = languageOf(tag);
		const { counterpart, source } = answers.get(tag) ?? { counterpart: null, source: null };
		return { tag: sent[i]!, language, counterpart, counterpartLanguage: counterpart ? other(language) : null, source };
	});
}
