/** Two brands on one media Worker (wiki AUN-TENANTS): files, signing keys and the edge cache are each brand's; encoding capacity is shared. */
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { mediaPlayUrl, TRANSCODE_LIMIT_KEY } from '@al-ummah/shared-types';
import { registerTestTenant, type Tenant } from '@al-ummah/tenancy';
import { withTenancy } from '@al-ummah/tenancy/worker';
import { handlePrivate } from '../src/edge';
import type { Env } from '../src/env';
import { clearTranscodeLimitCache, readTranscodeLimit } from '../src/slot-state';

const VID = '0b3c2a1e-1111-2222-3333-444455556666';
const REV = 'abcdefgh12345678';
const FILE = `priv/${VID}/${REV}/master.m3u8`;
const HOME = 'media.alummahnow.net';
const OTHER = 'media.testbrand.test';

let remove = () => {};
before(async () => {
	// By address: the type check covers this app's own files only
	const { testTenant } = (await import(new URL('../../../packages/tenancy/test/fixture.ts', import.meta.url).href)) as { testTenant(): Tenant };
	const tenant = testTenant();
	tenant.brand.domains.production.media = OTHER;
	remove = registerTestTenant(tenant);
});
after(() => remove());

const bucket = (objects: Record<string, string>) => ({
	get: async (key: string) => (key in objects ? { body: new Response(objects[key]).body, json: async () => JSON.parse(objects[key]!), size: objects[key]!.length, httpEtag: '"e"', httpMetadata: {} } : null),
});

it('a private file, its link and its cached copy belong to one brand', async () => {
	const stored = new Map<string, Response>();
	const cache = {
		match: async (req: Request) => stored.get(req.url)?.clone(),
		put: async (req: Request, res: Response) => void stored.set(req.url, res),
	} as unknown as Cache;
	const env = {
		MEDIA_PRIVATE: bucket({ [FILE]: 'home' }), MEDIA_PRIVATE__TESTBRAND: bucket({ [FILE]: 'other' }),
		MEDIA_SIGN_KEY: 'home-key', MEDIA_SIGN_KEY__TESTBRAND: 'other-key',
	};
	const waits: Promise<unknown>[] = [];
	const worker = withTenancy({ fetch: (request: Request, view: Env, ctx: ExecutionContext) => handlePrivate(request, view, ctx, cache) });
	const get = async (host: string, key: string) => {
		const url = await mediaPlayUrl(host, 'priv', VID, REV, 'master.m3u8', { key });
		const res = await worker.fetch(new Request(url), env as never, { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} } as never);
		await Promise.all(waits);
		return res.status === 200 ? `${await res.text()} ${res.headers.get('x-media-cache')}` : res.status;
	};
	assert.equal(await get(HOME, 'home-key'), 'home MISS');
	assert.equal(await get(OTHER, 'other-key'), 'other MISS');
	assert.equal(await get(HOME, 'home-key'), 'home HIT');
	assert.equal(await get(OTHER, 'other-key'), 'other HIT');
	assert.equal(await get(OTHER, 'home-key'), 403);
	assert.equal(await get(HOME, 'other-key'), 403);
});

it('every brand follows the platform\'s encoding limit', async () => {
	clearTranscodeLimitCache();
	const env = {
		GLOBAL_SETTINGS: bucket({ [TRANSCODE_LIMIT_KEY]: JSON.stringify({ min: 1, max: 2 }) }),
		GLOBAL_SETTINGS__TESTBRAND: bucket({ [TRANSCODE_LIMIT_KEY]: JSON.stringify({ min: 5, max: 5 }) }),
		MEDIA_TRANSCODE_CEILING: '8',
	};
	const worker = withTenancy({ fetch: async (_request: Request, view: Env) => Response.json(await readTranscodeLimit(view)) });
	const read = async (host: string) => (await worker.fetch(new Request(`https://${host}/`), env as never)).json();
	const home = await read(HOME);
	assert.deepEqual(home, { min: 1, max: 2 });
	assert.deepEqual(await read(OTHER), home);
});
