/**
 * WebSocket Server Worker Entry Point
 * Routes WebSocket connections to Durable Objects
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { WebSocketDurableObject } from './websocket';
import { parseBroadcastItems } from './messages';
import { authenticateToken } from './auth';
import { WS_TICKET_DO_NAME } from './tickets';
import { SHARD_HEADER, readAllShards, routeBroadcast, shardsInRandomOrder, topicRoutingReady, type BroadcastItem } from './shards';
import { logger } from './lib/logger';
import { coalescerName } from './admin-coalescer';
import { constantTimeEqual, isAdminLiveChannel } from '@al-ummah/shared-types';
import { reportServerError, requestIdOf, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';
import { brandName, brandOfEnv } from '@al-ummah/tenancy';
import { savedSettingsFromSearchDb, withTenancy } from '@al-ummah/tenancy/worker';
import { robotsTxtResponse, withNoIndex } from './lib/crawlers';

// Export the Durable Object
export { WebSocketDurableObject };

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
type RateLimitedEnv = Env & { WS_CONNECT_LIMITER?: RateLimiter };
interface ShardStats {
  connections: number;
  channels: number;
  sessions: number;
  channelDetails?: Record<string, number>;
}

const app = new Hono<{ Bindings: Env }>();

// Nothing on the realtime host is for search engines (lib/crawlers.ts); WebSocket upgrades keep their headers
app.use('*', async (c, next) => {
  const robots = robotsTxtResponse(c.req.raw);
  if (robots) return robots;
  await next();
  c.res = withNoIndex(c.res);
  return undefined;
});

function ctxOf(c: { executionCtx: ExecutionContextLike }): ExecutionContextLike | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined; // app.request() in tests has no execution context
  }
}

// Crashes and 5xx answers go to the admin Errors page; the caller gets only the reference
app.use('*', async (c, next) => {
  await next();
  if (c.res.status >= 500 && !c.res.headers.has('X-Error-Ref') && c.res.status !== 101) {
    const ref = reportServerError('websocket', c.env as unknown as ErrorReporterEnv, ctxOf(c), null, {
      kind: 'http', route: c.req.path, method: c.req.method, status: c.res.status, requestId: requestIdOf(c.req.raw),
    });
    try {
      c.res.headers.set('X-Error-Ref', ref);
    } catch {
      // immutable headers (a proxied Durable Object response): reported anyway
    }
  }
});
app.onError((err, c) => {
  logger.error('Unhandled error', { path: c.req.path, error: err instanceof Error ? err.message : String(err) });
  const ref = reportServerError('websocket', c.env as unknown as ErrorReporterEnv, ctxOf(c), err, {
    route: c.req.path, method: c.req.method, status: 500, requestId: requestIdOf(c.req.raw),
  });
  return c.json({ success: false, error: 'Internal server error', reference: ref }, 500, { 'X-Error-Ref': ref });
});

// CORS middleware
app.use('/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Upgrade', 'Connection'],
  credentials: true,
}));

/**
 * Health check endpoint
 */
app.get('/health', (c) => {
  logger.debug('Health check requested');
  return c.json({
    status: 'healthy',
    service: `${brandName(brandOfEnv(c.env), 'en')} - WebSocket Server`,
    // Worker version id serving this request (the release smoke checks it)
    deployment: (c.env as { CF_VERSION_METADATA?: { id: string } }).CF_VERSION_METADATA?.id ?? 'unknown',
    timestamp: new Date().toISOString(),
  });
});

/**
 * WebSocket endpoint
 * Upgrades HTTP connection to WebSocket and routes to Durable Object
 */
app.get('/ws', async (c) => {
  try {
    // Opening sockets is limited per IP (Workers Rate Limiting, per location, no KV)
    const ip = c.req.header('CF-Connecting-IP');
    const limiter = (c.env as RateLimitedEnv).WS_CONNECT_LIMITER;
    if (limiter && ip) {
      const { success } = await limiter.limit({ key: `ip:${ip}` }).catch((error: unknown) => {
        // The limiter is a guard, not a dependency: a socket still opens
        logger.error('Rate limiter failed', { binding: 'WS_CONNECT_LIMITER', error: error instanceof Error ? error.message : String(error) });
        return { success: true };
      });
      if (!success) return c.json({ error: 'Too many connections' }, 429);
    }

    // A random shard takes the socket; a full shard (503) passes it to the next
    let last: Response | undefined;
    for (const name of shardsInRandomOrder(c.env)) {
      const stub = c.env.WEBSOCKET_DO.get(c.env.WEBSOCKET_DO.idFromName(name));
      // The shard learns its name from the Worker (it joins channel directories under it); a client's header is overwritten
      const forward = new Request(c.req.raw);
      forward.headers.set(SHARD_HEADER, name);
      last = await stub.fetch(forward);
      if (last.status !== 503) return last;
    }
    return last ?? c.json({ error: 'Connection limit reached' }, 503);
  } catch (error) {
    logger.error('Error connecting to WebSocket Durable Object', error);
    return c.json({
      error: 'Failed to establish WebSocket connection',
    }, 500);
  }
});

