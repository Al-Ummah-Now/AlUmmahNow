/** GET /internal/review/:videoId/thumbnail: the picture the review check may fetch now, or that it is not made yet. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createReviewInternalRouter } from '../src/endpoints/review/reviewInternal';
import { MemoryBucket, videoFixture } from './helpers';

const GUID = '11111111-2222-4333-8444-555555555555';
const HOST = 'vz-test-1.b-cdn.net';
const FRAME = `https://${HOST}/${GUID}/thumbnail.jpg`;

async function ask(over: Record<string, unknown>, id = GUID) {
	const env = {
		videos: new MemoryBucket({ [GUID]: videoFixture({ id: GUID, thumbnailUrl: FRAME, uploadStatus: 'ready', ...over }) }),
		BUNNY_SIGN_URLS: 'true', bunny_stream_library_id: '1', bunny_hostname: HOST, BUNNY_TOKEN_KEY: 'secret',
	};
	const res = await createReviewInternalRouter().request(`/${id}/thumbnail`, {}, env as never);
	return { status: res.status, result: ((await res.json()) as { result?: { url: string | null; stored: string | null; pending: boolean } }).result };
}

describe('the thumbnail of a review check', () => {
	it('is signed, and the stored URL is told apart from it', async () => {
		const { result } = await ask({});
		const signed = new URL(result!.url!);
		assert.equal(signed.origin + signed.pathname, FRAME);
		assert.ok(signed.searchParams.get('token') && Number(signed.searchParams.get('expires')) > Date.now() / 1000);
		assert.deepEqual([result!.stored, result!.pending], [FRAME, false]);
	});

	it("is pending while Bunny has not made it; the creator's own picture never is", async () => {
		assert.deepEqual((await ask({ thumbnailPending: true })).result, { url: null, stored: FRAME, pending: true });
		assert.deepEqual((await ask({ uploadStatus: 'processing' })).result, { url: null, stored: FRAME, pending: true });
		const own = 'https://images.example.org/own.jpg';
		assert.deepEqual((await ask({ uploadStatus: 'processing', thumbnailPending: true, thumbnailType: 'custom', thumbnailUrl: own })).result, { url: own, stored: own, pending: false });
	});

	it('no thumbnail, and no video', async () => {
		assert.deepEqual((await ask({ thumbnailUrl: undefined })).result, { url: null, stored: null, pending: false });
		assert.equal((await ask({}, 'gone')).status, 404);
	});
});
