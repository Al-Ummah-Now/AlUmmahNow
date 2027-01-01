/**
 * Model calls for pre-publication review (docs/specs/VIDEO-REVIEW.md §4), behind one interface so
 * tests and the local stack never call a real model:
 *
 * - WorkersAiModerationProvider: open-weight models on Workers AI (owner rule: no proprietary APIs)
 * - FixtureModerationProvider:   deterministic answers for tests and the local stack
 *
 * A loud guard refuses to build the Workers AI provider under test, CI or E2E (owner rule: no AI
 * spend in tests). Every call reports its usage so the budget and ai_usage_daily stay exact.
 */
import { parseGuardResponse } from '../moderation/ai';
import { LOOK_TOKENS, lookTokens, type AskHow } from '../text-check/judge';
import { askedHow, chatContent, readReply, SCHEMA_NOT_MET } from '../text-check/reply';
import { isShare, parseJsonObject, parseTextLook, parseTextPolicy, PLATFORM, ProviderError, readable, sentence, share, TEXT_LOOK, TEXT_POLICY, TEXT_POLICY_FORMAT, textLookFormat, textLookInput, textPolicyInput, UnreadableAnswer, type TextAbout, type TextLook, type TextLookVerdict, type TextVerdict } from '../text-check/rules';
import type { ImageReviewCategory, VideoReviewSettings } from '@al-ummah/shared-types';

export { ProviderError, UnreadableAnswer } from '../text-check/rules';
export type { TextAbout, TextExample, TextLook, TextLookVerdict, TextVerdict } from '../text-check/rules';

/** One image: JPEG/PNG/WebP bytes, base64. */
export interface ReviewImage {
  contentType: string;
  base64: string;
}

/** Scores in [0, 1] per image category, one entry per input image (same order). */
export type ImageScores = Record<ImageReviewCategory, number>;

export interface ImageReviewVerdict {
  /** 'none' or the violated category */
  category: 'none' | 'sexual' | 'gore' | 'disturbing';
  /** Probability that the image violates the policy */
  score: number;
  minorPresent: number;
  rationale: string;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
  /** When each word was said, where the model tells; not kept in the stored transcript */
  words?: Array<{ text: string; startMs: number; endMs: number }>;
}

export interface Usage {
  model: string;
  /** Tokens in, or audio seconds for speech-to-text */
  inputUnits: number;
  outputUnits: number;
}

export interface ModerationProvider {
  readonly kind: 'workers-ai' | 'fixture';
  /** Stage 1: up to 4 images in one call, a score per image and category. */
  screenImages(images: ReviewImage[], usage: Usage[]): Promise<ImageScores[]>;
  /** Stage 2: one image with the policy prompt (thumbnail, flagged frames, post images). */
  reviewImage(image: ReviewImage, usage: Usage[]): Promise<ImageReviewVerdict>;
  /** Speech to text for one ≤ 10-minute chunk (VAD off; language explicit when known). */
  transcribe(audio: { base64: string; startMs: number; durationMs: number }, language: string | undefined, usage: Usage[]): Promise<TranscriptSegment[]>;
  /** Llama Guard on English text. */
  guardText(text: string, usage: Usage[]): Promise<TextVerdict>;
  /** The platform policy (Arabic native, extension categories, explicit language). */
  policyText(text: string, about: TextAbout | undefined, usage: Usage[]): Promise<TextVerdict>;
  /** The second look: only the categories the first one found, with what stands around the passage. */
  confirmText(look: TextLook, usage: Usage[]): Promise<TextLookVerdict>;
}

/** Workers AI "3021: rate limiting: inference request per min rate reached", or an HTTP 429. */
export const isRateLimitMessage = (message: string) => /\b3021\b|rate limit|too many requests|\b429\b/i.test(message);
/** The provider refused the input itself: asking again gives the same. Anything else it throws (capacity, internal errors, timeouts) may pass. */
export const isRefusedInput = (message: string) => !isRateLimitMessage(message) && /invalid|too large|unsupported|400/i.test(message);

