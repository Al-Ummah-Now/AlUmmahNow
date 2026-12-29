/**
 * A page's own address, for og:url on pages that set none. Facebook takes og:url as the page's real
 * address and reads that instead: when it was the site's bare origin, which redirects to /en, whose
 * og:url was the bare origin again, it went round in a circle and showed no preview.
 */

/** Middleware → root layout: the path of the page as it was asked for (the @handle form, not the route behind it). */
export const PAGE_PATH_HEADER = 'x-aun-page-path';

/** The path as links write it: `@`, not `%40`, and no slash at the end. */
export function pagePathOf(pathname: string): string {
  return pathname.replace(/\/%40/g, '/@').replace(/\/+$/, '') || '/';
}

/** The page's address on `origin`. Without a path of its own: the language's home page, never the bare origin. */
export function pageAddress(origin: string, path: string | null | undefined, locale: string): string {
  return `${origin}${path?.startsWith('/') && path !== '/' ? path : `/${locale}`}`;
}
