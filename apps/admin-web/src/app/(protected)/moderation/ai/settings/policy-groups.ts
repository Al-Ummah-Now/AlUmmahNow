/**
 * The AI moderation categories as the settings page shows them: three groups, each category's effective
 * policy (the admin's value over the seed default), what differs from the default, a group's summary and
 * the group's bulk setter. Pure, so it is unit tested without a browser.
 */
import {
  AI_HIDEABLE_CATEGORIES,
  DEFAULT_MODERATION_POLICIES,
  LLAMA_GUARD_CATEGORIES,
  policyInForce,
  type ModerationCategory,
  type ModerationCategoryPolicy,
  type ModerationPolicyAction,
  type ModerationPolicyMode,
} from '@al-ummah/shared-types';

export type GroupKey = 'safety' | 'community' | 'spam';

export interface PolicyGroup {
  key: GroupKey;
  categories: ModerationCategory[];
}

/** Safety: Llama Guard's S1-S14. Community: the platform's harm categories. Spam: the two the AI may hide. */
export const POLICY_GROUPS: readonly PolicyGroup[] = [
  { key: 'safety', categories: Object.keys(LLAMA_GUARD_CATEGORIES) as ModerationCategory[] },
  { key: 'community', categories: ['sectarian_hate', 'violent_extremism', 'harassment', 'impersonation', 'sexual', 'misinfo_health', 'religious_authenticity'] },
  { key: 'spam', categories: ['spam', 'charity_scam'] },
];

export type Policies = Partial<Record<string, Partial<ModerationCategoryPolicy>>>;
export type PolicyField = keyof ModerationCategoryPolicy;

export const canHide = (category: string): boolean => (AI_HIDEABLE_CATEGORIES as readonly string[]).includes(category);

/** The policy in force, as the checks themselves read it: the admin's value over the seed default. */
export function effectivePolicy(category: ModerationCategory, stored: Policies): ModerationCategoryPolicy {
  return policyInForce(category, stored);
}

/** The fields whose value differs from the seed default. */
export function changedFields(category: ModerationCategory, policy: ModerationCategoryPolicy): PolicyField[] {
  const base = DEFAULT_MODERATION_POLICIES[category];
  return (['enabled', 'mode', 'threshold', 'action'] as const).filter((f) => policy[f] !== base[f]);
}

export interface GroupSummary {
  total: number;
  on: number;
  /** One mode when every category that is on has it; 'mixed' otherwise; null when none is on */
  mode: ModerationPolicyMode | 'mixed' | null;
  action: ModerationPolicyAction | 'mixed' | null;
  /** Categories with a value that differs from the default */
  changed: number;
}

const one = <T,>(values: T[]): T | 'mixed' | null => (values.length === 0 ? null : values.every((v) => v === values[0]) ? values[0]! : 'mixed');

export function summarize(group: PolicyGroup, stored: Policies): GroupSummary {
  const policies = group.categories.map((c) => effectivePolicy(c, stored));
  const on = policies.filter((p) => p.enabled);
  return {
    total: policies.length,
    on: on.length,
    mode: one(on.map((p) => p.mode)),
    action: one(on.map((p) => p.action)),
    changed: group.categories.filter((c) => changedFields(c, effectivePolicy(c, stored)).length > 0).length,
  };
}

export type BulkPatch = Partial<Pick<ModerationCategoryPolicy, 'enabled' | 'mode' | 'action'>>;

/**
 * The patch per category for a group-wide setting. Hide goes only to the categories that may be hidden
 * (spec M2) and religious authenticity is flag-only, so those keep a value the engine allows.
 */
export function bulkPatches(group: PolicyGroup, patch: BulkPatch): Record<string, BulkPatch> {
  const out: Record<string, BulkPatch> = {};
  for (const category of group.categories) {
    const p: BulkPatch = { ...patch };
    if (p.action === 'hide' && !canHide(category)) p.action = 'flag';
    if (category === 'religious_authenticity' && p.action === 'hide') p.action = 'flag';
    out[category] = p;
  }
  return out;
}
