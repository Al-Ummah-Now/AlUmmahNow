import type { FakeHandler } from './outbound.ts';

const repos = new Set(['AlUmmahNow', 'AlUmmahNowAndroid', 'AlUmmahNowApple', 'AlUmmahNowDesktop', 'AlUmmahNowTools']);
/** Tokenless release and compare fixtures. All other GitHub traffic stays isolated. */
export const fakeReleaseNotes: FakeHandler = (request, url) => {
  const api = url.hostname === 'api.github.com';
  const parts = url.pathname.split('/');
  const repo = parts[api ? 3 : 2];
  const owner = parts[api ? 2 : 1];
  if (request.method !== 'GET' || owner !== 'Al-Ummah-Now' || !repos.has(repo)) return new Response(null, { status: 502 });

  if (api && parts[4] === 'releases' && parts.length === 5) {
    return Response.json([]);
  }
  if (!api && parts[3] === 'releases.atom') return new Response('<feed></feed>');
  if (!api && parts[3] === 'releases' && parts[4] === 'download') return new Response(null, { status: 404 });
  if (!api && parts[3] === 'compare' && parts[4]?.endsWith('.patch')) {
    const refs = parts[4].slice(0, -'.patch'.length);
    const subjects: Record<string, string> = {
      'v2026.12.12.4...v2026.12.12.5': 'Review duplicates and trash in Videos Admin (#2509)',
      'v2026.12.12.3...v2026.12.12.4': 'Implement duplicate detection and recoverable removal (#2507)',
    };
    return new Response(subjects[refs] ? `Subject: [PATCH] ${subjects[refs]}\n` : '');
  }
  return new Response(null, { status: 502 });
};
