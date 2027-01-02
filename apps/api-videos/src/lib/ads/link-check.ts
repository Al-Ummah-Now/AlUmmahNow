/**
 * Follows the link of an ad (wiki AUN-ADS §9): on save, when it is proposed, and each day while it is live. Every address
 * on the way must be a public https address by name and by DNS, at most three redirects, and the page it ends on must
 * still be one this sponsor may link to (shared-types adLinkProblem). Nothing of the page is read.
 *
 * A site that answers but turns our checker away (401, 403, 429: many do that to every robot) passes with `seen: false`:
 * where the link leads is known, and the approver opens it by hand before approving.
 */
import { adLinkProblem, type AdLinkCheck, type AdLinkCheckProblem, type AdOwnApps, type AdSponsorKind } from '@al-ummah/shared-types';
import type { Brand } from '@al-ummah/tenancy';
import { brandOfEnv } from '@al-ummah/tenancy';
import { pullHopGuard, resolveOverHttps } from '../agents/pull-preflight';
import { fetchAs } from '../link-preview';

export const AD_LINK_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const TURNED_AWAY: readonly number[] = [401, 403, 429];

export interface AdLinkInput {
	url: string;
	website: string;
	kind: AdSponsorKind;
}

export interface AdLinkDeps {
	fetch?: typeof fetch;
	resolve?: (host: string) => Promise<string[]>;
	timeoutMs?: number;
}

/** The brand's own apps that are in the stores. */
export function adOwnApps(brand: Brand): AdOwnApps {
	return {
		androidPackages: (brand.stores?.googlePlay ?? []).flatMap((app) => brand.apps.android?.[app] ?? []),
		appleIds: Object.values(brand.stores?.appStore ?? {}).filter((id): id is string => !!id),
	};
}

export async function checkAdLink(env: object, input: AdLinkInput, deps: AdLinkDeps = {}): Promise<AdLinkCheck> {
	const brand = brandOfEnv(env);
	const own = adOwnApps(brand);
	const no = (problem: AdLinkCheckProblem, status: number | null = null): AdLinkCheck => ({ ok: false, problem, status });
	const first = adLinkProblem(input.url, input, own);
	if (first) return no(first);

	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? AD_LINK_TIMEOUT_MS);
	const load = fetchAs(brand, deps.fetch ?? fetch);
	const resolve = deps.resolve ?? ((host: string) => resolveOverHttps(host, deps.fetch ?? fetch, ctl.signal, { onePart: true }));
	// The name could not be looked up: that says nothing about the sponsor's page
	let dnsFailed = false;
	const allowed = pullHopGuard((host) =>
		resolve(host).catch((error: unknown) => {
			dnsFailed = true;
			throw error;
		}),
	);
	try {
		let url = new URL(input.url);
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			try {
				await allowed(url);
			} catch {
				return no(dnsFailed ? 'dns_failed' : 'not_public');
			}
			const res = await load(url.toString(), { redirect: 'manual', signal: ctl.signal, headers: { accept: 'text/html,*/*;q=0.5' } });
			await res.body?.cancel().catch(() => undefined);
			if (res.status >= 300 && res.status < 400) {
				const next = res.headers.get('location');
				if (!next || !URL.canParse(next, url.toString())) return no('unreachable', res.status);
				url = new URL(next, url);
				continue;
			}
			const last = adLinkProblem(url.toString(), input, own);
			if (last) return no(last, res.status);
			if (TURNED_AWAY.includes(res.status)) return { ok: true, seen: false, finalUrl: url.toString() };
			// "Attachment" is a download whatever its address looks like
			if (/^\s*attachment/i.test(res.headers.get('content-disposition') ?? '')) return no('download', res.status);
			return res.ok ? { ok: true, seen: true, finalUrl: url.toString() } : no('unreachable', res.status);
		}
		return no('too_many_redirects');
	} catch {
		return no('unreachable');
	} finally {
		clearTimeout(timer);
	}
}
