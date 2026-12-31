/**
 * The Apps pages on production, of the videos site and of www, link to every store page the brand's registry lists (packages/tenancy `storeListings`),
 * in the page's own language. Only production claims a store (stores.ts), so QA and stage cannot show this.
 *
 *   node --experimental-strip-types --no-warnings scripts/release/store-links-check.ts
 *
 * Read only, our own pages only: the stores are never asked. Runs after every rollback decision of the release, and by
 * hand with the workflow "Store links check", and always exits 0: whatever is wrong is a warning on the run and in its
 * summary, never a rollback.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandOf, brandOrigin, storeListings, type StoreListing } from '../../packages/tenancy/src/index.ts';
import { REQUEST_TIMEOUT_MS } from './smoke.ts';

const LOCALES = ['en', 'ar'] as const;

/** www asks the admin API for the listings, keeps them for 30 s and shows none while it has no answer: ask it again. */
export const TRIES = 3;
export const PAUSE_MS = 20_000;

/** Both sites' Apps pages; www's own address ends in a slash. */
const pagesOf = (locale: (typeof LOCALES)[number]): string[] => {
	const [web, www] = [brandOrigin(brandOf(), 'web'), brandOrigin(brandOf(), 'www')];
	return [...(web ? [`${web}/${locale}/apps`] : []), ...(www ? [`${www}/${locale}/apps/`] : [])];
};

export interface StoreLinksResult {
	page: string;
	ok: boolean;
	detail: string;
}

/** Every `<a href>` of the page, as the browser reads it. */
const hrefs = (html: string): string[] => [...html.matchAll(/<a\b[^>]*?\shref="([^"]*)"/gi)].map((m) => m[1].replace(/&(?:amp|#38|#x26);/gi, '&'));

/** The same page of the same store, whatever its language: what a wrong link most likely is. */
const samePage = (href: string, wanted: string): boolean => {
	if (!URL.canParse(href)) return false;
	const [a, b] = [new URL(href), new URL(wanted)];
	return a.host === b.host && a.pathname === b.pathname && a.searchParams.get('id') === b.searchParams.get('id');
};

async function checkPage(page: string, locale: (typeof LOCALES)[number], listings: readonly StoreListing[], fetchImpl: typeof fetch): Promise<StoreLinksResult> {
	try {
		const res = await fetchImpl(page, {
			redirect: 'manual',
			headers: { 'User-Agent': 'al-ummah-now-release-smoke' },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (res.status !== 200) return { page, ok: false, detail: `HTTP ${res.status}` };
		const links = hrefs(await res.text());
		const problems = listings.flatMap(({ app, store, url }) => {
			const wanted = url[locale];
			// One right link is not enough: the page has the badge in more than one layout
			const wrong = links.filter((href) => href !== wanted && samePage(href, wanted));
			if (wrong.length) return [`${app} on ${store} links to ${wrong[0]} (expected ${wanted})`];
			return links.includes(wanted) ? [] : [`${app} on ${store} has no link to ${wanted}`];
		});
		return { page, ok: problems.length === 0, detail: problems.join('; ') || `${listings.length} store link(s)` };
	} catch (error) {
		return { page, ok: false, detail: (error as Error).message };
	}
}

export async function checkStoreLinks(
	listings: readonly StoreListing[] = storeListings(brandOf(), 'production'),
	fetchImpl: typeof fetch = fetch,
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<StoreLinksResult[]> {
	// No store, no claim: the page may not even exist then
	if (listings.length === 0) return [];
	return Promise.all(
		LOCALES.flatMap((locale) =>
			pagesOf(locale).map(async (page) => {
				for (let tries = 1; ; tries++) {
					const result = await checkPage(page, locale, listings, fetchImpl);
					if (result.ok || tries === TRIES) return result;
					await sleep(PAUSE_MS);
				}
			}),
		),
	);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const results = await checkStoreLinks();
	if (results.length === 0) console.log('No store listing in the registry: nothing to check');
	for (const r of results) console.log(r.ok ? `PASS  ${r.page}: ${r.detail}` : `::warning title=Store links on the Apps pages::${r.page}: ${r.detail} (no rollback)`);
	const wrong = results.filter((r) => !r.ok);
	if (wrong.length && process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Warning: store links on the Apps pages (no rollback)\n${wrong.map((r) => `- ${r.page}: ${r.detail}`).join('\n')}\n`);
	}
}
