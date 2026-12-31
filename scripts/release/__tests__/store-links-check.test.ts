import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brandOf, storeListings, type StoreListing } from '../../../packages/tenancy/src/index.ts';
import { checkStoreLinks } from '../store-links-check.ts';
import { HOSTS } from '../smoke.ts';

const LISTINGS = storeListings(brandOf(), 'production');
type Locale = 'en' | 'ar';
const anchors = (listings: readonly StoreListing[], locale: Locale) =>
	listings.map((l) => `<a class="x" href="${l.url[locale].replaceAll('&', '&amp;')}" rel="noopener"><img alt=""/></a>`).join('');

/** Answers /en/apps and /ar/apps with what `page` says, and keeps the addresses asked for. */
function site(page: (locale: Locale) => string | Response) {
	const asked: string[] = [];
	const fetchImpl = (async (input: string | URL | Request) => {
		asked.push(String(input));
		const answer = page(new URL(String(input)).pathname.slice(1, 3) as Locale);
		return typeof answer === 'string' ? new Response(`<html><body>${answer}</body></html>`) : answer;
	}) as typeof fetch;
	return { asked, fetchImpl };
}

describe('store links on the Apps page', () => {
	it('passes when both pages link to each listing in their own language, and asks only our pages', async () => {
		assert.ok(LISTINGS.length > 0);
		const { asked, fetchImpl } = site((locale) => anchors(LISTINGS, locale));
		const results = await checkStoreLinks(undefined, fetchImpl);
		assert.deepEqual(results.map((r) => [r.page, r.ok]), [['/en/apps', true], ['/ar/apps', true]]);
		assert.deepEqual(asked, [`${HOSTS.production.web}/en/apps`, `${HOSTS.production.web}/ar/apps`]);
	});

	it('says which link is missing', async () => {
		// The address in a script or in structured data is not a link
		const { fetchImpl } = site((locale) => (locale === 'en' ? anchors(LISTINGS, 'en') : `<script>"${LISTINGS[0]!.url.ar}"</script>`));
		const [en, ar] = await checkStoreLinks(LISTINGS, fetchImpl);
		assert.equal(en!.ok, true);
		assert.equal(ar!.ok, false);
		assert.equal(ar!.detail, `viewer on googlePlay has no link to ${LISTINGS[0]!.url.ar}`);
	});

	it('says when a link is in the other language, also beside a right one', async () => {
		const only = await checkStoreLinks(LISTINGS, site(() => anchors(LISTINGS, 'en')).fetchImpl);
		assert.deepEqual(only.map((r) => r.ok), [true, false]);
		assert.match(only[1]!.detail, /hl=en \(expected .*hl=ar\)/);
		const both = await checkStoreLinks(LISTINGS, site(() => anchors(LISTINGS, 'en') + anchors(LISTINGS, 'ar')).fetchImpl);
		assert.deepEqual(both.map((r) => r.ok), [false, false]);
	});

	it('checks nothing, and asks nothing, with no stores configured', async () => {
		const { asked, fetchImpl } = site(() => new Response(null, { status: 404 }));
		assert.deepEqual(await checkStoreLinks([], fetchImpl), []);
		assert.deepEqual(asked, []);
	});

	it('covers a new app or store from the registry alone', async () => {
		const more = storeListings({ ...brandOf(), stores: { googlePlay: ['viewer', 'studio'], appStore: { viewer: '1234567890' } } }, 'production');
		assert.equal(more.length, 3);
		assert.ok((await checkStoreLinks(more, site((locale) => anchors(more, locale)).fetchImpl)).every((r) => r.ok));
		const old = await checkStoreLinks(more, site((locale) => anchors(LISTINGS, locale)).fetchImpl);
		assert.match(old[0]!.detail, /viewer on appStore has no link.*studio on googlePlay has no link/);
	});

	it('reports an error answer and a failed request instead of throwing', async () => {
		const down = await checkStoreLinks(LISTINGS, site(() => new Response(null, { status: 503 })).fetchImpl);
		assert.deepEqual(down.map((r) => r.detail), ['HTTP 503', 'HTTP 503']);
		const offline = await checkStoreLinks(LISTINGS, (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch);
		assert.deepEqual(offline.map((r) => [r.ok, r.detail]), [[false, 'connection refused'], [false, 'connection refused']]);
	});

	it('runs in the release after the last rollback step', () => {
		const release = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8');
		assert.ok(release.indexOf('store-links-check.ts') > release.indexOf('- name: Roll back (signed-in check failed)'));
	});
});
