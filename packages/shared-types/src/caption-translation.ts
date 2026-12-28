/**
 * Transcript translation (AUN-CAPTIONS §5.7, P3).
 *
 * A creator asks for a caption draft in another language. The input is always their corrected
 * source draft (never raw speech-to-text), recorded as `sourceVersion`. Quran is never machine
 * translated: each Quran segment is replaced by a token `⟦Q1⟧` the model must keep verbatim, and the
 * translated draft keeps the segment as a reference. When the track is served, an accepted span
 * shows the official translation of the channel's chosen Quran Foundation edition, fetched live
 * (O7), or the Arabic text when the language has no edition.
 *
 * Cues go to the model as a JSON array of at most 6,000 characters per call with the previous 3
 * cues as read-only context. Output is checked (same ids, every token exactly once, the target
 * script, a sane length ratio). The processor retries the cues that failed, then uses the fallback
 * model for any still pending. Pure functions only: the processor runs them (captions/translate.ts).
 */
import type { CaptionCue, CaptionQuranSegment, CaptionSegment } from './captions';
import { CAPTION_LIMITS } from './captions';

/** Workers AI models (§1): DeepSeek V4.1 Flash for transcripts, falling back to Gemma 4 26B. */
export const DEEPSEEK_TRANSLATE_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
export const GEMMA_TRANSLATE_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const CAPTION_TRANSLATE_MODELS = { primary: DEEPSEEK_TRANSLATE_MODEL, fallback: GEMMA_TRANSLATE_MODEL } as const;
/** Inline titles and descriptions (§1): Gemma first (faster), DeepSeek as the fallback. */
export const INLINE_TRANSLATE_MODELS = { primary: GEMMA_TRANSLATE_MODEL, fallback: DEEPSEEK_TRANSLATE_MODEL } as const;
/** Part of every cache key: a prompt change invalidates cached translations. */
export const TRANSLATION_PROMPT_VERSION = 'tr-2026-12-03';

/** Translation providers: Workers AI by default; DeepL Pro only when an admin turned it on (O2). */
export const TRANSLATION_PROVIDERS = ['workers-ai', 'deepl'] as const;
export type TranslationProvider = (typeof TRANSLATION_PROVIDERS)[number];

export const TRANSLATE_BATCH_CHARS = 6000;
export const TRANSLATE_CONTEXT_CUES = 3;

/** Payload of MessageType.CaptionTranslate (videos queue). */
export interface CaptionTranslatePayload {
  jobId: string;
  videoId: string;
  /** The source draft's language and the version to translate */
  sourceLanguage: string;
  sourceVersion: number;
  /**
   * `published` (TA-20): the language had no draft, so the source is the copy of its published track
   * at `captions-work/<jobId>/published.vtt`. Absent or `draft`: the draft at `sourceVersion`.
   */
  source?: 'draft' | 'published';
  /** The version it translates; api-videos copied its text into the job's work folder (`source`: `published`) */
  sourceVersionId?: string;
  /** The target language (the new draft's language) */
  language: string;
  /** As in CaptionJobPayload */
  replace: boolean;
  /** The version to write, as in CaptionJobPayload */
  versionId?: string;
  requestedBy: string;
  /** The first batch this delivery translates (a long transcript takes several deliveries) */
  nextBatch: number;
  provider: TranslationProvider;
  model: string;
  fallbackModel: string;
  /** The day's caption budget (shared with transcription) when the job was queued */
  dailyBudgetUsd: number;
  /** The caption budget when the job was queued; the processor prefers the live settings */
  budget?: import('./caption-settings').CaptionBudgetSpec;
  /** Read-only context for names: the video title and the channel name */
  context?: { title?: string; channel?: string };
  requestedAt: string;
  /**
   * How many times this batch already waited because Workers AI answered "rate limit reached"
   * (processor only; absent on the first try and reset on every new batch).
   */
  rateLimitWaits?: number;
  /** Already reported waiting for its budget turn, oldest videos first (processor only; see budget-order.ts) */
  budgetTurnWait?: boolean;
  /** When it last reported that (ms) */
  turnReportedAt?: number;
  /** Which run of the job this is (the row's `attempts`): api-videos refuses the reports of an older one. Absent: an older sender */
  run?: number;
  /** Who started the job (absent from older messages: the processor reads the row's) */
  origin?: import('./caption-jobs').CaptionJobOrigin;
  /** Set on the delayed message of a job sleeping until the budget's reset (processor budget-resume.ts): it runs only if still the job's sleeper */
  sleep?: string;
}

