import { cache } from 'react';
import { DEFAULT_SITE_THEME, isBuiltInSiteTheme, resolveSiteTheme, type PublicSiteTheme } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger';
import { safeSameOriginPath } from '@/lib/security/safe-input';
import { perTenant, tenantMap } from '@al-ummah/shared-types/per-tenant';

/** How long a change may take to reach visitors. */
const TTL_SECONDS = 30;
/** The theme must never hold up the page; on a slow answer the default renders. */
const TIMEOUT_MS = 500;
/** A read after the page was rendered may take as long as a cold admin-api needs. */
const REFRESH_TIMEOUT_MS = 5000;
const PACKAGE_TIMEOUT_MS = 1500;
/** One background read at a time: longer than its two reads can take together. */
const REFRESH_WINDOW_MS = REFRESH_TIMEOUT_MS + PACKAGE_TIMEOUT_MS + 500;
const PACKAGE_ID = /^[a-z][a-z0-9-]{1,39}$/;
const MAX_CSS_BYTES = 1024 * 1024;
/**
 * A slow or failed read renders the theme this isolate rendered last, while it is this recent,
 * instead of the default. Without it a custom theme flipped to Fawanees on any slow answer: the
 * site has no shared fetch cache (open-next.config.ts), so every page reads the setting and the
 * package CSS from admin-api, and on stage one visitor of two got Fawanees seconds after the
 * theme was live (site-theme.spec.ts, v2026.11.12.7).
 */
const LAST_GOOD_MS = 10 * 60 * 1000;
/**
 * The last theme is also kept in the data centre's cache, for this long. A quiet site's visitor meets
 * a new isolate of ours and a cold admin-api, whose answer takes longer than TIMEOUT_MS: every first
 * visit waited and rendered the default (prod 2026-11-25: 14 timeouts in 7 minutes). The kept theme
 * renders at once and is read again after the page, so a change shows on the next visit.
 */
const KEEP_MS = 24 * 60 * 60 * 1000;
/** A kept theme may be written by a machine whose clock is a little ahead. */
const CLOCK_SKEW_MS = 60 * 1000;
/** Package CSS per published version (immutable): a few themes per isolate at most. */
const MAX_PACKAGES = 8;

/** The theme for the first HTML: its data-theme id, and the CSS of a theme package made in the admin. */
export interface ActiveSiteTheme {
  id: string;
  /** Compiled CSS of a custom package (built-in themes ship in the site's stylesheet) */
  css: string | null;
  /** A package's version (built-ins: their own, from theme-packages); channel designs check colours against it */
  version?: string;
}

const fallback: ActiveSiteTheme = { id: DEFAULT_SITE_THEME, css: null };

/** For a page that is not worth a read (the not-found page of a missing file). */
export const defaultSiteTheme: ActiveSiteTheme = fallback;

interface KeptTheme {
  theme: ActiveSiteTheme;
  at: number;
}

const lastGood = perTenant<KeptTheme | null>(() => null);
/** When the last background read started (REFRESH_WINDOW_MS). */
const refreshStartedAt = perTenant(() => 0);
/** Reads in a row that did not answer in time. One slow answer (a cold admin-api) is expected and invisible. */
const slowReads = perTenant(() => 0);
const SLOW_READS_BEFORE_WARNING = 3;
const packages = tenantMap<string, string>();

/** Forgets the isolate's last theme and package CSS (tests). */
export function resetSiteThemeCache(): void {
  lastGood.value = null;
  refreshStartedAt.value = 0;
  slowReads.value = 0;
  packages.clear();
}

type AfterResponse = (work: Promise<unknown>) => void;

interface EdgeCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

/** The data centre's cache and work after the response: Workers only, never next dev (its proxied context has no cache). */
async function edge(): Promise<{ cache: EdgeCache; after: AfterResponse } | null> {
  if (process.env.NODE_ENV === 'development') return null;
  try {
    const { caches } = globalThis as { caches?: { open?: (name: string) => Promise<EdgeCache> } };
    if (!caches?.open) return null;
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const { ctx } = await getCloudflareContext({ async: true });
    if (typeof ctx?.waitUntil !== 'function') return null;
    // A cache of its own: the default one is shared with fetch() and the zone
    return { cache: await caches.open('site-theme'), after: (work) => ctx.waitUntil(work.catch(() => undefined)) };
  } catch {
    return null;
  }
}

