/**
 * Shared by web and admin-web (worker.ts is identical in both apps).
 *
 * Rejects malformed requests and scanner probes at the Worker entry before Next.js runs:
 * - Invalid URI percent-encoding (e.g. overlong UTF-8 `/..%c0%af..%c0%af.env` or truncated `%`)
 *   or NUL bytes (`%00`) in the pathname → 400 Bad Request (prevents `URIError` 500s in Next.js
 *   route matching).
 * - Known non-existent scanner probe paths (WordPress `/wp-admin`, `/wp-content`, `/wp-includes`,
 *   `/wp-json`, `*.php`, dotfiles like `/.env`, `/.git`) → 404 Not Found.
 * - Non-API POST requests with `multipart/form-data` whose `Content-Type` lacks a boundary or
 *   (when not a `Next-Action` Server Action) whose body exceeds the streamed validation cap or fails
 *   `FormData` parsing (e.g. scanner uploads missing `name` in `Content-Disposition`, which otherwise
 *   throw `TypeError` 500 inside Next.js `handleAction` on `/_not-found/page` or any page route) →
 *   413 / 400.
 *
 * All legitimate routes, `/api/*` handlers, `Next-Action` Server Actions (including large file
 * uploads without body cloning), and valid progressive-enhancement `<form action={...}>` POSTs
 * pass through untouched.
 */

// Next.js App Router matches `/api/*` against the raw, case-sensitive pathname.
const API_PATH = /^\/api(?:\/|$)/;
const SINGLE_HANDLE_PATH = /^\/[a-z]{2}\/(?:@[^/]+|c\/[^/]+|u\/[^/]+)\/?$/i;
const PROBE_SEGMENT = /(?:^|\/)(?:wp-admin|wp-content|wp-includes|wp-json)(?:\/|$)/i;
const PROBE_FILE = /(?:^|\/)(?:wp-login\.php|xmlrpc\.php|wlwmanifest\.xml|\.(?:env(?:\.[^/]*)?|git|htaccess|htpasswd|DS_Store))(?:\/|$)/i;
const PHP_PATH = /\.php(?:\/|$)/i;

const MULTIPART_FORM_DATA = /^\s*multipart\/form-data(?:\s*;|$)/i;
const MULTIPART_BOUNDARY = /;\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s"]+))/i;

/**
 * Upper bound for validating non-`Next-Action` (no-JS progressive-enhancement) multipart POST bodies.
 * Kept at 1 MiB (tighter than Next's `serverActions.bodySizeLimit`) because JS-driven file uploads
 * send the `Next-Action` header and bypass this check completely; capping streamed validation bounds
 * Worker isolate memory even when `Content-Length` is omitted or spoofed.
 */
export const MAX_NON_ACTION_MULTIPART_BYTES = 1024 * 1024;

const RESPONSE_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

function plainResponse(request: Request, status: number, body: string): Response {
  return new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: RESPONSE_HEADERS,
  });
}

/** Decode a URL pathname, returning null when percent-encoding is malformed or contains a NUL byte. */
export function decodeRequestPathname(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  return decoded.includes('\0') ? null : decoded;
}

/** True for scanner probe paths that never correspond to any route in web or admin-web. */
export function isProbePath(decodedPathname: string): boolean {
  if (SINGLE_HANDLE_PATH.test(decodedPathname)) return false;
  if (PROBE_SEGMENT.test(decodedPathname) || PROBE_FILE.test(decodedPathname)) return true;
  if (PHP_PATH.test(decodedPathname)) return true;
  return false;
}

/** True when a `multipart/form-data` Content-Type header carries a non-empty boundary parameter. */
export function hasMultipartBoundary(contentType: string): boolean {
  const match = MULTIPART_BOUNDARY.exec(contentType);
  const boundary = match?.[1] ?? match?.[2] ?? '';
  return boundary.trim().length > 0;
}

/**
 * Read up to `maxBytes` from a cloned request body so missing or spoofed `Content-Length` headers
 * cannot cause unbounded buffering in the Worker isolate. Returns `null` if the stream exceeds `maxBytes`.
 */
async function readBoundedClone(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const cloned = request.clone();
  const body = cloned.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Cancel both tee branches without awaiting a single branch (WHATWG tee cancel settles once both cancel).
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/**
 * Inspect an incoming request before Next.js runs.
 * Returns a clean 4xx `Response` for malformed URIs, scanner probes, or broken non-API multipart POSTs;
 * returns `null` when the request should proceed to Next.js unchanged.
 */
export async function rejectMalformedRequest(request: Request): Promise<Response | null> {
  const { pathname } = new URL(request.url);

  // 1. Invalid percent-encoding (e.g. %c0%af) or NUL bytes in pathname → 400
  const decodedPathname = decodeRequestPathname(pathname);
  if (decodedPathname === null) {
    return plainResponse(request, 400, 'Bad Request');
  }

  // Raw, case-sensitive `/api/*` check matches Next.js App Router resolution so `/%61pi` or `/API`
  // cannot bypass the guard and fall through to `/_not-found`.
  const isApiRoute = API_PATH.test(pathname);

  // 2. Known non-existent CMS / PHP / dotfile scanner probe paths → 404
  if (!isApiRoute && isProbePath(decodedPathname)) {
    return plainResponse(request, 404, 'Not Found');
  }

  // 3. Non-API POSTs with `multipart/form-data`
  if (request.method === 'POST' && !isApiRoute) {
    const contentType = request.headers.get('content-type') ?? '';
    if (MULTIPART_FORM_DATA.test(contentType)) {
      if (!hasMultipartBoundary(contentType)) {
        return plainResponse(request, 400, 'Bad Request');
      }

      // Preserve all JS-driven Next.js Server Actions (`Next-Action` header), including large uploads,
      // without cloning or buffering their body.
      const hasNextAction = Boolean(request.headers.get('next-action')?.trim());
      if (!hasNextAction) {
        const rawLength = request.headers.get('content-length');
        const contentLength = rawLength !== null && /^\d+$/.test(rawLength.trim()) ? Number(rawLength) : null;
        if (contentLength !== null && contentLength > MAX_NON_ACTION_MULTIPART_BYTES) {
          void request.body?.cancel().catch(() => {});
          return plainResponse(request, 413, 'Payload Too Large');
        }
        try {
          const bytes = await readBoundedClone(request, MAX_NON_ACTION_MULTIPART_BYTES);
          if (bytes === null) {
            void request.body?.cancel().catch(() => {});
            return plainResponse(request, 413, 'Payload Too Large');
          }
          await new Response(bytes, { headers: { 'content-type': contentType } }).formData();
        } catch {
          void request.body?.cancel().catch(() => {});
          return plainResponse(request, 400, 'Bad Request');
        }
      }
    }
  }

  return null;
}
