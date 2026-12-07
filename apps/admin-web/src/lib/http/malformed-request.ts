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
 *   (when not a `Next-Action` Server Action) whose body fails `FormData` parsing (e.g. scanner
 *   uploads missing `name` in `Content-Disposition`, which otherwise throw `TypeError` 500 inside
 *   Next.js `handleAction` on `/_not-found/page` or any page route) → 400 Bad Request.
 *
 * All legitimate routes, `/api/*` handlers, `Next-Action` Server Actions (including large file
 * uploads without body cloning), and valid progressive-enhancement `<form action={...}>` POSTs
 * pass through untouched.
 */

const API_PATH = /^\/api(?:\/|$)/i;
const HANDLE_OR_CHANNEL_PATH = /^\/[a-z]{2}\/(?:@|c\/|u\/)/i;
const PROBE_SEGMENT = /(?:^|\/)(?:wp-admin|wp-content|wp-includes|wp-json)(?:\/|$)/i;
const PROBE_FILE = /(?:^|\/)(?:wp-login\.php|xmlrpc\.php|wlwmanifest\.xml|\.(?:env(?:\.[^/]*)?|git|htaccess|htpasswd|DS_Store))(?:\/|$)/i;
const PHP_PATH = /\.php(?:\/|$)/i;

const MULTIPART_FORM_DATA = /^\s*multipart\/form-data(?:\s*;|$)/i;
const MULTIPART_BOUNDARY = /;\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s"]+))/i;

/** Upper bound for validating non-`Next-Action` multipart POST bodies without risking Worker memory spikes. */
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
  if (API_PATH.test(decodedPathname)) return false;
  if (PROBE_SEGMENT.test(decodedPathname) || PROBE_FILE.test(decodedPathname)) return true;
  if (PHP_PATH.test(decodedPathname) && !HANDLE_OR_CHANNEL_PATH.test(decodedPathname)) return true;
  return false;
}

/** True when a `multipart/form-data` Content-Type header carries a non-empty boundary parameter. */
export function hasMultipartBoundary(contentType: string): boolean {
  const match = MULTIPART_BOUNDARY.exec(contentType);
  const boundary = match?.[1] ?? match?.[2] ?? '';
  return boundary.trim().length > 0;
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

  // 2. Known non-existent CMS / PHP / dotfile scanner probe paths → 404
  if (isProbePath(decodedPathname)) {
    return plainResponse(request, 404, 'Not Found');
  }

  // 3. Non-API POSTs with `multipart/form-data`
  if (request.method === 'POST' && !API_PATH.test(decodedPathname)) {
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
          return plainResponse(request, 413, 'Payload Too Large');
        }
        try {
          await request.clone().formData();
        } catch {
          void request.body?.cancel().catch(() => {});
          return plainResponse(request, 400, 'Bad Request');
        }
      }
    }
  }

  return null;
}