/** No request can have this URL (.invalid is reserved, RFC 2606): only this code reads or writes it. */
// tenant-safe cache: the admin address is the brand's own
const keptKey = (adminApi: string) => `https://site-theme.cache.invalid/v1?of=${encodeURIComponent(adminApi)}`;

const isHexDigit = (ch: string) =>
  (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
const isCssSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
const isIdentChar = (ch: string) =>
  (ch >= 'a' && ch <= 'z') ||
  (ch >= 'A' && ch <= 'Z') ||
  (ch >= '0' && ch <= '9') ||
  ch === '_' ||
  ch === '-' ||
  ch.charCodeAt(0) >= 0x80;

/** Decode a single CSS backslash escape starting at `pos` (`css[pos] === '\\'`). */
function decodeCssEscape(css: string, pos: number): { char: string; next: number } {
  const start = pos + 1;
  if (start >= css.length) return { char: '\uFFFD', next: css.length };
  let hexEnd = start;
  while (hexEnd < css.length && hexEnd - start < 6 && isHexDigit(css[hexEnd]!)) hexEnd += 1;
  if (hexEnd > start) {
    const code = Number.parseInt(css.slice(start, hexEnd), 16);
    let next = hexEnd;
    if (next < css.length && isCssSpace(css[next]!)) {
      if (css[next] === '\r' && css[next + 1] === '\n') next += 2;
      else next += 1;
    }
    const char = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
      ? '\uFFFD'
      : String.fromCodePoint(code);
    return { char, next };
  }
  return { char: css[start]!, next: start + 1 };
}

/** Read and decode a CSS identifier token starting at `start`. */
function readCssIdent(css: string, start: number): { value: string; next: number } {
  let i = start;
  let out = '';
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\') {
      const dec = decodeCssEscape(css, i);
      out += dec.char;
      i = dec.next;
    } else if (isIdentChar(ch)) {
      out += ch;
      i += 1;
    } else {
      break;
    }
  }
  return { value: out.toLowerCase(), next: i };
}

/** Read a CSS quoted string starting at the opening quote `css[start]`; null if unclosed. */
function readCssString(css: string, start: number): { value: string; next: number } | null {
  const quote = css[start]!;
  let i = start + 1;
  let out = '';
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === quote) return { value: out, next: i + 1 };
    if (ch === '\\') {
      if (i + 1 < css.length && (css[i + 1] === '\n' || css[i + 1] === '\r' || css[i + 1] === '\f')) {
        i += css[i + 1] === '\r' && css[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      const dec = decodeCssEscape(css, i);
      out += dec.char;
      i = dec.next;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === '\f') return null;
    out += ch;
    i += 1;
  }
  return null;
}

const CSS_URL_BASE = 'https://theme-asset.invalid';
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
/** Matches a string carrying a URI scheme prefix (even after leading whitespace/control chars). */
const HAS_URI_SCHEME_RE = /^[\s\u0000-\u0020]*[a-z][a-z0-9+.-]*:/i;

/**
 * Strict allowlist for URL targets inside package CSS:
 * - same-origin relative paths (`/api/theme-packages/...`)
 * - explicit `https:` URLs parsed via `new URL(value, base)`
 * - local `#id` fragments
 * Rejects `data:`, `javascript:`, `vbscript:`, `http:`, protocol-relative `//`,
 * backslashes, and whitespace/control-char obfuscations.
 */
function isSafeCssUrl(raw: string): boolean {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\\') || trimmed.startsWith('//')) return false;
  if (trimmed.startsWith('#')) return /^#[A-Za-z0-9_-]+$/.test(trimmed);
  if (trimmed.startsWith('/')) return safeSameOriginPath(trimmed) !== null;
  try {
    const parsed = new URL(trimmed, CSS_URL_BASE);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.origin === CSS_URL_BASE) return false;
    return true;
  } catch {
    return false;
  }
}

