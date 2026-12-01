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

function parseSuggestedTitle(value: unknown, language: 'ar' | 'en'): string | undefined {
  if (typeof value !== 'string') return undefined;
  const title = value.trim();
  if (!title || title.length > TITLE_SUGGESTION_MAX ||
      /[\p{C}\p{Zl}\p{Zp}{}⟦⟧﴿﴾<>]/u.test(title) || isPlaceholderTitle(title)) return undefined;
  const valid = language === 'ar'
    ? /(?=\p{L})\p{Script=Arabic}/u.test(title) && !/\p{Script=Latin}|فيديو/u.test(title)
    : /[A-Za-z]/.test(title);
  return valid ? title : undefined;
}

export function parseCaptionTitleReviewPair(value: unknown): CaptionTitleReviewPair | null {
  const v = value as CaptionTitleReviewPair | null;
  const ar = parseSuggestedTitle(v?.ar, 'ar');
  const en = parseSuggestedTitle(v?.en, 'en');
  return ar || en ? { ...(ar ? { ar } : {}), ...(en ? { en } : {}) } : null;
}

export function parseTitleSuggestion(value: unknown): TitleSuggestion | null {
  const pair = parseCaptionTitleReviewPair(value);
  return pair?.ar && pair.en ? { ar: pair.ar, en: pair.en } : null;
}

export function captionTitleExcerpt(cues: readonly { startMs: number; text: string }[]): string {
  const ordered = cues
    .map(({ startMs, text }) => ({ startMs, text: text.replace(/\{[^{}]*\}|⟦[^⟦⟧]*⟧/g, ' ').replace(/\s+/g, ' ').trim() }))
    .filter(({ text }) => text.length > 0).sort((a, b) => a.startMs - b.startMs);
  if (!ordered.length) return '';
  const end = ordered[ordered.length - 1]!.startMs;
  const starts = end <= 120_000 ? [0] : [0, ...[1, 2, 3, 4].map((i) => 120_000 + (end - 120_000) * i / 4)];
  const windows = starts.map((start, i) => {
    const at = ordered.findIndex((cue) => cue.startMs >= start);
    if (at < 0) return '';
    const stop = i === 0 ? 120_000 : Math.min(Math.max(start, ordered[at]!.startMs) + 45_000, starts[i + 1] ?? Infinity);
    if (ordered[at]!.startMs > stop) return '';
    let excerpt = '';
    for (let n = at; n < ordered.length && (i === 0 || i === starts.length - 1 ? ordered[n]!.startMs <= stop : ordered[n]!.startMs < stop); n++) {
      const text = ordered[n]!.text;
      if (n > at && text === ordered[n - 1]!.text) continue;
      excerpt += (excerpt ? ' ' : '') + text;
      const limit = starts.length === 1 ? TITLE_EXCERPT_MAX : i === 0 ? 1396 : 400;
      if (excerpt.length >= limit) return excerpt.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    }
    return excerpt;
  });
  return windows.filter(Boolean).join('\n');
}

export function placeholderTitleSnapshot(video: { title?: string | null; titleLocalized?: Record<string, string | undefined> | null; }): string {
  return JSON.stringify([video.title ?? null, Object.entries(video.titleLocalized ?? {}).sort(([a], [b]) => a.localeCompare(b))]);
}
