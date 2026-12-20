/**
 * The brand (tenant) an access token belongs to (wiki AUN-TENANTS 3.4). Auth signs each brand's tokens with
 * that brand's keys and names the brand in `tenant_id`. A service takes a token only on its own brand's
 * requests: after the signature, issuer and audience, the token's brand must be the request's.
 *
 * - `tenant_id`, else `properties.tenantId`, else `default`: tokens from before brands are Al Ummah Now's.
 * - When the token names two different brands, it belongs to neither.
 *
 * Read only from a token whose signature was already checked.
 */

/** Al Ummah Now: the tenant of tokens that name none. */
export const DEFAULT_TOKEN_TENANT = 'default';

export interface TenantClaims {
  tenant_id?: unknown;
  /** `{ tenantId?: string }` when the token has it */
  properties?: unknown;
}

/** The brand a token's claims name, or null when they name two different ones. */
export function tokenTenantOf(claims: TenantClaims | null | undefined): string | null {
  const properties = claims?.properties && typeof claims.properties === 'object' ? (claims.properties as { tenantId?: unknown }) : null;
  const named = [claims?.tenant_id, properties?.tenantId].filter((value): value is string => typeof value === 'string' && value !== '');
  if (new Set(named).size > 1) return null;
  return named[0] ?? DEFAULT_TOKEN_TENANT;
}

/** The claims of a JWT, unchecked (its signature must have been checked), or null when it is not one. */
export function decodeTokenClaims(token: string): TenantClaims | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const claims = JSON.parse(json) as unknown;
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? (claims as TenantClaims) : null;
  } catch {
    return null;
  }
}

/** Whether a verified token, or its claims, belongs to this brand. */
export function isTokenOfTenant(token: string | TenantClaims, tenantId: string): boolean {
  const claims = typeof token === 'string' ? decodeTokenClaims(token) : token;
  return claims !== null && tokenTenantOf(claims) === tenantId;
}

export class TokenTenantMismatchError extends Error {
  constructor() {
    super('Token belongs to another brand');
    this.name = 'TokenTenantMismatchError';
  }
}

/**
 * An openauth client whose `verify()` also checks the token's brand: a token of another brand (or a refreshed
 * one) comes back as `{ err }`, like any other refused token. `tenantId` is read on every call. The other
 * methods are the client's own.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withTenantCheck<C extends { verify: (...args: any[]) => Promise<any> }>(
  client: C,
  tenantId: () => string,
  warn: (message: string, fields: Record<string, unknown>) => void,
): C {
  const verify = client.verify.bind(client);
  return {
    ...client,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    verify: async (subjects: unknown, token: string, ...rest: any[]) => {
      const result = await verify(subjects, token, ...rest);
      if (!result || result.err) return result;
      // After a refresh the token in use is the new one
      const used = typeof result.tokens?.access === 'string' ? result.tokens.access : token;
      const expected = tenantId();
      if (isTokenOfTenant(used, expected)) return result;
      warn('Access token belongs to another brand', { expected, named: tokenTenantOf(decodeTokenClaims(used)) });
      return { err: new TokenTenantMismatchError() };
    },
  };
}
