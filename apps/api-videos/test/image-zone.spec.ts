/**
 * Whose a stored image is (lib/media/imageFiles.ts): every environment stores in the one zone, and each
 * writes and deletes only under its own root, whatever its records and rows say.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deleteImageFile, deleteImageFiles, imagePathInRoot, isOwnImage, ownImagePath, putImageFile } from '../src/lib/media/imageFiles';
import { eraseChannelPostImages, erasePostImages, eraseVideoImages } from '../src/lib/admin/purgeCopies';
import { deleteDesignImage } from '../src/lib/channel-design/images';
import { removeStreamThumbnails } from '../src/lib/live/thumbnail';
import { MemoryBucket } from './helpers';

const IMG = 'https://images.alummahnow.net';
const files = new Set<string>();
const realFetch = globalThis.fetch;
beforeEach(() => {
	files.clear();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		if (!url.hostname.endsWith('storage.bunnycdn.com')) return realFetch(input, init);
		const path = decodeURIComponent(url.pathname.replace(/^\/zone/, ''));
		if (init?.method === 'DELETE') return new Response('{}', { status: files.delete(path) ? 200 : 404 });
		if (init?.method === 'PUT') return files.add(path), new Response('{}', { status: 201 });
		const items = [...files].filter((f) => f.startsWith(path) && !f.slice(path.length).includes('/')).map((f) => ({ ObjectName: f.slice(path.length), IsDirectory: false }));
		return items.length ? Response.json(items) : new Response('not found', { status: 404 });
	}) as typeof fetch;
});
afterEach(() => void (globalThis.fetch = realFetch));

const base = { image_storage_key: 'k', ZONE: 'zone' };
const PRODUCTION = { ...base, ENVIRONMENT: 'production', IMAGE_FOLDER: '' };
const QA = { ...base, IMAGE_FOLDER: 'qa' };
const STAGE = { ...base, ENVIRONMENT: 'stage', IMAGE_FOLDER: 'stage' };
const others = { QA, STAGE, unnamed: base, 'a bad name': { ...base, IMAGE_FOLDER: '../x' }, 'another name for production': { ...base, ENVIRONMENT: 'production', IMAGE_FOLDER: 'X y' } };

describe('whose a stored image is', () => {
	it('each environment has its own root; production is the top', () => {
		assert.equal(ownImagePath(PRODUCTION, '/thumbnails/v1/a.jpg'), '/thumbnails/v1/a.jpg');
		assert.equal(ownImagePath(QA, '/thumbnails/v1/a.jpg'), '/env/qa/thumbnails/v1/a.jpg');
		assert.equal(ownImagePath(STAGE, '/a_avatar.png'), '/env/stage/a_avatar.png');
		for (const name of ['unnamed', 'a bad name', 'another name for production'] as const) assert.equal(ownImagePath(others[name], '/a.png'), '/env/dev/a.png');
		for (const path of ['/thumbnails/v1/a.jpg', '/env/qa/thumbnails/v1/a.jpg', '/env/stage/thumbnails/v1/a.jpg']) assert.equal(imagePathInRoot(path), '/thumbnails/v1/a.jpg');
	});

	it('only its own files: another root, a dot segment, a backslash or a doubled slash does not get around it', () => {
		for (const env of Object.values(others)) {
			for (const path of ['/a_avatar.png', '/thumbnails/v1/a.jpg', '/env/production/a.jpg', '/env/qa', 'env/qa/a.jpg', '/env/qa/../../a.jpg', '/env/qa/./a.jpg', '/env/qa\\a.jpg', '/env/qax/a.jpg', '/x/env/qa/a.jpg']) assert.equal(isOwnImage(env, path), false, path);
			assert.equal(isOwnImage(env, ownImagePath(env, '/thumbnails/v1/a.jpg')), true);
		}
		assert.equal(isOwnImage(QA, '/env/stage/a.jpg'), false);
		assert.equal(isOwnImage(PRODUCTION, '/a.jpg'), true);
		assert.equal(isOwnImage(PRODUCTION, '//a_avatar.jpeg'), true, 'an old address with two slashes');
		for (const path of ['/env/qa/a.jpg', '//env/qa/a.jpg', '/x/../env/qa/a.jpg']) assert.equal(isOwnImage(PRODUCTION, path), false, path);
	});

	it('a delete or a write of another environment\'s file changes nothing', async () => {
		for (const env of Object.values(others)) {
			files.add('/thumbnails/v1/a.jpg');
			assert.equal(await deleteImageFile(env, '/thumbnails/v1/a.jpg'), 'not_ours');
			assert.equal(await deleteImageFiles(env, ['/thumbnails/v1/a.jpg']), 0);
			await assert.rejects(putImageFile(env, '/thumbnails/v1/a.jpg', new Blob(['x']).stream() as ReadableStream));
			assert.deepEqual([...files], ['/thumbnails/v1/a.jpg']);
		}
	});

	it('a copy of production\'s records: erasing a video, a post, a channel, a stream or a design image leaves production\'s files', async () => {
		const theirs = ['/thumbnails/v1/a.jpg', '/community-posts/ch1/p.png', '/channel-design/ch1/img_x.png'];
		for (const env of [QA, STAGE, base]) {
			files.clear();
			const own = theirs.map((path) => ownImagePath(env, path));
			for (const path of [...theirs, ...own]) files.add(path);
			await eraseVideoImages(env, 'v1', { thumbnailUrl: `${IMG}/thumbnails/v1/a.jpg` });
			await removeStreamThumbnails(env, 'v1');
			await erasePostImages(env, { images: [{ url: `${IMG}/community-posts/ch1/p.png` }] }, 'ch1');
			await eraseChannelPostImages(env, 'ch1');
			const images = (path: string) => ({ 'design/ch1/images.json': [{ id: 'img_x', url: `${IMG}${path}`, alt: '', contentType: 'image/png', bytes: 1, status: 'approved' }] });
			for (const path of [theirs[2]!, own[2]!]) await deleteDesignImage({ ...env, channel_sections: new MemoryBucket(images(path)) } as never, 'ch1', 'img_x');
			assert.deepEqual([...files].sort(), [...theirs].sort());
		}
	});

	it('production erases its own as before', async () => {
		for (const path of ['/thumbnails/v1/a.jpg', '/thumbnails/v1/b.jpg', '/env/qa/thumbnails/v1/a.jpg']) files.add(path);
		assert.equal(await eraseVideoImages(PRODUCTION, 'v1', null), 2);
		assert.deepEqual([...files], ['/env/qa/thumbnails/v1/a.jpg']);
	});

	it('nothing else writes to or deletes from the zone, and every environment but production names its folder', () => {
		const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : /\.ts$/.test(e.name) ? [join(dir, e.name)] : []));
		const root = join(__dirname, '..');
		const users = sources(join(root, 'src')).filter((f) => /bunny\/storage['"]/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(root.length + 1));
		assert.deepEqual(users, ['src/lib/media/imageFiles.ts']);
		const zones = (file: string) => [...readFileSync(join(root, file), 'utf8').matchAll(/"ZONE": "[^"]+",\n((?:.*\n){3})/g)].map((m) => /"IMAGE_FOLDER": "([a-z]*)"/.exec(m[1]!)?.[1] ?? null);
		assert.deepEqual(zones('wrangler.jsonc'), ['', 'stage']);
		assert.deepEqual(zones('wrangler.qa.jsonc'), ['qa']);
	});
});