/** Tokenize CSS to reject `@import`, `expression()`, and non-allowlisted URL schemes. */
function hasSafeCssTokens(css: string): boolean {
  let i = 0;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const str = readCssString(css, i);
      if (!str) return false;
      if (HAS_URI_SCHEME_RE.test(str.value) && !isSafeCssUrl(str.value)) return false;
      i = str.next;
      continue;
    }
    if (ch === '@') {
      const ident = readCssIdent(css, i + 1);
      if (ident.value === 'import') return false;
      i = ident.next;
      continue;
    }
    if (ch === '\\' || isIdentChar(ch)) {
      const ident = readCssIdent(css, i);
      let j = ident.next;
      while (j < css.length && isCssSpace(css[j]!)) j += 1;
      if (css[j] === '(') {
        if (ident.value === 'expression') return false;
        if (ident.value === 'url') {
          let argPos = j + 1;
          while (argPos < css.length && isCssSpace(css[argPos]!)) argPos += 1;
          let urlVal = '';
          if (css[argPos] === '"' || css[argPos] === "'") {
            const quoted = readCssString(css, argPos);
            if (!quoted) return false;
            urlVal = quoted.value;
            argPos = quoted.next;
            while (argPos < css.length && isCssSpace(css[argPos]!)) argPos += 1;
            if (css[argPos] !== ')') return false;
            argPos += 1;
          } else {
            while (argPos < css.length && css[argPos] !== ')') {
              if (css[argPos] === '\\') {
                const dec = decodeCssEscape(css, argPos);
                urlVal += dec.char;
                argPos = dec.next;
              } else {
                urlVal += css[argPos]!;
                argPos += 1;
              }
            }
            if (css[argPos] !== ')') return false;
            argPos += 1;
          }
          if (!isSafeCssUrl(urlVal)) return false;
          i = argPos;
          continue;
        }
      }
      i = ident.next;
      continue;
    }
    i += 1;
  }
  return true;
}

/**
 * A theme that may be rendered: one of ours, or a package whose CSS stays in its <style> and its scope.
 * Structurally rejects any `<` (blocks `</style>`, `</style >`, `<script>`, `<!--`) and HTML comment
 * closers (`-->`, `--!>`) without HTML-filtering regexes, then tokenizes CSS to enforce `@import`,
 * `expression()`, and `url()` allowlist rules.
 */
export const safePackageCss = (id: string, css: string): boolean =>
  css.length <= MAX_CSS_BYTES &&
  !css.includes('<') &&
  !css.includes('-->') &&
  !css.includes('--!>') &&
  css.includes(`html[data-theme='${id}']`) &&
  hasSafeCssTokens(css);
const validTheme = (theme: Partial<ActiveSiteTheme> | null | undefined): theme is ActiveSiteTheme =>
  theme?.css === null ? isBuiltInSiteTheme(theme.id) : typeof theme?.css === 'string' && typeof theme.id === 'string' && PACKAGE_ID.test(theme.id) && safePackageCss(theme.id, theme.css);

/** The kept theme; none when it is too old, from the future, or not a theme. */
async function readKept(cache: EdgeCache, adminApi: string): Promise<KeptTheme | null> {
  try {
    const kept = (await (await cache.match(keptKey(adminApi)))?.json()) as Partial<KeptTheme> | null | undefined;
    const at = kept?.at;
    if (typeof at !== 'number' || !Number.isFinite(at)) return null;
    const age = Date.now() - at;
    if (age >= KEEP_MS || age < -CLOCK_SKEW_MS || !validTheme(kept?.theme)) return null;
    return { theme: { id: kept.theme.id, css: kept.theme.css, ...(typeof kept.theme.version === 'string' ? { version: kept.theme.version } : {}) }, at };
  } catch {
    return null;
  }
}

