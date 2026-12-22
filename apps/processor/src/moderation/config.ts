/**
 * Moderation config: env defaults + remote overrides in D1 `moderation_config`.
 *
 * Kill switch: AI runs only when BOTH the env var AI_MODERATION_ENABLED is not "false"
 * AND the D1 row `enabled` is "true". No D1 row means off, so a fresh environment
 * makes no AI calls until an Admin turns it on in admin-web.
 */
import type {
  AiModerationConfig,
  ModerationCategory,
  ModerationCategoryPolicy,
  D1Database,
} from '@al-ummah/shared-types';
import { AI_HIDEABLE_CATEGORIES, DEFAULT_LIVE_CHAT_SHARE, DEFAULT_MODERATION_POLICIES, DEFAULT_MODERATION_DAILY_NEURON_CAP, storedNeuronCap } from '@al-ummah/shared-types';

export const PROMPT_VERSION = 'mod-v1';
/** Until an admin saves a cap (#1427: one source, no deploy-time copy). */
export const DEFAULT_DAILY_NEURON_CAP = DEFAULT_MODERATION_DAILY_NEURON_CAP;

/** Seed policies (plan §3, shared with the admin settings page). Everything starts in shadow mode. */
export const DEFAULT_POLICIES: Record<ModerationCategory, ModerationCategoryPolicy> = DEFAULT_MODERATION_POLICIES;

export interface ModerationEnv {
  AI_MODERATION_ENABLED?: string | undefined;
  REPORTS_DB: D1Database;
}

function parseJson<T>(value: string | undefined): T | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

/** Clamp a stored policy to what the engine allows (hide only for spam/scam). */
/** Someone who set a category to enforce without naming an action chose it when every category flagged. */
const storedActionDefault = (policy: Partial<ModerationCategoryPolicy>, base: ModerationCategoryPolicy) =>
  policy.mode === 'enforce' && base.action === 'none' ? 'flag' : base.action;

export function sanitizePolicy(category: string, policy: Partial<ModerationCategoryPolicy>, base: ModerationCategoryPolicy): ModerationCategoryPolicy {
  const threshold = typeof policy.threshold === 'number' && policy.threshold >= 0 && policy.threshold <= 1 ? policy.threshold : base.threshold;
  const mode = policy.mode === 'enforce' || policy.mode === 'shadow' ? policy.mode : base.mode;
  let action = policy.action === 'none' || policy.action === 'flag' || policy.action === 'hide' ? policy.action : storedActionDefault(policy, base);
  if (action === 'hide' && !AI_HIDEABLE_CATEGORIES.includes(category as ModerationCategory)) action = 'flag';
  if (category === 'religious_authenticity' && action !== 'none') action = 'flag';
  const enabled = typeof policy.enabled === 'boolean' ? policy.enabled : base.enabled;
  return { mode, threshold, action, enabled };
}

export async function loadConfig(env: ModerationEnv): Promise<AiModerationConfig> {
  const rows = await env.REPORTS_DB.prepare('SELECT key, value FROM moderation_config').all<{ key: string; value: string }>();
  const map = new Map((rows.results ?? []).map((r) => [r.key, r.value]));

  const envOn = env.AI_MODERATION_ENABLED !== 'false';
  const remoteOn = parseJson<boolean>(map.get('enabled')) === true;

  const dailyNeuronCap = storedNeuronCap(parseJson<number>(map.get('daily_neuron_cap'))) ?? DEFAULT_DAILY_NEURON_CAP;

  const overrides = parseJson<Record<string, Partial<ModerationCategoryPolicy>>>(map.get('policies')) ?? {};
  const policies = { ...DEFAULT_POLICIES };
  for (const [category, policy] of Object.entries(overrides)) {
    const base = DEFAULT_POLICIES[category as ModerationCategory];
    if (!base || !policy || typeof policy !== 'object') continue;
    policies[category as ModerationCategory] = sanitizePolicy(category, policy, base);
  }

  const remoteShare = parseJson<number>(map.get('live_chat_share'));
  const liveChatShare = typeof remoteShare === 'number' && remoteShare >= 0 && remoteShare <= 1 ? remoteShare : DEFAULT_LIVE_CHAT_SHARE;

  return {
    enabled: envOn && remoteOn,
    dailyNeuronCap,
    liveChatShare,
    extensionsEnabled: parseJson<boolean>(map.get('extensions_enabled')) === true,
    policies,
  };
}