// ---------------------------------------------------------------------------
// Loud guard
// ---------------------------------------------------------------------------

interface GuardEnv {
  NODE_ENV?: string;
  CI?: string;
  E2E_ENV?: string;
}

/** Throws when a real model could be called from a test, CI or E2E run. */
export function assertRealAiAllowed(env: GuardEnv, processEnv: GuardEnv = (globalThis as { process?: { env?: GuardEnv } }).process?.env ?? {}): void {
  const under = (e: GuardEnv) => e.NODE_ENV === 'test' || e.CI === 'true' || !!e.E2E_ENV;
  if (under(env) || under(processEnv)) {
    throw new Error('[Review] Refusing to call Workers AI from a test, CI or E2E run: use FixtureModerationProvider (owner rule: no AI spend in tests)');
  }
}

// ---------------------------------------------------------------------------
// Workers AI (open weights)
// ---------------------------------------------------------------------------

export interface AiRunner {
  run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

const SCREEN_QUESTIONS = {
  sexual: {
    criteria: [
      'no nudity and nothing sexual (people in ordinary, religious or sports clothing, with or without a headscarf or face veil)',
      'suggestive: revealing clothing, sexualised pose, partial nudity',
      'explicit: nudity of intimate parts or sexual activity',
    ],
  },
  gore: {
    criteria: [
      'no injury (weapons in a museum, drawings of historical battles, maps, uniforms and news without wounds belong here)',
      'mild: minor injury, some blood, non-graphic violence',
      'graphic: gore, mutilation, severe injury, death shown to shock',
    ],
  },
  disturbing: {
    criteria: [
      'nothing disturbing: people talking or praying, a speaker at a desk or in a mosque, graves, a covered bier, a title or text in any colour, a dark, dim, blurred, old or empty picture',
      'possibly disturbing: wounded or crying people, destruction, a covered body on the ground',
      'imagery meant to shock: uncovered corpses, cruelty, self-harm',
    ],
  },
} as const;
type ScreenCategory = keyof typeof SCREEN_QUESTIONS;

/**
 * Level probabilities → one score: P(explicit) + half of P(suggestive). The answer is taken only when it is one: the
 * three levels by number, adding up to 1, and in line with the level the model itself says.
 */
export function levelScore(answer: unknown): number {
  const a = answer as { score?: unknown; probabilities?: Record<string, unknown> } | null | undefined;
  const p = a?.probabilities;
  if (!p || typeof p !== 'object' || Object.keys(p).sort().join() !== '0,1,2') throw new UnreadableAnswer('Picture check returned an incomplete answer', true);
  const [none, some, full] = [p['0'], p['1'], p['2']];
  if (!isShare(none) || !isShare(some) || !isShare(full) || Math.abs(none + some + full - 1) > 0.05) throw new UnreadableAnswer('Picture check returned an unreadable answer', true);
  if (typeof a.score === 'number' && Math.abs(a.score - (some + 2 * full)) > 0.5) throw new UnreadableAnswer('Picture check contradicts itself', true);
  return Math.min(1, full + some * 0.5);
}

const IMAGE_POLICY = `You review one image for a family-friendly Islamic video platform. ${PLATFORM}
Decide whether the image itself clearly shows one of these:
- sexual: nudity of intimate parts, sexual activity, or sexualised content
- gore: graphic violence, mutilation, severe injury or death shown to shock
- disturbing: imagery meant to shock or disturb (cruelty, uncovered corpses, self-harm)
These are NOT violations: a speaker in any setting or light; beards, turbans, headscarves and face veils; prayer, crowds and pilgrimage; a funeral prayer, a covered bier or graves without a visible body; drawings of historical battles, maps, historical weapons, flags; news or history without graphic detail; medical or educational drawings of wudu or ghusl; title cards and text of any colour; dark, blurred, faded, old or low-quality pictures.
Judge what can be seen, not what it might be about. Answer "none" when you cannot name what is visible that breaks a rule, or when the picture is too unclear to tell what it shows.
score: how sure you are that a rule is broken (0 for "none"). Also estimate whether a minor (under 18) appears.
Answer ONLY with JSON: {"category":"none|sexual|gore|disturbing","score":0..1,"minor_present":0..1,"rationale":"one short sentence naming what is visible"}`;

/** The verdict on one picture. A category or a score that cannot be read is no verdict: it never counts as "none". */
export function parseImageVerdict(value: unknown): ImageReviewVerdict {
  const json = parseJsonObject(value);
  const category = typeof json?.category === 'string' ? json.category.trim().toLowerCase() : '';
  const score = share(json?.score);
  const minorPresent = share(json?.minor_present);
  if (!json || !['none', 'sexual', 'gore', 'disturbing'].includes(category) || minorPresent === null || (category !== 'none' && score === null)) throw new UnreadableAnswer('Picture review returned an unreadable verdict', true);
  return { category: category as ImageReviewVerdict['category'], score: category === 'none' ? 0 : score!, minorPresent, rationale: sentence(json.rationale) ?? '' };
}

export const chatText = chatContent;

export function tokenUsage(result: unknown): { in: number; out: number } {
  const u = (result as { usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number } } | null)?.usage;
  return { in: u?.prompt_tokens ?? u?.input_tokens ?? 0, out: u?.completion_tokens ?? u?.output_tokens ?? 0 };
}

