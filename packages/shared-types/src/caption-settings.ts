/**
 * Captions & translation settings (admin › Content › Captions & translation; wiki AUN-CAPTIONS §10).
 *
 * One place for every setting that changes how captions are transcribed and translated, its
 * default, its bounds and its price. api-videos stores the admin's values in SEARCH_DB
 * `caption_settings`, one row per setting with who set it and when (migration 0149); the processor
 * reads the budget rows from the same table when it reserves, so a change applies to jobs already
 * queued. admin-api checks the permission and audits every change.
 */
import { CAPTION_TRANSLATE_MODELS, DEEPSEEK_TRANSLATE_MODEL, GEMMA_TRANSLATE_MODEL } from './caption-translation';
import { SUPPORTED_SUBTITLE_LANGUAGES } from './subtitle';

/** Speech-to-text models an admin may choose, with Workers AI's list price per audio minute (USD, checked 2026-12-06). */
export const CAPTION_ASR_MODELS = [
  { id: '@cf/openai/whisper-large-v3-turbo', name: 'Whisper large-v3-turbo', usdPerAudioMinute: 0.000513 },
  { id: '@cf/openai/whisper', name: 'Whisper (base)', usdPerAudioMinute: 0.00045 },
] as const;
export const CAPTION_ASR_DEFAULT_MODEL = CAPTION_ASR_MODELS[0].id;

/** Translation models an admin may choose, with Workers AI's list price per million tokens (USD in / out). */
export const CAPTION_TRANSLATE_MODEL_CHOICES = [
  { id: DEEPSEEK_TRANSLATE_MODEL, name: 'DeepSeek V4.1 Flash', usdPerMInput: 0.3, usdPerMOutput: 1.2 },
  { id: GEMMA_TRANSLATE_MODEL, name: 'Gemma 4 26B', usdPerMInput: 0.1, usdPerMOutput: 0.3 },
] as const;

/** DeepL API Pro: USD per million characters translated (processor pricing `deepl-pro`). */
export const DEEPL_USD_PER_M_CHARS = 27.5;

/** Upper bound of the monthly caption budget (USD). */
export const CAPTION_MONTHLY_BUDGET_MAX_USD = 10_000;
/** Upper bound of the monthly inline-translation budget (USD). */
export const INLINE_MONTHLY_BUDGET_MAX_USD = 200;
/** Upper bound of the inline fair-use limit (texts per user per UTC day). */
export const INLINE_DAILY_ITEMS_MAX = 10_000;

/**
 * How much of a monthly budget one UTC day may spend: 1/`n` of it, or `null` for no daily limit
 * (only the month's total is capped). 30 is the default: a busy day can't spend the month.
 */
export type CaptionBudgetDailyShare = number | null;
export const CAPTION_BUDGET_DAILY_SHARE_DEFAULT = 30;
/** The choices the admin page offers; any whole number 1–31 is accepted. */
export const CAPTION_BUDGET_DAILY_SHARES: readonly CaptionBudgetDailyShare[] = [30, 15, 7, null];
export const isCaptionBudgetDailyShare = (v: unknown): v is CaptionBudgetDailyShare => v === null || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 31);

/** Today's allowance of a monthly budget under a daily share (the whole month's budget when there is no daily limit). */
export function dailyAllowanceUsd(monthlyUsd: number, share: CaptionBudgetDailyShare): number {
  return share === null ? monthlyUsd : Math.round((monthlyUsd / share) * 10_000) / 10_000;
}

/** The budget a job carries and the processor enforces (live settings win; see moderation/budget.ts there). */
export interface CaptionBudgetSpec {
  monthlyBudgetUsd: number;
  /** 1/n per UTC day; null = monthly cap only */
  dailyShare: CaptionBudgetDailyShare;
}

/** Most translation languages one video may have, unless the admin changes it. */
export const CAPTION_MAX_LANGUAGES_PER_VIDEO_DEFAULT = 10;
export const CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS = { min: 1, max: 40 } as const;

/**
 * Auto-transcription's optional length limit (an admin's choice; null = no limit, the default).
 * Nothing else limits a video's length: a long video runs chunk by chunk and waits for the caption
 * budget when it is spent, over as many days as it takes.
 */
export const CAPTION_AUTO_MAX_VIDEO_MINUTES_DEFAULT: number | null = null;
/** The smallest limit an admin may set; there is no largest. */
export const CAPTION_AUTO_MAX_VIDEO_MINUTES_MIN = 1;

/** Fixed by the audio format the review and the media transcoder share (16 kHz mono MP3 chunks). */
export const CAPTION_AUDIO_CHUNK_MINUTES = 10;
/** Queue deliveries per job step before it fails and flags the admin (videos queue: 3 retries). */
export const CAPTION_JOB_ATTEMPTS = 4;

/** The language of the speech in an automatic transcription: Whisper detects it, or always this one. */
export type CaptionSourceLanguage = 'auto' | string;

export interface CaptionTargetLanguage {
  code: string;
  /** Translated automatically after a machine transcript or an import; otherwise only when someone asks */
  auto: boolean;
}