async function keep(cache: EdgeCache, adminApi: string, kept: KeptTheme): Promise<void> {
  await cache.put(keptKey(adminApi), new Response(JSON.stringify(kept), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${KEEP_MS / 1000}` } }));
}

function rendered(theme: ActiveSiteTheme): ActiveSiteTheme {
  slowReads.value = 0;
  lastGood.value = { theme, at: Date.now() };
  return theme;
}

/** A read that did not answer (slow, down, or not OK): the last theme while recent, else the default. */
function unanswered(what: string, detail: unknown): ActiveSiteTheme {
  const recent = lastGood.value && Date.now() - lastGood.value.at < LAST_GOOD_MS ? lastGood.value.theme : null;
  const slow = (detail as { name?: unknown } | null)?.name === 'TimeoutError';
  slowReads.value = slow ? slowReads.value + 1 : 0;
  const log = slow && slowReads.value < SLOW_READS_BEFORE_WARNING ? logger.info : logger.warn;
  log.call(logger, '[site-theme] read failed: rendering the last theme or the default', { what, detail: String(detail), rendering: (recent ?? fallback).id });
  return recent ?? fallback;
}

/** A custom package's compiled CSS; null when it is not safe to use, undefined when it could not be read. */
export async function packageCss(url: string, id: string): Promise<string | null | undefined> {
  const kept = packages.get(url);
  if (kept) return kept;
  let css: string;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PACKAGE_TIMEOUT_MS) });
    if (!response.ok) {
      logger.warn('[site-theme] package CSS not served', { url, status: response.status });
      return undefined;
    }
    css = await response.text();
  } catch (error) {
    logger.warn('[site-theme] package CSS read failed', { url, error: String(error) });
    return undefined;
  }
  // Compiled from a validated package; still never let it out of its <style> or past its scope
  if (!safePackageCss(id, css)) return null;
  if (packages.size >= MAX_PACKAGES) packages.delete(packages.keys().next().value as string);
  packages.set(url, css);
  return css;
}

/**
 * A build-time theme, used by the demo workers, wins. A read that does not answer with a theme that
 * can render (slow, down, partial, unsafe) renders the last theme (LAST_GOOD_MS), else Fawanees.
 */
export const getSiteTheme = cache(async (): Promise<ActiveSiteTheme> => {
  const pinned = process.env.NEXT_PUBLIC_ACTIVE_THEME;
  if (pinned) return { id: resolveSiteTheme(pinned), css: null };
  const adminApi = process.env.ADMIN_API_URL;
  if (!adminApi) return fallback;
  // The theme this isolate read in the last TTL_SECONDS is the answer (a change may take that long
  // anyway): one read per isolate per 30 s instead of one per page, which timed out under load
  // (prod 2026-11-16..18: 30 "[site-theme] read failed" in 72 h). A settled value, never a promise.
  if (lastGood.value && Date.now() - lastGood.value.at < TTL_SECONDS * 1000) return lastGood.value.theme;
  const at = await edge();
  if (!at) return readTheme(adminApi, TIMEOUT_MS);
  if (!lastGood.value) {
    const kept = await readKept(at.cache, adminApi);
    // Another request of this isolate may have read it meanwhile
    lastGood.value ??= kept;
  }
  /** Reads again after the page, one at a time. */
  const refresh = () => {
    const now = Date.now();
    if (now - refreshStartedAt.value < REFRESH_WINDOW_MS) return;
    refreshStartedAt.value = now;
    at.after(readAndKeep(at.cache, adminApi));
  };
  // A theme this isolate or this data centre had: rendered now, read again after the page
  const known = lastGood.value;
  if (known && Date.now() - known.at < KEEP_MS) {
    if (Date.now() - known.at >= TTL_SECONDS * 1000) refresh();
    return known.theme;
  }
  // A cold read may outlive the first paint. Keep that same request alive to warm
  // the colo instead of aborting it at the render deadline and starting it again.
  const reading = readTheme(adminApi, REFRESH_TIMEOUT_MS);
  at.after(reading.then(async () => {
    if (lastGood.value && lastGood.value !== known) await keep(at.cache, adminApi, lastGood.value);
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([reading, new Promise<ActiveSiteTheme>((resolve) => {
      timer = setTimeout(() => resolve(fallback), TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
});

async function readAndKeep(cache: EdgeCache, adminApi: string): Promise<void> {
  const before = lastGood.value;
  await readTheme(adminApi, REFRESH_TIMEOUT_MS);
  // Only a read that answered: the kept theme stays as it was otherwise
  if (lastGood.value && lastGood.value !== before) await keep(cache, adminApi, lastGood.value);
}

/** Reads the setting (and a package's CSS); a read that does not answer is the last theme, else the default. */
async function readTheme(adminApi: string, timeoutMs: number): Promise<ActiveSiteTheme> {
  let answer: Partial<PublicSiteTheme> | null;
  try {
    const response = await fetch(`${adminApi}/public/site-theme`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return unanswered('setting', response.status);
    answer = (await response.json()) as Partial<PublicSiteTheme> | null;
  } catch (error) {
    return unanswered('setting', error);
  }
  // admin-api names a theme that can render (a removed one is the default): anything else is not an answer
  if (isBuiltInSiteTheme(answer?.theme)) return rendered({ id: answer.theme, css: null });
  const pkg = answer?.package;
  if (typeof pkg?.id !== 'string' || typeof pkg.css !== 'string' || pkg.id !== answer?.theme || !PACKAGE_ID.test(pkg.id) || !/^https?:\/\//.test(pkg.css)) return unanswered('setting', 'not a theme');
  const css = await packageCss(pkg.css, pkg.id);
  if (css === undefined) return unanswered('package', pkg.css);
  if (css === null) return unanswered('package', 'CSS not safe to use');
  return rendered({ id: pkg.id, css, ...(typeof pkg.version === 'string' ? { version: pkg.version } : {}) });
}
