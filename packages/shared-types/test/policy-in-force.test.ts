import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AI_HIDEABLE_CATEGORIES, DEFAULT_MODERATION_POLICIES, aiModerationState, policyInForce, type AiModerationConfig, type ModerationCategory } from '../src/ai-moderation.ts';

describe('the policy a category works by', () => {
  it('is the default, copied, until something is saved', () => {
    for (const category of Object.keys(DEFAULT_MODERATION_POLICIES) as ModerationCategory[]) {
      assert.deepEqual(policyInForce(category, {}), DEFAULT_MODERATION_POLICIES[category]);
      assert.notEqual(policyInForce(category, {}), DEFAULT_MODERATION_POLICIES[category]);
    }
  });

  it('S13 and S14 in enforce mode flag, unless "none" was chosen for them', () => {
    for (const category of ['S13', 'S14'] as const) {
      assert.equal(policyInForce(category, { [category]: { mode: 'enforce' } }).action, 'flag');
      assert.equal(policyInForce(category, { [category]: { mode: 'enforce', action: 'none' } }).action, 'none');
      assert.equal(policyInForce(category, { [category]: { mode: 'shadow' } }).action, 'none');
      const config = { enabled: true, extensionsEnabled: false, policies: { [category]: { mode: 'enforce' } } } as unknown as AiModerationConfig;
      assert.equal(aiModerationState(config), 'acting');
    }
  });

  it('hides only where the AI may hide, and takes no value that cannot be', () => {
    for (const category of Object.keys(DEFAULT_MODERATION_POLICIES) as ModerationCategory[])
      assert.equal(policyInForce(category, { [category]: { action: 'hide' } }).action, AI_HIDEABLE_CATEGORIES.includes(category) ? 'hide' : 'flag');
    assert.deepEqual(policyInForce('spam', { spam: { threshold: 7, mode: 'loud', enabled: 'yes' } as never }), DEFAULT_MODERATION_POLICIES.spam);
    assert.deepEqual(policyInForce('spam', { spam: 'broken' as never }), DEFAULT_MODERATION_POLICIES.spam);
  });
});
