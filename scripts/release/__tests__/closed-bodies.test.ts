/**
 * A release check that needs only a status or a header must not keep its process open (v2026.12.30.3:
 * the thumbnail check passed, then its process waited 6.5 minutes for the server to hang up).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { withClosedBodies } from '../closed-bodies.ts';

/**
 * The size that keeps a process: more than undici buffers (64 KB), with a rest that fits the socket's own buffer,
 * sent in pieces as over a real line.
 */
const PICTURE = 85_000;

const run = (check: string) => {
	const code = `
		const { ${check} } = await import(${JSON.stringify(new URL(check === 'thumbnailCheck' ? '../thumbnail-check.ts' : '../short-links-smoke.ts', import.meta.url).href)});
		const toFake = (url, init) => fetch(process.env.FAKE + '/' + encodeURIComponent(String(url)), init);
		await ${check}('stage', { fetch: toFake, now: () => Date.now() }, { strictStored: true });
		console.log('done');`;
	return new Promise<{ done: boolean; waited: number }>((resolve, reject) => {
		const server = createServer((req, res) => {
			const url = decodeURIComponent(req.url!.slice(1));
			if (/\.jpg|\/v\//.test(url)) {
				res.writeHead(url.includes('/v/') ? 404 : 200, { 'content-type': 'image/jpeg', 'content-length': PICTURE });
				let left = PICTURE;
				const next = () => {
					const n = Math.min(left, 8_000);
					left -= n;
					res.write(Buffer.alloc(n));
					if (left) setTimeout(next, 5);
					else res.end();
				};
				next();
			} else if (/\/api\/|oembed/.test(url)) res.end(JSON.stringify({ data: [{ id: '0174501b-cbc9-41b4-b386-93f9bb8429a7', thumbnailUrl: 'https://images.alummahnow.net/a.jpg' }] }));
			else res.end('<html></html>');
		});
		// As Cloudflare: an idle connection is kept for minutes
		server.keepAliveTimeout = 400_000;
		server.listen(0, '127.0.0.1', () => {
			const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', code], {
				env: { ...process.env, FAKE: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
				stdio: ['ignore', 'pipe', 'inherit'],
			});
			let doneAt = 0;
			child.stdout.on('data', () => (doneAt ||= Date.now()));
			const limit = setTimeout(() => child.kill(), 15_000);
			child.on('error', reject);
			child.on('exit', () => {
				clearTimeout(limit);
				server.closeAllConnections();
				server.close();
				resolve({ done: doneAt > 0, waited: Date.now() - doneAt });
			});
		});
	});
};

describe('a release check whose answers are not all read', () => {
	for (const check of ['thumbnailCheck', 'shortLinksSmoke']) {
		it(`${check}: the process ends when the check does`, async () => {
			const { done, waited } = await run(check);
			assert.ok(done, 'the check finished');
			assert.ok(waited < 5_000, `the process stayed ${waited} ms after the check`);
		});
	}

	it('cancels what was not read, also when the check throws, and leaves the rest alone', async () => {
		const cancelled: string[] = [];
		const answer = (name: string) => new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode(name)); if (name === 'read') c.close(); }, cancel: () => { cancelled.push(name); } }));
		const fake = (async (name: string) => answer(name)) as unknown as typeof fetch;
		await assert.rejects(withClosedBodies(fake, async (get) => {
			assert.equal(await (await get('read')).text(), 'read');
			await get('status only');
			throw new Error('failed');
		}), /failed/);
		assert.deepEqual(cancelled, ['status only']);
	});
});
