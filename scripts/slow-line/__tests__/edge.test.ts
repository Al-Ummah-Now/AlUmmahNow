import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { startEdge } from '../edge.mjs';

const seen: number[] = [];
const server = http.createServer(async (req, res) => {
	seen.push(0);
	const at = seen.length - 1;
	for await (const chunk of req) seen[at]! += chunk.length;
	res.setHeader('X-Method', req.method!).end(String(seen[at]));
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const edge = await startEdge({ target: `127.0.0.1:${(server.address() as AddressInfo).port}`, idleMs: 200 });
after(async () => { await edge.close(); server.close(); });
const open = (length: number) => {
	const req = http.request(`http://${edge.host}/x`, { method: 'PATCH', agent: false, headers: { 'content-length': length } });
	const ended = new Promise((resolve) => req.on('error', resolve).on('response', (res) => resolve(res.statusCode)));
	return { req, ended };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a whole request passes with its method, body and answer', async () => {
	const res = await fetch(`http://${edge.host}/x`, { method: 'PATCH', body: randomBytes(300_000) });
	assert.deepEqual([res.headers.get('x-method'), await res.text()], ['PATCH', '300000']);
});

test('the server hears of a request only when its last byte is there', async () => {
	const before = seen.length;
	const { req, ended } = open(200_000);
	req.write(randomBytes(199_999));
	await sleep(100);
	assert.equal(seen.length, before);
	req.end(randomBytes(1));
	assert.equal(await ended, 200);
	assert.equal(seen.at(-1), 200_000);
});

test('a request that breaks or falls silent never reaches the server', async () => {
	const before = seen.length;
	const broken = open(200_000);
	broken.req.write(randomBytes(100_000));
	await sleep(50);
	broken.req.destroy();
	const silent = open(200_000);
	silent.req.write(randomBytes(100_000));
	assert.ok((await silent.ended) instanceof Error, 'the edge ends it');
	assert.equal(seen.length, before);
	assert.equal(edge.stats().lost, 2);
});
