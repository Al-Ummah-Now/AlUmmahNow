/**
 * Machine translation providers (AUN-CAPTIONS §5.7, §5.8, §10), behind one interface so tests, CI
 * and the local stack never call a paid model:
 *
 * - WorkersAiTranslator: an LLM on Workers AI (DeepSeek V4.1 Flash, Gemma 4 26B) with the shared
 *   system prompt; answers a JSON array of { id, text }.
 * - DeepLTranslator:     DeepL (optional, off by default, O2). Quran tokens travel as XML tags DeepL
 *   never translates. The key is the one a super admin set on Caption settings (sealed in SEARCH_DB
 *   service_credentials, opened in memory per job), else a bound AI_KEY_DEEPL secret. Free keys
 *   (':fx') go to api-free.deepl.com. A refused call throws DeeplError: the caller flags the admin
 *   (wrong key, month's characters used up) and falls back to Workers AI.
 * - FixtureTranslator:   deterministic text in the target script, tokens kept (tests, local stack).
 *
 * A loud guard refuses the real providers under test, CI or E2E. Quran is never sent as text: the
 * callers mask it as ⟦Qn⟧ tokens first.
 */
import {
  ARABIC_SCRIPT_LANGUAGES,
  DEEPSEEK_TRANSLATE_MODEL,
  DEEPL_NEEDS_ACTION_KEY,
  DEEPL_RETRY_HANDLER,
  cueBatchPrompt,
  deeplApiBase,
  deeplCodeForStatus,
  parseJsonArray,
  reportNeedsAction,
  resolveDeeplKey,
  translationSystemPrompt,
  type D1Database,
  type DeeplTestCode,
  type ErrorReporterEnv,
  type ExecutionContextLike,
  type MaskedCue,
  type TranslationPromptContext,
  tenantMap,
} from '@al-ummah/shared-types';
import type { Logger } from '@al-ummah/logger';
import { MODEL_CALL_MS } from '../moderation/ai';
import { within } from '../review/progress';
import { ProviderError, assertRealAiAllowed, chatText, isRateLimitMessage, tokenUsage, type AiRunner, type Usage } from '../review/provider';

export interface TranslateItem {
  id: string;
  text: string;
}

export interface Translator {
  readonly provider: 'workers-ai' | 'deepl' | 'fixture';
  /** The model's raw answer for a batch: a JSON-array-like value the caller checks. */
  translate(batch: { items: MaskedCue[]; context: MaskedCue[]; retry?: boolean }, from: string, to: string, ctx: TranslationPromptContext, model: string, usage: Usage[]): Promise<unknown[] | null>;
}

interface GuardEnv {
  NODE_ENV?: string;
  CI?: string;
  E2E_ENV?: string;
  AI_GATEWAY_ID?: string;
}

export class WorkersAiTranslator implements Translator {
  readonly provider = 'workers-ai' as const;
  private readonly gatewayId: string | undefined;
  constructor(
    private readonly ai: AiRunner,
    env: GuardEnv,
  ) {
    assertRealAiAllowed(env);
    this.gatewayId = env.AI_GATEWAY_ID || undefined;
  }

  async translate(batch: { items: MaskedCue[]; context: MaskedCue[]; retry?: boolean }, from: string, to: string, ctx: TranslationPromptContext, model: string, usage: Usage[]): Promise<unknown[] | null> {
    const chars = batch.items.reduce((n, i) => n + i.text.length, 0);
    // Even very short cues need a JSON wrapper and an ID in the completion.
    const jsonChars = batch.items.reduce((n, i) => n + i.id.length + 20, 0);
    const outputTokens = Math.ceil(chars * 1.6) + jsonChars + 400;
    let result: unknown;
    try {
      result = await within(this.ai.run(
        model,
        {
          messages: [
            { role: 'system', content: translationSystemPrompt(from, to, ctx) },
            { role: 'user', content: cueBatchPrompt(batch, to) },
          ],
          ...(model === DEEPSEEK_TRANSLATE_MODEL
            ? { reasoning_effort: 'none', max_completion_tokens: Math.min(12_288, outputTokens) }
            : { chat_template_kwargs: { enable_thinking: false }, max_tokens: Math.min(8192, outputTokens) }),
          temperature: 0.1,
        },
        this.gatewayId ? { gateway: { id: this.gatewayId } } : undefined,
      ), MODEL_CALL_MS, 'translation');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isRateLimitMessage(message)) throw new ProviderError(`${model}: ${message}`, true, true);
      throw new ProviderError(`${model}: ${message}`, !/invalid|too large|unsupported|400/i.test(message));
    }
    const t = tokenUsage(result);
    // A model that reports no usage is counted from the characters (never under-counted)
    usage.push({ model, inputUnits: t.in || Math.ceil(chars / 2) + 500, outputUnits: t.out || Math.ceil(chars / 2) });
    const completion = result as { choices?: Array<{ finish_reason?: string }> } | null;
    if (completion?.choices?.[0]?.finish_reason === 'length') return null;
    const text = chatText(result);
    return typeof text === 'string' ? parseJsonArray(text, batch.items.map((i) => i.id)) : Array.isArray(text) ? text : null;
  }
}

