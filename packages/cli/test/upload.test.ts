import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Args, parseArgs } from '../src/args';
import { readConfig } from '../src/config';
import { Context } from '../src/context';
import { accountFor, openStore } from '../src/store/index';
import { FINGERPRINT_EDGE_BYTES, fingerprintOf, localFile, transfer } from '../src/upload/tus';
import { fakeIo, jwt, tempDir, type Route } from './helpers';

async function signedInContext(route: Route) {
	const io = fakeIo({ fetch: route });
	const store = await openStore(io);
	await store.set(
		accountFor('default', 'api'),
		JSON.stringify({ v: 1, env: 'qa', resource: 'https://videos.api.qa.alummahnow.net', access_token: jwt({}), refresh_token: 'r', expires_at: Date.now() + 3_600_000, scope: '' }),
	);
	const { writeConfig } = await import('../src/config');
	await writeConfig(io, { version: 1, profiles: { default: { env: 'qa' } } });
	const ctx = new Context(io, 'en', new Args(parseArgs([])), await readConfig(io));
	return { io, ctx };
}

async function videoFile(size: number): Promise<{ path: string; bytes: Buffer }> {
	const bytes = randomBytes(size);
	const path = join(tempDir(), 'clip.mp4');
	await writeFile(path, bytes);
	return { path, bytes };
}

describe('fingerprint', () => {
	it('hashes the first and last MiB like Studio does', async () => {
		const { path, bytes } = await videoFile(3 * FINGERPRINT_EDGE_BYTES + 5);
		const fp = await fingerprintOf(await localFile(path));
		const expected = createHash('sha256').update(bytes.subarray(0, FINGERPRINT_EDGE_BYTES)).update(bytes.subarray(bytes.length - FINGERPRINT_EDGE_BYTES)).digest('hex');
		assert.equal(fp.hash, expected);
		assert.equal(fp.size, bytes.length);
		assert.equal(fp.name, 'clip.mp4');
	});

	it('a small file is hashed whole', async () => {
		const { path, bytes } = await videoFile(1000);
		assert.equal((await fingerprintOf(await localFile(path))).hash, createHash('sha256').update(bytes).digest('hex'));
	});
});