/** The private-media key of a translate job's partial output, so a retry resumes at the failed batch. */
export const captionTranslateWorkKey = (jobId: string) => `captions-work/${jobId}/translation.json`;

// ---------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------

/** A cue as the model sees it: speech text with Quran replaced by tokens. */
export interface MaskedCue {
  id: string;
  text: string;
  /** Token → the Quran segment it stands for, in order */
  quran: Array<{ token: string; segment: CaptionQuranSegment }>;
}

const quranToken = (n: number) => `⟦Q${n}⟧`;
const TOKEN = /⟦Q\d+⟧/g;

/**
 * The cues of a source draft with each Quran segment replaced by a token. Cues that are only Quran
 * are not sent (`passthrough`): they keep their references unchanged.
 */
export function maskCues(cues: CaptionCue[]): { masked: MaskedCue[]; passthrough: Set<string> } {
  const masked: MaskedCue[] = [];
  const passthrough = new Set<string>();
  let n = 0;
  for (const cue of cues) {
    if (!cue.segments.some((s) => s.type === 'speech' && s.text.trim())) {
      passthrough.add(cue.id);
      continue;
    }
    const quran: MaskedCue['quran'] = [];
    const parts = cue.segments.map((s) => {
      if (s.type === 'speech') return s.text.replace(TOKEN, '');
      const token = quranToken(++n);
      quran.push({ token, segment: s });
      return token;
    });
    masked.push({ id: cue.id, text: parts.join(' ').replace(/[ \t]+/g, ' ').trim(), quran });
  }
  return { masked, passthrough };
}

/** Batches of at most `maxChars` characters of cue text, each with the previous cues as context. */
export function batchMaskedCues(masked: MaskedCue[], maxChars = TRANSLATE_BATCH_CHARS): Array<{ items: MaskedCue[]; context: MaskedCue[] }> {
  const batches: Array<{ items: MaskedCue[]; context: MaskedCue[] }> = [];
  let current: MaskedCue[] = [];
  let size = 0;
  let start = 0;
  masked.forEach((cue, i) => {
    const len = cue.text.length + cue.id.length + 16;
    if (current.length && size + len > maxChars) {
      batches.push({ items: current, context: masked.slice(Math.max(0, start - TRANSLATE_CONTEXT_CUES), start) });
      current = [];
      size = 0;
      start = i;
    }
    current.push(cue);
    size += len;
  });
  if (current.length) batches.push({ items: current, context: masked.slice(Math.max(0, start - TRANSLATE_CONTEXT_CUES), start) });
  return batches;
}

// ---------------------------------------------------------------------------
// Prompt and parsing
// ---------------------------------------------------------------------------

/** English names of languages for the prompt. */
const LANGUAGE_NAMES: Record<string, string> = {
  ar: 'Arabic', en: 'English', fr: 'French', es: 'Spanish', de: 'German', tr: 'Turkish', ur: 'Urdu', id: 'Indonesian', ms: 'Malay',
  fa: 'Persian', bn: 'Bengali', ru: 'Russian', zh: 'Chinese', hi: 'Hindi', it: 'Italian', pt: 'Portuguese', nl: 'Dutch', sw: 'Swahili',
  so: 'Somali', ha: 'Hausa', ps: 'Pashto', ku: 'Kurdish', bs: 'Bosnian', sq: 'Albanian', ja: 'Japanese', ko: 'Korean',
};
export const translationLanguageName = (code: string) => LANGUAGE_NAMES[code.split('-')[0]!.toLowerCase()] ?? code;

export interface TranslationPromptContext {
  title?: string;
  channel?: string;
  /** "Use these renderings" pairs (the glossary, §8) */
  glossary?: Array<{ source: string; target: string }>;
  /**
   * The text is the site's own interface or editorial copy (a staff-set field), not a creator's
   * words: the site's fixed wording applies (CLAUDE.md "Arabic word for video", wiki "Arabic glossary").
   */
  siteCopy?: boolean;
}

/** A staff-field item the model says is a Quran verse or a translation of one (refused, never translated). */
export const SITE_COPY_QURAN_MARKER = '⟦QURAN⟧';

