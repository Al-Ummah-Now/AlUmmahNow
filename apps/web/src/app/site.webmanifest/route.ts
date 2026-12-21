import { pageBrand } from '@/lib/brand';
import { webManifest } from '@/lib/seo/web-manifest';

// Made per request: it names the request's brand
export const dynamic = 'force-dynamic';

/** The web app manifest (lib/seo/web-manifest.ts). */
export function GET(): Response {
  return new Response(webManifest(pageBrand()), {
    headers: {
      'Content-Type': 'application/manifest+json',
      'Cache-Control': 'public,max-age=86400,stale-while-revalidate=604800',
    },
  });
}
