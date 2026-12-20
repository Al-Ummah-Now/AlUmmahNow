/**
 * The brand of the page being made, for the Next.js sites (web, admin-web). On the server it is the tenant of
 * the request's `env` (the OpenNext context); in the browser, the one the server wrote into the page
 * (`brandScript`). Read when the page is made, never in the build.
 */
import { brandOf } from './brand.ts';
import { brandCopy, brandText } from './copy.ts';
import { brandOfEnv } from './env.ts';
import type { Brand } from './types.ts';

/** The global the page's own script sets for a brand other than Al Ummah Now. */
export const PAGE_BRAND_GLOBAL = '__AUN_BRAND__';

/** Where OpenNext keeps the request's `env` (getCloudflareContext reads the same). */
const OPEN_NEXT_CONTEXT = Symbol.for('__cloudflare-context__');

type Globals = { window?: unknown; [PAGE_BRAND_GLOBAL]?: Brand; [OPEN_NEXT_CONTEXT]?: { env?: unknown } };

/** The page's brand. Outside a request (build, tests) it is Al Ummah Now's. */
export function pageBrand(): Brand {
  const g = globalThis as Globals;
  if (typeof g.window !== 'undefined') return g[PAGE_BRAND_GLOBAL] ?? brandOf();
  return brandOfEnv(g[OPEN_NEXT_CONTEXT]?.env);
}

/** One text of the page with its brand placeholders filled. */
export const pageText = (text: string, locale: string): string => brandText(text, pageBrand(), locale);

/** A table of the page's copy in one language, filled. */
export const pageCopy = <T extends object>(copy: T, locale: string): T => brandCopy(copy, pageBrand(), locale);

/**
 * The script that tells the browser the page's brand, for the document's `<head>`. Null for Al Ummah Now:
 * its pages stay as they were.
 */
export function brandScript(brand: Brand = pageBrand()): string | null {
  if (brand === brandOf()) return null;
  const json = JSON.stringify(brand).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `window.${PAGE_BRAND_GLOBAL}=${json};`;
}
