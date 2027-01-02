import { NextResponse, type NextRequest } from "next/server";
import { SessionManager } from "@/lib/auth/session-manager";
import { accessTokenExpiresAt } from "@/lib/auth/token-refresh";
import { logger } from "@/lib/logger-server";

/**
 * Same-origin endpoint that hands the active account's access token to
 * client-side code that must call other origins directly (api-videos for TUS
 * uploads / interactive actions). The session cookie
 * itself stays httpOnly.
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // Only allow same-origin fetches (blocks cross-site reads via CSRF-ish tricks)
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  // The middleware does not run for /api routes: refresh here, so the
  // browser (TUS uploads, direct API calls) never gets a token about to expire
  const session = await SessionManager.ensureFreshActiveSession();
  // Signed out is an answer, not an error: a 401 here logs a console error on
  // every anonymous page that asks (watch progress, uploads)
  if (!session?.accessToken) {
    // An account whose sign-in ended is not "signed out": nobody can say what it may see (docs/features/ads.md)
    const signInEnded = await SessionManager.getAllSessions().then((all) => all.length > 0, (error: unknown) => {
      logger.warn("[auth/token] The accounts on this device could not be read", { error });
      return false;
    });
    return NextResponse.json({ accessToken: null, channelId: null, ...(signInEnded ? { signInEnded } : {}) }, {
      headers: { "Cache-Control": "no-store" },
    });
  }

  return NextResponse.json(
    {
      accessToken: session.accessToken,
      channelId: session.channelId ?? null,
      userId: session.userId,
      expiresAt: session.expiresAt ?? accessTokenExpiresAt(session.accessToken),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