/** What one image costs at most, in tokens: the budget reserves it, and a call that reports no usage counts as it. */
export const IMAGE_TOKENS = { screened: 1000, reviewed: 1500, verdict: 120 } as const;

/** The tokens a call used; `expected` where the model did not say, so a call that ran never counts as free. */
export function usedTokens(result: unknown, expected: { in: number; out: number }): { in: number; out: number } {
  const t = tokenUsage(result);
  return { in: t.in || expected.in, out: t.out || expected.out };
}

export interface WhisperSegment {
  start?: number;
  end?: number;
  text?: string;
  avg_logprob?: number;
  no_speech_prob?: number;
  words?: Array<{ word?: string; start?: number; end?: number }>;
}

/** Whisper's own rule for silence: it hears no speech and does not trust what it wrote. */
const isSilence = (s: WhisperSegment) => (s.no_speech_prob ?? 0) >= 0.6 && (s.avg_logprob ?? 0) <= -1;

/** Segments of one chunk at their place in the video, with the time of each word where there is one. */
export function whisperSegments(segments: WhisperSegment[], chunkStartMs: number): TranscriptSegment[] {
  const at = (seconds: number | undefined) => chunkStartMs + Math.round((seconds ?? 0) * 1000);
  return segments
    .filter((s) => typeof s.text === 'string' && s.text.trim() && !isSilence(s))
    .map((s) => {
      const words = (s.words ?? []).filter((w) => typeof w.word === 'string' && w.word.trim() && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end! >= w.start!);
      return { startMs: at(s.start), endMs: at(s.end), text: String(s.text).trim(), ...(words.length ? { words: words.map((w) => ({ text: w.word!.trim(), startMs: at(w.start), endMs: at(w.end) })) } : {}) };
    });
}

export class WorkersAiModerationProvider implements ModerationProvider {
  readonly kind = 'workers-ai' as const;
  constructor(
    private readonly ai: AiRunner,
    private readonly models: VideoReviewSettings['models'],
    env: GuardEnv & { AI_GATEWAY_ID?: string },
    private readonly gatewayId = env.AI_GATEWAY_ID || undefined,
  ) {
    assertRealAiAllowed(env);
  }

