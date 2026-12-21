import { clearClientCache, createClient } from "@al-ummah-now/openauth/client"
import { audienceMode, withAudienceCheck, withCrossRequestRetry, withTenantCheck } from "@al-ummah/shared-types"
import { authHostsOf, pageBrand, tenantForHost } from "@al-ummah/tenancy"
import { logger } from "../logger-server"
import { perTenant } from "@al-ummah/shared-types/per-tenant"

type OpenAuthClient = ReturnType<typeof createClient>

/**
 * Reuse the client per isolate. OpenAuth caches discovery and JWKS by issuer
 * and refreshes keys after a signature or key lookup failure, with a cooldown.
 */
export const CLIENT_TTL_MS = 10 * 60 * 1000

const cached = perTenant<{ key: string; client: OpenAuthClient; createdAt: number } | null>(() => null)

export function getOpenAuthClient(now: () => number = Date.now): OpenAuthClient {
  // Both come from wrangler "vars". A missing ClientId used to be sent as the
  // string "undefined", which the auth server rejects.
  const clientID = process.env.ClientId
  const issuer = process.env.Issuer
  if (!clientID || !issuer) {
    throw new Error("Auth is not configured: set ClientId and Issuer in the wrangler vars")
  }
  const key = `${issuer}|${clientID}`
  const t = now()
  if (!cached.value || cached.value.key !== key || t - cached.value.createdAt >= CLIENT_TTL_MS || t < cached.value.createdAt) {
    // verify() also checks aud: only this site's own client's tokens (AUD_MODE log|enforce|off)
    const warn = (message: string, fields: Record<string, unknown>) => logger.warn(message, fields)
    const audience = withAudienceCheck(withCrossRequestRetry(createClient({ clientID, issuer }), clearClientCache), { service: "web", issuer, authHosts: authHostsOf(pageBrand()), mode: () => audienceMode(process.env.AUD_MODE), route: "web session" }, warn)
    // ...and its brand: the brand of this issuer (process.env is the request brand's, tenancy installTenantProcessEnv)
    const tenant = issuerTenant(issuer)
    const client = withTenantCheck(audience, () => tenant, warn)
    cached.value = { key, client, createdAt: t }
  }
  return cached.value.client
}

/** The brand an issuer belongs to, or "" (no token matches) when no brand has its host. */
export function issuerTenant(issuer: string): string {
  try {
    return tenantForHost(new URL(issuer).hostname)?.id ?? ""
  } catch {
    return ""
  }
}

/** Tests only. */
export function __resetOpenAuthClientForTests(): void {
  cached.value = null
}
