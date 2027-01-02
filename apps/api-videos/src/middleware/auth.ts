import { RecordId } from '../validation/identifiers';
import { Context, Next } from 'hono';
import { AUTH_CONFIG, getAuthConfig } from './auth-config';
import { getClient } from '../lib/openauth-client';
import { logger } from '../lib/logger';
import { audienceMode, checkAudience, isTokenOfTenant, tokenTenantOf, decodeTokenClaims } from '@al-ummah/shared-types';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import { isUserScopedRoute } from '../lib/reactions';
import { channelRoleOf } from '@al-ummah/shared-types';
import { memberMayActAs, requestChannels } from '../lib/channelAccess';
import { decodeVerifiedClaims, isLegacyLongLivedToken, isTokenRevoked } from '../lib/token-revocation';
import { apiError } from '../lib/api-error';
import { agentClaimsOf, agentResourceFor, type AgentClaims } from '../lib/agents/token';
import { gateAgentCall } from '../lib/agents/gate';
import { agentCallerOf } from '../lib/agents/studio';
import { channelSuspendedError } from '../lib/brand';
import { authHostsOf, brandOfEnv } from '@al-ummah/tenancy';

// Type for the decoded JWT payload from OpenAuth
interface AuthPayload {
  sub: string; // Subject (user ID)
  email?: string;
  iat: number; // Issued at
  exp: number; // Expiration
  aud?: string; // Audience
  iss?: string; // Issuer
  roles?: string[]; // RBAC role names from the auth server (e.g. "Super Admin")
  /** When the person last signed in (the token's auth_time, kept across refreshes; 0 without one): sensitive actions want a recent one */
  authTime?: number;
  /** An agent token (aud = this API's resource, wiki AUN-AGENTS §4.2): the app and its granted scopes */
  agent?: AgentClaims;
  /** A first-party token's client (its verified `aud`); unset on agent tokens */
  clientId?: string;
}

// Type for the auth context that will be available in handlers
export interface AuthContext {
  userId: string;
  email?: string;
  payload: AuthPayload;
}

/**
 * An agent's request goes through the agent gate once (lib/agents/gate.ts), whichever auth
 * middleware sees it first. Returns the refusal, or null to carry on.
 */
async function gateAgentToken(c: Context, payload: AuthPayload): Promise<Response | null> {
  if (c.get('agentGated')) return null;
  const caller = agentCallerOf(c, payload);
  if (!caller) return null;
  c.set('agentGated', true);
  try {
    return await gateAgentCall(c, caller);
  } catch (error) {
    // Never let an agent through a gate that failed (optionalAuthMiddleware would carry on signed in)
    logger.error('[Agents] Gate failed', { error: error instanceof Error ? error.message : String(error) });
    return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
  }
}

/**
 * Authentication middleware for validating JWT tokens from OpenAuth
 * Expects the token in the Authorization header as "Bearer <token>"
 */
export async function authMiddleware(c: Context, next: Next) {
  try {
    // Get the Authorization header
    const authHeader = c.req.header('Authorization');
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return apiError(c, 401, 'authentication_required', { error: 'Missing or invalid Authorization header. Expected: Bearer <token>' });
    }

    // Extract the token
    const token = authHeader.substring(7); // Remove 'Bearer ' prefix
    
    if (!token) {
      return apiError(c, 401, 'authentication_required', { error: 'Missing authentication token' });
    }

    // Validate the JWT token with signature verification
    const payload = await validateJWTWithSignature(token, c.env, `${c.req.method} ${c.req.path}`);
    
    if (!payload) {
      return apiError(c, 401, 'unauthorized', { error: 'Invalid or expired authentication token' });
    }

    // Add auth context to the request
    c.set('auth', {
      userId: payload.sub,
      email: payload.email,
      payload
    } as AuthContext);

    // Set userId in context for backward compatibility with existing endpoints
    c.set('userId', payload.sub);

    const refused = await gateAgentToken(c, payload);
    if (refused) return refused;

    return await next();
  } catch (error) {
    logger.error('Auth middleware error:', error);
    return apiError(c, 401, 'unauthorized', { error: 'Authentication failed' });
  }
}

