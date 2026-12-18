/**
 * The admin guide read from the wiki (wiki AUN-ADMIN-HELP "The full admin guide"; owner decisions AH-D3 to
 * AH-D8, 2026-12-09): one language's synced bundle, indexed for the help pages and the help panel. Pure,
 * so the server pages, the panel's server action and the tests share it.
 *
 * The bundle is public wiki input that already passed the sync's check (shared-types checkHelpBundles);
 * every link is checked again here before it becomes an href, and a link to a page this copy lacks
 * becomes plain text.
 */
import {
  adminHelpHref,
  adminHelpSlug,
  isSafeAdminPath,
  isSafeHelpUrl,
  type AdminHelpArea,
  type AdminHelpBadgeTone,
  type AdminHelpBlock,
  type AdminHelpBundle,
  type AdminHelpInline,
  type AdminHelpKind,
  type AdminHelpPage,
  type AdminHelpPictureVariant,
  type AdminHelpReference,
  type AdminHelpTipKind,
} from '@al-ummah/shared-types';

// ── Resolved text: what the renderer draws ──────────────────────────────────────────────────────

export type HelpText =
  | string
  | { t: 'b' | 'i'; c: HelpText[] }
  | { t: 'code'; v: string }
  | { t: 'ref'; n: number }
  | { t: 'badge'; tone: AdminHelpBadgeTone; c: HelpText[] }
  /** A link the admin opens: to another help page (helpId), an admin page, or a checked https page */
  | { t: 'link'; kind: 'page' | 'term' | 'admin' | 'external'; href: string; helpId: string | null; anchor: string | null; c: HelpText[] };

export interface HelpListItem {
  c: HelpText[];
  sub?: HelpBlock;
}

export type HelpBlock =
  | { t: 'h'; level: 2 | 3; id: string; c: HelpText[]; tips: { id: string; kind: AdminHelpTipKind }[] }
  | { t: 'p'; c: HelpText[] }
  | { t: 'ul'; items: HelpListItem[] }
  | { t: 'ol'; start: number | null; items: HelpListItem[] }
  | { t: 'quote'; c: HelpBlock[] }
  | { t: 'callout'; kind: 'note' | 'tip' | 'important' | 'warning' | 'caution'; c: HelpBlock[] }
  | { t: 'table'; align: ('center' | 'end' | null)[]; head: HelpText[][]; rows: HelpText[][][] }
  | { t: 'codeblock'; v: string }
  /** A picture of the admin, after the heading it belongs to (or after the introduction) */
  | { t: 'picture'; picture: HelpPicture };

export interface HelpPicture {
  id: string;
  caption: string | null;
  /** /api/help/pictures/<hash> per version; a missing version falls back to the other scheme */
  src: Partial<Record<AdminHelpPictureVariant, string>>;
}

export interface HelpPageLink {
  id: string;
  title: string;
  kind: AdminHelpKind;
  href: string;
  summary: string;
}

export interface HelpReferenceView {
  n: number;
  provider: { id: string; name: string; badge: string; tone: string };
  title: string;
  url: string;
  /** The URL as shown under the title: host and path, no scheme */
  display: string;
  why: string | null;
}

/** One page, ready to draw: in the article (/help/<slug>) and in the help panel. */
export interface HelpPageView {
  id: string;
  kind: AdminHelpKind;
  title: string;
  short: string | null;
  summary: string;
  href: string;
  area: { id: string; title: string; href: string } | null;
  parent: HelpPageLink | null;
  route: string | null;
  roles: string[];
  path: string;
  updated: AdminHelpPage['updated'];
  headings: { id: string; level: number; text: string }[];
  body: HelpBlock[];
  references: HelpReferenceView[];
  seeAlso: HelpPageLink[];
  backlinks: HelpPageLink[];
}

export interface HelpAreaView {
  id: string;
  title: string;
  summary: string;
  icon: string;
  order: number;
  href: string;
  pages: HelpPageLink[];
}

/** The listings that are not one wiki page: /help/glossary, /help/runbooks, /help/tasks, /help/whats-new. */
export const HELP_LISTINGS = { glossary: 'glossary', runbooks: 'runbook', tasks: 'task', 'whats-new': 'whats-new' } as const satisfies Record<string, AdminHelpKind>;
export type HelpListing = keyof typeof HELP_LISTINGS;