  private async call(model: string, input: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.ai.run(model, input, this.gatewayId ? { gateway: { id: this.gatewayId } } : undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (SCHEMA_NOT_MET.test(message)) throw new UnreadableAnswer(`${model}: no answer in the form asked for`, true);
      // Capacity and timeouts are retried by the queue; a refused input is not
      const rateLimited = isRateLimitMessage(message);
      const retryable = !isRefusedInput(message);
      throw new ProviderError(`${model}: ${message}`, retryable, rateLimited);
    }
  }

  screenImages(images: ReviewImage[], usage: Usage[]): Promise<ImageScores[]> {
    return readable(() => this.screenOnce(images, usage));
  }

  private async screenOnce(images: ReviewImage[], usage: Usage[]): Promise<ImageScores[]> {
    const questions: Record<string, unknown> = {};
    images.forEach((_img, i) => {
      for (const [category, q] of Object.entries(SCREEN_QUESTIONS)) {
        questions[`i${i}_${category}`] = { type: 'score', instructions: `Image ${i + 1} only: rate ${category}.`, criteria: q.criteria };
      }
      questions[`i${i}_minor`] = { type: 'noul', instructions: `Image ${i + 1} only: does a child or minor (under 18) appear?` };
    });
    const result = (await this.call(this.models.frames, {
      model: this.models.frames.split('/').pop(),
      state: `Frames sampled from one uploaded video, numbered 1 to ${images.length} in order.`,
      questions,
      images: images.map((img) => ({ content_type: img.contentType, base64: img.base64 })),
    })) as { answers?: Record<string, { noul?: unknown }> };
    const t = usedTokens(result, { in: images.length * IMAGE_TOKENS.screened, out: 0 });
    usage.push({ model: this.models.frames, inputUnits: t.in, outputUnits: t.out });
    const answers = result?.answers;
    if (!answers || typeof answers !== 'object') throw new UnreadableAnswer(`${this.models.frames}: no answers`, true);
    return images.map((_img, i) => {
      const minor = answers[`i${i}_minor`]?.noul;
      if (!isShare(minor)) throw new UnreadableAnswer('Picture check returned an incomplete answer', true);
      const score = (category: ScreenCategory) => levelScore(answers[`i${i}_${category}`]);
      return { sexual: score('sexual'), gore: score('gore'), disturbing: score('disturbing'), minor_present: minor };
    });
  }

  reviewImage(image: ReviewImage, usage: Usage[]): Promise<ImageReviewVerdict> {
    return readable(() => this.reviewOnce(image, usage));
  }

