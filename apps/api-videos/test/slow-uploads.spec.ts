/**
 * Uploads over the four lines of the slow-uploads spec, 20 times faster and shorter, against the real router and gate
 * in workerd behind Cloudflare's edge: a piece that breaks never reaches the server, so the client sizes its pieces.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { LINES, scaleLine } from '../../../scripts/slow-line/slow-line.mjs';
import { startServer, upload } from './slow-line/harness';

const MiB = 1024 * 1024;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CASES = [
	{ name: 'very slow', line: scaleLine(LINES['very-slow'], 20), size: 2 * MiB },
	{ name: 'slow and broken', line: scaleLine(LINES['slow-broken'], 20), size: 6 * MiB },
	{ name: 'slow and broken, in silence', line: scaleLine(LINES['slow-broken'], 20), size: 4 * MiB, cutMode: 'silent' as const, stallMs: 1000 },
	{ name: 'comes and goes', line: scaleLine(LINES['comes-and-goes'], 20), size: 16 * MiB },
	{ name: 'slow and broken, to Bunny', line: scaleLine(LINES['slow-broken'], 20), size: 6 * MiB, to: 'bunny' as const },
	{ name: 'good, 64 MiB pieces', line: LINES.good, size: 40 * MiB, piece: 64 * MiB, parts: 6 },
	{ name: 'good, 5 MiB pieces, to Bunny', line: LINES.good, size: 20 * MiB, piece: 5 * MiB, to: 'bunny' as const, parts: 4 },
];

describe('uploads on slow lines', () => {
	let server: Awaited<ReturnType<typeof startServer>>;
	before(async () => { server = await startServer(); });
	after(() => server.close());

	const run = (cases: typeof CASES) => {
		for (const c of cases) it(c.name, async (t) => {
			const i = CASES.indexOf(c);
			const id = `00000000-0000-4000-8000-00000000000${i}`;
			const data = randomBytes(c.size);
			const got = await upload(server, c.line, id, data, { ...c, seed: i + 1, limitMs: Number(process.env.SLOW_UPLOADS_LIMIT_MS ?? 100_000) });
			const stored = await server.stored(id);
			t.diagnostic(JSON.stringify({ ...got, parts: stored.parts }));
			assert.ok(got.finished, `stopped at ${got.offset} of ${data.length}`);
			assert.equal(got.wentBack, 0, 'what the server has is never sent again');
			assert.equal(stored.hash, sha(data), 'the stored file is the file');
			assert.ok(stored.manifest, 'complete for the transcoder');
			if (c.to) assert.equal(sha(server.bunny.data(id)), sha(data), 'and at Bunny');
			assert.ok(got.sent <= 1.15, `sent ${got.sent} times the file`);
			if (c.parts) assert.ok(stored.parts <= c.parts, `${stored.parts} parts`);
		});
	};
	describe('at the same time', { concurrency: true }, () => {
		run(CASES.filter((c) => !c.parts));
		it('a piece too large for the line never arrives, however often it is sent', async (t) => {
			const id = '00000000-0000-4000-8000-000000000008';
			const got = await upload(server, scaleLine(LINES['slow-broken'], 20), id, randomBytes(6 * MiB), { piece: 5 * MiB, seed: 9, limitMs: 12_000 });
			t.diagnostic(JSON.stringify(got));
			assert.ok(got.breaks >= 3, `${got.breaks} breaks`);
			assert.deepEqual([got.offset, (await server.stored(id)).bytes], [0, 0]);
		});
	});
	// Uploads that share the server's memory get smaller parts (partBytesFor), so parts are counted for one alone
	describe('one alone', () => run(CASES.filter((c) => c.parts)));

	it('slow and broken, and Bunny loses the upload in the middle: it goes on, and Bunny gets the whole file from us', async (t) => {
		const sending = await startServer('send-worker.ts');
		t.after(() => sending.close());
		const id = '00000000-0000-4000-8000-000000000009';
		const data = randomBytes(6 * MiB);
		sending.bunny.loseAt(id, 3 * MiB);
		const got = await upload(sending, scaleLine(LINES['slow-broken'], 20), id, data, { to: 'bunny', seed: 9, limitMs: 100_000 });
		assert.ok(got.finished, `stopped at ${got.offset} of ${data.length}`);
		assert.equal(got.wentBack, 0, 'the client never sends again what it sent');
		assert.equal((await sending.stored(id)).hash, sha(data));
		assert.equal(sending.bunny.data(id), undefined, 'Bunny has nothing');
		const sent = await fetch(`http://${sending.host}/send/${id}`, { method: 'POST' });
		t.diagnostic(JSON.stringify({ ...got, parts: (await sending.stored(id)).parts, send: await sent.clone().json() }));
		assert.equal(sent.status, 200, await sent.text());
		assert.equal(sha(sending.bunny.data(id)), sha(data));
		assert.ok(got.sent <= 1.15, `sent ${got.sent} times the file`);
	});
});