/** The site's fixed Arabic wording, for staff-set fields (wiki "Arabic glossary", CLAUDE.md). */
export const SITE_COPY_RULES = [
  'This is the site\'s own interface or editorial text (short labels, names, descriptions): keep it as short as the source, same tone, no quotes around it.',
  'Arabic word for "video": always «مرئي» (plural «مرئيات», definite «المرئي / المرئيات», dual «مرئيان / مرئيين»), never «فيديو», «فيديوهات» or «مقاطع الفيديو». "Short"/"Shorts" (the short-video format) is «مقطع قصير / المقاطع القصيرة».',
  'Placeholders like {count}, {name} or %s and any HTML or Markdown stay exactly as written.',
  `If an item is itself a Quran verse, or a translation or paraphrase of one, do not translate it: answer its "text" as exactly ${SITE_COPY_QURAN_MARKER}.`,
] as const;

export const ISLAMIC_NAME_RULES = [
    'Honorifics: keep them. ﷺ or «صلى الله عليه وسلم» ↔ "peace be upon him (ﷺ)"; (رضي الله عنه) ↔ "(may Allah be pleased with him)".',
    'Names of prophets, companions, scholars and books in standard transliteration (Musa, not Moses). Keep digits as in the source.',
 ] as const;

/** The system rules shared by transcript and inline translation (§5.7, §8). */
export function translationSystemPrompt(from: string, to: string, ctx: TranslationPromptContext = {}): string {
  const lines = [
    `You translate ${translationLanguageName(from)} into ${translationLanguageName(to)} for an Islamic video platform.`,
    'Write in the register of a careful Islamic publication. Translate faithfully; never add, explain, summarise or answer.',
    'A numbered Quran placeholder (Q followed by digits inside brackets) stands for a quotation shown from the official text. Copy only the placeholders in that same item, once each, in order and where they belong. If the item has none, return none. Never translate, quote or invent Quran text.',
    'Keep IDs, codes, file names, URLs and e-mail addresses exactly as written (do not transliterate them); translate every other word.',
    ...ISLAMIC_NAME_RULES,
  ];
  if (ctx.siteCopy) lines.push(...SITE_COPY_RULES);
  if (ctx.glossary?.length) lines.push(`Use these renderings: ${ctx.glossary.slice(0, 60).map((g) => `${g.source} → ${g.target}`).join('; ')}.`);
  if (ctx.channel || ctx.title) lines.push(`Context (read only, do not translate): ${[ctx.channel && `channel "${ctx.channel.slice(0, 120)}"`, ctx.title && `video "${ctx.title.slice(0, 200)}"`].filter(Boolean).join(', ')}.`);
  return lines.join('\n');
}

/** The user message of one cue batch: a JSON array, plus the previous cues for context. */
export function cueBatchPrompt(batch: { items: MaskedCue[]; context: MaskedCue[]; retry?: boolean }, to: string): string {
  const context = batch.context.length ? `Previous lines, for context only (do not return them):\n${JSON.stringify(batch.context.map((c) => c.text.replace(TOKEN, ' ').replace(/[ \t]+/g, ' ').trim()))}\n\n` : '';
  const retry = batch.retry ? 'Translate every item completely and concisely. Keep each ID and Quran token verbatim. Output the complete JSON array without fences, notes, or explanations.\n' : '';
  return (
    `${context}${retry}Translate the "text" of each item into ${translationLanguageName(to)}. ` +
    'Return ONLY a JSON array with the same items in the same order, as [{"id": "...", "text": "..."}], nothing else.\n' +
    JSON.stringify(batch.items.map((c) => ({ id: c.id, text: c.text })))
  );
}

