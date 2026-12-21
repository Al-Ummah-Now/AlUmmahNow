/**
 * Where an old admin link goes now. The admin was regrouped on 2026-12-01 (owner: "why processing is not made into
 * 2 tab or even better why its video list not with delivery … i think you have serious issues with pages and
 * analytics"): the media pages became the Media pipeline area, the analytics the Analytics area, and Bot protection,
 * Jobs, Indices and database capacity moved under Operations. Links in e-mails, Errors page items, bookmarks and
 * other apps keep working: middleware.ts redirects them here, in one hop, with every query parameter kept.
 *
 * Kept free of Next imports so it can be unit tested (test/admin-ia.test.ts).
 */

type Rule = { from: string; to: string; /** Also its sub-paths (/jobs/<id>), all to `to` */ prefix?: boolean };

/** Old path → new path. One hop: a target is never itself an old path. */
export const LEGACY_ROUTES: readonly Rule[] = [
  { from: '/processing', to: '/media/processing' },
  { from: '/delivery', to: '/media/delivery' },
  { from: '/delivery/live', to: '/media' },
  { from: '/delivery/jobs', to: '/media/processing' },
  { from: '/delivery/troubleshooting', to: '/media/troubleshooting' },
  { from: '/delivery/hdr', to: '/media/hdr' },
  { from: '/media-providers', to: '/media/providers' },
  { from: '/backfill', to: '/media/backfill' },
  { from: '/stale-uploads', to: '/media/stale-uploads' },
  { from: '/video-formats', to: '/media/formats' },
  { from: '/site-visits', to: '/analytics' },
  { from: '/web-vitals', to: '/analytics/web-vitals' },
  { from: '/abuse', to: '/operations/abuse' },
  { from: '/jobs', to: '/operations/jobs', prefix: true },
  { from: '/indices', to: '/operations/indices' },
  { from: '/costs/databases', to: '/operations/d1' },
  // Costs › "Alerts and connections" was split into Alerts and Connections (owner, 2026-12-09)
  { from: '/costs/settings', to: '/costs/alerts' },
];

/**
 * The new place of an old admin URL (path and query; a fragment never reaches the server and the browser keeps it),
 * or null when the path is not an old one. Every query parameter is kept, except the old one-page Delivery's, which
 * pick a tab: `/delivery?video=` is Troubleshooting, `/delivery?status=` and `/delivery/jobs?status=` are the
 * Processing list's R2 transcode filter (`job=`). `/costs/settings?focus=connection…` goes to `/costs/connections` and
 * `?focus=rates` to `/costs/rates`; with only a hash (`#connections`), the
 * Alerts tab forwards it in the browser (costs/HashRedirect.tsx).
 */
export function legacyRoute(pathname: string, search: URLSearchParams): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const rule = LEGACY_ROUTES.find((r) => r.from === path) ?? LEGACY_ROUTES.find((r) => r.prefix && path.startsWith(`${r.from}/`));
  if (!rule) return null;
  const query = new URLSearchParams(search);
  let to = rule.to;
  if (path === '/delivery' && query.has('video')) {
    to = '/media/troubleshooting';
  } else if ((path === '/delivery' || path === '/delivery/jobs') && query.has('status')) {
    to = '/media/processing';
    query.set('job', query.get('status') ?? '');
    query.delete('status');
  } else if (path === '/costs/settings' && /^(connection|rates$)/.test(query.get('focus') ?? '')) {
    to = query.get('focus') === 'rates' ? '/costs/rates' : '/costs/connections';
  } else if (path === '/delivery/jobs') {
    // The old Transcodes tab with no filter: every recent transcode
    query.set('job', 'all');
  }
  const rest = query.toString();
  return rest ? `${to}?${rest}` : to;
}
