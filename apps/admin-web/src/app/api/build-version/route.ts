export const dynamic = 'force-static';

export function GET() {
  return Response.json({
    version: process.env.NEXT_PUBLIC_BUILD_VERSION ?? 'dev',
    commit: process.env.NEXT_PUBLIC_BUILD_COMMIT ?? 'dev',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
