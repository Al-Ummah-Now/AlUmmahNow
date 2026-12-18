/**
 * Channel design entitlement (wiki AUN-CHANNEL-DESIGN CD-D1): a per-tier switch,
 * on for Unlimited only by default ("unlimited gets it", owner 2026-12-05), off
 * for every other tier until an admin turns it on.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tierAllowsChannelDesign, toPublicTier } from '@al-ummah/shared-types';
import { readTier, saveTier, validateTier } from '../src/lib/creatorTiers';
import { SqliteD1 } from './search-sqlite-d1';

describe('channel design in creator tiers', () => {
	it('ships Unlimited with it on and every other tier off', async () => {
		const d1 = new SqliteD1() as unknown as D1Database;
		const unlimited = (await readTier(d1, 'unlimited'))!;
		assert.equal(tierAllowsChannelDesign(unlimited), true);
		for (const id of ['member', 'creator']) {
			const tier = await readTier(d1, id);
			if (tier) assert.equal(tierAllowsChannelDesign(tier), false, id);
		}
		await saveTier(d1, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1 }, 'admin-1', { create: true });
		assert.equal((await readTier(d1, 'small'))!.channelDesign, false);
	});

	it('an admin turns it on per tier, and it is kept when other fields change', async () => {
		const d1 = new SqliteD1() as unknown as D1Database;
		await saveTier(d1, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, channelDesign: true }, 'admin-1', { create: true });
		assert.equal((await readTier(d1, 'small'))!.channelDesign, true);
		await saveTier(d1, 'small', { name: 'Small two', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1 }, 'admin-1');
		const tier = (await readTier(d1, 'small'))!;
		assert.equal(tier.channelDesign, true);
		assert.equal(toPublicTier(tier).channelDesign, true);
		await saveTier(d1, 'small', { name: 'Small', perHour: 5, perDay: 10, maxConcurrent: 2, maxChannels: 1, channelDesign: false }, 'admin-1');
		assert.equal((await readTier(d1, 'small'))!.channelDesign, false);
	});

	it('rejects a value that is not true or false, and a tier without channels offers none', () => {
		assert.throws(() => validateTier('x1', { name: 'X', perHour: 1, perDay: 1, maxConcurrent: 1, channelDesign: 'yes' }), /channelDesign must be true or false/);
		const tier = validateTier('x1', { name: 'X', perHour: 1, perDay: 1, maxConcurrent: 1, channels: false, channelDesign: true });
		assert.equal(toPublicTier(tier as never).channelDesign, false);
	});
});