/** Checks the X-API-Key header against INTERNAL_API_KEY (constant time). */
async function hasInternalKey(c: { req: { header(name: string): string | undefined }; env: Env }): Promise<boolean> {
  const apiKey = c.req.header('X-API-Key');
  let expectedApiKey: string | undefined;
  if (c.env.INTERNAL_API_KEY) {
    if (typeof c.env.INTERNAL_API_KEY === 'string') {
      expectedApiKey = c.env.INTERNAL_API_KEY;
    } else if (typeof c.env.INTERNAL_API_KEY.get === 'function') {
      expectedApiKey = await c.env.INTERNAL_API_KEY.get();
    }
  }
  return constantTimeEqual(apiKey, expectedApiKey);
}

app.on(['GET', 'POST'], '/internal/counter-drain/:objectId', async (c) => {
  if (!await hasInternalKey(c)) return c.json({ error: 'Unauthorized' }, 401);
  const objectId = c.req.param('objectId');
  if (!/^[a-f0-9]{64}$/.test(objectId)) return c.json({ error: 'Invalid object ID' }, 400);
  let id: DurableObjectId;
  try {
    id = c.env.WEBSOCKET_DO.idFromString(objectId);
  } catch {
    return c.json({ error: 'Invalid object ID for this namespace' }, 400);
  }
  return c.env.WEBSOCKET_DO.get(id).fetch('https://internal/counter-drain', { method: c.req.method });
});

/**
 * Broadcast endpoint (for server-to-server communication)
 * Allows other services to send messages to connected clients
 * Requires INTERNAL_API_KEY for authentication
 */
app.post('/broadcast', async (c) => {
  try {
    if (!(await hasInternalKey(c))) {
      logger.warn('Broadcast attempt with invalid API key');
      return c.json({
        error: 'Unauthorized - Invalid or missing API key',
      }, 401);
    }

    // One event `{ channel, message }`, or many `{ items: [{ channel, message }] }` in one call
    const parsed = parseBroadcastItems(await c.req.json().catch(() => null));
    if (!parsed.success) {
      logger.warn('Broadcast request missing required fields');
      return c.json({
        error: 'Missing required fields: channel and message',
      }, 400);
    }

    const items = parsed.data;

    // admin:<topic> updates go through the topic's coalescer (at most one update per second, admin-coalescer.ts)
    const adminItems = items.filter((i) => isAdminLiveChannel(i.channel));
    if (adminItems.length > 0) {
      const outcome = await coalesceAdminItems(c.env.WEBSOCKET_DO, adminItems);
      if (outcome.failed > 0) {
        logger.error(`Admin update failed for ${outcome.failed} of ${adminItems.length} items`);
        return c.json({ error: 'Failed to broadcast message', failed: outcome.failed }, outcome.rejected ? 400 : 500);
      }
      if (adminItems.length === items.length) return c.json({ success: true, delivered: 0, coalesced: adminItems.length });
    }
    const userItems = adminItems.length > 0 ? items.filter((i) => !isAdminLiveChannel(i.channel)) : items;

    // Each channel's directory forwards to the shards holding it (or every shard takes it, see shards.ts)
    const result = await routeBroadcast(c.env.WEBSOCKET_DO, c.env, userItems);
    if (result.failed === 0) {
      return c.json({ success: true, delivered: result.delivered });
    }
    logger.error(`Broadcast failed on ${result.failed} of ${result.shards} shards`);
    return c.json({ error: 'Failed to broadcast message', ...result }, 500);
  } catch (error) {
    logger.error('Error broadcasting message', error);
    return c.json({
      error: 'Failed to broadcast message',
    }, 500);
  }
});

/** Hands admin updates to their topics' coalescers; counts the items that did not land. */
async function coalesceAdminItems(
  ns: Env['WEBSOCKET_DO'],
  items: BroadcastItem[],
): Promise<{ failed: number; rejected: boolean }> {
  let failed = 0;
  let rejected = false;
  await Promise.all(items.map(async (item) => {
    try {
      const res = await ns.get(ns.idFromName(coalescerName(item.channel))).fetch(new Request('http://internal/coalesce', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
      }));
      if (!res.ok) {
        failed++;
        if (res.status === 400) rejected = true;
      }
    } catch (error) {
      failed++;
      logger.error('Admin coalescer unreachable', { channel: item.channel, error: error instanceof Error ? error.message : String(error) });
    }
  }));
  return { failed, rejected };
}

