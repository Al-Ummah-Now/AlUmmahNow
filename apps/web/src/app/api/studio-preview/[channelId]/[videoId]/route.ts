import { buildApiUrl } from '@/lib/api/api-client';
import { getServerAuthContext } from '@/lib/api/server-auth';
import { isValidContentId } from '@/lib/embed/params';
import { logger } from '@/lib/logger-server';

const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

export async function GET(request: Request, { params }: { params: Promise<{ channelId: string; videoId: string }> }) {
  const { channelId, videoId } = await params;
  if (![channelId, videoId].every(isValidContentId)) return new Response(null, { status: 404, headers: privateHeaders });
  const auth = await getServerAuthContext();
  if (!auth?.accessToken) return new Response(null, { status: 401, headers: privateHeaders });
  try {
    const range = request.headers.get('Range');
    const headers = { Authorization: `Bearer ${auth.accessToken}`, channelId, ...(range ? { Range: range } : {}) };
    const url = buildApiUrl(`/api/studio/projects/${encodeURIComponent(videoId)}/original-preview`);
    const upstream = await fetch(url, { headers, cache: 'no-store', signal: request.signal });
    const responseHeaders = new Headers(privateHeaders);
    for (const header of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Type']) {
      const value = upstream.headers.get(header);
      if (value) responseHeaders.set(header, value);
    }
    // Keep the body and length together so a browser can seek via byte ranges.
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch (error) {
    if (!request.signal.aborted) logger.error('[Studio preview] Could not stream original', { videoId, error });
    return new Response(null, { status: 502, headers: privateHeaders });
  }
}
