import { pageBrand } from '@/lib/brand';
import { widgetScript } from '@/lib/embed/widget-script';

// Made per request: it names the brand of the host it is loaded from
export const dynamic = 'force-dynamic';

/** The embedded discussions widget (lib/embed/widget-script.ts), loaded by other sites. */
export function GET(): Response {
  return new Response(widgetScript(pageBrand()), {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public,max-age=3600',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
