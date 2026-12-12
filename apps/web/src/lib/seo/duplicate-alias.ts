import { duplicateRedirectSchema, keptShortLinkParams } from '@al-ummah/shared-types';

const WATCH_PATH = /^\/(en|ar)\/(video|shorts)\/([A-Za-z0-9_-]{1,128})\/?$/;
const LOOKUP_TIMEOUT_MS = 1500;

export async function redirectDuplicateWatch(
  request: Request, response: Response, env: unknown, fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (response.status !== 404 || (request.method !== 'GET' && request.method !== 'HEAD')) return response;
  const url = new URL(request.url);
  const match = WATCH_PATH.exec(url.pathname);
  const api = (env as { API_URL?: string } | null)?.API_URL?.replace(/\/+$/, '');
  if (!match || !api) return response;
  const [, locale, , id] = match;
  try {
    const result = await fetcher(`${api}/api/v1/duplicates/resolve/${encodeURIComponent(id)}`, {
      cache: 'no-store', signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!result.ok) return response;
    const body = await result.json() as { success?: boolean; data?: unknown };
    const alias = duplicateRedirectSchema.safeParse(body.data);
    if (!body.success || !alias.success) return response;
    const { format, targetId, permanent } = alias.data;
    if (id === targetId || !/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) return response;
    const query = keptShortLinkParams(url.searchParams);
    const page = format === 'short' && !query.has('list') ? 'shorts' : 'video';
    url.pathname = `/${locale}/${page}/${encodeURIComponent(targetId)}`;
    url.search = query.toString();
    return new Response(null, { status: permanent ? 301 : 307, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
  } catch {
    return response;
  }
}