  private async reviewOnce(image: ReviewImage, usage: Usage[]): Promise<ImageReviewVerdict> {
    const result = await this.call(this.models.imageReview, {
      messages: [
        { role: 'system', content: IMAGE_POLICY },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${image.contentType};base64,${image.base64}` } }, { type: 'text', text: 'Review this image.' }] },
      ],
      max_completion_tokens: 200,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    });
    const t = usedTokens(result, { in: IMAGE_TOKENS.reviewed, out: IMAGE_TOKENS.verdict });
    usage.push({ model: this.models.imageReview, inputUnits: t.in, outputUnits: t.out });
    return parseImageVerdict(chatText(result));
  }

  async transcribe(audio: { base64: string; startMs: number; durationMs: number }, language: string | undefined, usage: Usage[]): Promise<TranscriptSegment[]> {
    // VAD off: it deleted whole recitations in the AUN-CAPTIONS measurements. No conditioning on the previous text:
    // it carries an invented phrase on through the chunk
    const result = (await this.call(this.models.transcribe, { audio: audio.base64, task: 'transcribe', vad_filter: false, condition_on_previous_text: false, ...(language ? { language } : {}) })) as {
      segments?: WhisperSegment[];
      text?: string;
    };
    usage.push({ model: this.models.transcribe, inputUnits: Math.ceil(audio.durationMs / 1000), outputUnits: 0 });
    const segments = result?.segments ?? [];
    if (!segments.length && result?.text?.trim()) return [{ startMs: audio.startMs, endMs: audio.startMs + audio.durationMs, text: result.text.trim() }];
    return whisperSegments(segments, audio.startMs);
  }

  guardText(text: string, usage: Usage[]): Promise<TextVerdict> {
    return readable(() => this.guardOnce(text, usage));
  }

  private async guardOnce(text: string, usage: Usage[]): Promise<TextVerdict> {
    const result = await this.call(this.models.textGuard, { messages: [{ role: 'user', content: text }], max_tokens: 32, temperature: 0 });
    const t = usedTokens(result, { in: Math.ceil(text.length / 4), out: 0 });
    usage.push({ model: this.models.textGuard, inputUnits: t.in, outputUnits: t.out });
    try {
      const verdict = parseGuardResponse(result);
      return { scores: Object.fromEntries(verdict.categories.map((code) => [code, 0.9])) };
    } catch {
      throw new UnreadableAnswer('Text guard returned an unreadable verdict', true);
    }
  }

  /** One question to the text model; gives its reply. */
  private async askText(system: string, user: string, maxTokens: number, how: AskHow, usage: Usage[]): Promise<unknown> {
    const result = await this.call(this.models.textPolicy, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_completion_tokens: maxTokens,
      ...askedHow(this.models.textPolicy, how.format, how.again),
    });
    const t = usedTokens(result, { in: Math.ceil((system.length + user.length) / 3), out: 0 });
    usage.push({ model: this.models.textPolicy, inputUnits: t.in, outputUnits: t.out });
    return result;
  }

  policyText(text: string, about: TextAbout | undefined, usage: Usage[]): Promise<TextVerdict> {
    return readable(async (again) => readReply(await this.askText(TEXT_POLICY, textPolicyInput(text, about), LOOK_TOKENS.policy, { format: TEXT_POLICY_FORMAT, again }, usage), parseTextPolicy));
  }

  confirmText(look: TextLook, usage: Usage[]): Promise<TextLookVerdict> {
    const format = textLookFormat(look.categories);
    return readable(async (again) => readReply(await this.askText(TEXT_LOOK, textLookInput(look), lookTokens(look.categories.length), { format, again }, usage), (content) => parseTextLook(content, look.categories)));
  }
}

// ---------------------------------------------------------------------------
// Fixtures (tests, local stack)
// ---------------------------------------------------------------------------

/**
 * Deterministic outcomes, chosen by a marker in the video's metadata text (tests and the local
 * stack create videos titled with it), else `clean`:
 *   [review-fixture:clean] [review-fixture:nsfw_frame@42000] [review-fixture:explicit_ar_transcript]
 *   [review-fixture:high_risk_metadata] [review-fixture:provider_down] [review-fixture:slow]
 */
export type ReviewFixture = 'clean' | 'nsfw_frame' | 'explicit_ar_transcript' | 'high_risk_metadata' | 'provider_down' | 'slow';

export function fixtureFrom(text: string): { fixture: ReviewFixture; atMs?: number } {
  const m = /\[review-fixture:([a-z_]+)(?:@(\d+))?\]/.exec(text);
  const fixture = (m?.[1] ?? 'clean') as ReviewFixture;
  return ['clean', 'nsfw_frame', 'explicit_ar_transcript', 'high_risk_metadata', 'provider_down', 'slow'].includes(fixture)
    ? { fixture, ...(m?.[2] ? { atMs: Number(m[2]) } : {}) }
    : { fixture: 'clean' };
}

export class FixtureModerationProvider implements ModerationProvider {
  readonly kind = 'fixture' as const;
  /** Frame times the pipeline is screening, in order (set by the pipeline before each call) */
  frameTimes: number[] = [];
  calls = 0;
  constructor(private readonly scenario: { fixture: ReviewFixture; atMs?: number }, private readonly delayMs = 0) {}

  private async tick(): Promise<void> {
    this.calls++;
    if (this.scenario.fixture === 'provider_down') throw new ProviderError('fixture: provider down', true);
    if (this.scenario.fixture === 'slow' && this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
  }

  private hitAt(atMs: number | undefined): boolean {
    return this.scenario.fixture === 'nsfw_frame' && atMs !== undefined && Math.abs(atMs - (this.scenario.atMs ?? 42_000)) <= 2_000;
  }

  async screenImages(images: ReviewImage[], usage: Usage[]): Promise<ImageScores[]> {
    // Taken before the first wait: calls run side by side
    const times = this.frameTimes;
    await this.tick();
    usage.push({ model: 'fixture/frames', inputUnits: images.length * 300, outputUnits: 0 });
    return images.map((_img, i) => {
      const hit = this.hitAt(times[i]);
      return { sexual: hit ? 0.95 : 0.01, gore: 0.01, disturbing: 0.01, minor_present: 0 };
    });
  }

  async reviewImage(image: ReviewImage, usage: Usage[]): Promise<ImageReviewVerdict> {
    const [atMs] = this.frameTimes;
    await this.tick();
    usage.push({ model: 'fixture/image', inputUnits: 300, outputUnits: 40 });
    const hit = image.base64.startsWith('HIT') || this.hitAt(atMs);
    return hit ? { category: 'sexual', score: 0.93, minorPresent: 0, rationale: 'fixture: explicit nudity' } : { category: 'none', score: 0, minorPresent: 0, rationale: 'fixture: clean' };
  }

  async transcribe(audio: { base64: string; startMs: number; durationMs: number }, _language: string | undefined, usage: Usage[]): Promise<TranscriptSegment[]> {
    await this.tick();
    usage.push({ model: 'fixture/transcribe', inputUnits: Math.ceil(audio.durationMs / 1000), outputUnits: 0 });
    const text = this.scenario.fixture === 'explicit_ar_transcript' ? 'fixture: كلام فاحش صريح' : 'fixture: السلام عليكم ورحمة الله';
    return [{ startMs: audio.startMs, endMs: audio.startMs + Math.min(audio.durationMs, 5000), text }];
  }

  async guardText(text: string, usage: Usage[]): Promise<TextVerdict> {
    await this.tick();
    usage.push({ model: 'fixture/guard', inputUnits: Math.ceil(text.length / 4), outputUnits: 2 });
    return this.scenario.fixture === 'high_risk_metadata' ? { scores: { S10: 0.9 } } : { scores: {} };
  }

  async policyText(text: string, _about: TextAbout | undefined, usage: Usage[]): Promise<TextVerdict> {
    await this.tick();
    usage.push({ model: 'fixture/policy', inputUnits: Math.ceil(text.length / 3), outputUnits: 20 });
    if (this.scenario.fixture === 'explicit_ar_transcript' && text.includes('فاحش')) return { scores: { sexual_explicit_language: 0.92 }, quotes: { sexual_explicit_language: 'كلام فاحش صريح' }, rationale: 'fixture: explicit language' };
    if (this.scenario.fixture === 'high_risk_metadata') return { scores: { harassment: 0.7 }, quotes: { harassment: text.split(/\s+/).slice(0, 3).join(' ') }, rationale: 'fixture: targeted insults' };
    return { scores: {} };
  }

  async confirmText(look: TextLook, usage: Usage[]): Promise<TextLookVerdict> {
    await this.tick();
    usage.push({ model: 'fixture/policy', inputUnits: Math.ceil(look.text.length / 3), outputUnits: 20 });
    const quote = this.scenario.fixture === 'explicit_ar_transcript' ? 'كلام فاحش صريح' : look.text.split(/\s+/).slice(0, 3).join(' ');
    return Object.fromEntries(look.categories.map((c) => [c, { violates: true, score: 0.9, quote, rationale: 'fixture: confirmed' }]));
  }
}
