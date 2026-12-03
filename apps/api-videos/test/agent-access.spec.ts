/**
 * AUN-AGENTS §6.4: agent access per caller (tier flag, admin override, super admin), the tier
 * fields and the agentAccess switch in /api/me/features.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue } from './helpers';
import { assignTier, readTier, saveTier, CreatorTierError } from '../src/lib/creatorTiers';
import { readAgentOverride, resolveAgentCallerAccess, setAgentOverride } from '../src/lib/agents/access';
import { computeFeatures, forgetFeatureCaches, type FeaturesEnv } from '../src/lib/features';
import { AGENT_DEFAULT_LIMITS, ROLE_IDS, writeFeatureSwitch } from '@al-ummah/shared-types';

const SUPER = [ROLE_IDS.superAdmin];

beforeEach(() => forgetFeatureCaches());
afterEach(() => forgetFeatureCaches());

async function setup() {
	const d1 = new SqliteD1() as unknown as D1Database;
	await saveTier(d1, 'agents-tier', { name: 'Agents', perHour: 5, perDay: 10, maxConcurrent: 2, agentAccess: true, agentRequestsPerMinute: 30, agentWritesPerDay: 100 }, 'admin-1', { create: true });
	await saveTier(d1, 'plain-tier', { name: 'Plain', perHour: 5, perDay: 10, maxConcurrent: 2 }, 'admin-1', { create: true });
	await assignTier(d1, 'u_agents', 'agents-tier', 'admin-1');
	await assignTier(d1, 'u_plain', 'plain-tier', 'admin-1');
	return d1;
}

describe('agent tier fields', () => {
	it('stores the flag and limits, and leaves empty limits to the defaults', async () => {
		const d1 = await setup();
		const tier = await readTier(d1, 'agents-tier');
		assert.equal(tier?.agentAccess, true);
		assert.equal(tier?.agentRequestsPerMinute, 30);
		assert.equal(tier?.agentWritesPerDay, 100);
		const plain = await readTier(d1, 'plain-tier');
		assert.equal(plain?.agentAccess, false);
		assert.equal(plain?.agentRequestsPerMinute, null);
		// An edit that leaves the agent fields out keeps them
		await saveTier(d1, 'agents-tier', { name: 'Agents 2' }, 'admin-1');
		assert.equal((await readTier(d1, 'agents-tier'))?.agentWritesPerDay, 100);
		// Clearing a limit
		await saveTier(d1, 'agents-tier', { agentWritesPerDay: null }, 'admin-1');
		assert.equal((await readTier(d1, 'agents-tier'))?.agentWritesPerDay, null);
	});

	it('refuses limits outside the bounds and a non-boolean flag', async () => {
		const d1 = await setup();
		await assert.rejects(saveTier(d1, 'agents-tier', { agentRequestsPerMinute: 0 }, 'admin-1'), CreatorTierError);
		await assert.rejects(saveTier(d1, 'agents-tier', { agentWritesPerDay: 100_001 }, 'admin-1'), CreatorTierError);
		await assert.rejects(saveTier(d1, 'agents-tier', { agentAccess: 'yes' }, 'admin-1'), CreatorTierError);
	});
});

describe('resolveAgentCallerAccess', () => {
	it('follows the caller’s own tier', async () => {
		const d1 = await setup();
		assert.deepEqual(await resolveAgentCallerAccess(d1, 'u_agents', []), { allowed: true, via: 'tier', requestsPerMinute: 30, writesPerDay: 100 });
		assert.deepEqual(await resolveAgentCallerAccess(d1, 'u_plain', []), { allowed: false, via: 'none', ...AGENT_DEFAULT_LIMITS });
		// No assignment: the default tier (Free) has no agent access
		assert.equal((await resolveAgentCallerAccess(d1, 'u_nobody', [])).allowed, false);
	});

	it('lets an admin override beat the tier, deny first', async () => {
		const d1 = await setup();
		const set = await setAgentOverride(d1, 'u_plain', 'allow', 'admin-1', ' trusted ');
		assert.equal(set.previous, null);
		assert.equal(set.override?.reason, 'trusted');
		assert.equal((await resolveAgentCallerAccess(d1, 'u_plain', [])).via, 'override_allow');
		await setAgentOverride(d1, 'u_agents', 'deny', 'admin-1');
		assert.deepEqual(await resolveAgentCallerAccess(d1, 'u_agents', []), { allowed: false, via: 'override_deny', requestsPerMinute: 30, writesPerDay: 100 });
		const cleared = await setAgentOverride(d1, 'u_agents', null, 'admin-1');
		assert.equal(cleared.previous?.override, 'deny');
		assert.equal(await readAgentOverride(d1, 'u_agents'), null);
		assert.equal((await resolveAgentCallerAccess(d1, 'u_agents', [])).allowed, true);
	});

	it('allows a super admin unless denied, with the default limits', async () => {
		const d1 = await setup();
		assert.deepEqual(await resolveAgentCallerAccess(d1, 'u_super', SUPER), { allowed: true, via: 'super_admin', ...AGENT_DEFAULT_LIMITS });
		// Unknown roles (an admin looking): the stored automatic row stands and is not dropped
		assert.equal((await resolveAgentCallerAccess(d1, 'u_super', null)).via, 'super_admin');
		await setAgentOverride(d1, 'u_super', 'deny', 'admin-1');
		assert.equal((await resolveAgentCallerAccess(d1, 'u_super', SUPER)).allowed, false);
	});
});

describe('agentAccess in /api/me/features', () => {
	it('is off until the switch is on, then follows the caller', async () => {
		const d1 = await setup();
		const env: FeaturesEnv = { SEARCH_DB: d1, global_settings: new MemoryBucket() as never, queue: new MemoryQueue() as never, ENVIRONMENT: 'test' };
		assert.equal((await computeFeatures(env, { userId: 'u_agents', roles: [] })).agentAccess, false);
		await writeFeatureSwitch(env, { key: 'agentAccess', enabled: true, expectedVersion: 0, actorId: 'admin-1', currentStored: false });
		forgetFeatureCaches();
		assert.equal((await computeFeatures(env, { userId: 'u_agents', roles: [] })).agentAccess, true);
		assert.equal((await computeFeatures(env, { userId: 'u_plain', roles: [] })).agentAccess, false);
		assert.equal((await computeFeatures(env, { userId: null })).agentAccess, false);
	});
});
