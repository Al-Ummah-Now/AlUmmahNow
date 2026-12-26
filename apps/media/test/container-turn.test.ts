import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ContainerTurn } from '../src/container-turn';

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('ContainerTurn', () => {
	it('lets nobody in while the container of the job before is still closing', async () => {
		const turn = new ContainerTurn();
		let running = false;
		let closed!: () => void;
		const job = async () => {
			assert.equal(running, false, 'started in a container that is about to be stopped');
			running = true;
			return 'done';
		};
		const close = () => new Promise<void>((resolve) => { closed = () => { running = false; resolve(); }; });
		const first = turn.run(job, close);
		await tick();
		assert.equal(await turn.run(job, close), null);
		closed();
		assert.equal(await first, 'done');
		const next = turn.run(job, close);
		await tick();
		closed();
		assert.equal(await next, 'done');
	});

	it('gives the turn back after a failed job and after a failed close', async () => {
		const turn = new ContainerTurn();
		await assert.rejects(turn.run(async () => { throw new Error('no'); }, async () => undefined), /no/);
		assert.equal(await turn.run(async () => 1, async () => { throw new Error('gone'); }), 1);
		assert.equal(await turn.run(async () => 2, async () => undefined), 2);
	});

	it('the Transcoder ends the container itself before the next turn: stop() only sends a signal', () => {
		const source = readFileSync(join(__dirname, '../src/transcoder.ts'), 'utf8');
		for (const method of ['duplicateFrames', 'extractThumbnailChoices']) {
			const body = source.slice(source.indexOf(`async ${method}(`)).split('\n\t}\n')[0]!;
			assert.match(body, /this\.turn\.run\(/, method);
			assert.match(body, /\(\) => this\.destroy\(\)\)/, method);
			assert.doesNotMatch(body, /this\.stop\(\)/, method);
		}
	});
});