export interface HelpGuide {
  locale: string;
  commit: string;
  areas: AdminHelpArea[];
  providers: AdminHelpBundle['providers'];
  roles: Record<string, string>;
  pages: AdminHelpPage[];
  /** Page ids and aliases → page */
  byId: Map<string, AdminHelpPage>;
  /** /help/<slug> → page */
  bySlug: Map<string, AdminHelpPage>;
  /** Tip and badge ids → the page and the section that explains them */
  targets: Map<string, { page: AdminHelpPage; anchor: string | null }>;
}

const MAX_LINK_TEXT_DEPTH = 32;

export function indexGuide(bundle: AdminHelpBundle): HelpGuide {
  const byId = new Map<string, AdminHelpPage>();
  const bySlug = new Map<string, AdminHelpPage>();
  const targets = new Map<string, { page: AdminHelpPage; anchor: string | null }>();
  for (const page of bundle.pages) {
    byId.set(page.id, page);
    bySlug.set(adminHelpSlug(page), page);
  }
  // Aliases never shadow a real id (a renamed page keeps its old id as an alias)
  for (const page of bundle.pages) for (const alias of page.aliases ?? []) if (!byId.has(alias)) byId.set(alias, page);
  for (const page of bundle.pages) {
    for (const [id, tip] of Object.entries(page.tips ?? {})) if (!targets.has(id)) targets.set(id, { page, anchor: tip.anchor });
    for (const id of page.badges ?? []) if (!targets.has(id)) targets.set(id, { page, anchor: null });
  }
  const areas = [...bundle.areas].sort((a, b) => a.order - b.order);
  return { locale: bundle.locale, commit: bundle.commit, areas, providers: bundle.providers ?? {}, roles: bundle.roles ?? {}, pages: bundle.pages, byId, bySlug, targets };
}

/** A help id from anywhere (a page id or alias, a tip id, a badge id) → the page and the section. */
export function findHelp(guide: HelpGuide, id: string): { page: AdminHelpPage; anchor: string | null } | null {
  const page = guide.byId.get(id);
  if (page) return { page, anchor: null };
  return guide.targets.get(id) ?? null;
}

/** Hash and query dropped, trailing slash dropped: the path a route is compared on. */
function routePath(route: string): string {
  const path = route.split(/[?#]/)[0] ?? '';
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

const underRoute = (pathname: string, route: string) => pathname === route || pathname.startsWith(`${route}/`);

/**
 * The article for an admin page: the page article whose route is the longest match of the path
 * (/costs/alerts → costs.alerts, /costs/anything → costs.overview). Task guides only when no page article
 * matches. Null when nothing explains the page yet.
 */
export function pageForRoute(guide: HelpGuide, pathname: string): AdminHelpPage | null {
  const path = routePath(pathname);
  let best: { page: AdminHelpPage; length: number; rank: number } | null = null;
  for (const page of guide.pages) {
    if (!page.route) continue;
    const route = routePath(page.route);
    if (!route.startsWith('/') || !underRoute(path, route)) continue;
    const rank = page.kind === 'page' ? 1 : 0;
    if (!best || route.length > best.length || (route.length === best.length && rank > best.rank)) best = { page, length: route.length, rank };
  }
  return best?.page ?? null;
}

/** The menu area a path belongs to (its routes as in the admin menu). */
export function areaForRoute(guide: HelpGuide, pathname: string): AdminHelpArea | null {
  const path = routePath(pathname);
  let best: { area: AdminHelpArea; length: number } | null = null;
  for (const area of guide.areas) {
    for (const r of area.routes) {
      const route = routePath(r);
      if (underRoute(path, route) && (!best || route.length > best.length)) best = { area, length: route.length };
    }
  }
  return best?.area ?? null;
}

export const helpAreaHref = (id: string) => `/help/${encodeURIComponent(id)}`;

export function pageLink(page: AdminHelpPage): HelpPageLink {
  return { id: page.id, title: page.title, kind: page.kind, href: adminHelpHref(page), summary: page.summary };
}

const KIND_ORDER: Record<AdminHelpKind, number> = { page: 0, task: 1, runbook: 2, glossary: 3, guide: 4, 'whats-new': 5 };

function sortPages(pages: AdminHelpPage[]): AdminHelpPage[] {
  return [...pages].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.order ?? 1e9) - (b.order ?? 1e9) || a.title.localeCompare(b.title, a.path.includes('/ar/') ? 'ar' : 'en'));
}

export function areaViews(guide: HelpGuide): HelpAreaView[] {
  return guide.areas.map((area) => ({
    id: area.id,
    title: area.title,
    summary: area.summary,
    icon: area.icon,
    order: area.order,
    href: helpAreaHref(area.id),
    pages: sortPages(guide.pages.filter((p) => p.area === area.id)).map(pageLink),
  }));
}

export function listingPages(guide: HelpGuide, listing: HelpListing): HelpPageLink[] {
  const kind = HELP_LISTINGS[listing];
  const pages = guide.pages.filter((p) => p.kind === kind);
  // What's new: newest month first (the slugs are whats-new/YYYY-MM)
  if (kind === 'whats-new') return [...pages].sort((a, b) => b.path.localeCompare(a.path)).map(pageLink);
  return sortPages(pages).map(pageLink);
}

export function countKind(guide: HelpGuide, kind: AdminHelpKind): number {
  return guide.pages.reduce((n, p) => n + (p.kind === kind ? 1 : 0), 0);
}

export const isHelpListing = (slug: string): slug is HelpListing => Object.hasOwn(HELP_LISTINGS, slug);

/** What /help/<slug> shows. A wiki page wins over an area or a listing with the same slug. */
export function routeHelpSlug(guide: HelpGuide, slug: string): { kind: 'page'; page: AdminHelpPage } | { kind: 'area'; area: AdminHelpArea } | { kind: 'listing'; listing: HelpListing } | null {
  const page = guide.bySlug.get(slug);
  if (page) return { kind: 'page', page };
  const area = guide.areas.find((a) => a.id === slug);
  if (area) return { kind: 'area', area };
  if (isHelpListing(slug)) return { kind: 'listing', listing: slug };
  return null;
}

// ── Resolving a page for drawing ───────────────────────────────────────────────────────────────

/** "developers.cloudflare.com/workers/platform/pricing": the reference URL as shown (no scheme, no trailing /). */
export function displayUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')}`;
  } catch {
    return url;
  }
}

