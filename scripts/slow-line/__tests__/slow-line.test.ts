import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { after, test } from 'node:test';
import { LINES, scaleLine, startControl, startSlowLine } from '../slow-line.mjs';

const seen: { bytes: number; hash: string; aborted: boolean }[] = [];
const server = http.createServer((req, res) => {
	const hash = createHash('sha256');
	const entry = { bytes: 0, hash: '', aborted: false };
	seen.push(entry);
	req.on('data', (d: Buffer) => { entry.bytes += d.length; hash.update(d); });
	req.on('error', () => { entry.aborted = true; });
	req.on('end', () => { entry.hash = hash.digest('hex'); res.end(entry.hash); });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); });

const send = (url: string, body: Buffer, options: http.RequestOptions = {}) =>
	new Promise<string>((resolve, reject) => {
		const req = http.request(url, { method: 'POST', agent: false, headers: { 'content-length': body.length }, ...options }, (res) => {
			let text = '';
			res.on('data', (d) => (text += d)).on('end', () => resolve(text)).on('error', reject);
		});
		req.on('error', reject).end(body);
	});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

test('the line has its speed and delay, and every byte arrives', async () => {
	const slow = await startSlowLine({ line: { up: 1_600_000, down: 8_000_000, delay: 200 }, target: origin });
	const body = randomBytes(200_000); // 1 s at 1.6 Mbit/s
	const t = performance.now();
	assert.equal(await send(slow.url, body), sha(body));
	const ms = performance.now() - t;
	assert.ok(ms > 1150 && ms < 4000, `took ${ms}`);
	assert.ok(slow.stats().up >= body.length && slow.stats().up < body.length + 500);
	await slow.close();
});

test('as a forward proxy: an absolute-form request and a CONNECT tunnel', async () => {
	const slow = await startSlowLine({ line: LINES.good });
	const body = randomBytes(5000);
	assert.equal(await send(slow.url, body, { path: `http://${origin}/x`, headers: { host: origin, 'content-length': body.length } }), sha(body));
	const answer = await new Promise<string>((resolve, reject) => {
		const socket = net.connect(slow.port, '127.0.0.1', () => socket.write(`CONNECT ${origin} HTTP/1.1\r\nHost: ${origin}\r\n\r\n`));
		let text = '';
		let asked = false;
		socket.on('error', reject).on('data', (d) => {
			text += d;
			if (!asked && text.includes('\r\n\r\n')) { asked = true; text = ''; socket.write(`POST / HTTP/1.1\r\nHost: ${origin}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi`); }
		}).on('end', () => resolve(text));
	});
	assert.ok(answer.includes(sha(Buffer.from('hi'))));
	await slow.close();
});

test('a cut breaks the request for both sides, in the middle of the body', async () => {
	const slow = await startSlowLine({ line: { up: 800_000, down: 800_000, delay: 20, cut: [400, 600] }, target: origin });
	await assert.rejects(send(slow.url, randomBytes(500_000)));
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(slow.stats().cuts, 1);
	assert.ok(seen.at(-1)!.aborted && seen.at(-1)!.bytes > 10_000 && seen.at(-1)!.bytes < 100_000, JSON.stringify(seen.at(-1)));
	await slow.close();
});

test('offline refuses, online lets through; the control port does the same', async () => {
	const slow = await startSlowLine({ line: LINES.good, target: origin });
	const control = await startControl(slow);
	const ask = async (method: string, path: string) => (await fetch(`http://127.0.0.1:${control.port}${path}`, { method })).json() as Promise<{ online: boolean; refused: number }>;
	assert.equal((await ask('POST', '/offline')).online, false);
	await assert.rejects(send(slow.url, Buffer.from('x')));
	assert.equal((await ask('GET', '/stats')).refused, 1);
	await ask('POST', '/online');
	assert.equal(await send(slow.url, Buffer.from('x')), sha(Buffer.from('x')));
	await control.close();
	await slow.close();
});

test('a silent cut tells the server nothing', async () => {
	const slow = await startSlowLine({ line: { up: 800_000, down: 800_000, delay: 0 }, target: origin, cutMode: 'silent' });
	const lost = send(slow.url, randomBytes(500_000)).catch(() => 'closed');
	await new Promise((resolve) => setTimeout(resolve, 400));
	slow.cut();
	const { bytes } = seen.at(-1)!;
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(seen.at(-1)!.aborted, false);
	assert.ok(seen.at(-1)!.bytes - bytes < 6000);
	await slow.close();
	await lost;
});

test('a scaled line sends as many bytes between two cuts', () => {
	const a = LINES['slow-broken'];
	const b = scaleLine(a, 20);
	assert.equal(b.up * b.cut[0], a.up * a.cut[0]);
});
