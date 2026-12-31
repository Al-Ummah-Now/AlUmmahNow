import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brandOf, storeListings, type StoreListing } from '../../../packages/tenancy/src/index.ts';
import { checkStoreLinks, PAUSE_MS, TRIES } from '../store-links-check.ts';

const PAGES = ['https://videos.alummahnow.net/en/apps', 'https://www.alummahnow.net/en/apps/', 'https://videos.alummahnow.net/ar/apps', 'https://www.alummahnow.net/ar/apps/'];
const LISTINGS = storeListings(brandOf(), 'production');
type Locale = 'en' | 'ar';
const anchors = (listings: readonly StoreListing[], locale: Locale) =>
	listings.map((l) => `<a class="x" href="${l.url[locale].replaceAll('&', '&amp;')}" rel="noopener"><img alt=""/></a>`).join('');

/** Answers the Apps pages with what `page` says, and keeps the addresses asked for. */
function site(page: (locale: Locale, url: URL) => string | Response) {
	const asked: string[] = [];
	const fetchImpl = (async (input: string | URL | Request) => {
		asked.push(String(input));
		const url = new URL(String(input));
		const answer = page(url.pathname.slice(1, 3) as Locale, url);
		return typeof answer === 'string' ? new Response(`<html><body>${answer}</body></html>`) : answer;
	}) as typeof fetch;
	return { asked, fetchImpl };
}

/** The check without its pauses. */
const check = (listings: readonly StoreListing[] | undefined, fetchImpl: typeof fetch) => checkStoreLinks(listings, fetchImpl, async () => {});

describe('store links on the Apps pages', () => {
	it('passes when every page links to each listing in its own language, and asks only our pages, once', async () => {
		assert.ok(LISTINGS.length > 0);
		const { asked, fetchImpl } = site((locale) => anchors(LISTINGS, locale));
		const results = await check(undefined, fetchImpl);
		assert.deepEqual(results.map((r) => [r.page, r.ok]), PAGES.map((page) => [page, true]));
		assert.deepEqual(asked, PAGES);
	});

	it('says which link is missing, on which site', async () => {
		// The address in a script or in structured data is not a link
		const { fetchImpl } = site((locale, url) => (url.href === PAGES[3] ? `<script>"${LISTINGS[0]!.url.ar}"</script>` : anchors(LISTINGS, locale)));
		const wrong = (await check(LISTINGS, fetchImpl)).filter((r) => !r.ok);
		assert.deepEqual(wrong, [{ page: PAGES[3], ok: false, detail: `viewer on googlePlay has no link to ${LISTINGS[0]!.url.ar}` }]);
	});

	it('says when a link is in the other language, also beside a right one', async () => {
		const only = await check(LISTINGS, site(() => anchors(LISTINGS, 'en')).fetchImpl);
		assert.deepEqual(only.map((r) => r.ok), [true, true, false, false]);
		assert.match(only[2]!.detail, /hl=en \(expected .*hl=ar\)/);
		const both = await check(LISTINGS, site(() => anchors(LISTINGS, 'en') + anchors(LISTINGS, 'ar')).fetchImpl);
		assert.ok(both.every((r) => !r.ok));
	});

	it('checks nothing, and asks nothing, with no stores configured', async () => {
		const { asked, fetchImpl } = site(() => new Response(null, { status: 404 }));
		assert.deepEqual(await check([], fetchImpl), []);
		assert.deepEqual(asked, []);
	});

	it('covers a new app or store from the registry alone', async () => {
		const more = storeListings({ ...brandOf(), stores: { googlePlay: ['viewer', 'studio'], appStore: { viewer: '1234567890' } } }, 'production');
		assert.equal(more.length, 3);
		assert.ok((await check(more, site((locale) => anchors(more, locale)).fetchImpl)).every((r) => r.ok));
		const old = await check(more, site((locale) => anchors(LISTINGS, locale)).fetchImpl);
		assert.match(old[0]!.detail, /viewer on appStore has no link.*studio on googlePlay has no link/);
	});

	it('asks a page again that has no listing yet, and gives up after the last try', async () => {
		const pauses: number[] = [];
		const seen = new Map<string, number>();
		const { fetchImpl } = site((locale, url) => {
			const tries = (seen.get(url.href) ?? 0) + 1;
			seen.set(url.href, tries);
			if (url.href === PAGES[1]) return tries < TRIES ? new Response(null, { status: 404 }) : anchors(LISTINGS, locale);
			return url.href === PAGES[3] ? new Response(null, { status: 404 }) : anchors(LISTINGS, locale);
		});
		const results = await checkStoreLinks(LISTINGS, fetchImpl, async (ms) => void pauses.push(ms));
		assert.deepEqual(results.map((r) => r.ok), [true, true, true, false]);
		assert.deepEqual(PAGES.map((page) => seen.get(page)), [1, TRIES, 1, TRIES]);
		assert.deepEqual(pauses, Array(2 * (TRIES - 1)).fill(PAUSE_MS));
	});

	it('reports an error answer and a failed request instead of throwing', async () => {
		const down = await check(LISTINGS, site(() => new Response(null, { status: 503 })).fetchImpl);
		assert.deepEqual(down.map((r) => r.detail), PAGES.map(() => 'HTTP 503'));
		const offline = await check(LISTINGS, (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch);
		assert.deepEqual(offline.map((r) => [r.ok, r.detail]), PAGES.map(() => [false, 'connection refused']));
	});

	it('runs in the release after the last rollback step', () => {
		const release = readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8');
		assert.ok(release.indexOf('store-links-check.ts') > release.indexOf('- name: Roll back (signed-in check failed)'));
	});
});