function resolveInline(guide: HelpGuide, nodes: AdminHelpInline[], depth = 0): HelpText[] {
  if (depth > MAX_LINK_TEXT_DEPTH) return [];
  const out: HelpText[] = [];
  for (const n of nodes) {
    if (typeof n === 'string') {
      out.push(n);
      continue;
    }
    switch (n.t) {
      case 'b':
      case 'i':
        out.push({ t: n.t, c: resolveInline(guide, n.c, depth + 1) });
        break;
      case 'code':
        out.push({ t: 'code', v: n.v });
        break;
      case 'ref':
        // A citation without a number has nothing to point at
        if (typeof n.n === 'number') out.push({ t: 'ref', n: n.n });
        break;
      case 'badge':
        out.push({ t: 'badge', tone: n.tone, c: resolveInline(guide, n.c, depth + 1) });
        break;
      case 'link': {
        const c = resolveInline(guide, n.c, depth + 1);
        if (n.to === 'page' || n.to === 'term') {
          const target = findHelp(guide, n.id);
          if (!target) {
            out.push(...c);
            break;
          }
          const anchor = n.anchor ?? target.anchor;
          out.push({ t: 'link', kind: n.to, href: adminHelpHref(target.page, anchor), helpId: target.page.id, anchor, c });
        } else if (n.to === 'admin') {
          if (isSafeAdminPath(n.path)) out.push({ t: 'link', kind: 'admin', href: n.path, helpId: null, anchor: null, c });
          else out.push(...c);
        } else if (n.to === 'external') {
          if (isSafeHelpUrl(n.url)) out.push({ t: 'link', kind: 'external', href: n.url, helpId: null, anchor: null, c });
          else out.push(...c);
        }
        break;
      }
    }
  }
  return out;
}

function resolveBlocks(guide: HelpGuide, page: AdminHelpPage, blocks: AdminHelpBlock[], depth = 0): HelpBlock[] {
  if (depth > MAX_LINK_TEXT_DEPTH) return [];
  const tipsAt = new Map<string, { id: string; kind: AdminHelpTipKind }[]>();
  for (const [id, tip] of Object.entries(page.tips ?? {})) tipsAt.set(tip.anchor, [...(tipsAt.get(tip.anchor) ?? []), { id, kind: tip.kind }]);
  const item = (i: { c: AdminHelpInline[]; sub?: AdminHelpBlock }): HelpListItem => {
    const sub = i.sub ? resolveBlocks(guide, page, [i.sub], depth + 1)[0] : undefined;
    return sub ? { c: resolveInline(guide, i.c), sub } : { c: resolveInline(guide, i.c) };
  };
  return blocks.map((b): HelpBlock => {
    switch (b.t) {
      case 'h':
        return { t: 'h', level: b.level, id: b.id, c: resolveInline(guide, b.c), tips: depth === 0 ? (tipsAt.get(b.id) ?? []) : [] };
      case 'p':
        return { t: 'p', c: resolveInline(guide, b.c) };
      case 'ul':
        return { t: 'ul', items: b.items.map(item) };
      case 'ol':
        return { t: 'ol', start: b.start, items: b.items.map(item) };
      case 'quote':
        return { t: 'quote', c: resolveBlocks(guide, page, b.c, depth + 1) };
      case 'callout':
        return { t: 'callout', kind: b.kind, c: resolveBlocks(guide, page, b.c, depth + 1) };
      case 'table':
        return { t: 'table', align: b.align, head: b.head.map((cell) => resolveInline(guide, cell)), rows: b.rows.map((row) => row.map((cell) => resolveInline(guide, cell))) };
      case 'codeblock':
        return { t: 'codeblock', v: b.v };
    }
  });
}