/**
 * JWT validation that verifies signature with OpenAuth subjects
 */
async function validateJWTWithSignature(token: string, env?: any, route?: string): Promise<AuthPayload | null> {
  try {
    if (!env) {
      logger.error('Environment not provided for JWT signature validation');
      return null;
    }

    // Get dynamic auth configuration based on environment
    const authConfig = getAuthConfig(env);
    
    // Get the OpenAuth client
    const client = await getClient(env);
    
    // Verify the token using OpenAuth client with subjects
    const result = await client.verify(AUTH_CONFIG.SUBJECTS, token, { refresh: undefined });
    
    // Check if verification was successful (not an error)
    if ('subject' in result && result.subject) {
      // Successfully validated - convert OpenAuth payload to our AuthPayload format
      // aud = the client the token was issued to: only this service's clients (AUD_MODE log|enforce|off)
      const rawAud = (result as { aud?: unknown }).aud;
      const verifiedAud = Array.isArray(rawAud) ? (rawAud.length === 1 ? rawAud[0] : undefined) : rawAud;
      const audience = checkAudience({ service: 'api-videos', aud: rawAud, issuer: authConfig.JWT.ISSUER, authHosts: authHostsOf(brandOfEnv(env)), mode: audienceMode(env.AUD_MODE), route, resource: agentResourceFor(env) });
      if (audience.log) logger.warn('Access token audience is not one of this service\'s clients', audience.log);
      if (!audience.ok) return null;
      // Only this brand's tokens (wiki AUN-TENANTS 3.4); one from before brands is Al Ummah Now's
      if (!isTokenOfTenant(token, tenantIdOf(env))) {
        logger.warn('Access token belongs to another brand', { expected: tenantIdOf(env), named: tokenTenantOf(decodeTokenClaims(token)), route });
        return null;
      }
      // An agent token names the app it was granted to; without one it can't be gated
      const agent = audience.resource ? agentClaimsOf(token) : undefined;
      if (agent === null) return null;

      const openAuthPayload = result.subject.properties;
      // The token's own times (signature already verified above)
      const claims = decodeVerifiedClaims(token);
      const userId = openAuthPayload.id || '';

      // A legacy 30-day token carries the roles from its issue: 401, the client refreshes (#663)
      if (isLegacyLongLivedToken(claims)) {
        logger.debug('Rejected a legacy long-lived token', { userId });
        return null;
      }

      // Signed out everywhere / account deleted / suspended / single sign-out (#437, #762)
      if (await isTokenRevoked(env.TOKEN_REVOCATIONS, { userId, sid: claims.sid, authTime: claims.auth_time, iat: claims.iat, token, clientId: claims.clientId })) {
        logger.debug('Rejected a revoked token', { userId });
        return null;
      }

      const payload: AuthPayload = {
        sub: userId,
        email: openAuthPayload.email || '',
        exp: claims.exp ?? 0,
        iat: claims.iat ?? 0,
        aud: authConfig.JWT.AUDIENCE,  // ✅ Now using dynamic config
        iss: authConfig.JWT.ISSUER,    // ✅ Now using dynamic config
        roles: Array.isArray(openAuthPayload.roles) ? openAuthPayload.roles.map(String) : [],
        // Never iat: a refresh renews it without a sign-in
        authTime: claims.auth_time ?? 0,
        ...(agent ? { agent } : {}),
        // The client a first-party token was issued to (Studio's agent marker reads it)
        ...(!agent && typeof verifiedAud === 'string' ? { clientId: verifiedAud } : {}),
      };

      // Additional validation with environment config
      logger.debug(`JWT validated for issuer: ${authConfig.JWT.ISSUER}, audience: ${authConfig.JWT.AUDIENCE}`);
      
      return payload;
    }
    
    // An expired or invalid token is an ordinary 401 (the client refreshes): debug only
    if ('error' in result) {
      logger.debug('OpenAuth verification rejected the token', { error: result.error });
    }
    
    return null;
  } catch (error) {
    logger.error('JWT signature validation error:', error);
    return null;
  }
}

