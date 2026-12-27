/** Long videos on several machines: the stored setting, and the internal routes admin-api calls. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LONG_VIDEOS_KEY } from '@al-ummah/shared-types';
import { createMediaInternalRouter } from '../src/endpoints/media/mediaInternal';
import { processingPercent } from '../src/endpoints/video/videoUploadStatus';
import { MemoryBucket } from './helpers';

const routes = (bucket = new MemoryBucket()) => {
	const app = createMediaInternalRouter();
	const env = { global_settings: bucket } as never;
	return {
		bucket,
		get: async () => ((await (await app.request('/long-videos', {}, env)).json()) as { result: Record<string, unknown> }).result,
		put: (body: unknown) => app.request('/long-videos', { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, env),
	};
};

describe('the long videos setting', () => {
	it('is on with 8 machines until an admin says otherwise, or when what is stored is no setting', async () => {
		const { get, bucket } = routes();
		const { enabled, maxMachines, isDefault, range } = await get();
		assert.deepEqual({ enabled, maxMachines, isDefault, range }, { enabled: true, maxMachines: 8, isDefault: true, range: { min: 2, max: 32 } });
		await bucket.put(LONG_VIDEOS_KEY, JSON.stringify({ enabled: 'yes', maxMachines: 900 }));
		assert.equal((await get()).isDefault, true);
	});

	it('is saved with who changed it, where the media Worker reads it', async () => {
		const { get, put, bucket } = routes();
		assert.equal((await put({ enabled: false, maxMachines: 4, actorId: 'admin-1' })).status, 200);
		const stored = JSON.parse(bucket.store.get(LONG_VIDEOS_KEY)!);
		assert.deepEqual([stored.enabled, stored.maxMachines, stored.updatedBy], [false, 4, 'admin-1']);
		assert.deepEqual([(await get()).enabled, (await get()).isDefault], [false, false]);
	});

	it('refuses anything else, and names the field', async () => {
		const { put, bucket } = routes();
		for (const [enabled, maxMachines, field, reason] of [[1, 4, 'enabled', 'not_a_switch'], [true, 1, 'maxMachines', 'out_of_range'], [true, 33, 'maxMachines', 'out_of_range'], [true, 2.5, 'maxMachines', 'not_whole_number'], [true, '4', 'maxMachines', 'not_whole_number']]) {
			const res = await put({ enabled, maxMachines, actorId: 'a' });
			assert.equal(res.status, 400);
			const refusal = (await res.json()) as { field: string; reason: string };
			assert.deepEqual([refusal.field, refusal.reason], [field, reason]);
		}
		assert.equal(bucket.store.has(LONG_VIDEOS_KEY), false);
	});
});

it('the creator sees how far our own encode is, from 10 to 99', () => {
	assert.deepEqual([undefined, 0, 0.5, 1, Number.NaN].map((progress) => processingPercent({ r2: { progress } })), [10, 10, 54, 99, 10]);
	assert.equal(processingPercent({}), 10);
});
