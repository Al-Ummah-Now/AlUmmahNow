/** The spending limit as its object keeps it: what is reserved, kept for the blurred version, passed on and given back. */
import './fixtures/container-host';
import assert from 'node:assert/strict';
import { it } from 'node:test';

it('the money kept for a blurred version is stored, passed on to the one it is for, or given back', async () => {
	const { TranscodeSlots } = await import('../src/slots');
	const kv = new Map<string, unknown>();
	// Each call finds only what was stored, as after a restart
	const budget = () => new TranscodeSlots({ storage: { get: async (key: string) => structuredClone(kv.get(key)), put: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)) } } as never, { BLUR_BUDGET_CENTS: '100' } as never);
	const reserved = async () => Math.round((await budget().blurBudget()).reserved * 1000);
	assert.equal((await budget().reserveBlur('video:1', 'check', 3600)).granted, true);
	await budget().holdBlur('women-of:v1', 1800);
	await budget().settleBlur('video:1', 1800);
	const held = await reserved();
	assert.ok(held > 0);
	// All but what is kept is used up: only the version it is kept for can still begin
	const { limit, spent } = await budget().blurBudget();
	await budget().settleBlur('other', Math.floor(((limit! - spent) * 3600) / (held / 1000 / 0.5) - 1800));
	assert.deepEqual(await budget().reserveBlur('women:2', 'women', 1800), { granted: false, reason: 'limit' });
	assert.equal((await budget().reserveBlur('women:1', 'women', 1800, 'women-of:v1')).granted, true);
	assert.equal(await reserved(), held, 'in the place of what was kept, not beside it');
	await budget().settleBlur('women:1', 0);
	await budget().holdBlur('women-of:v2', 1800);
	assert.equal(await reserved(), held);
	await budget().dropBlurHold('women-of:v2');
	assert.equal(await reserved(), 0);
});
