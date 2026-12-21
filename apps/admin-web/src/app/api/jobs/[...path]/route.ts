/**
 * The jobs dashboard's direct API: the browser calls /api/jobs/<path> and this forwards it to admin-api
 * /api/ops/jobs with the session's bearer token, added here, so the browser never holds the token. Only the
 * routes in lib/api/jobs-proxy.ts pass; admin-api's JSON (errors included) comes back as is. Same rules as the
 * content pass-through (app/api/content/[...path]/route.ts): this origin only, JSON only, size caps.
 */
import { getAdminSessionState } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { MAX_BODY_BYTES, MAX_QUERY_LENGTH } from '@/lib/api/content-proxy';
import { upstreamJobsPath } from '@/lib/api/jobs-proxy';

const adminApiUrl = () => process.env.ADMIN_API_URL || 'http://127.0.0.1:3090';

const json = (status: number, code: string) => Response.json({ success: false, code }, { status, headers: { 'cache-control': 'no-store' } });

async function forward(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await params;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const target = upstreamJobsPath(method, path, url.search);
  if (!target) return json(404, 'not_found');
  if (url.search.length > MAX_QUERY_LENGTH) return json(414, 'query_too_long');

  const hasBody = method !== 'GET';
  if (hasBody) {
    // A change from another site never gets here with the admin's cookie (SameSite), and never without this origin
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return json(403, 'forbidden');
    if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) return json(415, 'unsupported_media_type');
  }

  const { session, expired } = await getAdminSessionState();
  if (!session) return json(401, expired ? 'session_expired' : 'not_authenticated');

  const body = hasBody ? await request.text() : undefined;
  if (body && body.length > MAX_BODY_BYTES) return json(413, 'too_large');

  const key = request.headers.get('Idempotency-Key');
  const locale = request.headers.get('X-App-Locale');
  try {
    const upstream = await fetch(`${adminApiUrl()}${target}`, {
      method,
      headers: { Authorization: `Bearer ${session.accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json', ...(key ? { 'Idempotency-Key': key } : {}), ...(locale ? { 'X-App-Locale': locale } : {}) },
      body: body || undefined,
      cache: 'no-store',
      signal: request.signal,
    });
    if (upstream.status >= 500) logger.warn('[jobs proxy] Admin API error', { method, route: path[0], status: upstream.status });
    return new Response(upstream.body, { status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' } });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    logger.error('[jobs proxy] Admin API unreachable', { method, route: path[0], error: error instanceof Error ? error.message : String(error) });
    return json(503, 'unavailable');
  }
}

export const GET = forward;
export const POST = forward;
export const PUT = forward;
