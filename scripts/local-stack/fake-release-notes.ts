import type { FakeHandler } from './outbound.ts';

const repos = new Set(['AlUmmahNow', 'AlUmmahNowAndroid', 'AlUmmahNowApple', 'AlUmmahNowDesktop', 'AlUmmahNowTools']);
/** Tokenless release and compare fixtures. All other GitHub traffic, and the whole REST API, stays refused. */
export const fakeReleaseNotes: FakeHandler = (request, url) => {
  const parts = url.pathname.split('/');
  const [, owner, repo] = parts;
  if (!['GET', 'HEAD'].includes(request.method) || owner !== 'Al-Ummah-Now' || !repos.has(repo)) return new Response(null, { status: 502 });

  if (parts[3] === 'releases.atom') return new Response('<feed></feed>');
  if (parts[3] === 'releases' && parts[4] === 'download') return new Response(null, { status: 404 });
  if (parts[3] === 'compare' && parts[4]?.endsWith('.patch')) {
    const refs = parts[4].slice(0, -'.patch'.length);
    const subjects: Record<string, string> = {
      'v2026.12.12.4...v2026.12.12.5': 'Review duplicates and trash in Videos Admin (#2509)',
      'v2026.12.12.3...v2026.12.12.4': 'Implement duplicate detection and recoverable removal (#2507)',
    };
    return new Response(subjects[refs] ? `Subject: [PATCH] ${subjects[refs]}\n` : '');
  }
  return new Response(null, { status: 502 });
};
