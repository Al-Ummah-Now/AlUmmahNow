/**
 * Remembers a table's rows per page for the signed-in admin on this device (TablePager calls it
 * when the admin picks a size): POST {"table":"users","pageSize":25}. The sizes live in one
 * http-only cookie keyed by the admin's id (lib/list/page-size.ts), which the server pages read
 * with tablePageSize. Same-origin only; a size other than 10, 25, 50 or 100 is refused.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { getAdminSession } from '@/lib/auth';
import { PAGE_SIZE_COOKIE, decodeRemembered, encodeRemembered, isTableId, parsePageSize, rememberSize } from '@/lib/list/page-size';
import { sessionCookieOptions } from '@/lib/session-cookie';
import { logger } from '@/lib/logger';

const YEAR_SECONDS = 365 * 24 * 60 * 60;

export async function POST(request: NextRequest): Promise<Response> {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 });
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { table?: unknown; pageSize?: unknown } | null;
  const table = typeof body?.table === 'string' ? body.table : '';
  const size = parsePageSize(typeof body?.pageSize === 'number' || typeof body?.pageSize === 'string' ? body.pageSize : undefined);
  if (!isTableId(table) || size === undefined) {
    logger.debug('[page-size] Refused a size to remember', { table: table.slice(0, 40), pageSize: String(body?.pageSize ?? '') });
    return NextResponse.json({ success: false, error: 'Invalid table or page size' }, { status: 400 });
  }

  const next = rememberSize(decodeRemembered(request.cookies.get(PAGE_SIZE_COOKIE)?.value), session.user.id, table, size);
  const response = NextResponse.json({ success: true, table, pageSize: size });
  response.cookies.set(PAGE_SIZE_COOKIE, encodeRemembered(next), { ...sessionCookieOptions(request.headers.get('host')), maxAge: YEAR_SECONDS });
  return response;
}
