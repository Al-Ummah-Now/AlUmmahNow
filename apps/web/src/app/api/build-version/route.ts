// Built per request, in memory: a static route was read from the assets on each check, and a page
// that went away mid-read left the runtime's "Network connection lost." (production 2026-12-16/17)
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({
    version: process.env.NEXT_PUBLIC_BUILD_VERSION ?? 'dev',
    commit: process.env.NEXT_PUBLIC_BUILD_COMMIT ?? 'dev',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
