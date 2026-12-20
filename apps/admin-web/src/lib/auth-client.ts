/**
 * The OpenAuth client of the admin site and the verification of an access token. No next/headers, React
 * or logger here: the middleware (edge) uses it too.
 */
import { clearClientCache, createClient } from '@al-ummah-now/openauth/client';
import { audienceMode, withAudienceCheck, withCrossRequestRetry, withTenantCheck } from '@al-ummah/shared-types';
import { subjects } from '@/interfaces/subjects';
import { issuerTenant } from './issuer-tenant';
import type { VerifyOutcome } from './session-state';
import { authHostsOf, pageBrand } from '@al-ummah/tenancy';

type AuthClient = ReturnType<typeof createClient>;

export function adminAuth(warn: (message: string, fields: Record<string, unknown>) => void) {
  /** One client per issuer and app: process.env is the request brand's (tenancy installTenantProcessEnv) */
  const clients = new Map<string, AuthClient>();

  /**
   * Reuse the client per isolate. OpenAuth caches discovery and JWKS by issuer
   * and refreshes keys after a signature or key lookup failure, with a cooldown.
   */
  async function getAuthClient(): Promise<AuthClient> {
    const issuer = process.env.Issuer!;
    const clientID = process.env.ClientId!;
    const key = `${issuer}|${clientID}`;
    let authClient = clients.get(key);
    if (!authClient) {
      // verify() also checks aud: only admin-web's own client's tokens (AUD_MODE log|enforce|off)
      const audience = withAudienceCheck(
        // A key fetch another (finished) request started cannot settle here: drop it and fetch again
        withCrossRequestRetry(createClient({ clientID, issuer }), clearClientCache),
        { service: 'admin-web', issuer, authHosts: authHostsOf(pageBrand()), mode: () => audienceMode(process.env.AUD_MODE), route: 'admin-web session' },
        warn,
      );
      // ...and its brand: only this issuer's brand's tokens
      const tenant = issuerTenant(issuer);
      authClient = withTenantCheck(audience, () => tenant, warn);
      clients.set(key, authClient);
    }
    return authClient;
  }

  /** Verifies an access token against the auth server's keys. Throws when the keys cannot be read. */
  async function verifyAccessToken(accessToken: string): Promise<VerifyOutcome> {
    const verified = await (await getAuthClient()).verify(subjects, accessToken);
    if (verified.err) warn('[auth] Session token verification failed', { name: verified.err.name, message: verified.err.message });
    return verified;
  }

  return { getAuthClient, verifyAccessToken };
}