/**
 * Anonymous public routes that never read auth state, verify bearer tokens,
 * attach user identity to logs, or key rate limits by user (wiki Epic 21 §3, §5.3; AUN-ADS §5, §8).
 */
const ANONYMOUS_API_PATHS = new Set(['/api/prayer-times', '/api/prayer-cities', '/api/prayer-cities/lookup', '/api/hijri', '/api/islamic/season', '/api/ads', '/api/ads/count']);
const OPTIONAL_CHANNEL_API_PATHS = new Set(['/api/discovery/featured']);

function normalizeApiPath(path: string): string {
  return path.replace(/^\/api\/v\d+(?=\/)/, '/api').replace(/\/+$/, '');
}

export function isAnonymousApiPath(path: string): boolean {
  const normalized = normalizeApiPath(path);
  return ANONYMOUS_API_PATHS.has(normalized) || /^\/api\/duplicates\/resolve\/[A-Za-z0-9_-]{1,128}$/.test(normalized);
}

function isOptionalChannelApiPath(path: string): boolean {
  return OPTIONAL_CHANNEL_API_PATHS.has(normalizeApiPath(path));
}

/**
 * Optional middleware for endpoints that can work with or without auth
 * This sets auth context if token is present but doesn't fail if missing
 */
export async function optionalAuthMiddleware(c: Context, next: Next) {
  if (isAnonymousApiPath(c.req.path)) {
    return await next();
  }
  try {
    const authHeader = c.req.header('Authorization');

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      const payload = await validateJWTWithSignature(token, c.env, `${c.req.method} ${c.req.path}`);

      if (payload) {
        c.set('auth', {
          userId: payload.sub,
          email: payload.email,
          payload
        } as AuthContext);

        // Set userId in context for backward compatibility
        c.set('userId', payload.sub);

        const refused = await gateAgentToken(c, payload);
        if (refused) return refused;
      }
    }

    return await next();
  } catch (error) {
    // Log error but don't fail the request for optional auth
    logger.error('Optional auth middleware error:', error);
    return await next();
  }
}

/**
 * Helper function to get auth context from request
 */
export function getAuthContext(c: Context): AuthContext | null {
  return c.get('auth') || null;
}

/**
 * Helper function to get user ID from auth context
 */
export function getUserId(c: Context): string | null {
  const auth = getAuthContext(c);
  return auth?.userId || null;
}

export const CHANNEL_SUSPENDED_CODE = 'channel_suspended';

/**
 * Requests that publish something new for a channel: uploads (incl. tus),
 * video create/schedule/publish, live streams, playlists and community posts.
 * A suspended channel may not make them; everything else its owner does
 * (watching, liking, editing or deleting their own content) still works.
 */
const PUBLISHING_ROUTES: RegExp[] = [
  /^\/api\/videos\/?$/,
  /^\/api\/videos\/upload(\/|$)/,
  /^\/api\/videos\/tus(\/|$)/,
  /^\/api\/videos\/[^/]+\/(publish-now|schedule)\/?$/,
  /^\/api\/live-streams(\/[^/]+)?\/?$/,
  /^\/api\/live-streams\/[^/]+\/start\/?$/,
  /^\/api\/playlists\/?$/,
  /^\/api\/community\/channels\/[^/]+\/posts\/?$/,
  /^\/api\/community\/media\//,
];

