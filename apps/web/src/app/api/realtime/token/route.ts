import { NextResponse, type NextRequest } from 'next/server';
import { SessionManager } from '@/lib/auth/session-manager';
import { mintRealtimeTicket } from '@/lib/auth/realtime-ticket';
import { accountExpiresAt } from '@/lib/auth/token-refresh';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
// The browser redeems the ticket immediately. Allow for the mint request's
// 5-second timeout and a short window to redeem before the access token expires.
const TICKET_REFRESH_AHEAD_MS = 10_000;
/** A failed mint is temporary (Auth or realtime unreachable): the socket asks again after this. */
export const TICKET_RETRY_AFTER_SECONDS = 5;

/** Mint a single-use WebSocket ticket through a stable endpoint for open tabs across releases. */
export async function GET(request: NextRequest) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') {
    return NextResponse.json({ error: 'forbidden' }, { status: 403, headers: NO_STORE });
  }

  const session = await SessionManager.ensureFreshActiveSession({ refreshAheadMs: TICKET_REFRESH_AHEAD_MS });
  if (!session?.accessToken) return NextResponse.json({ ticket: null }, { headers: NO_STORE });

  // A temporary refresh failure can leave the old token in the session.
  const expiresAt = accountExpiresAt(session);
  const ticket = expiresAt === null || expiresAt > Date.now()
    ? await mintRealtimeTicket(session.accessToken)
    : null;
  if (!ticket) {
    return NextResponse.json(
      { error: 'realtime unavailable' },
      { status: 503, headers: { ...NO_STORE, 'Retry-After': String(TICKET_RETRY_AFTER_SECONDS) } },
    );
  }
  return NextResponse.json({ ticket }, { headers: NO_STORE });
}