/** Every target language offered by default, in the order Studio shows them; none automatic. */
export const CAPTION_DEFAULT_TARGET_LANGUAGES: CaptionTargetLanguage[] = SUPPORTED_SUBTITLE_LANGUAGES.map((l) => ({ code: l.code, auto: false }));
export const CAPTION_LANGUAGE_CODES: readonly string[] = SUPPORTED_SUBTITLE_LANGUAGES.map((l) => l.code);

/** The settings (api-videos `readCaptionSettings`). */
export interface CaptionSettings {
  monthlyBudgetUsd: number;
  /** Applies to the caption budget and the inline-translation budget alike */
  budgetDailyShare: CaptionBudgetDailyShare;
  /** The speech-to-text model */
  model: string;
  transcription: {
    /** Transcribe each new upload or import when it finishes processing (platform-paid) */
    autoTranscribe: boolean;
    sourceLanguage: CaptionSourceLanguage;
    /** Automatic transcription skips longer videos; null = no limit */
    maxVideoMinutes: number | null;
  };
  /** Transcript translation (§5.7, §10): Workers AI models; DeepL only when an admin turned it on (O2) */
  translation: {
    enabled: boolean;
    model: string;
    fallbackModel: string;
    deepl: boolean;
    /** Target languages DeepL is used for; empty = every language it supports */
    deeplLanguages: string[];
    /** The languages captions may be translated into, in Studio's order */
    languages: CaptionTargetLanguage[];
    /** Most translation languages one video may have (every path: Studio, the importer, automatic) */
    maxLanguagesPerVideo: number;
  };
  /** Inline title/description translation (§5.8): free on every tier, fair use per day (O5), budget backstop */
  inline: {
    enabled: boolean;
    /** Texts one user may translate per UTC day (cache hits don't count) */
    dailyItems: number;
    /** The month's budget for inline and viewer-side translation, spent under `budgetDailyShare` */
    monthlyBudgetUsd: number;
  };
  /** Viewer-side translated titles (§5.9, O6 / P4) */
  viewerTitles: { enabled: boolean };
  /** Viewers download captions from the player; off by default (owner decision 2026-11-22) */
  viewerDownload: { enabled: boolean };
}

/** Where a value comes from: the code default, an admin (D1 row), the old settings file, the Features page or the environment. */
export type CaptionSettingSource =
  | { kind: 'default' }
  | { kind: 'admin'; by: string | null; at: string }
  | { kind: 'legacy'; at: string | null }
  | { kind: 'feature'; key: string }
  | { kind: 'environment'; name: string };

/** Each editable setting's dotted path (one D1 row each). */
export const CAPTION_SETTING_PATHS = [
  'monthlyBudgetUsd',
  'budgetDailyShare',
  'model',
  'transcription.autoTranscribe',
  'transcription.sourceLanguage',
  'transcription.maxVideoMinutes',
  'translation.enabled',
  'translation.model',
  'translation.fallbackModel',
  'translation.deepl',
  'translation.deeplLanguages',
  'translation.languages',
  'translation.maxLanguagesPerVideo',
  'inline.enabled',
  'inline.dailyItems',
  'inline.monthlyBudgetUsd',
  'viewerTitles.enabled',
  'viewerDownload.enabled',
] as const;
export type CaptionSettingPath = (typeof CAPTION_SETTING_PATHS)[number];

export function defaultCaptionSettings(env: { ENVIRONMENT?: string }): CaptionSettings {
  const production = env.ENVIRONMENT === 'production';
  return {
    monthlyBudgetUsd: production ? 100 : 5,
    budgetDailyShare: CAPTION_BUDGET_DAILY_SHARE_DEFAULT,
    model: CAPTION_ASR_DEFAULT_MODEL,
    transcription: { autoTranscribe: false, sourceLanguage: 'auto', maxVideoMinutes: CAPTION_AUTO_MAX_VIDEO_MINUTES_DEFAULT },
    translation: {
      enabled: true,
      model: CAPTION_TRANSLATE_MODELS.primary,
      fallbackModel: CAPTION_TRANSLATE_MODELS.fallback,
      deepl: false,
      deeplLanguages: [],
      languages: CAPTION_DEFAULT_TARGET_LANGUAGES.map((l) => ({ ...l })),
      maxLanguagesPerVideo: CAPTION_MAX_LANGUAGES_PER_VIDEO_DEFAULT,
    },
    inline: { enabled: true, dailyItems: 100, monthlyBudgetUsd: production ? 20 : 2 },
    // P4/O6 pending the owner: on by default, labelled, each channel can opt out
    viewerTitles: { enabled: true },
    viewerDownload: { enabled: false },
  };
}

export const captionSettingAt = (settings: CaptionSettings, path: CaptionSettingPath): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), settings);

export function withCaptionSetting(settings: CaptionSettings, path: CaptionSettingPath, value: unknown): CaptionSettings {
  const next = structuredClone(settings) as unknown as Record<string, Record<string, unknown>>;
  const [a, b] = path.split('.') as [string, string | undefined];
  if (b === undefined) (next as Record<string, unknown>)[a] = value;
  else next[a] = { ...next[a], [b]: value };
  return next as unknown as CaptionSettings;
}