/** DeepL language codes (target codes need a variant for English and Portuguese). */
const deeplTarget = (lang: string) => {
  const base = lang.split('-')[0]!.toUpperCase();
  return base === 'EN' ? 'EN-US' : base === 'PT' ? 'PT-PT' : base;
};

/** One DeepL request; it answers in seconds */
const DEEPL_CALL_MS = 30_000;

/** DeepL answered with an error (the key is never in the message). */
export class DeeplError extends ProviderError {
  readonly code: DeeplTestCode;
  constructor(readonly status: number) {
    super(`deepl: ${status}`, status === 429 || status >= 500, status === 429);
    this.code = deeplCodeForStatus(status);
  }
}

export class DeepLTranslator implements Translator {
  readonly provider = 'deepl' as const;
  constructor(
    private readonly key: string,
    env: GuardEnv,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {
    assertRealAiAllowed(env);
  }

  async translate(batch: { items: MaskedCue[]; context: MaskedCue[] }, from: string, to: string, ctx: TranslationPromptContext, _model: string, usage: Usage[]): Promise<unknown[] | null> {
    const toXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/⟦(Q\d+)⟧/g, '<q id="$1"/>');
    const fromXml = (t: string) => t.replace(/<q id="(Q\d+)"\s*\/>/g, '⟦$1⟧').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const texts = batch.items.map((i) => toXml(i.text));
    const context = ctx.title || ctx.channel ? { context: [ctx.channel, ctx.title].filter(Boolean).join(' — ').slice(0, 500) } : {};
    // DeepL takes at most 50 texts and 128 KiB per request: a batch of many short cues goes in groups
    const out: string[] = [];
    for (const group of deeplGroups(texts)) {
      const body = await within(
        this.request({
          text: group,
          source_lang: from.split('-')[0]!.toUpperCase(),
          target_lang: deeplTarget(to),
          tag_handling: 'xml',
          ignore_tags: ['q'],
          ...context,
        }),
        DEEPL_CALL_MS,
        'deepl',
      ).catch((error: unknown) => {
        // No answer in time is an outage like any other: the caller goes on with Workers AI
        throw error instanceof ProviderError && !(error instanceof DeeplError) ? new DeeplError(504) : error;
      });
      usage.push({ model: 'deepl-pro', inputUnits: group.reduce((n, t) => n + t.length, 0), outputUnits: 0 });
      if (!body?.translations || body.translations.length !== group.length) return null;
      for (const t of body.translations) out.push(fromXml(t.text ?? ''));
    }
    return batch.items.map((item, i) => ({ id: item.id, text: out[i]! }));
  }