const PICTURE_HASH = /^[0-9a-f]{16}$/;

/** The pictures of a page: each after the heading it belongs to, the rest after the introduction. */
function placePictures(page: AdminHelpPage, body: HelpBlock[]): HelpBlock[] {
  const pictures = (page.screenshots ?? [])
    .map((s) => {
      const src: HelpPicture['src'] = {};
      for (const [variant, file] of Object.entries(s.files ?? {}) as [AdminHelpPictureVariant, { hash: string }][]) {
        if (file && PICTURE_HASH.test(file.hash)) src[variant] = `/api/help/pictures/${file.hash}`;
      }
      return { anchor: s.anchor, picture: { id: s.id, caption: s.caption, src } };
    })
    // Pictures come from the screenshots pipeline: until a version exists there is nothing to show
    .filter((p) => Object.keys(p.picture.src).length > 0);
  if (!pictures.length) return body;
  const headingIds = new Set(body.flatMap((b) => (b.t === 'h' ? [b.id] : [])));
  const atTop = pictures.filter((p) => !p.anchor || !headingIds.has(p.anchor));
  const out: HelpBlock[] = [];
  const firstHeading = body.findIndex((b) => b.t === 'h');
  body.forEach((b, i) => {
    if (i === (firstHeading === -1 ? body.length : firstHeading)) for (const p of atTop) out.push({ t: 'picture', picture: p.picture });
    out.push(b);
    if (b.t === 'h') for (const p of pictures) if (p.anchor === b.id) out.push({ t: 'picture', picture: p.picture });
  });
  if (firstHeading === -1) for (const p of atTop) out.push({ t: 'picture', picture: p.picture });
  return out;
}

function referenceView(guide: HelpGuide, r: AdminHelpReference): HelpReferenceView | null {
  if (!isSafeHelpUrl(r.url)) return null;
  const p = guide.providers[r.provider];
  return { n: r.n, provider: { id: r.provider, name: p?.name ?? r.provider, badge: p?.badge ?? r.provider.slice(0, 2).toUpperCase(), tone: p?.tone ?? 'neutral' }, title: r.title, url: r.url, display: displayUrl(r.url), why: r.why };
}

function links(guide: HelpGuide, ids: string[], self: string): HelpPageLink[] {
  const seen = new Set<string>([self]);
  const out: HelpPageLink[] = [];
  for (const id of ids) {
    const page = guide.byId.get(id);
    if (!page || seen.has(page.id)) continue;
    seen.add(page.id);
    out.push(pageLink(page));
  }
  return out;
}

export function pageView(guide: HelpGuide, page: AdminHelpPage): HelpPageView {
  const area = guide.areas.find((a) => a.id === page.area);
  const parent = page.parent ? guide.byId.get(page.parent) : undefined;
  return {
    id: page.id,
    kind: page.kind,
    title: page.title,
    short: page.short,
    summary: page.summary,
    href: adminHelpHref(page),
    area: area ? { id: area.id, title: area.title, href: helpAreaHref(area.id) } : null,
    parent: parent && parent.id !== page.id ? pageLink(parent) : null,
    route: page.route && isSafeAdminPath(page.route) ? page.route : null,
    roles: page.roles.map((r) => guide.roles[r] ?? r),
    path: page.path,
    updated: page.updated,
    headings: page.headings,
    body: placePictures(page, resolveBlocks(guide, page, page.body)),
    references: page.references.map((r) => referenceView(guide, r)).filter((r): r is HelpReferenceView => r !== null).sort((a, b) => a.n - b.n),
    seeAlso: links(guide, page.see_also ?? [], page.id),
    backlinks: links(guide, page.backlinks ?? [], page.id),
  };
}