const ASR_IDS = new Set<string>(CAPTION_ASR_MODELS.map((m) => m.id));
const TRANSLATE_IDS = new Set<string>(CAPTION_TRANSLATE_MODEL_CHOICES.map((m) => m.id));
const LANGS = new Set(CAPTION_LANGUAGE_CODES);
const DEEPL_LANG = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const money = (max: number) => (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
const whole = (min: number, max: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

/** Checks one value; returns it normalised, or an error code the page shows next to the field. */
export function checkCaptionSetting(path: CaptionSettingPath, value: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  switch (path) {
    case 'monthlyBudgetUsd':
      return money(CAPTION_MONTHLY_BUDGET_MAX_USD)(value) ? { ok: true, value } : bad('budget_range');
    case 'inline.monthlyBudgetUsd':
      return money(INLINE_MONTHLY_BUDGET_MAX_USD)(value) ? { ok: true, value } : bad('budget_range');
    case 'budgetDailyShare':
      return isCaptionBudgetDailyShare(value) ? { ok: true, value } : bad('daily_share');
    case 'model':
      return typeof value === 'string' && ASR_IDS.has(value) ? { ok: true, value } : bad('unknown_model');
    case 'translation.model':
    case 'translation.fallbackModel':
      return typeof value === 'string' && TRANSLATE_IDS.has(value) ? { ok: true, value } : bad('unknown_model');
    case 'transcription.sourceLanguage':
      return value === 'auto' || (typeof value === 'string' && LANGS.has(value)) ? { ok: true, value } : bad('unsupported_language');
    case 'transcription.maxVideoMinutes':
      return value === null || whole(CAPTION_AUTO_MAX_VIDEO_MINUTES_MIN, Number.MAX_SAFE_INTEGER)(value) ? { ok: true, value } : bad('minutes_range');
    case 'translation.maxLanguagesPerVideo':
      return whole(CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS.min, CAPTION_MAX_LANGUAGES_PER_VIDEO_BOUNDS.max)(value) ? { ok: true, value } : bad('languages_range');
    case 'inline.dailyItems':
      return whole(0, INLINE_DAILY_ITEMS_MAX)(value) ? { ok: true, value } : bad('items_range');
    case 'translation.deeplLanguages': {
      if (!Array.isArray(value) || value.length > 40 || !value.every((l) => typeof l === 'string' && DEEPL_LANG.test(l.toLowerCase()))) return bad('unsupported_language');
      return { ok: true, value: [...new Set(value.map((l: string) => l.toLowerCase()))] };
    }
    case 'translation.languages': {
      if (!Array.isArray(value) || value.length > CAPTION_LANGUAGE_CODES.length) return bad('unsupported_language');
      const seen = new Set<string>();
      const out: CaptionTargetLanguage[] = [];
      for (const item of value) {
        const code = (item as CaptionTargetLanguage | null)?.code;
        const auto = (item as CaptionTargetLanguage | null)?.auto;
        if (typeof code !== 'string' || !LANGS.has(code) || !isBool(auto)) return bad('unsupported_language');
        if (seen.has(code)) return bad('duplicate_language');
        seen.add(code);
        out.push({ code, auto });
      }
      return { ok: true, value: out };
    }
    default:
      return isBool(value) ? { ok: true, value } : bad('not_boolean');
  }
}

/** A stored value read back: invalid (an older shape, a hand edit) is skipped so the default applies. */
export function readCaptionSettingValue(path: CaptionSettingPath, raw: unknown): { ok: true; value: unknown } | { ok: false } {
  const checked = checkCaptionSetting(path, raw);
  return checked.ok ? checked : { ok: false };
}

/** The leaf values of a (partial) settings object, by path; unknown keys are ignored. */
export function captionSettingsPatchPaths(patch: unknown): Array<[CaptionSettingPath, unknown]> {
  if (!patch || typeof patch !== 'object') return [];
  const out: Array<[CaptionSettingPath, unknown]> = [];
  for (const path of CAPTION_SETTING_PATHS) {
    const [a, b] = path.split('.') as [string, string | undefined];
    const top = (patch as Record<string, unknown>)[a];
    if (b === undefined) {
      if (top !== undefined) out.push([path, top]);
    } else if (top && typeof top === 'object' && (top as Record<string, unknown>)[b] !== undefined) {
      out.push([path, (top as Record<string, unknown>)[b]]);
    }
  }
  return out;
}

/** The languages translated automatically, in the admin's order. */
export const autoTranslateLanguages = (settings: Pick<CaptionSettings, 'translation'>) => settings.translation.languages.filter((l) => l.auto).map((l) => l.code);
/** Whether captions may be translated into `language` (it is on the admin's list). */
export const isOfferedTargetLanguage = (settings: Pick<CaptionSettings, 'translation'>, language: string) => settings.translation.languages.some((l) => l.code === language);
