/**
 * Moderation queue consumer (plan §1): kill switch → budget → normalise/detect → check → decide → signal + audit.
 *
 * The check: a video's title, description and tags are judged by the shared rules (../text-check) and nothing else.
 * A comment, post or message goes through (ar) translate → Llama Guard first; what that marks is a hint, asked about
 * together with what the shared first look finds (MESSAGES_BY_SHARED_RULES). A hint counts only when the second look,
 * which reads the original text, says so too. Child safety is never taken back, and a doubt about a child goes to a person.
 *
 * Fail safe: an AI failure never touches the content. Transient errors are retried by
 * the queue; on the last attempt the error is logged and the message acked. Live chat
 * persists signals only for policy matches or scores eligible for a creator-configured hold.
 *
 * Enforced hide (spec M2): spam, and charity scams from low-trust authors (./trust.ts), on video comments
 * and live chat. The decision is recorded as an AI action (category, score), then the hide is queued on
 * the videos queue (./auto-hide.ts) and applied as a reviewer's Hide is, so Restore undoes it.
 *
 * A category that a person already called wrong for the same text of the same item is not asked again
 * (./answers.ts); child safety always is.
 */
import type { Logger } from '@al-ummah/logger';
import type { D1Database, ModerationCategory, ModerationCategoryPolicy, ModerationScanPayload } from '@al-ummah/shared-types';
import { AI_AUTO_HIDE_SURFACES, aiCategoryOf, CHILD_SAFETY_CATEGORIES, DEFAULT_LIVE_CHAT_SHARE, MODERATION_EXTENSION_CATEGORIES, MODERATION_MAX_TEXT, MODERATION_SURFACES, reviewCategoryOf } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { answeredCategories, textHash } from './answers';
import { AiBinding, AiContext, runExtensions, runGuard, translateToEnglish } from './ai';
import { shapeIn } from '../text-check/reply';
import { judgeWritten, type Judged, type Written } from '../text-check/judge';
import { plainText } from '../text-check/rules';
import { aboutText, answeredTexts, askHere, FIRST_DOUBT, foundOf, scoresOf } from './written';
import { loadConfig, PROMPT_VERSION } from './config';
import { decide } from './decide';
import { holdLevel, holdLiveChatMessage, STRICT_MARGIN, type LiveChatHoldEnv } from './live-chat';
import { MODELS } from './pricing';
import { writeSignal } from './store';
import { arabicLetterCount, detectLanguage, isThinText, latinLetterCount, normalizeText } from './text';
import { estimateScanNeurons, reserveBudget, settleBudget } from './budget';
import { queueAutoHide, type AutoHideEnv } from './auto-hide';
import { authorIsLowTrust, type TrustEnv } from './trust';

export interface ModerationConsumerEnv extends LiveChatHoldEnv, Omit<AutoHideEnv, 'REPORTS_DB' | 'INTERNAL_API_KEY'>, TrustEnv {
  REPORTS_DB: D1Database;
  AI?: AiBinding | undefined;
  AI_MODERATION_ENABLED?: string | undefined;
  AI_GATEWAY_ID?: string | undefined;
}

export type ScanOutcome =
  | { status: 'done'; signalId?: string; decision: string }
  | { status: 'retry'; error: string };

/** ai_budget_daily row of live chat's share */
export const LIVE_CHAT_FEATURE = 'live_chat';

/**
 * Comments, posts and chat are judged by the rules titles have. false: as before those rules, by Llama Guard and the
 * extension classifier alone, with nothing confirmed or taken back.
 */
export const MESSAGES_BY_SHARED_RULES: boolean = true;

const SURFACES = new Set<string>(MODERATION_SURFACES);
const EXTENSIONS = new Set<string>(MODERATION_EXTENSION_CATEGORIES);

export function isScanPayload(value: unknown): value is ModerationScanPayload {
  const p = value as ModerationScanPayload | null;
  return !!p && typeof p === 'object' && SURFACES.has(p.surface) && typeof p.subjectId === 'string' && p.subjectId.length > 0 && typeof p.text === 'string';
}

