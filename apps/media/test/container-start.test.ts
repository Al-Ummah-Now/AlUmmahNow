import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	CONTAINER_START_OPTIONS,
	isContainerCapacityError,
	startContainerWithRetry,
	type ContainerStartCancellationOptions,
} from '../src/container-start';

describe('isContainerCapacityError', () => {
	it('detects Cloudflare container instance/capacity and start rate-limit errors (direct and wrapped)', () => {
		for (const err of [
			new Error('There is no container instance that can be provided to this Durable Object, try again later'),
			new Error('there is no container instance that can be provided to this durable object'),
			new Error('There is no Container instance available at this time'),
			new Error('you are requesting too many containers per second'),
			new Error('max_instances reached'),
			new Error('start failed', {
				cause: new Error('There is no container instance that can be provided to this Durable Object, try again later'),
			}),
			'There is no container instance that can be provided to this Durable Object, try again later',
		]) {
			assert.equal(isContainerCapacityError(err), true, String(err));
		}
	});

	it('returns false for non-capacity container crashes and invalid inputs', () => {
		for (const err of [
			new Error('Container crashed while checking for ports, did you start the container and setup the entrypoint correctly?'),
			new Error('The container just exited'),
			new Error('ffmpeg exited 1'),
			new Error('container refused the job: HTTP 409'),
			null,
			undefined,
			'',
		]) {
			assert.equal(isContainerCapacityError(err), false, String(err));
		}
	});
});

describe('startContainerWithRetry', () => {
	it('passes capacity-safe options where portReadyTimeoutMS exceeds instanceGetTimeoutMS', async () => {
		const seen: ContainerStartCancellationOptions[] = [];
		await startContainerWithRetry(async (opts) => {
			seen.push(opts);
		});
		assert.deepEqual(seen, [CONTAINER_START_OPTIONS]);
		assert.ok(CONTAINER_START_OPTIONS.instanceGetTimeoutMS >= 15_000);
		assert.ok(CONTAINER_START_OPTIONS.waitInterval >= 1_000);
		assert.ok(CONTAINER_START_OPTIONS.portReadyTimeoutMS > CONTAINER_START_OPTIONS.instanceGetTimeoutMS);
	});

	it('retries transient capacity errors with jittered backoff and succeeds when capacity frees up', async () => {
		const delays: number[] = [];
		const retries: Array<{ attempt: number; maxAttempts: number; delayMs: number }> = [];
		let calls = 0;
		await startContainerWithRetry(
			async () => {
				calls++;
				if (calls < 3) {
					throw new Error('There is no container instance that can be provided to this Durable Object, try again later');
				}
			},
			{
				delaysMs: [1_500, 3_500],
				jitterMs: 500,
				random: () => 0.5,
				sleep: async (ms) => {
					delays.push(ms);
				},
				onRetry: ({ attempt, maxAttempts, delayMs }) => {
					retries.push({ attempt, maxAttempts, delayMs });
				},
			},
		);
		assert.equal(calls, 3);
		assert.deepEqual(delays, [1_750, 3_750]);
		assert.deepEqual(retries, [
			{ attempt: 1, maxAttempts: 3, delayMs: 1_750 },
			{ attempt: 2, maxAttempts: 3, delayMs: 3_750 },
		]);
	});

	it('stops retrying after maxAttempts and rethrows the final capacity error', async () => {
		const delays: number[] = [];
		let calls = 0;
		await assert.rejects(
			startContainerWithRetry(
				async () => {
					calls++;
					throw new Error('There is no container instance that can be provided to this Durable Object, try again later');
				},
				{
					maxAttempts: 2,
					delaysMs: [1_000],
					jitterMs: 0,
					sleep: async (ms) => {
						delays.push(ms);
					},
				},
			),
			/no container instance/i,
		);
		assert.equal(calls, 2);
		assert.deepEqual(delays, [1_000]);
	});

	it('does not retry non-capacity errors', async () => {
		const delays: number[] = [];
		let calls = 0;
		await assert.rejects(
			startContainerWithRetry(
				async () => {
					calls++;
					throw new Error('Container crashed while checking for ports');
				},
				{
					sleep: async (ms) => {
						delays.push(ms);
					},
				},
			),
			/crashed while checking for ports/,
		);
		assert.equal(calls, 1);
		assert.deepEqual(delays, []);
	});

	it('supports maxAttempts = 1 (e.g. selftest) with no sleep', async () => {
		let slept = 0;
		let calls = 0;
		await assert.rejects(
			startContainerWithRetry(
				async () => {
					calls++;
					throw new Error('There is no container instance that can be provided to this Durable Object, try again later');
				},
				{
					maxAttempts: 1,
					sleep: async () => {
						slept++;
					},
				},
			),
			/no container instance/i,
		);
		assert.equal(calls, 1);
		assert.equal(slept, 0);
	});
});

describe('Transcoder container startup wiring', () => {
	it('routes every container start in transcoder.ts through startContainer() rather than bare startAndWaitForPorts()', () => {
		const source = readFileSync(join(__dirname, '..', 'src', 'transcoder.ts'), 'utf8');
		const rawCalls = source.match(/this\.startAndWaitForPorts\(/g) ?? [];
		const helperCalls = source.match(/this\.startContainer\(/g) ?? [];
		assert.equal(rawCalls.length, 1, 'only startContainer() itself should call this.startAndWaitForPorts()');
		assert.ok(helperCalls.length >= 12, `expected at least 12 startContainer() calls, got ${helperCalls.length}`);
	});
});