export function channelRefusesWrite(method: string, path: string): boolean {
  if (['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(method.toUpperCase())) return false;
  return PUBLISHING_ROUTES.some((route) => route.test(path));
}

/**
 * Middleware to validate channelId header
 * Must be used AFTER authMiddleware
 * Validates that the channelId in the header:
 * 1. Exists as a channel in R2
 * 2. Belongs to the authenticated user, or the user holds a channel role
 *    that allows this request (lib/channelAccess.ts memberMayActAs)
 *
 * If channelId header is not provided, middleware passes through
 * If channelId is invalid or doesn't belong to user, returns 403
 */
export async function channelIdMiddleware(c: Context, next: Next) {
  // Duplicate requests resolve the active channel from the resource, never the client header.
  if (isAnonymousApiPath(c.req.path) || /^\/api(?:\/v1)?\/duplicates(?:\/|$)/.test(c.req.path)) {
    return await next();
  }
  try {
    // Get channelId from header
    const channelId = c.req.header('channelId');

    // If no channelId header, pass through (some endpoints may not need it)
    if (!channelId) {
      return await next();
    }

    // Get auth context - must have been set by authMiddleware
    const auth = getAuthContext(c);
    if (!auth) {
      if (isOptionalChannelApiPath(c.req.path)) {
        return await next();
      }
      return apiError(c, 401, 'authentication_required', { error: 'Authentication required' });
    }

    if (!RecordId.safeParse(channelId).success) return apiError(c, 400, 'invalid_request');

    // Likes and dislikes belong to the member: one without a channel reacts
    // as themselves, with their own user id as channelId (#292). Every other
    // route still needs a real channel owned by the caller.
    if (channelId === auth.userId && isUserScopedRoute(c.req.path)) {
      return await next();
    }

    // Fetch channel from R2
    const channelsBucket = c.env.channels;
    if (!channelsBucket) {
      logger.error('Channels bucket not available');
      return apiError(c, 500, 'server_error', { error: 'Internal server error' });
    }

    // A read shares the record with its endpoint; a write's own checks read it again
    const isRead = c.req.method === 'GET' || c.req.method === 'HEAD';
    const channelObject = await (isRead ? requestChannels(c).channels! : channelsBucket).get(channelId);
    if (!channelObject) {
      logger.debug(`Channel not found: ${channelId}`);
      return apiError(c, 404, 'channel_not_found', { error: 'Channel not found' });
    }

    // Parse channel data
    const channelData = await channelObject.json() as { userId: string; members?: unknown; isSuspended?: boolean; isDeleted?: boolean };

    // The owner, or a member whose channel role allows this request (reads,
    // and the writes listed in lib/channelAccess.ts). Channel roles come from
    // the channel record, never from token (site) roles.
    const role = channelRoleOf(channelData, auth.userId);
    if (!memberMayActAs(role, c.req.method, c.req.path)) {
      logger.warn(`User ${auth.userId} attempted to use channel ${channelId} owned by ${channelData.userId}`, { role, method: c.req.method, path: c.req.path });
      return apiError(c, 403, 'forbidden', { error: 'You do not have permission to perform actions on behalf of this channel' });
    }

    // A channel an admin suspended (or deleted) publishes nothing new
    if ((channelData.isSuspended || channelData.isDeleted) && channelRefusesWrite(c.req.method, c.req.path)) {
      logger.warn(`User ${auth.userId} attempted a write as suspended channel ${channelId}`);
      return apiError(c, 403, CHANNEL_SUSPENDED_CODE, { error: channelSuspendedError(c.env) });
    }

    // Set channelId in context for use by endpoints, with the caller's role
    // and the channel's owner (new videos belong to the owner, lib/channelAccess.ts)
    c.set('channelId', channelId);
    c.set('channelRole', role);
    // Uploads to the channel run under its owner's creator tier (middleware/upload-limits.ts)
    c.set('channelOwnerId', channelData.userId);

    return await next();
  } catch (error) {
    logger.error('Channel ID middleware error:', error);
    return apiError(c, 500, 'server_error', { error: 'Failed to validate channel' });
  }
}