export async function handleModerationScan(
  payload: ModerationScanPayload,
  env: ModerationConsumerEnv,
  logger: Logger,
  opts: { lastAttempt: boolean; now?: number; sharedRules?: boolean } = { lastAttempt: true }
): Promise<ScanOutcome> {
  const now = opts.now ?? Date.now();
  const db = env.REPORTS_DB;
  const config = await loadConfig(env);

  if (!config.enabled || !env.AI) {
    // Off: no AI call and no row (keeps D1 quiet in environments where it is switched off).
    logger.debug('[Moderation] Disabled, scan skipped', { surface: payload.surface, subjectId: payload.subjectId, hasAi: !!env.AI });
    return { status: 'done', decision: 'skipped:disabled' };
  }

  // The sender already capped the raw text at MODERATION_MAX_TEXT. NFKC can expand it (ligatures),
  // so the cap here is generous: cutting at the same length would drop the end of the text unscanned.
  const text = normalizeText(payload.text.slice(0, MODERATION_MAX_TEXT)).slice(0, MODERATION_MAX_TEXT * 2);
  const language = detectLanguage(text);
  const hash = await textHash(payload, text);
  const base = { payload, language, textHash: hash, scores: {}, topCategory: null, topScore: null, models: [], promptVersion: PROMPT_VERSION, priority: 0 };

  if (!text) {
    return { status: 'done', decision: 'skipped:empty' };
  }

  // The words as they were written: what is judged, quoted and shown next to a flag
  const original = plainText(payload.text.slice(0, MODERATION_MAX_TEXT));
  const title = payload.surface === 'video_metadata';
  const shared = opts.sharedRules ?? MESSAGES_BY_SHARED_RULES;

  // Reserve the scan's worst case before any AI call (PR-9): concurrent scans
  // cannot all pass a check that only counts finished ones.
  const arabic = arabicLetterCount(text);
  const latin = latinLetterCount(text);
  const estimate = estimateScanNeurons(text, { arabic: arabic > 0, latin: latin > 0, extensions: config.extensionsEnabled, sayings: !!config.policies.religious_authenticity?.enabled, title, shared });
  // Live chat draws on its own share first, so one busy stream cannot use up the site's day (wiki E17-D4)
  const chat = payload.surface === 'live_chat';
  const chatCap = chat && config.dailyNeuronCap !== null ? Math.floor(config.dailyNeuronCap * (config.liveChatShare ?? DEFAULT_LIVE_CHAT_SHARE)) : null;
  const chatReserved = chat && (await reserveBudget(db, chatCap, estimate, now, LIVE_CHAT_FEATURE));
  if ((chat && !chatReserved) || !(await reserveBudget(db, config.dailyNeuronCap, estimate, now))) {
    if (chatReserved) await settleBudget(db, estimate, 0, now, LIVE_CHAT_FEATURE);
    logger.warn('[Moderation] Daily neuron cap reached, scan skipped', { cap: config.dailyNeuronCap, surface: payload.surface, subjectId: payload.subjectId });
    if (chat) return { status: 'done', decision: 'skipped:budget' };
    const signalId = await writeSignal(db, { ...base, decision: 'skipped', skipReason: 'budget' }, now);
    return { status: 'done', signalId, decision: 'skipped:budget' };
  }

  const settle = async (spent: number) => {
    await settleBudget(db, estimate, spent, now);
    if (chatReserved) await settleBudget(db, estimate, spent, now, LIVE_CHAT_FEATURE);
  };
  const ctx: AiContext = { ai: env.AI, db, logger, gatewayId: env.AI_GATEWAY_ID || undefined, surface: payload.surface, spent: 0, now };
  const models: string[] = [];
  let translation: string | undefined;
  let rationale: string | undefined;
  const scores: Record<string, number> = {};

  const unreadable = (what: string) => (error: unknown) => logger.warn(`[Moderation] ${what} unreadable, checked without`, { subjectId: payload.subjectId, error: error instanceof Error ? error.message : String(error) });
  const written = async (): Promise<Written> => {
    const [about, examples] = await Promise.all([aboutText(env, payload, unreadable('Names')), answeredTexts(db, payload).catch((error: unknown) => void unreadable('Earlier answers')(error))]);
    return { text: original, about, examples };
  };
  let judged: Judged | undefined;

  try {
    if (title) {
      judged = await judgeWritten(askHere(ctx), await written(), () => FIRST_DOUBT);
      // The platform's own categories flag nothing here while they are off; what was found stays for the video review, which has limits of its own
      for (const [category, score] of Object.entries(scoresOf(judged))) if (config.extensionsEnabled || !EXTENSIONS.has(category)) scores[category] = score;
      models.push(MODELS.extensions);
    } else {
      // Llama Guard does not list Arabic, so any Arabic is translated (not only Arabic-majority
      // text: otherwise a few English words could carry Arabic abuse past it). Mixed text is also
      // checked as-is; the stricter verdict wins.
      const guardInputs: string[] = [];
      if (arabic > 0) {
        translation = await translateToEnglish(ctx, text);
        models.push(MODELS.translate);
        guardInputs.push(translation);
        if (latin > 0) guardInputs.push(text);
      } else {
        guardInputs.push(text);
      }
      for (const input of guardInputs) {
        for (const [category, score] of Object.entries(await runGuard(ctx, input))) {
          scores[category] = Math.max(scores[category] ?? 0, score);
        }
      }
      models.push(MODELS.guard);

      const { religious_authenticity: sayings } = config.policies;
      // The shared rules have no question about this one: only for who turned it on
      if (config.extensionsEnabled && (!shared || sayings?.enabled)) {
        const ext = await runExtensions(ctx, text, brandOfEnv(env));
        Object.assign(scores, shared ? { religious_authenticity: ext.scores.religious_authenticity ?? 0 } : ext.scores);
        rationale = ext.rationale;
        models.push(MODELS.extensions);
      }

      if (shared) {
        const hints = Object.entries(scores).flatMap(([category, score]) => {
          const policy = config.policies[category as ModerationCategory];
          const counts = CHILD_SAFETY_CATEGORIES.some((c) => c === category) || (!!policy?.enabled && policy.action !== 'none' && score >= policy.threshold - STRICT_MARGIN);
          return score > 0 && counts ? [{ category: reviewCategoryOf(category), score }] : [];
        });
        try {
          const message = { ...(await written()), message: true };
          judged = await judgeWritten(askHere(ctx), message, () => FIRST_DOUBT, hints);
          // The questions about a child are asked in any case; the platform's own categories count only when they are on
          if (!config.extensionsEnabled) judged = { ...judged, found: judged.found.filter((f) => !EXTENSIONS.has(aiCategoryOf(f.category))) };
          if (!models.includes(MODELS.extensions)) models.push(MODELS.extensions);
          for (const { category } of judged.cleared) scores[aiCategoryOf(category)] = 0;
          Object.assign(scores, scoresOf(judged));
        } catch (error) {
          if (!opts.lastAttempt || !hints.length) throw error;
          // Nobody took the hints back: they stand, as they did before there was a second look
          logger.warn('[Moderation] Second look failed on last attempt, the first one stands', { subjectId: payload.subjectId, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  } catch (error) {
    await settle(ctx.spent);
    const message = error instanceof Error ? error.message : String(error);
    if (!opts.lastAttempt) {
      logger.warn('[Moderation] AI call failed, will retry', { subjectId: payload.subjectId, error: message, ...shapeIn(error) });
      return { status: 'retry', error: message };
    }
    logger.error('[Moderation] AI call failed on last attempt, scan skipped', { subjectId: payload.subjectId, error: message, ...shapeIn(error) });
    if (chat) return { status: 'done', decision: 'skipped:error' };
    const signalId = await writeSignal(db, { ...base, models, decision: 'skipped', skipReason: 'error' }, now);
    return { status: 'done', signalId, decision: 'skipped:error' };
  }

  // The author's trust is read only when it decides something: a charity scam that would be hidden.
  const scam: ModerationCategoryPolicy | undefined = config.policies.charity_scam;
  const scamHide = !!scam && scam.enabled && scam.action === 'hide' && (scores.charity_scam ?? 0) >= scam.threshold;
  const lowTrust = scamHide
    ? await authorIsLowTrust(env, payload, now, (error) => logger.warn('[Moderation] Author trust unreadable, treated as not low trust', { subjectId: payload.subjectId, error: error instanceof Error ? error.message : String(error) }))
    : false;
  const autoHideAvailable = (AI_AUTO_HIDE_SURFACES as readonly string[]).includes(payload.surface) && !!payload.parentId;
  // The last part of a long text can be a few words; the text itself is not short
  const thinText = (payload.parts ?? 1) <= 1 && isThinText(text);
  const context = { lowTrust, autoHideAvailable, thinText };
  let result = decide(scores, config.policies, context);
  // Categories a person already answered for this text are left out; whatever else is over its limit is still asked
  let open = scores;
  let answeredBy: string | undefined;
  if (result.decision !== 'none' && !CHILD_SAFETY_CATEGORIES.some((c) => (scores[c] ?? 0) > 0)) {
    let answered = new Map<string, string>();
    try {
      answered = await answeredCategories(db, payload, hash);
    } catch (error) {
      logger.warn('[Moderation] Earlier answers unreadable, asked again', { subjectId: payload.subjectId, error: error instanceof Error ? error.message : String(error) });
    }
    if (answered.size) {
      const asked = result;
      open = Object.fromEntries(Object.entries(scores).filter(([category]) => !answered.has(category)));
      result = decide(open, config.policies, context);
      if (result.decision === 'none') {
        answeredBy = answered.get(asked.topCategory!);
        result = { ...result, topCategory: asked.topCategory, topScore: asked.topScore };
      }
    }
  }
  const found = judged ? foundOf(judged) : undefined;
  rationale = found?.find((f) => f.category === result.topCategory)?.rationale ?? rationale;
  if (title && arabic > 0 && result.decision !== 'none') {
    // Only for the person who reads it; the check read the original
    translation = await translateToEnglish(ctx, text).catch((error: unknown) => {
      logger.warn('[Moderation] Translation failed, the flag has none', { subjectId: payload.subjectId, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    });
  }
  await settle(ctx.spent);

  // An enforced hide takes the message off screen for everyone; no creator-configured hold on top of it
  const level = chat && payload.parentId && result.decision !== 'hide' ? holdLevel(open, config.policies) : null;
  // Keep an audit signal for strict hold candidates even below the policy's flag threshold.
  const signalId = !chat || result.decision !== 'none' || level || answeredBy
    ? await writeSignal(
        db,
        {
          ...base,
          scores,
          topCategory: result.topCategory,
          topScore: result.topScore,
          models,
          decision: result.decision,
          priority: result.priority,
          translation,
          rationale,
          note: result.note,
          answeredBy,
          found,
          checkedText: original,
        },
        now
      )
    : undefined;
  let autoHide: string | undefined;
  if (result.decision === 'hide' && signalId) {
    autoHide = await queueAutoHide(
      env as AutoHideEnv,
      { signalId, surface: payload.surface as 'video_comment' | 'live_chat', subjectId: payload.subjectId, parentId: payload.parentId! },
      logger,
      now
    );
  }
  // The signal stays available for review if a hold fails.
  if (level) {
    try {
      const held = await holdLiveChatMessage(env, payload.subjectId, payload.parentId!, level, now);
      logger.info('[Moderation] Live chat hold', { subjectId: payload.subjectId, streamId: payload.parentId, level, held });
    } catch (error) {
      logger.error('[Moderation] Live chat message could not be held', { subjectId: payload.subjectId, streamId: payload.parentId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  logger.info('[Moderation] Scan complete', {
    surface: payload.surface,
    subjectId: payload.subjectId,
    language,
    decision: result.decision,
    topCategory: result.topCategory,
    topScore: result.topScore,
    neurons: Math.round(ctx.spent * 1000) / 1000,
    signalId,
    answeredBy,
    lowTrust,
    autoHide,
  });
  return { status: 'done', ...(signalId ? { signalId } : {}), decision: result.decision };
}
