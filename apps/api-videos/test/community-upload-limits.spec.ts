/**
 * Community post uploads have one size limit, shared with the web composer
 * (@al-ummah/shared-types COMMUNITY_UPLOAD_LIMITS): images up to 5 MB, GIFs
 * up to 10 MB. Over the limit the API answers 413 with code file_too_large,
 * the file name and the limit, before anything is stored, so the composer can
 * say which file is too large and what the limit is.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { COMMUNITY_FILE_TOO_LARGE, COMMUNITY_REQUEST_MAX_BYTES, COMMUNITY_UPLOAD_LIMITS, COMMUNITY_UPLOAD_LIMITS_KEY } from '@al-ummah/shared-types';
import { clearPlatformLimitsCache } from '../src/lib/platform/limits';
import { UploadCommunityPostImages } from '../src/endpoints/community/upload-images';
import { UploadCommunityPostGif } from '../src/endpoints/community/upload-gif';
import { MemoryBucket, buildApp } from './helpers';
import { jpeg } from './pictures';

const realFetch = globalThis.fetch;
let stored: string[];
let files: Uint8Array[];

beforeEach(() => {
	stored = [];
	files = [];
	clearPlatformLimitsCache();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if ((init?.method ?? 'GET') === 'PUT') {
			stored.push(new URL(String(input)).pathname);
			files.push(new Uint8Array(await new Response(init!.body).arrayBuffer()));
		}
		return new Response('{}', { status: 201 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

// A whole picture; the rest of the file is padding after its end
const JPEG_HEAD = [...jpeg()];
// A whole one-frame 1×1 GIF (the upload reads its size and frames); the rest of the file is padding after its trailer
const GIF_HEAD = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0, 0x3b];

function fileOf(head: number[], bytes: number, name: string, type: string): File {
	const data = new Uint8Array(bytes);
	data.set(head);
	return new File([data], name, { type });
}

function harness(settings?: { imageMb: number; gifMb: number }) {
	const global_settings = new MemoryBucket(settings ? { [COMMUNITY_UPLOAD_LIMITS_KEY]: { ...settings, updatedAt: null, updatedBy: null } } : {});
	const env = {
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'alice', name: 'Channel' } }),
		image_storage_key: 'key',
		ZONE: 'zone',
		global_settings,
	};
	const app = buildApp((router) => {
		router.post('/api/community/media/upload/images', UploadCommunityPostImages);
		router.post('/api/community/media/upload/gif', UploadCommunityPostGif);
	}, { userId: 'alice' });
	const send = (path: string, field: string, files: File[], headers: Record<string, string> = {}) => {
		const form = new FormData();
		for (const f of files) form.append(field, f);
		return app.request(path, { method: 'POST', headers: { channelId: 'ch1', ...headers }, body: form }, env);
	};
	return { send, global_settings };
}

describe('community upload size limits', () => {
	it('the shared limits are 5 MB for images and 10 MB for GIFs', () => {
		assert.equal(COMMUNITY_UPLOAD_LIMITS.imageBytes, 5 * 1024 * 1024);
		assert.equal(COMMUNITY_UPLOAD_LIMITS.gifBytes, 10 * 1024 * 1024);
	});

	it('accepts an image exactly at the limit', async () => {
		const res = await harness().send('/api/community/media/upload/images', 'images', [fileOf(JPEG_HEAD, COMMUNITY_UPLOAD_LIMITS.imageBytes, 'a.jpg', 'image/jpeg')]);
		assert.equal(res.status, 200, await res.clone().text());
		assert.equal(stored.length, 1);
	});

	it('an image and a GIF are stored written anew, without what follows their end', async () => {
		const { send } = harness();
		for (const [path, field, head, type] of [['images', 'images', JPEG_HEAD, 'image/jpeg'], ['gif', 'gif', GIF_HEAD, 'image/gif']] as const) {
			const res = await send(`/api/community/media/upload/${path}`, field, [fileOf([...head], head.length + 500, 'a', type)]);
			assert.equal(res.status, 200, await res.clone().text());
			assert.deepEqual([...files.pop()!], [...head]);
		}
	});

	it('refuses an image over the limit with 413 and stores none of the batch', async () => {
		const res = await harness().send('/api/community/media/upload/images', 'images', [
			fileOf(JPEG_HEAD, 1000, 'small.jpg', 'image/jpeg'),
			fileOf(JPEG_HEAD, COMMUNITY_UPLOAD_LIMITS.imageBytes + 1, 'photo.jpg', 'image/jpeg'),
		]);
		assert.equal(res.status, 413);
		const body = (await res.json()) as Record<string, unknown>;
		assert.equal(body.code, COMMUNITY_FILE_TOO_LARGE);
		assert.equal(body.fileName, 'photo.jpg');
		assert.equal(body.maxBytes, COMMUNITY_UPLOAD_LIMITS.imageBytes);
		assert.equal(body.size, COMMUNITY_UPLOAD_LIMITS.imageBytes + 1);
		assert.deepEqual(stored, []);
	});

	it('accepts a GIF at the limit and refuses one over it with 413', async () => {
		const ok = await harness().send('/api/community/media/upload/gif', 'gif', [fileOf(GIF_HEAD, COMMUNITY_UPLOAD_LIMITS.gifBytes, 'a.gif', 'image/gif')]);
		assert.equal(ok.status, 200, await ok.clone().text());
		const big = await harness().send('/api/community/media/upload/gif', 'gif', [fileOf(GIF_HEAD, COMMUNITY_UPLOAD_LIMITS.gifBytes + 1, 'big.gif', 'image/gif')]);
		assert.equal(big.status, 413);
		const body = (await big.json()) as Record<string, unknown>;
		assert.equal(body.code, COMMUNITY_FILE_TOO_LARGE);
		assert.equal(body.fileName, 'big.gif');
		assert.equal(body.maxBytes, COMMUNITY_UPLOAD_LIMITS.gifBytes);
	});

	it('a refusal is the error envelope (apiError): success false, the catalogue code, and the file details', async () => {
		const res = await harness().send('/api/community/media/upload/gif', 'gif', [fileOf(GIF_HEAD, COMMUNITY_UPLOAD_LIMITS.gifBytes + 1, 'big.gif', 'image/gif')]);
		const body = (await res.json()) as Record<string, unknown>;
		assert.deepEqual([body.success, body.code, typeof body.error], [false, 'file_too_large', 'string']);
	});

	it('enforces the admin setting (#1430), read once per request', async () => {
		const h = harness({ imageMb: 1, gifMb: 2 });
		let reads = 0;
		const get = h.global_settings.get.bind(h.global_settings);
		h.global_settings.get = (async (key: string) => {
			if (key === COMMUNITY_UPLOAD_LIMITS_KEY) reads++;
			return get(key);
		}) as never;
		const MB = 1024 * 1024;
		const res = await h.send('/api/community/media/upload/images', 'images', [
			fileOf(JPEG_HEAD, MB, 'a.jpg', 'image/jpeg'),
			fileOf(JPEG_HEAD, MB, 'b.jpg', 'image/jpeg'),
			fileOf(JPEG_HEAD, MB + 1, 'c.jpg', 'image/jpeg'),
		]);
		assert.equal(res.status, 413);
		const body = (await res.json()) as Record<string, unknown>;
		assert.deepEqual([body.code, body.fileName, body.maxBytes], ['file_too_large', 'c.jpg', MB]);
		assert.equal(reads, 1);
		assert.deepEqual(stored, []);
		const gif = await h.send('/api/community/media/upload/gif', 'gif', [fileOf(GIF_HEAD, 2 * MB + 1, 'big.gif', 'image/gif')]);
		assert.equal(((await gif.json()) as Record<string, unknown>).maxBytes, 2 * MB);
	});

	it('refuses a request declared over the whole-request cap before reading it (payload_too_large)', async () => {
		assert.ok(COMMUNITY_REQUEST_MAX_BYTES < 100 * 1024 * 1024, 'below the 100 MB a Worker accepts');
		const res = await harness().send('/api/community/media/upload/images', 'images', [fileOf(JPEG_HEAD, 1000, 'a.jpg', 'image/jpeg')], { 'Content-Length': String(COMMUNITY_REQUEST_MAX_BYTES + 1) });
		assert.equal(res.status, 413);
		const body = (await res.json()) as Record<string, unknown>;
		assert.deepEqual([body.success, body.code, body.maxBytes], [false, 'payload_too_large', COMMUNITY_REQUEST_MAX_BYTES]);
		assert.deepEqual(stored, []);
	});

	it('refuses images that fit one by one but not together (payload_too_large), storing none', async () => {
		const MB = 1024 * 1024;
		const each = 24 * MB;
		const count = Math.floor(COMMUNITY_REQUEST_MAX_BYTES / each) + 1;
		const files = Array.from({ length: count }, (_, i) => fileOf(JPEG_HEAD, each, `p${i}.jpg`, 'image/jpeg'));
		const res = await harness({ imageMb: 25, gifMb: 25 }).send('/api/community/media/upload/images', 'images', files);
		assert.equal(res.status, 413);
		const body = (await res.json()) as Record<string, unknown>;
		assert.deepEqual([body.code, body.maxBytes], ['payload_too_large', COMMUNITY_REQUEST_MAX_BYTES]);
		assert.deepEqual(stored, []);
	});
});
