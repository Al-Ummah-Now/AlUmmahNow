/**
 * How the settings search compares texts: the guide search's folding (case, diacritics, أ/إ/آ/ا, ى/ي, ة/ه), split
 * into words. Shared by the server, which prepares each setting's related words, and the browser, which matches.
 */
import { fold } from '@/lib/help/search';

/** Digits as people type them: ١٠ finds 10 and the other way round */
const digits = (text: string) => text.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));

export const normalize = (text: string): string => digits(fold(text)).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const wordsOf = (text: string): string[] => normalize(text).split(' ').filter(Boolean);

/** An Arabic word without its joined «ال», «وال», «بال», «لل»: «رفع» finds «الرفع» and the other way round */
export const bare = (word: string): string => word.replace(/^(?:وال|بال|فال|كال|ال|لل)(?=.{2})/u, '');

/** An English word without its plural ending: "limits" finds "limit" */
export const singular = (word: string): string => (/^[a-z]{4,}s$/.test(word) && !word.endsWith('ss') ? word.replace(/ies$/, 'y').replace(/s$/, '') : word);

/** The word as it is compared */
export const stem = (word: string): string => singular(bare(word));

/** Words that say nothing about a setting ("how to change the upload size") */
const FILLER = new Set(
  ['a', 'an', 'the', 'of', 'to', 'for', 'in', 'on', 'and', 'or', 'is', 'my', 'how', 'where', 'change', 'set', 'setting', 'settings', 'في', 'من', 'على', 'الى', 'عن', 'كيف', 'اين', 'تغيير', 'اعداد', 'اعدادات', 'ضبط'].map((w) => stem(w)),
);

/** What was typed, as stems; filler words count only when nothing else was typed */
export function queryWords(query: string): string[] {
  const all = wordsOf(query).map(stem);
  const kept = all.filter((w) => !FILLER.has(w));
  return kept.length ? kept : all;
}
