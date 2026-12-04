import { buildApiUrl } from '@/lib/api/api-client';
import { getServerAuthContext } from '@/lib/api/server-auth';
import { isValidContentId } from '@/lib/embed/params';
import { logger } from '@/lib/logger-server';

const noStore = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

export async function GET(_request: Request, { params }: { params: Promise<{ channelId: string; videoId: string; exportId: string }> }) {
  const { channelId, videoId, exportId } = await params;
  if (![channelId, videoId, exportId].every(isValidContentId)) return new Response(null, { status: 404, headers: noStore });
  const auth = await getServerAuthContext();
  if (!auth?.accessToken) return new Response(null, { status: 401, headers: noStore });
  try {
    const url = buildApiUrl(`/api/studio/projects/${encodeURIComponent(videoId)}/exports/${encodeURIComponent(exportId)}/download`);
    const upstream = await fetch(url, { headers: { Authorization: `Bearer ${auth.accessToken}`, channelId }, cache: 'no-store' });
    if (!upstream.ok || !upstream.body) return new Response(null, { status: upstream.ok ? 502 : upstream.status, headers: noStore });
    return new Response(upstream.body, { headers: {
      ...noStore,
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="studio-${videoId}.mp4"`,
    } });
  } catch (error) {
    logger.error('[Studio export] Download failed', { videoId, exportId, error });
    return new Response(null, { status: 502, headers: noStore });
  }
}