  private async request(body: Record<string, unknown>): Promise<{ translations?: Array<{ text?: string }> } | null> {
    const res = await this.fetchImpl(`${deeplApiBase(this.key)}/v2/translate`, {
      method: 'POST',
      headers: { authorization: `DeepL-Auth-Key ${this.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new DeeplError(res.status);
    return (await res.json().catch(() => null)) as { translations?: Array<{ text?: string }> } | null;
  }
}

/** DeepL's limits per request (texts and request size; the body is kept well under 128 KiB). */
export const DEEPL_MAX_TEXTS = 50;
export const DEEPL_MAX_REQUEST_CHARS = 30_000;

/** The texts in request-sized groups, in order: ≤ DEEPL_MAX_TEXTS each and ≤ DEEPL_MAX_REQUEST_CHARS (a longer single text goes alone). */
export function deeplGroups(texts: string[]): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const text of texts) {
    if (current.length && (current.length >= DEEPL_MAX_TEXTS || chars + text.length > DEEPL_MAX_REQUEST_CHARS)) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length) groups.push(current);
  return groups;
}

/** Deterministic target-script text per item, tokens kept in order (tests and the local stack). */
export class FixtureTranslator implements Translator {
  readonly provider = 'fixture' as const;
  async translate(batch: { items: MaskedCue[]; context: MaskedCue[] }, _from: string, to: string, _ctx: TranslationPromptContext, _model: string, usage: Usage[]): Promise<unknown[] | null> {
    usage.push({ model: 'fixture/translate', inputUnits: 0, outputUnits: 0 });
    const arabic = ARABIC_SCRIPT_LANGUAGES.has(to.split('-')[0]!.toLowerCase());
    return batch.items.map((item) => {
      const tokens = item.text.match(/⟦Q\d+⟧/g) ?? [];
      const words = item.text.replace(/⟦Q\d+⟧/g, '').trim();
      // About as long as the source, so the answer passes the length check like a real one
      // Each repeat is numbered so a long answer never reads as a runaway repetition loop
      const unit = arabic ? 'ترجمة تجريبية' : `Fixture ${to} translation`;
      const digits = (n: number) => (arabic ? String(n).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]!) : String(n));
      let filled = '';
      for (let n = 1; filled.length < words.length; n++) filled += `${unit} ${digits(n)} `;
      const body = words ? filled.slice(0, Math.max(words.length, unit.length)).trim() : '';
      return { id: item.id, text: [body, ...tokens].filter(Boolean).join(' ') };
    });
  }
}

export interface TranslatorEnv extends GuardEnv {
  AI?: AiRunner;
  /** Fallback DeepL key; the admin's sealed key (SEARCH_DB service_credentials) wins */
  AI_KEY_DEEPL?: string | { get(): Promise<string> };
  SEARCH_DB?: D1Database;
  INTERNAL_API_KEY?: ErrorReporterEnv['INTERNAL_API_KEY'];
  /** "fixture": never a model (local stack, E2E) */
  TRANSLATION_PROVIDER?: string;
  CAPTION_PROVIDER?: string;
}

/** The DeepL key for this job (admin's sealed key, else the bound secret), opened in memory; never kept or logged. */
export async function deeplKey(env: TranslatorEnv): Promise<string | null> {
  return (await resolveDeeplKey(env as never).catch(() => null))?.key ?? null;
}

/** Same env without any DeepL key: the Workers AI fallback never looks one up. */
export const withoutDeepl = <E extends TranslatorEnv>(env: E): E => ({ ...env, AI_KEY_DEEPL: '', SEARCH_DB: undefined });

const DEEPL_FLAG_EVERY_MS = 5 * 60_000;
const lastFlag = tenantMap<string, number>();

const DEEPL_FAILURE_COPY: Partial<Record<DeeplTestCode, { title: string; message: string }>> = {
  invalid: {
    title: 'DeepL refused the API key',
    message: 'DeepL answered 403: the key on Caption settings (or the bound AI_KEY_DEEPL secret) is wrong or was revoked. Translations use Workers AI until it works. Set a new key on Caption settings, or Retry to test it again.',
  },
  quota: {
    title: "DeepL's character limit is used up",
    message: "DeepL answered 456: this month's characters are used up. Translations use Workers AI until DeepL accepts requests again (next month, or after raising the plan's limit). Retry tests the key again.",
  },
};

/**
 * A DeepL call failed: wrong key or used-up characters flag the admin's Errors page (one item, a
 * Retry that tests the key; at most every 5 minutes per isolate). Rate limits and DeepL outages are
 * only logged. Either way the caller falls back to Workers AI.
 */
export function flagDeeplFailure(env: ErrorReporterEnv, ctx: ExecutionContextLike | undefined, logger: Logger, error: DeeplError, extra: Record<string, string> = {}): void {
  const copy = DEEPL_FAILURE_COPY[error.code];
  if (!copy) {
    logger.warn('[Captions] DeepL unavailable, using Workers AI', { status: error.status, code: error.code, ...extra });
    return;
  }
  logger.warn('[Captions] DeepL refused, using Workers AI', { status: error.status, code: error.code, ...extra });
  const now = Date.now();
  if (now - (lastFlag.get(error.code) ?? 0) < DEEPL_FLAG_EVERY_MS) return;
  lastFlag.set(error.code, now);
  reportNeedsAction('processor', env, ctx, {
    key: DEEPL_NEEDS_ACTION_KEY,
    source: 'ai',
    title: copy.title,
    message: copy.message,
    itemType: 'settings',
    itemId: 'deepl-key',
    itemUrl: '/captions-settings/deepl-key',
    retry: { kind: 'builtin', handler: DEEPL_RETRY_HANDLER },
    retryLabel: 'Test the key again',
    extra: { status: error.status, code: error.code, ...extra },
  });
}

/** Test hook: forget when DeepL was last flagged. */
export const resetDeeplFlags = () => lastFlag.clear();

/** The translator for a provider; DeepL without a key falls back to Workers AI. */
export async function translatorFor(env: TranslatorEnv, provider: 'workers-ai' | 'deepl'): Promise<Translator> {
  if (env.TRANSLATION_PROVIDER === 'fixture' || env.CAPTION_PROVIDER === 'fixture') return new FixtureTranslator();
  if (provider === 'deepl') {
    const key = await deeplKey(env);
    if (key) return new DeepLTranslator(key, env);
  }
  if (!env.AI) throw new ProviderError('AI binding missing', false);
  return new WorkersAiTranslator(env.AI, env);
}
