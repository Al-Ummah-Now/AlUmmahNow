/** Traffic sources (docs/specs/CREATOR-STUDIO.md §8.4): POST /api/videos/:id/view carries where the view came from. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VideoView } from '../src/endpoints/video/videoView';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';

function routes(r: any) {
	r.post('/api/videos/:id/view', VideoView);
}

/** The website's server */
const OURS = { 'X-API-Key': 'k-1' };

async function view(body: Record<string, unknown>, headers: Record<string, string> = {}) {
	const queue = new MemoryQueue();
	const res = await buildApp(routes).request(
		'/api/videos/v1/view',
		{ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) },
		{ videos: new MemoryBucket({ v1: videoFixture() }), queue, INTERNAL_API_KEY: { get: async () => 'k-1' } },
	);
	return { res, payload: queue.messages[0]?.payload };
}

describe('POST /api/videos/:id/view traffic source', () => {
	it('queues a valid internal source, and no host for it', async () => {
		const { res, payload } = await view({ trafficSource: 'search', referrerHost: 'example.org' });
		assert.equal(res.status, 200);
		assert.equal(payload.trafficSource, 'search');
		assert.equal(payload.referrerHost, undefined);
	});

	it('keeps the normalized host of an external view', async () => {
		const { payload } = await view({ trafficSource: 'external', referrerHost: 'WWW.Example.org' });
		assert.equal(payload.trafficSource, 'external');
		assert.equal(payload.referrerHost, 'www.example.org');
	});

	it('counts the view but drops a host that is not a bare host', async () => {
		const { res, payload } = await view({ trafficSource: 'external', referrerHost: 'example.org/secret?x=1' });
		assert.equal(res.status, 200);
		assert.equal(payload.trafficSource, 'external');
		assert.equal(payload.referrerHost, undefined);
	});

	it('refuses an unknown source', async () => {
		const { res, payload } = await view({ trafficSource: 'bogus' });
		assert.equal(res.status, 400);
		assert.equal(payload, undefined);
	});

	it('sends unknown when an older client sends no source', async () => {
		const { res, payload } = await view({ watchTime: 0 });
		assert.equal(res.status, 200);
		assert.equal(payload.trafficSource, 'unknown');
	});
});

describe('POST /api/videos/:id/view interface language and forwarded origin', () => {
	it('queues the interface language from the body, else from X-App-Locale', async () => {
		assert.equal((await view({ uiLanguage: 'ar' }, { 'X-App-Locale': 'en' })).payload.originLanguage, 'ar');
		assert.equal((await view({}, { 'X-App-Locale': 'ar-EG' })).payload.originLanguage, 'ar');
	});

	it('leaves the language out when it is unknown, and never reads the browser languages', async () => {
		const { res, payload } = await view({}, { 'X-App-Locale': 'fr', 'Accept-Language': 'ar' });
		assert.equal(res.status, 200);
		assert.equal('originLanguage' in payload, false);
	});

	it('takes the viewer facts the website forwards for the browser it served', async () => {
		const { payload } = await view({ viewer: { device: 'phone', country: 'EG', campaign: 'telegram' } }, OURS);
		assert.equal(payload.originSurface, 'web');
		assert.equal(payload.originDevice, 'phone');
		assert.equal(payload.originCountry, 'EG');
		assert.equal(payload.originCampaign, 'telegram');
		assert.equal((await view({ source: 'embed', viewer: { device: 'tv' } }, OURS)).payload.originSurface, 'embed');
	});

	it('believes nobody else about the viewer', async () => {
		for (const headers of [{}, { 'X-API-Key': 'wrong' }]) {
			const { res, payload } = await view({ viewer: { device: 'tv', country: 'EG', campaign: 'x' } }, { ...headers, 'cf-ipcountry': 'SA' });
			assert.equal(res.status, 200);
			assert.equal(payload.originCountry, 'SA');
			assert.notEqual(payload.originDevice, 'tv');
			assert.equal('originCampaign' in payload, false);
		}
	});

	it('a native app speaks for itself', async () => {
		const { payload } = await view({ viewer: { device: 'tv', country: 'EG' } }, { ...OURS, 'X-AUN-Client': 'aun-ios/1.4.0 (iOS 18.1)', 'cf-ipcountry': 'SA' });
		assert.equal(payload.originSurface, 'ios');
		assert.equal(payload.originDevice, 'phone');
		assert.equal(payload.originCountry, 'SA');
	});
});