describe('transfer', () => {
	it('creates the TUS upload, then sends every chunk in order', async () => {
		const { path, bytes } = await videoFile(250_000);
		const received: Buffer[] = [];
		let offset = 0;
		const calls: string[] = [];
		const { ctx } = await signedInContext(async (req) => {
			calls.push(`${req.method} ${new URL(req.url).pathname}`);
			assert.equal(req.headers.get('Tus-Resumable'), '1.0.0');
			assert.match(req.headers.get('Authorization') ?? '', /^Bearer /);
			assert.equal(req.headers.get('channelId'), 'ch1');
			if (req.method === 'POST') {
				assert.equal(req.headers.get('Upload-Length'), String(bytes.length));
				assert.match(req.headers.get('Upload-Metadata') ?? '', new RegExp(`^tusSessionId ${Buffer.from('sess').toString('base64')},filename `));
				return new Response(null, { status: 201, headers: { Location: 'https://videos.api.qa.alummahnow.net/api/videos/tus/up1' } });
			}
			assert.equal(req.headers.get('Upload-Offset'), String(offset));
			const body = Buffer.from(await req.arrayBuffer());
			received.push(body);
			offset += body.length;
			return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset) } });
		});
		const progress: number[] = [];
		await transfer(ctx, await localFile(path), 'h', { videoId: 'v1', tusSessionId: 'sess', chunkSize: 100_000 }, 'ch1', {
			progress: (d) => progress.push(d),
			resumed: () => assert.fail('nothing to resume'),
		});
		assert.deepEqual(Buffer.concat(received), bytes);
		// Chunks are at least 256 KiB: one PATCH here
		assert.deepEqual(calls, ['POST /api/videos/tus', 'PATCH /api/videos/tus/up1']);
		assert.deepEqual(progress, [bytes.length]);
	});

	it('resumes a reused upload from the offset the server holds', async () => {
		const { path, bytes } = await videoFile(600_000);
		let patchedFrom = -1;
		const { ctx } = await signedInContext(async (req) => {
			if (req.method === 'HEAD') return new Response(null, { status: 200, headers: { 'Upload-Offset': '300000' } });
			if (req.method === 'PATCH') {
				const at = Number(req.headers.get('Upload-Offset'));
				if (patchedFrom === -1) patchedFrom = at;
				const body = Buffer.from(await req.arrayBuffer());
				assert.deepEqual(body, bytes.subarray(at, at + body.length));
				return new Response(null, { status: 204, headers: { 'Upload-Offset': String(at + body.length) } });
			}
			assert.fail(`unexpected ${req.method}`);
		});
		let resumedAt = -1;
		await transfer(ctx, await localFile(path), 'h', { videoId: 'v1', tusSessionId: 'sess', chunkSize: 262_144, tusUploadId: 'up9' }, 'ch1', {
			progress: () => undefined,
			resumed: (d) => (resumedAt = d),
		});
		assert.equal(resumedAt, 300_000);
		assert.equal(patchedFrom, 300_000);
	});

	for (const [what, named, from] of [
		['same size, another name, no hash: from 0', { tusUploadFileName: 'other.mp4' }, 0],
		['same size and name, another hash: from 0', { tusUploadFileName: 'clip.mp4', tusUploadFileHash: 'x' }, 0],
		['renamed, same hash: goes on', { tusUploadFileName: 'old.mp4', tusUploadFileHash: 'h' }, 300_000],
		['its own upload after a new session: goes on', { tusUploadFileName: 'clip.mp4' }, 300_000],
	] as const) {
		it(`an earlier upload of the video: ${what}`, async () => {
			const { path, bytes } = await videoFile(600_000);
			const sent: [string, number][] = [];
			const { ctx } = await signedInContext(async (req) => {
				const id = new URL(req.url).pathname.split('/').pop()!;
				if (req.method === 'POST') return new Response(null, { status: 201, headers: { Location: '/api/videos/tus/new.v1' } });
				if (req.method === 'HEAD') return new Response(null, { status: 200, headers: { 'Upload-Offset': id === 'up9.v1' ? '300000' : '0' } });
				const at = Number(req.headers.get('Upload-Offset'));
				sent.push([id, at]);
				return new Response(null, { status: 204, headers: { 'Upload-Offset': String(at + (await req.arrayBuffer()).byteLength) } });
			});
			await transfer(ctx, await localFile(path), 'h', { videoId: 'v1', tusSessionId: 's2', chunkSize: bytes.length, tusUploadId: 'up9.v1', ...named }, 'ch1', { progress: () => undefined, resumed: () => undefined });
			assert.deepEqual(sent[0], [from ? 'up9.v1' : 'new.v1', from]);
		});
	}

	it('follows the server offset on 409', async () => {
		const { path, bytes } = await videoFile(300_000);
		let first = true;
		const offsets: number[] = [];
		const { ctx } = await signedInContext(async (req) => {
			if (req.method === 'POST') return new Response(null, { status: 201, headers: { Location: '/api/videos/tus/up2' } });
			const at = Number(req.headers.get('Upload-Offset'));
			offsets.push(at);
			if (first) {
				first = false;
				return new Response('{}', { status: 409, headers: { 'Upload-Offset': '100' } });
			}
			const body = Buffer.from(await req.arrayBuffer());
			return new Response(null, { status: 204, headers: { 'Upload-Offset': String(at + body.length) } });
		});
		await transfer(ctx, await localFile(path), 'h', { videoId: 'v1', tusSessionId: 's', chunkSize: 1 }, 'ch1', { progress: () => undefined, resumed: () => undefined });
		assert.deepEqual(offsets.slice(0, 2), [0, 100]);
		assert.equal(offsets.at(-1)! < bytes.length, true);
	});

	it('a 4xx refusal stops with the reason', async () => {
		const { path } = await videoFile(1000);
		const { ctx } = await signedInContext(async () => new Response(JSON.stringify({ error: 'tusSessionId required in metadata' }), { status: 400 }));
		await assert.rejects(
			transfer(ctx, await localFile(path), 'h', { videoId: 'v1', tusSessionId: 's', chunkSize: 1 }, 'ch1', { progress: () => undefined, resumed: () => undefined }),
			/tusSessionId required/,
		);
	});
});
