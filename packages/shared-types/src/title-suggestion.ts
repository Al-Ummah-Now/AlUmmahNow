// Keep these rules and the JSON fixtures in sync with ToolsCore/Import/TitleSuggestion.cs.
const digits = '[0-9٠-٩۰-۹]';
const generic = new RegExp(
  `^(?:untitled|بدون عنوان|(?:youtube[ _-]+)?video|(?:video[ _#-]*|(?:img|vid|mov)[ _-]+)?${digits}+(?:[ _.:/T-]+${digits}+)*Z?)$`,
  'iu',
);
const bareId = /^[A-Za-z0-9_-]{11}$/;
const wordlikeId = /^[A-Z]?[a-z]{2,}(?:(?:[-_][A-Z]?[a-z]{2,})+|[0-9]{1,4})$/;
const labelledId = /^(?:(?:youtube|video)[ _#:-]+){1,2}#?[A-Za-z0-9_-]{11}$/i;

export function isPlaceholderTitle(value: string | null | undefined): boolean {
  const title = value?.trim() ?? '';
  const id = title.replace(/^#/, '');
  // A single ordinary 11-letter word is ambiguous. Require some ID-like structure without a label.
  return generic.test(title) || labelledId.test(title) ||
    (bareId.test(id) && (title !== id || (!wordlikeId.test(id) && (/[0-9_-]/.test(id) || /[a-z].*[A-Z]/.test(id) || /[A-Z].*[A-Z].*[a-z]/.test(id)))));
}

export function hasOnlyPlaceholderTitles(title: string, localized?: Record<string, string | undefined> | null): boolean {
  const titles = [title, ...Object.values(localized ?? {})].filter((s): s is string => !!s?.trim());
  return titles.length > 0 && titles.every(isPlaceholderTitle);
}

export const TITLE_EXCERPT_MAX = 3000;
export const TITLE_SUGGESTION_MAX = 160;
export const TITLE_OUTPUT_TOKENS = 256;
export interface TitleSuggestion { ar: string; en: string }
export type CaptionTitleReviewPair = Partial<TitleSuggestion>;
export interface CaptionTitleStatus {
  ready: boolean;
  suggestion?: CaptionTitleReviewPair;
  dismissed?: true;
}

export function validateTitleText(value: unknown, language: keyof TitleSuggestion) {
  if (typeof value !== 'string') return { reason: 'missing' } as const;
  const text = value.trim();
  if (!text) return { reason: 'empty' } as const;
  if (text.length > TITLE_SUGGESTION_MAX) return { reason: 'too_long' } as const;
  if (/[\p{C}\p{Zl}\p{Zp}{}⟦⟧﴿﴾<>]/u.test(text)) return { reason: 'characters' } as const;
  if (isPlaceholderTitle(text)) return { reason: 'placeholder' } as const;
  if (language === 'ar' ? !/(?=\p{L})\p{Script=Arabic}/u.test(text) || /\p{Script=Latin}/u.test(text) : !/[A-Za-z]/.test(text)) {
    return { reason: 'wrong_language' } as const;
  }
  if (language === 'ar' && text.includes('فيديو')) return { reason: 'register' } as const;
  return { text };
}

export function parseCaptionTitleReviewPair(value: unknown): CaptionTitleReviewPair | null {
  const v = value as CaptionTitleReviewPair | null;
  const ar = validateTitleText(v?.ar, 'ar').text;
  const en = validateTitleText(v?.en, 'en').text;
  return ar || en ? { ...(ar ? { ar } : {}), ...(en ? { en } : {}) } : null;
}

export function parseTitleSuggestion(value: unknown): TitleSuggestion | null {
  const pair = parseCaptionTitleReviewPair(value);
  return pair?.ar && pair.en ? { ar: pair.ar, en: pair.en } : null;
}

export function cleanTitleExcerpt(text: string): string {
  return text.replace(/\{[^{}]*\}|⟦[^⟦⟧]*⟧/g, ' ').replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export function titleExcerptIssue(text: string): 'empty_captions' | 'short_captions' | undefined {
  if (!text) return 'empty_captions';
  return /\p{L}(?:[^\p{L}]*\p{L}){3}/u.test(text) ? undefined : 'short_captions';
}

export function captionTitleExcerpt(cues: readonly { startMs: number; text: string }[]): string {
  const ordered = cues
    .map(({ startMs, text }) => ({ startMs, text: cleanTitleExcerpt(text) }))
    .filter(({ text }) => text.length > 0).sort((a, b) => a.startMs - b.startMs);
  if (!ordered.length) return '';
  const first = ordered[0]!.startMs;
  const openingEnd = first + 120_000;
  const end = ordered[ordered.length - 1]!.startMs;
  const starts = end <= openingEnd ? [first] : [first, ...[1, 2, 3, 4].map((i) => openingEnd + (end - openingEnd) * i / 4)];
  const windows = starts.map((start, i) => {
    const at = ordered.findIndex((cue) => cue.startMs >= start);
    if (at < 0) return '';
    const stop = i === 0 ? openingEnd : Math.min(Math.max(start, ordered[at]!.startMs) + 45_000, starts[i + 1] ?? Infinity);
    if (ordered[at]!.startMs > stop) return '';
    let excerpt = '';
    for (let n = at; n < ordered.length && (i === 0 || i === starts.length - 1 ? ordered[n]!.startMs <= stop : ordered[n]!.startMs < stop); n++) {
      const text = ordered[n]!.text;
      if (n > at && text === ordered[n - 1]!.text) continue;
      excerpt += (excerpt ? ' ' : '') + text;
      const limit = starts.length === 1 ? TITLE_EXCERPT_MAX : i === 0 ? 1396 : 400;
      if (excerpt.length >= limit) {
        const clipped = excerpt.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
        const wordEnd = clipped.lastIndexOf(' ');
        return excerpt[limit] && /\S/u.test(excerpt[limit]!) && wordEnd >= limit * 0.8 ? clipped.slice(0, wordEnd) : clipped;
      }
    }
    return excerpt;
  });
  return windows.filter(Boolean).join('\n');
}

export function placeholderTitleSnapshot(video: { title?: string | null; titleLocalized?: Record<string, string | undefined> | null; }): string {
  return JSON.stringify([video.title ?? null, Object.entries(video.titleLocalized ?? {}).sort(([a], [b]) => a.localeCompare(b))]);
}
