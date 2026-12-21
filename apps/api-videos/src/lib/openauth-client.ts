import { clearClientCache, createClient } from "@al-ummah-now/openauth/client"
import { withCrossRequestRetry, perTenant } from "@al-ummah/shared-types"

type OpenAuthClient = ReturnType<typeof createClient>

/**
 * Reuse the client per isolate. OpenAuth caches discovery and JWKS by issuer
 * and refreshes keys after a signature or key lookup failure, with a cooldown.
 */
export const CLIENT_TTL_MS = 10 * 60 * 1000

const cached = perTenant<{ key: string; client: OpenAuthClient; createdAt: number } | null>(() => null)

export async function getClient(
  env: { ClientId?: string; Issuer?: string },
  now: () => number = Date.now,
): Promise<OpenAuthClient> {
  const key = `${env.Issuer}|${env.ClientId}`
  const t = now()
  if (!cached.value || cached.value.key !== key || t - cached.value.createdAt >= CLIENT_TTL_MS || t < cached.value.createdAt) {
    cached.value = {
      key,
      // A key fetch another (finished) request started cannot settle here: drop it and fetch again
      client: withCrossRequestRetry(createClient({ clientID: env.ClientId as string, issuer: env.Issuer }), clearClientCache),
      createdAt: t,
    }
  }
  return cached.value.client
}

/** Tests only. */
export function __resetClientForTests(): void {
  cached.value = null
  clearClientCache()
}
