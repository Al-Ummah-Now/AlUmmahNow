/** An upload whose sign-in ends, whose device is away longer than every retry, or whose server goes down: it goes on from what is stored. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startServer } from './slow-line/harness';

const MB = 1_000_000;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('uploads that are left alone', () => {
	let server: Awaited<ReturnType<typeof startServer>>;
	before(async () => { server = await startServer(); });
	after(() => server.close());

	const head = async (path: string, headers = {}) => {
		const res = await fetch(`http://${server.host}${path}`, { method: 'HEAD', headers: { 'Tus-Resumable': '1.0.0', ...headers } });
		return { status: res.status, offset: Number(res.headers.get('Upload-Offset') ?? NaN) };
	};
	/** Sends `data` up to `to` as one piece: `slowly` pauses between parts of 1 MB, `leaveAfter` never sends the rest. */
	const patch = (path: string, data: Buffer, offset: number, o: { to?: number; slowly?: number; leaveAfter?: number; headers?: object } = {}) => {
		const to = o.to ?? data.length;
		const req = http.request(`http://${server.host}${path}`, { method: 'PATCH', headers: { 'Tus-Resumable': '1.0.0', 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': offset, 'Content-Length': to - offset, ...o.headers } });
		const answer = new Promise<number | 'cut'>((resolve) => req.on('response', (res) => { res.on('error', () => {}).resume(); resolve(res.statusCode!); }).on('error', () => resolve('cut')));
		const sent = (async () => {
			for (let at = offset; at < Math.min(to, o.leaveAfter ?? to); at += MB) {
				req.write(data.subarray(at, Math.min(to, at + MB)));
				if (o.slowly) await sleep(o.slowly);
			}
			if (!o.leaveAfter) req.end();
		})();
		return { req, answer, sent };
	};
	const whole = async (id: string, data: Buffer) => {
		const stored = await server.stored(id);
		assert.deepEqual([stored.hash, stored.manifest], [sha(data), true]);
	};

	it('a sign-in that ends while a piece is on its way: that piece is refused, the next one with a new sign-in goes on', async () => {
		const id = '00000000-0000-4000-8000-0000000000a1';
		const data = randomBytes(6 * MB);
		const path = await server.create(id, data.length);
		const old = { 'X-Test-Token-Until': String(Date.now() + 700) };
		assert.equal(await patch(path, data, 0, { to: 3 * MB, headers: old }).answer, 204);
		assert.equal(await patch(path, data, 3 * MB, { slowly: 400, headers: old }).answer, 401);
		assert.equal((await head(path, old)).status, 401);
		assert.deepEqual(await head(path), { status: 200, offset: 3 * MB });
		assert.equal(await patch(path, data, 3 * MB).answer, 204);
		await whole(id, data);
	});

	it('the server ends in the middle of an upload: every piece it had answered is there, only the open one is sent again', async () => {
		const id = '00000000-0000-4000-8000-0000000000a2';
		const data = randomBytes(12 * MB);
		const path = await server.create(id, data.length);
		assert.equal(await patch(path, data, 0, { to: 4 * MB }).answer, 204);
		assert.equal(await patch(path, data, 4 * MB, { to: 8 * MB }).answer, 204);
		const open = patch(path, data, 8 * MB, { leaveAfter: 10 * MB });
		await open.sent;
		await server.restart();
		assert.equal(await open.answer, 'cut');
		assert.deepEqual(await head(path), { status: 200, offset: 8 * MB });
		assert.equal(await patch(path, data, 8 * MB).answer, 204);
		await whole(id, data);
	});

	it('a device away longer than every retry and longer than its upload session goes on from what arrived', async () => {
		const id = '00000000-0000-4000-8000-0000000000a3';
		const data = randomBytes(6 * MB);
		const path = await server.create(id, data.length);
		assert.equal(await patch(path, data, 0, { to: 3 * MB }).answer, 204);
		const { req, sent } = patch(path, data, 3 * MB, { leaveAfter: 5 * MB });
		await sent;
		req.destroy();
		await server.forgetSession(path);
		await server.restart();
		assert.deepEqual(await head(path), { status: 200, offset: 3 * MB });
		assert.equal(await patch(path, data, 3 * MB).answer, 204);
		await whole(id, data);
	});
});