/** Finds an array in a chat answer with optional reasoning, code fences, or surrounding prose. */
export function parseJsonArray(answer: string, expectedIds: readonly string[] = []): unknown[] | null {
  const text = answer.replace(/^\s*<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/i, '');
  // Skip brackets in prose that cannot start a JSON array.
  const starts = /\[\s*(?=[\]"\[{\d-]|true\b|false\b|null\b)/g;
  const ids = new Set(expectedIds);
  let candidate: unknown[] | null = null;
  let bestScore = -1;
  for (let start = starts.exec(text); start; start = starts.exec(text)) {
    const end = jsonArrayEnd(text, start.index);
    // A cut-off array cannot supply positional cues or nested answer fragments.
    if (end < 0) return null;
    starts.lastIndex = end + 1;
    try {
      const items = JSON.parse(text.slice(start.index, end + 1)) as unknown[];
      if (!expectedIds.length) return items;
      let matchingPositions = 0;
      const matchingIds = new Set<string>();
      for (const [i, item] of items.entries()) {
        const id = (item as { id?: unknown } | null)?.id;
        if (typeof id !== 'string' || !ids.has(id)) continue;
        matchingIds.add(id);
        if (id === expectedIds[i]) matchingPositions++;
      }
      // Explicit cue IDs are stronger evidence than a positional string array.
      const score = matchingIds.size * 2 + matchingPositions + Number(items.length === expectedIds.length);
      if (score >= bestScore) {
        candidate = items;
        bestScore = score;
      }
    } catch {
      // Bracketed prose may resemble JSON without being valid.
    }
  }
  return candidate;
}

function jsonArrayEnd(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === '[') depth++;
    else if (!quoted && char === ']' && --depth === 0) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Validation (§5.7)
// ---------------------------------------------------------------------------

export const ARABIC_SCRIPT_LANGUAGES = new Set(['ar', 'ur', 'fa', 'ps', 'sd', 'ug', 'ckb', 'ku']);
const LATIN_SCRIPT_LANGUAGES = new Set(['en', 'fr', 'es', 'de', 'tr', 'id', 'ms', 'it', 'pt', 'nl', 'sw', 'so', 'ha', 'bs', 'sq']);
const LETTER = /\p{L}/gu;
const ARABIC_LETTER = /\p{Script=Arabic}/u;
const LATIN_LETTER = /\p{Script=Latin}/u;

/**
 * A word no translation changes: an ID, code, run tag, file name or URL (it has a digit or one of
 * _ - . / : @ #), or an acronym of capitals. "E2E", "46660168601-1-upload-w0", "lq9z3w", "SEO".
 */
const CODE_WORD = /^(?:(?=[^\s]*[\p{N}_\-./:@#])[^\s]+|\p{Lu}{2,})$/u;
const EDGE_PUNCTUATION = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const bareWord = (word: string) => word.replace(EDGE_PUNCTUATION, '');
const isCodeWord = (word: string) => CODE_WORD.test(bareWord(word)) && /\p{L}/u.test(word);

/**
 * The target without the code words it copied from the source (#2205). A correct Arabic title for
 * "E2E filler 46660168601-1-upload-w0 lq9z3w" keeps those codes in Latin letters, so counting them
 * made most of its letters Latin and the script check refused every answer. Only words that are
 * codes AND appear in the source are left out: an untranslated English answer still keeps its
 * ordinary words, and still fails.
 */
export function withoutCopiedCodes(target: string, source: string): string {
  const sourceCodes = new Set(source.split(/\s+/).filter(isCodeWord).map(bareWord));
  if (!sourceCodes.size) return target;
  return target.split(/(\s+)/).filter((part) => !(isCodeWord(part) && sourceCodes.has(bareWord(part)))).join('');
}

/** The text has something to translate besides Quran tokens and code words (IDs, run tags, URLs). */
export function hasTranslatableWords(text: string): boolean {
  return text.replace(TOKEN, ' ').split(/\s+/).some((word) => /\p{L}/u.test(word) && !isCodeWord(word));
}

/** The text is written in the target language's script (half its letters or more). */
export function inTargetScript(text: string, to: string, minimumLetters = 3): boolean {
  const letters = text.replace(TOKEN, '').replace(/ﷺ/g, '').match(LETTER) ?? [];
  if (letters.length < minimumLetters) return true;
  const base = to.split('-')[0]!.toLowerCase();
  const arabic = letters.filter((letter) => ARABIC_LETTER.test(letter)).length;
  if (ARABIC_SCRIPT_LANGUAGES.has(base)) return arabic / letters.length >= 0.5;
  if (LATIN_SCRIPT_LANGUAGES.has(base)) return letters.filter((letter) => LATIN_LETTER.test(letter)).length / letters.length >= 0.5;
  return arabic / letters.length < 0.5;
}

export type BatchCheck = { ok: true; texts: Map<string, string> } | { ok: false; reason: string };

const AR_EN_HONORIFICS = [
  {
    source: /ﷺ|(?<!\p{L})(?:صلى\s+الله\s+عليه\s+وسلم|عليه\s+الصلاة\s+والسلام)(?!\p{L})/gu,
    target: /(?:\(\s*)?\b(?:peace(?: and blessings(?: of Allah)?)? be upon him|may Allah bless him and grant him peace|may Allah['’]s peace and blessings be upon him)\b(?:\s*\(ﷺ\))?(?:\s*\))?/gi,
  },
  {
    source: /(?<!\p{L})عليه(?:ا|ما|م)?\s+السلام(?!\p{L})/gu,
    target: /(?:\(\s*)?\bpeace be upon (?:him|her|them|both of them)\b(?:\s*\))?/gi,
  },
  ...[
    ['عنه', 'him'],
    ['عنها', 'her'],
    ['عنهما', '(?:both of )?them'],
    ['عنهم', 'them'],
  ].map(([original, pronoun]) => ({
    source: new RegExp(`(?<!\\p{L})رضي\\s+الله\\s+${original}(?!\\p{L})`, 'gu'),
    target: new RegExp(`(?:\\(\\s*)?\\bmay Allah be pleased with ${pronoun}\\b(?:\\s*\\))?`, 'gi'),
  })),
  ...[
    ['رحمه', 'him'],
    ['رحمها', 'her'],
    ['رحمهما', '(?:both of )?them'],
    ['رحمهم', 'them'],
  ].map(([original, pronoun]) => ({
    source: new RegExp(`(?<!\\p{L})${original}\\s+الله(?!\\p{L})`, 'gu'),
    target: new RegExp(`(?:\\(\\s*)?\\bmay Allah have mercy (?:on|upon) ${pronoun}\\b(?:\\s*\\))?`, 'gi'),
  })),
  ...[
    ['حفظه', 'him'],
    ['حفظها', 'her'],
    ['حفظهم', 'them'],
  ].map(([original, pronoun]) => ({
    source: new RegExp(`(?<!\\p{L})${original}\\s+الله(?!\\p{L})`, 'gu'),
    target: new RegExp(`(?:\\(\\s*)?\\bmay Allah (?:preserve|protect) ${pronoun}\\b(?:\\s*\\))?`, 'gi'),
  })),
  {
    source: /(?<!\p{L})سبحانه\s+وتعالى(?!\p{L})/gu,
    target: /\b(?:glorified and exalted|glory be to Him, the Exalted)(?: is He)?\b/gi,
  },
  {
    source: /(?<!\p{L})تبارك\s+وتعالى(?!\p{L})/gu,
    target: /\b(?:blessed and exalted|blessed and most high)(?: is He)?\b/gi,
  },
  {
    source: /(?<!\p{L})(?:عز\s+وجل|جل\s+وعلا|جل\s+جلاله)(?!\p{L})/gu,
    target: /\b(?:(?:mighty and majestic|exalted and majestic)(?: is He)?|the Almighty and Majestic|may His majesty be exalted)\b/gi,
  },
  {
    source: /(?<!\p{L})تعالى(?!\p{L})/gu,
    target: /\b(?:(?:the )?(?:Exalted|Most High)|Exalted is He)\b/gi,
  },
];

const ARABIC_LENGTH_MARKS = /[\p{M}\p{Cf}\u0640]/gu;
const speechLength = (text: string) => text.replace(/\s+/g, ' ').trim().length;

/**
 * Minimum absolute upper bound (characters) for short cues so compact source cues (e.g. a 10-char
 * Arabic cue expanding into a natural 25–55 char English translation) do not trip length_ratio,
 * while runaway prose and longer cues stay bounded.
 */
const SHORT_CUE_MAX_CHARS = 60;
const SHORT_CUE_MIN_SRC_CHARS = 12;

const REPEATED_CHAR = /(.)\1{11,}/u;
const EDGE_WORD_PUNCT = /^[^\p{L}\p{N}ﷺ]+|[^\p{L}\p{N}ﷺ]+$/gu;

function hasConsecutiveWordLoop(words: string[]): boolean {
  // 1-word loop: 4+ consecutive identical words (e.g. "yes yes yes yes").
  for (let i = 0; i + 3 < words.length; i++) {
    const w = words[i]!;
    if (words[i + 1] === w && words[i + 2] === w && words[i + 3] === w) return true;
  }
  // Multi-word phrase loop (2..12 words): 3+ consecutive identical phrases.
  const maxSpan = Math.min(12, Math.floor(words.length / 3));
  for (let span = 2; span <= maxSpan; span++) {
    for (let i = 0; i + span * 3 <= words.length; i++) {
      let matches = true;
      for (let k = 0; k < span; k++) {
        if (words[i + k] !== words[i + span + k] || words[i + k] !== words[i + span * 2 + k]) {
          matches = false;
          break;
        }
      }
      if (matches) return true;
    }
  }
  return false;
}

/** Catches LLM repetition loops (repeated words, phrases, or characters) not present in the source. */
function hasRunawayRepetition(target: string, source: string): boolean {
  if (REPEATED_CHAR.test(target) && !REPEATED_CHAR.test(source)) return true;
  const targetWords = target.toLowerCase().split(/\s+/).map((w) => w.replace(EDGE_WORD_PUNCT, '')).filter(Boolean);
  if (targetWords.length < 4 || !hasConsecutiveWordLoop(targetWords)) return false;
  const sourceWords = source.toLowerCase().split(/\s+/).map((w) => w.replace(EDGE_WORD_PUNCT, '')).filter(Boolean);
  return !hasConsecutiveWordLoop(sourceWords);
}

/** Strips matched en↔ar honorific pairs so required expansions or contractions do not skew length checks. */
function discountPairedHonorifics(source: string, target: string, arabicSource: boolean) {
  let hasPairedHonorific = false;
  for (const pair of AR_EN_HONORIFICS) {
    const srcPattern = arabicSource ? pair.source : pair.target;
    const tgtPattern = arabicSource ? pair.target : pair.source;
    const paired = Math.min([...source.matchAll(srcPattern)].length, [...target.matchAll(tgtPattern)].length);
    if (!paired) continue;
    hasPairedHonorific = true;
    let sourceCount = 0;
    let targetCount = 0;
    source = source.replace(srcPattern, (match) => (sourceCount++ < paired ? '' : match));
    target = target.replace(tgtPattern, (match) => (targetCount++ < paired ? '' : match));
  }
  return { source, target, hasPairedHonorific };
}

type LengthPair = 'ar-en' | 'en-ar' | 'other';

/** Use one length per side for both the ratio and its bounds. */
function measureLength(source: string, target: string, pair: LengthPair) {
  if (pair === 'other') {
    const srcLen = speechLength(source);
    const outLen = speechLength(target);
    return {
      srcLen,
      outLen,
      min: srcLen < SHORT_CUE_MIN_SRC_CHARS ? 0 : srcLen * 0.4,
      max: Math.max(SHORT_CUE_MAX_CHARS, srcLen * 2.5),
    };
  }

  if (pair === 'ar-en') {
    const stripped = discountPairedHonorifics(source.replace(ARABIC_LENGTH_MARKS, ''), target, true);
    const srcLen = speechLength(stripped.source);
    const outLen = speechLength(stripped.target);
    return {
      srcLen,
      outLen,
      // A few characters of slack allow concise idioms and words that expand into an English phrase.
      min: srcLen < SHORT_CUE_MIN_SRC_CHARS ? 0 : srcLen * 0.4 - 2,
      max: Math.max(SHORT_CUE_MAX_CHARS, srcLen * 3 + (stripped.hasPairedHonorific ? 0 : Math.min(srcLen, 10))),
    };
  }

  // English → Arabic: Arabic is morphologically denser, so discount paired honorifics symmetrically
  // and allow slightly tighter compression without flagging faithful cues as truncated.
  const stripped = discountPairedHonorifics(source, target.replace(ARABIC_LENGTH_MARKS, ''), false);
  const srcLen = speechLength(stripped.source);
  const outLen = speechLength(stripped.target);
  return {
    srcLen,
    outLen,
    min: srcLen < SHORT_CUE_MIN_SRC_CHARS ? 0 : srcLen * 0.35 - 2,
    max: Math.max(SHORT_CUE_MAX_CHARS, srcLen * 2.5),
  };
}

type CueFailureReason = 'not_json' | 'length_mismatch' | 'id_mismatch' | 'token_lost' | 'token_extra' | 'token_order' | 'wrong_script' | 'empty' | 'cue_limits' | 'length_ratio';

interface CueFailure {
  reason: CueFailureReason;
  srcLen: number;
  outLen: number | null;
  ratio: number | null;
  lengthOnly?: { text: string; distance: number };
}

/** Keeps validated cues and separates length-only candidates from other failed answers. */
export function inspectTranslatedBatch(items: MaskedCue[], answer: unknown[] | null, to: string, from?: string): {
  texts: Map<string, string>;
  pending: MaskedCue[];
  failures: Map<string, CueFailure>;
  reason?: CueFailureReason;
} {
  const texts = new Map<string, string>();
  const failures = new Map<string, CueFailure>();
  const pending: MaskedCue[] = [];
  // Caption jobs supply the source language. Inline translation uses the same response shape
  // for titles and descriptions, which have their own text limits.
  const caption = from !== undefined;
  const fromBase = from?.split('-')[0]?.toLowerCase();
  const toBase = to.split('-')[0]?.toLowerCase();
  const pair: LengthPair = fromBase === 'ar' && toBase === 'en' ? 'ar-en' : fromBase === 'en' && toBase === 'ar' ? 'en-ar' : 'other';
  const batchFailure = !answer ? 'not_json' : answer.length !== items.length ? 'length_mismatch' : undefined;
  let reason: CueFailureReason | undefined = batchFailure;
  const byId = new Map<string, unknown>();
  if (batchFailure === 'length_mismatch') {
    // A missing/extra position makes positional strings ambiguous. Only unique explicit IDs are safe.
    for (const entry of answer ?? []) {
      const id = (entry as { id?: unknown } | null)?.id;
      if (typeof id === 'string') byId.set(id, byId.has(id) ? undefined : entry);
    }
  }
  for (const [i, item] of items.entries()) {
    const raw = batchFailure ? byId.get(item.id) : answer?.[i];
    const checked: { text: string } | CueFailure = raw === undefined && batchFailure
      ? { reason: batchFailure, srcLen: speechLength(item.text.replace(TOKEN, ' ')), outLen: null, ratio: null }
      : checkTranslatedCue(item, raw, to, pair, caption);
    if ('text' in checked) texts.set(item.id, checked.text);
    else {
      pending.push(item);
      failures.set(item.id, checked);
      reason ??= checked.reason;
    }
  }
  return { texts, pending, failures, reason };
}

function checkTranslatedCue(item: MaskedCue, answer: unknown, to: string, pair: LengthPair, caption: boolean): { text: string } | CueFailure {
  const raw = answer as { id?: unknown; text?: unknown } | string | null | undefined;
  const text = typeof raw === 'string' ? raw : raw?.text;
  const id = typeof raw === 'string' ? item.id : raw?.id;
  const normalized = typeof text === 'string' ? text.replace(/[\uE000\uE001]/g, '').replace(/\r\n?/g, '\n').trim() : undefined;
  // A speech-only cue has no references to restore. Remove leaked placeholders
  // before the speech checks, so none can appear in the draft.
  const clean = caption && item.quran.length === 0 && normalized && normalized.search(TOKEN) !== -1
    ? normalized.replace(TOKEN, ' ').replace(/[ \t]+/g, ' ').trim()
    : normalized;
  const source = item.text.replace(TOKEN, ' ').trim();
  const target = clean?.replace(TOKEN, ' ').trim() ?? '';
  const { srcLen, outLen, min, max } = measureLength(source, target, pair);
  const fail = (reason: CueFailureReason): CueFailure => ({
    reason, srcLen, outLen: clean === undefined ? null : outLen, ratio: clean !== undefined && srcLen > 0 ? outLen / srcLen : null,
  });
  if (id !== item.id || clean === undefined) return fail('id_mismatch');
  for (const { token } of item.quran) if (clean.split(token).length !== 2) return fail('token_lost');
  const tokens = clean.match(TOKEN) ?? [];
  if (tokens.length !== item.quran.length) return fail('token_extra');
  if (item.quran.some(({ token }, i) => tokens[i] !== token)) return fail('token_order');
  if (!inTargetScript(withoutCopiedCodes(target, source), to, caption ? 1 : 3)) return fail('wrong_script');
  if (source && !target) return fail('empty');
  if (caption) {
    if (/[\p{L}\p{N}]/u.test(source) && !/[\p{L}\p{N}]/u.test(target)) return fail('empty');
    const speech = clean.split(TOKEN).map((part) => part.trim().replace(/\n\s*\n+/g, '\n')).filter(Boolean);
    if (speech.length + tokens.length > CAPTION_LIMITS.segmentsPerCue || speech.some((part) => part.length > CAPTION_LIMITS.textChars)) return fail('cue_limits');
  }
  if (hasRunawayRepetition(target, source)) return fail('length_ratio');
  const distance = Math.max(min - outLen, outLen - max);
  if (distance > 0) return { ...fail('length_ratio'), lengthOnly: { text: clean, distance: distance / Math.max(1, srcLen) } };
  return { text: clean };
}

/** Checks the whole batch for callers that need an atomic result. */
export function checkTranslatedBatch(items: MaskedCue[], answer: unknown[] | null, to: string, from?: string): BatchCheck {
  const { texts, reason } = inspectTranslatedBatch(items, answer, to, from);
  return reason ? { ok: false, reason } : { ok: true, texts };
}

// ---------------------------------------------------------------------------
// The translated draft
// ---------------------------------------------------------------------------

/** A translated cue: the text split back around its tokens; Quran segments stay references. */
export function unmaskCue(cue: CaptionCue, masked: MaskedCue | undefined, translated: string | undefined): CaptionCue {
  if (!masked || translated === undefined) return { ...cue, segments: cue.segments.map(stripHeard) };
  const segments: CaptionSegment[] = [];
  let rest = translated;
  for (const { token, segment } of masked.quran) {
    const at = rest.indexOf(token);
    const before = at >= 0 ? rest.slice(0, at) : '';
    if (before.trim()) segments.push({ type: 'speech', text: before.trim().slice(0, CAPTION_LIMITS.textChars) });
    segments.push(stripHeard(segment));
    rest = at >= 0 ? rest.slice(at + token.length) : rest;
  }
  if (rest.trim()) segments.push({ type: 'speech', text: rest.trim().slice(0, CAPTION_LIMITS.textChars) });
  return { ...cue, segments: segments.length ? segments : cue.segments.map(stripHeard) };
}

/** What speech-to-text heard is in the source language: a translated draft doesn't keep it. */
function stripHeard(s: CaptionSegment): CaptionSegment {
  if (s.type !== 'quran' || s.heard === undefined) return s;
  const { heard: _heard, ...rest } = s;
  return rest;
}

/** Characters of a source draft's speech (the cost estimate of a translation). */
export function speechChars(cues: CaptionCue[]): number {
  let n = 0;
  for (const c of cues) for (const s of c.segments) if (s.type === 'speech') n += s.text.length;
  return n;
}

// ---------------------------------------------------------------------------
// Quran Foundation translation editions (O7)
// ---------------------------------------------------------------------------

/** A QF `translations` resource the channel or the platform picked for a language. */
export interface QuranTranslationEdition {
  /** QF resource id (Saheeh International = 20) */
  id: number;
  name: string;
  author?: string;
  /** ISO 639-1 of the edition */
  language: string;
}

/** The platform default per language until an admin changes it (O7: Saheeh International for English). */
export const DEFAULT_QURAN_TRANSLATIONS: Readonly<Record<string, QuranTranslationEdition>> = {
  en: { id: 20, name: 'Saheeh International', author: 'Saheeh International', language: 'en' },
};

const QF_ENTITIES: Readonly<Record<string, string>> = { nbsp: ' ', amp: '&', quot: '"', '#39': "'", lt: '', gt: '' };

/**
 * Removes a QF translation's footnote markers and markup: `text<sup foot_note=1>1</sup>` → `text`.
 * One linear pass (no backtracking regex): a `<sup …>…</sup>` footnote goes with its number, any
 * other tag goes, a stray `<` or `>` goes (the text ends up in a WebVTT cue), and entities are
 * decoded once at the end, so `&amp;lt;` stays text and never becomes markup.
 */
export function cleanQfTranslation(html: string): string {
  const lower = html.toLowerCase();
  let out = '';
  let i = 0;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === '<') {
      const end = html.indexOf('>', i);
      if (end < 0) break;
      const isSup = lower.startsWith('<sup', i) && /[\s>]/.test(html[i + 4] ?? '');
      if (isSup) {
        const close = lower.indexOf('</sup>', end);
        i = close < 0 ? end + 1 : close + '</sup>'.length;
      } else {
        i = end + 1;
      }
      continue;
    }
    if (ch !== '>') out += ch;
    i += 1;
  }
  return out
    .replace(/&(nbsp|amp|quot|#39|lt|gt);/g, (_, name: string) => QF_ENTITIES[name] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}
