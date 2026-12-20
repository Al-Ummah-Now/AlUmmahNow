/**
 * What this API says and links to for another brand (wiki AUN-TENANTS): its answers for a made-up tenant name
 * nothing of Al Ummah Now, and Al Ummah Now's are the words it always used.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { API_ERROR_CATALOGUE, buildErrorEnvelope, type ApiErrorLang } from '@al-ummah/shared-types';
import { authHostsOf, brandOf, brandOfEnv, brandText, rebrandDocument } from '@al-ummah/tenancy';
import { alUmmahNowIn, MADE_UP_TENANT, registerMadeUpTenant } from '@al-ummah/tenancy/testing';
import { GetTranslationsEndpoint } from '../src/endpoints/i18n/translationsGet';
import { SyncTranslationsEndpoint } from '../src/endpoints/i18n/translationsSync';
import { agentResourceFor } from '../src/lib/agents/token';
import { studioAgentClientIds } from '../src/lib/agents/studio';
import { channelSuspendedError, imagesOrigin } from '../src/lib/brand';
import { imagePathOf } from '../src/lib/csam/imageOwners';
import { fetchAs } from '../src/lib/link-preview';
import { webOrigin } from '../src/lib/media/public-play';
import { clientMetadata } from '../src/lib/social/adapters/bluesky';
import { normalizeInstance } from '../src/lib/social/adapters/mastodon';
import { siteZone } from '../src/lib/sites/store';
import { writeFreezeResponse } from '../src/lib/write-freeze';
import { MemoryBucket, buildApp } from './helpers';

const THEIRS = { TENANT_ID: MADE_UP_TENANT.id };
const contract: object = JSON.parse(readFileSync(new URL('../openapi/v1.json', import.meta.url), 'utf8'));
const UNFILLED = /\{[a-zA-Z]?[bB]rand\w*\}/;
const clean = (value: unknown, what: string) => {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	assert.deepEqual(alUmmahNowIn(text), [], what);
	assert.doesNotMatch(text, UNFILLED, what);
};

function translations(env: object) {
	const bucket = new MemoryBucket();
	const app = buildApp((r: any) => {
		r.post('/sync', SyncTranslationsEndpoint);
		r.get('/t/:locale', GetTranslationsEndpoint);
	}, null);
	const bindings = { global_settings: bucket, ...env } as any;
	return { bucket, sync: () => app.request('/sync', { method: 'POST' }, bindings), get: (locale: string) => app.request(`/t/${locale}`, {}, bindings) };
}

describe('another brand', () => {
	let remove: () => void;
	before(() => {
		remove = registerMadeUpTenant();
	});
	after(() => remove());

	it('gets its pages’ text in its own words, with its own ETag', async () => {
		const theirs = translations(THEIRS);
		const ours = translations({});
		assert.equal((await theirs.sync()).status, 200);
		await ours.sync();
		for (const locale of ['en', 'ar'] as const) {
			const res = await theirs.get(locale);
			const text = await res.text();
			clean(text, locale);
			assert.ok(text.includes(MADE_UP_TENANT.brand.name[locale]!), `${locale} names the brand`);
			assert.notEqual(res.headers.get('etag')?.split('-').pop(), (await ours.get(locale)).headers.get('etag')?.split('-').pop());
		}
	});

	it('is named in every API error', () => {
		const brand = brandOfEnv(THEIRS);
		for (const code of Object.keys(API_ERROR_CATALOGUE))
			for (const lang of ['en', 'ar'] as ApiErrorLang[]) clean(buildErrorEnvelope({ success: false, code }, { status: 400, lang, fillBrand: (text, l) => brandText(text, brand, l) }).message, `${code} ${lang}`);
	});

	it('is named in maintenance, suspension and the API document', async () => {
		const frozen = await writeFreezeResponse(new Request('https://api.palmgrove.test/api/save', { method: 'POST' }), brandOfEnv(THEIRS), { get: async () => 'on' });
		clean(await frozen!.text(), 'write freeze');
		assert.equal(channelSuspendedError(THEIRS), 'This channel is suspended on Palm Grove videos');
		// The release repositories' names and the CSV column named after the product are identifiers, not words
		clean(JSON.stringify(rebrandDocument(contract, brandOfEnv(THEIRS))).replace(/AlUmmahNow(Desktop|Tools|Apple|Android)|al_ummah_now_url/g, ''), 'contract');
	});

	it('links only to its own hosts', () => {
		assert.equal(imagesOrigin(THEIRS), 'https://images.palmgrove.test');
		assert.equal(webOrigin(THEIRS), 'https://web.palmgrove.test');
		// A setting that still lists Al Ummah Now's site is not this brand's
		assert.equal(webOrigin({ ...THEIRS, CORS_ORIGINS: 'https://videos.alummahnow.net' }), 'https://web.palmgrove.test');
		assert.equal(siteZone({ ...THEIRS, SITES_ENV: 'qa' } as never).suffix, 'sites.qa.palmgrove.test');
		assert.equal(imagePathOf('https://images.alummahnow.net/a.jpg', brandOfEnv(THEIRS)), null);
		assert.equal(imagePathOf('https://images.palmgrove.test/a.jpg', brandOfEnv(THEIRS)), '/a.jpg');
	});

	it('introduces itself to other services', async () => {
		const brand = brandOfEnv(THEIRS);
		let sent: Headers | undefined;
		await fetchAs(brand, (async (_url: unknown, init?: RequestInit) => ((sent = new Headers(init?.headers)), new Response('ok'))) as typeof fetch)('https://example.com/', { headers: { accept: 'text/html' } });
		assert.equal(sent?.get('user-agent'), 'PalmGroveLinkPreview/1.0 (+https://palmgrove.test)');
		assert.equal(sent?.get('accept'), 'text/html');
		clean(clientMetadata({ clientId: 'https://api.palmgrove.test/client.json', redirectUri: 'https://api.palmgrove.test/cb' }, 'https://api.palmgrove.test/jwks.json', webOrigin(THEIRS), brand), 'Bluesky client');
		assert.equal(normalizeInstance('palmgrove.test', brand), null, 'its own site is not a Mastodon server');
	});

	it('takes sign-ins only from its own Auth', () => {
		const hosts = authHostsOf(brandOfEnv(THEIRS));
		assert.equal(hosts.production, 'auth.palmgrove.test');
		assert.deepEqual(studioAgentClientIds('https://auth.alummahnow.net', brandOfEnv(THEIRS)), []);
		assert.equal(agentResourceFor({ ...THEIRS, Issuer: 'https://auth.alummahnow.net' } as never), undefined);
	});
});

describe('Al Ummah Now', () => {
	it('keeps its words and hosts', async () => {
		assert.equal(channelSuspendedError({}), 'This channel is suspended on Al Ummah Now videos');
		assert.equal(imagesOrigin({}), 'https://images.alummahnow.net');
		let sent: Headers | undefined;
		await fetchAs(brandOf(), (async (_url: unknown, init?: RequestInit) => ((sent = new Headers(init?.headers)), new Response('ok'))) as typeof fetch)('https://example.com/');
		assert.equal(sent?.get('user-agent'), 'AlUmmahNowLinkPreview/1.0 (+https://alummahnow.net)');
		assert.equal(rebrandDocument(contract, brandOf()), contract);
	});
});
