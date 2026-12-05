import { readNotifications } from '@/lib/api/admin-notifications';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const cursor = new URL(request.url).searchParams.get('before');
  const before = cursor === null ? undefined : Number(cursor);
  const headers = { 'Cache-Control': 'private, no-store' };
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
    return Response.json({ ok: false }, { status: 400, headers });
  }
  const result = await readNotifications(before);
  return Response.json(result, { status: result.ok ? 200 : result.status, headers });
}
