import { looksLikeMushafText, validateTitleText, type TitleSuggestion } from '@al-ummah/shared-types';

type CheckedTitle = { text: string; reason?: undefined } | { text?: undefined; reason: string };
const titleLabel = /^(?:title|(?:english|arabic) title|title in (?:english|arabic)|(?:ال)?عنوان(?: (?:بالعربية|بالإنجليزية))?)$/iu;

export function checkGeneratedTitle(value: unknown, language: keyof TitleSuggestion): CheckedTitle {
  const checked = validateTitleText(value, language);
  if (!checked.text) return checked;
  if (!/\p{L}[^\p{L}]*\p{L}/u.test(checked.text)) return { reason: 'too_short' };
  if (titleLabel.test(checked.text)) return { reason: 'placeholder' };
  if (language === 'en' && /(?=\p{L})\p{Script=Arabic}/u.test(checked.text)) return { reason: 'wrong_language' };
  if (language === 'ar' && looksLikeMushafText(checked.text)) return { reason: 'quran' };
  return checked;
}

const parseJson = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return undefined; }
};

function titleFields(answer: unknown): Partial<Record<keyof TitleSuggestion, unknown>> | null {
  if (answer && typeof answer === 'object' && !Array.isArray(answer)) return answer;
  if (typeof answer !== 'string') return null;
  const text = answer.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().replace(/^```(?:json|text)?\s*|\s*```$/gi, '');
  const parsed = parseJson(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  // Locate a flat JSON object, allowing braces and escaped quotes inside its string values.
  for (const match of text.matchAll(/\{(?:[^{}"\\]|"(?:[^"\\]|\\.)*")*\}/g)) {
    const fields = parseJson(match[0]) as Partial<TitleSuggestion> | undefined;
    if (fields && ('ar' in fields || 'en' in fields)) return fields;
  }
  // A bare title is sometimes returned in the transcript's language. Exclude prose and refusals.
  const label = /^(?:\*\*)?(?:(English|Arabic)(?: title)?|title|العنوان)(?:\*\*)?\s*[:：]\s*(?:\*\*)?/i;
  const language = text.match(label)?.[1]?.toLowerCase();
  const bare = (typeof parsed === 'string' ? parsed : text)
    .replace(label, '').replace(/^["“«]|["”»]$/g, '').replace(/^\*\*|\*\*$/g, '').trim();
  if (!bare || /^(?:null|true|false|undefined)$/i.test(bare) || /[\r\n{}\[\]`]|[.!؟。]$/u.test(bare) ||
      /^(?:sorry\b|i\s+(?:can(?:not|'t|’t)|am unable)\b|no (?:title|transcript|captions)\b|عذرًا|لا (?:أستطيع|يمكنني|يوجد))/iu.test(bare)) return null;
  return language === 'arabic' || (language !== 'english' && /\p{Script=Arabic}/u.test(bare)) ? { ar: bare } : { en: bare };
}

type TitleAnswer =
  | { ar: string; en: string; reason: undefined }
  | { ar?: string | undefined; en?: string | undefined; reason: string };

export function readTitleAnswer(answer: unknown): TitleAnswer {
  const fields = titleFields(answer);
  if (!fields) return { reason: 'unparseable' } as const;
  const ar = checkGeneratedTitle(fields.ar, 'ar');
  const en = checkGeneratedTitle(fields.en, 'en');
  if (ar.text && en.text) return { ar: ar.text, en: en.text, reason: undefined };
  const reason = [ar.reason, en.reason].find((rule) => rule && rule !== 'missing') ?? 'missing';
  return { ar: ar.text, en: en.text, reason: `validation:${reason}` };
}
