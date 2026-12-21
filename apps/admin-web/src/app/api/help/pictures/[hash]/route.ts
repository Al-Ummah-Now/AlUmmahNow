/**
 * GET /api/help/pictures/:hash  a picture of the admin guide (wiki AUN-ADMIN-HELP), streamed from admin-api
 * with the session's token (the browser never holds the admin API token). Pictures are stored by content
 * hash, so a hash always names the same bytes: the browser may keep it.
 */
import { getAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';

const adminApiUrl = () => process.env.ADMIN_API_URL || 'http://127.0.0.1:3090';
const HASH = /^[0-9a-f]{16}$/;

export async function GET(request: Request, { params }: { params: Promise<{ hash: string }> }): Promise<Response> {
  const session = await getAdminSession();
  if (!session) return new Response(null, { status: 401 });
  const { hash } = await params;
  if (!HASH.test(hash)) return new Response(null, { status: 400 });
  try {
    const upstream = await fetch(`${adminApiUrl()}/api/help/pictures/${hash}`, { headers: { Authorization: `Bearer ${session.accessToken}` }, cache: 'no-store', signal: request.signal });
    if (!upstream.ok) return new Response(null, { status: upstream.status === 404 ? 404 : 502, headers: { 'cache-control': 'no-store' } });
    // Only WebP is stored (the sync checks each file); nosniff keeps the browser from reading it as anything else
    return new Response(upstream.body, { status: 200, headers: { 'content-type': 'image/webp', 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    logger.error('[help-pictures] Admin API unreachable', { hash, error: error instanceof Error ? error.message : String(error) });
    return new Response(null, { status: 503 });
  }
}
