/** The transcode job's plan limit (#1429): a source longer than the plan allows is refused after the probe. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tooLong } from '../container/limits.mjs';

describe('container plan limit', () => {
	it('refuses only past the limit, with a second of slack; no limit refuses nothing', () => {
		assert.equal(tooLong(600, 600), false);
		assert.equal(tooLong(600.9, 600), false);
		assert.equal(tooLong(601.5, 600), true);
		assert.equal(tooLong(7200, undefined), false);
		assert.equal(tooLong(7200, null), false);
		assert.equal(tooLong(7200, 0), false);
		assert.equal(tooLong(Number.NaN, 600), false);
	});

	it('the job checks it right after the probe, before the ladder, as a fatal too_long', () => {
		const server = readFileSync(join(process.cwd(), 'container', 'server.mjs'), 'utf8');
		const probe = server.indexOf('const info = await probe(src');
		const check = server.indexOf('tooLong(info.durationSeconds, job.maxDurationSeconds)');
		const ladder = server.indexOf('const rungs = ladderFor(info);');
		assert.ok(probe > 0 && check > probe && ladder > check);
		assert.match(server.slice(check, ladder), /new Error\(`too_long: [^`]*`\), \{ fatal: true \}/);
	});
});
