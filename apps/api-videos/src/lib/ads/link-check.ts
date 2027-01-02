/**
 * Follows the link of an ad (docs/features/ads.md §Links): on save, when it is turned on, and each day while it is live.
 * Every address on the way must be a public https address by name and by DNS, at most three redirects, and the last one on
 * the same site as the first: the card names that site. A link to an app's page in a store must stay on that app's page;
 * its title gives the app's name. Nothing else of a page is read.
 *
 * A site that answers but turns our checker away (401, 403, 429: many do that to every robot) passes: where the link
 * leads is known.
 */
import { AD_LIMITS, adHostWithin, adLinkDomain, adLinkProblem, adStoreApp, type AdLinkCheck, type AdLinkCheckProblem } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { pullHopGuard, resolveOverHttps } from '../agents/pull-preflight';
import { fetchAs, parsePreview, readLimited } from '../link-preview';

export const AD_LINK_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const TURNED_AWAY: readonly number[] = [401, 403, 429];
/** Google Play writes a page's title after about a megabyte */
const STORE_PAGE_MAX_BYTES = 2 * 1024 * 1024;

export interface AdLinkDeps {
	fetch?: typeof fetch;
	resolve?: (host: string) => Promise<string[]>;
	timeoutMs?: number;
}

/** "Dalw: daily remembrance - Apps on Google Play" → "Dalw: daily remembrance". */
export function storeAppName(title: string): string {
	const plain = title.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069]/g, '');
	const store = /\s[-–]\s(?:(?!\s[-–]\s).)*(Google Play|App Store|Microsoft Store)\s*$/.exec(plain);
	let name = (store ? plain.slice(0, store.index) : plain).trim();
	// The App Store writes "App" behind every name
	if (store?.[1] === 'App Store') name = name.replace(/ App$/, '');
	return [...name].slice(0, AD_LIMITS.name).join('').trim();
}

/** The app's name from its page; none when the page can't be read: the link works all the same. */
async function appNameOf(res: Response, url: string): Promise<string | null> {
	try {
		const html = new TextDecoder().decode(await readLimited(res, STORE_PAGE_MAX_BYTES, false));
		return storeAppName(parsePreview(html, url).title ?? '') || null;
	} catch {
		return null;
	}
}

const sameSite = (a: URL, b: URL) => adHostWithin(a.hostname, b.hostname) || adHostWithin(b.hostname, a.hostname);

export async function checkAdLink(env: object, link: string, deps: AdLinkDeps = {}): Promise<AdLinkCheck> {
	const brand = brandOfEnv(env);
	const no = (problem: AdLinkCheckProblem): AdLinkCheck => ({ ok: false, problem });
	const first = adLinkProblem(link);
	if (first) return no(first);

	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? AD_LINK_TIMEOUT_MS);
	const load = fetchAs(brand, deps.fetch ?? fetch);
	const resolve = deps.resolve ?? ((host: string) => resolveOverHttps(host, deps.fetch ?? fetch, ctl.signal, { onePart: true }));
	// The name could not be looked up: that says nothing about the page
	let dnsFailed = false;
	const allowed = pullHopGuard((host) =>
		resolve(host).catch((error: unknown) => {
			dnsFailed = true;
			throw error;
		}),
	);
	try {
		const from = new URL(link);
		const app = adStoreApp(from);
		let url = from;
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			try {
				await allowed(url);
			} catch {
				return no(dnsFailed ? 'dns_failed' : 'not_public');
			}
			const res = await load(url.toString(), { redirect: 'manual', signal: ctl.signal, headers: { accept: 'text/html,*/*;q=0.5' } });
			const redirected = res.status >= 300 && res.status < 400;
			if (redirected || !app || !res.ok) await res.body?.cancel().catch(() => undefined);
			if (redirected) {
				const next = res.headers.get('location');
				if (!next || !URL.canParse(next, url.toString())) return no('unreachable');
				url = new URL(next, url);
				if (app && adStoreApp(url) !== app) return no('store');
				continue;
			}
			const last = adLinkProblem(url.toString());
			if (last) return no(last);
			if (!app && !sameSite(from, url)) return no('other_domain');
			const name = adLinkDomain(from);
			if (TURNED_AWAY.includes(res.status)) return { ok: true, name };
			// "Attachment" is a download whatever its address looks like
			if (/^\s*attachment/i.test(res.headers.get('content-disposition') ?? '')) return no('download');
			if (!res.ok) return no('unreachable');
			return { ok: true, name: (app && (await appNameOf(res, url.toString()))) || name };
		}
		return no('too_many_redirects');
	} catch {
		return no('unreachable');
	} finally {
		clearTimeout(timer);
	}
}
