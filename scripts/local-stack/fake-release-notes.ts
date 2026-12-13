import type { FakeHandler } from './outbound.ts';

const repos = new Set(['AlUmmahNow', 'AlUmmahNowAndroid', 'AlUmmahNowApple', 'AlUmmahNowDesktop', 'AlUmmahNowTools']);
const tag = 'v2026.11.01';
const prior = 'v2026.10.31';
const archive = '2026-11-01T15:00:00Z';

/** Tokenless release and compare fixtures. All other GitHub traffic stays isolated. */
export const fakeReleaseNotes: FakeHandler = (request, url) => {
  const api = url.hostname === 'api.github.com';
  const parts = url.pathname.split('/');
  const repo = parts[api ? 3 : 2];
  const owner = parts[api ? 2 : 1];
  if (request.method !== 'GET' || owner !== 'Al-Ummah-Now' || !repos.has(repo)) return new Response(null, { status: 502 });

  if (api && parts[4] === 'releases' && parts.length === 5) {
    return Response.json(repo === 'AlUmmahNow' && url.searchParams.get('page') === '1'
      ? [{ tag_name: tag, published_at: archive, body: 'An archived local release.', prerelease: false },
        { tag_name: prior, published_at: '2026-10-31T15:00:00Z', body: 'An archived local release.', prerelease: false }]
      : []);
  }
  if (!api && parts[3] === 'releases.atom') return new Response('<feed></feed>');
  if (!api && parts[3] === 'releases' && parts[4] === 'download') return new Response(null, { status: 404 });
  if (!api && parts[3] === 'compare' && parts[4]?.endsWith('.patch')) {
    return new Response('Subject: [PATCH] Add archived release metadata (#471)\n');
  }
  return new Response(null, { status: 502 });
};