/**
 * Stats (internal): totals and sockets per channel, across every socket shard.
 * Needs the service key, like /presence.
 */
app.get('/stats', async (c) => {
  try {
    if (!(await hasInternalKey(c))) return c.json({ error: 'Unauthorized - Invalid or missing API key' }, 401);
    logger.debug('Stats requested');

    // Totals across every socket shard
    const { bodies, failed } = await readAllShards<ShardStats>(c.env.WEBSOCKET_DO, c.env, '/stats');
    if (bodies.length === 0) {
      logger.error('Failed to get stats from Durable Object');
      return c.json({ error: 'Failed to get stats' }, 500);
    }
    const channelDetails: Record<string, number> = {};
    for (const b of bodies) {
      for (const [channel, n] of Object.entries(b.channelDetails ?? {})) {
        channelDetails[channel] = (channelDetails[channel] ?? 0) + n;
      }
    }
    return c.json({
      connections: bodies.reduce((n, b) => n + b.connections, 0),
      channels: Object.keys(channelDetails).length,
      sessions: bodies.reduce((n, b) => n + b.sessions, 0),
      channelDetails,
      shards: bodies.length + failed,
      unavailableShards: failed,
      // 'topic' once every shard runs the topic router and vouches for its directory joins
      routing: (await topicRoutingReady(c.env.WEBSOCKET_DO, c.env)) ? 'topic' : 'all-shards',
    });
  } catch (error) {
    logger.error('Error getting stats', error);
    return c.json({
      error: 'Failed to get stats',
    }, 500);
  }
});

/**
 * Internal WebSocket ticket minting (#230).
 *
 * Server-side callers (apps/web, apps/admin-web) present both the shared
 * INTERNAL_API_KEY and the user's verified OpenAuth access token. We verify
 * the access token (signature, issuer, audience, non-legacy, revocation list)
 * and mint a 60-second single-use opaque ticket bound to that user and their
 * roles, so browser JS never receives the OpenAuth access token.
 */
app.post('/internal/ws-ticket', async (c) => {
  if (!(await hasInternalKey(c))) {
    return c.json({ error: 'Unauthorized - Invalid or missing API key' }, 401);
  }
  const authHeader = c.req.header('Authorization') ?? '';
  const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!accessToken) {
    return c.json({ error: 'Unauthorized - Missing bearer token' }, 401);
  }
  const payload = await authenticateToken(accessToken, c.env);
  if (!payload) {
    return c.json({ error: 'Unauthorized - Invalid or expired token' }, 401);
  }
  const stub = c.env.WEBSOCKET_DO.get(c.env.WEBSOCKET_DO.idFromName(WS_TICKET_DO_NAME));
  const res = await stub.fetch(new Request('http://internal/tickets/mint', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sub: payload.sub,
      email: payload.email,
      roles: payload.roles,
      authExpiresAt: payload.exp,
      sid: payload.sid,
      authTime: payload.authTime,
      iat: payload.iat,
      clientId: payload.clientId,
    }),
  }));
  if (!res.ok) {
    return c.json({ error: 'Failed to mint WebSocket ticket' }, res.status === 400 ? 401 : 500);
  }
  const minted = await res.json();
  return c.json(minted, 200, { 'Cache-Control': 'no-store' });
});

/**
 * Presence (internal): how many signed-in sockets a user has open right now,
 * counted from the live sockets on every shard.
 */
app.get('/presence/:userId', async (c) => {
  if (!(await hasInternalKey(c))) return c.json({ error: 'Unauthorized - Invalid or missing API key' }, 401);
  const userId = c.req.param('userId');
  const { bodies, failed } = await readAllShards<{ sessions: number }>(
    c.env.WEBSOCKET_DO, c.env, `/presence?userId=${encodeURIComponent(userId)}`,
  );
  if (failed > 0) return c.json({ error: 'Presence unavailable' }, 503);
  const sessions = bodies.reduce((n, b) => n + b.sessions, 0);
  return c.json({ userId, online: sessions > 0, sessions });
});

/**
 * Default route
 */
app.get('/', (c) => {
  logger.debug('Root endpoint accessed');
  return c.json({
    service: `${brandName(brandOfEnv(c.env), 'en')} - WebSocket Server`,
    version: '1.0.0',
    endpoints: {
      websocket: '/ws',
      health: '/health',
      broadcast: 'POST /broadcast',
      stats: 'GET /stats (internal)',
      presence: 'GET /presence/:userId (internal)',
    },
    documentation: 'https://github.com/Al-Ummah-Now/AlUmmahNow',
  });
});

export default withTenancy({ fetch: app.fetch }, { brandSettings: savedSettingsFromSearchDb });
export { app };
