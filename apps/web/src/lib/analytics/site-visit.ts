/**
 * Site visits, counted on the server (owner decision D-SEO-9, wiki AUN-SEO): the first page request
 * of a visit names its landing page and where the visitor came from. Nothing is stored in the
 * browser and nothing identifies the visitor: the request's path and Referer header are classified
 * into allow-listed values (shared-types site-visits.ts) and added to daily site counters, so every
 * visit counts without a consent question.
 *
 * A visit is a top-level page load (a document navigation) whose Referer is another site or absent,
 * counted at most once per source per UTC day via a daily-rotating salted hash at the edge
 * (visit-guard.ts, #2434). Sources loading pages faster than a human pace are excluded from visits
 * and counted under a separate daily `automated` figure. Moves inside the site (client-side
 * navigations, links, reloads with this site as Referer), prefetches, framework data requests and
 * known crawlers are never counted.
 */
import { isCrawlerUserAgent, landingKindOf, normalizeReferrerHost, originOf, visitSourceOf, type SiteVisitEvent } from '@al-ummah/shared-types';
import { evaluateVisitGuard, type VisitGuardOptions } from './visit-guard';
import { isBrandSiteHost, ownHostsOf } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';

/** The visit event for a landing path and a Referer, or a direct visit without one. */
export function classifyVisit(path: string, referrer: string | null | undefined): SiteVisitEvent {
  let host: string | null = null;
  try {
    host = referrer ? new URL(referrer).hostname : null;
  } catch {
    host = null;
  }
  const referrerHost = normalizeReferrerHost(host) ?? undefined;
  const source = visitSourceOf(referrerHost, (host) => isBrandSiteHost(pageBrand(), host));
  return { landing: landingKindOf(path), source, ...(referrerHost && source !== 'direct' ? { referrerHost } : {}) };
}

interface RequestLike {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
}

/** The visit this request starts, or null when it is not the first page of a visit. */
export function visitFromRequest(request: RequestLike): SiteVisitEvent | null {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (!/^\/(en|ar)(\/|$)/.test(url.pathname)) return null;
  const h = request.headers;
  // A top-level page load only: never a framework data request, a prefetch or a subresource
  if (h.get('rsc') || h.get('next-router-prefetch') || h.get('next-router-state-tree') || url.searchParams.has('_rsc')) return null;
  if (/prefetch|prerender/i.test(`${h.get('sec-purpose') ?? ''} ${h.get('purpose') ?? ''} ${h.get('x-moz') ?? ''}`)) return null;
  const mode = h.get('sec-fetch-mode');
  const dest = h.get('sec-fetch-dest');
  if (mode || dest) {
    if (mode !== 'navigate' || (dest && dest !== 'document')) return null;
  } else if (!(h.get('accept') ?? '').includes('text/html')) {
    return null;
  }
  // Crawlers, link previewers and monitors (the user agent is only matched, never kept)
  if (isCrawlerUserAgent(h.get('user-agent'))) return null;
  const referrer = h.get('referer');
  let referrerHost: string | null = null;
  try {
    referrerHost = referrer ? new URL(referrer).hostname : null;
  } catch {
    referrerHost = null;
  }
  // Coming from this site (a link, a reload): the same visit, not a new one
  if (referrerHost && referrerHost === url.hostname) return null;
  return { ...classifyVisit(url.pathname, referrer), ...visitOrigin(request, url) };
}

/**
 * The visit's request origin (shared-types request-origin.ts): client surface, device class,
 * country and utm_source, plus the finer source classes (short link, email, push, campaign). The
 * User-Agent is only classified, never kept; nothing is stored per person.
 */
export function visitOrigin(request: RequestLike, url: URL): Pick<SiteVisitEvent, 'surface' | 'device' | 'country' | 'campaign'> & { source?: string } {
  try {
    const headers = new Headers();
    for (const name of ['user-agent', 'referer', 'sec-ch-ua-mobile', 'cf-ipcountry', 'x-aun-client']) {
      const v = request.headers.get(name);
      if (v) headers.set(name, v);
    }
    const req = new Request(url.toString(), { headers });
    const cf = (request as { cf?: { country?: unknown } }).cf;
    if (cf) Object.defineProperty(req, 'cf', { value: cf });
    const o = originOf(req, { app: 'web', ours: ownHostsOf(pageBrand()), embed: url.pathname.startsWith('/embed') });
    const finer = ['short_link', 'email', 'push', 'campaign'].includes(o.source) ? { source: o.source } : {};
    return { surface: o.surface, device: o.device, ...(o.country ? { country: o.country } : {}), ...(o.campaign ? { campaign: o.campaign } : {}), ...finer };
  } catch {
    return {};
  }
}

/**
 * Sends the visit to api-videos (client analytics kind 'visit' → queue → processor counters) in the
 * background after enforcing one-visit-per-source-per-day dedup and the pace check at the edge;
 * never delays or fails the page.
 */
export function recordServerVisit(
  request: RequestLike,
  waitUntil: (p: Promise<unknown>) => void,
  guardOptions?: VisitGuardOptions,
): void {
  let visit: SiteVisitEvent | null;
  try {
    visit = visitFromRequest(request);
  } catch {
    return;
  }
  let api = process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || '';
  while (api.endsWith('/')) api = api.slice(0, -1);
  if (!visit || !api) return;
  waitUntil(
    (async () => {
      const verdict = await evaluateVisitGuard(request, guardOptions);
      if (verdict.kind === 'skip') return;
      const event: SiteVisitEvent =
        verdict.kind === 'automated'
          ? { landing: visit.landing, source: visit.source, automated: true, ...(verdict.count > 1 ? { count: verdict.count } : {}) }
          : visit;
      await fetch(`${api}/api/analytics/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'visit', events: [event] }),
      });
    })().then(() => undefined, () => undefined),
  );
}
