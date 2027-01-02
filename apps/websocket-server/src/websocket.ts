/**
 * WebSocket Durable Object
 * Handles WebSocket connections, authentication, and message routing.
 *
 * Hibernation-safe: everything a socket needs (session, user, token expiry,
 * channels, rate-limit window) lives in its attachment
 * (`ws.serializeAttachment`). The in-memory indexes below are only a cache,
 * rebuilt from `ctx.getWebSockets()` whenever the runtime constructs the
 * object again (after hibernation, eviction or a code update).
 *
 * Socket objects are sharded (`sockets:<n>`, see shards.ts). The same class
 * hosts the per-channel directories of the topic router (`topic:<channel>`,
 * see shards.ts) and the view counter (`views:<videoId>:<shard>`, see
 * view-counter.ts).
 */

import { DurableObject } from "cloudflare:workers";
import { objectRunsForTenant, tenantObjectEnv } from '@al-ummah/tenancy/worker';
import { authenticateToken, canSubscribe, canSubscribeAnonymously, isLiveChat, isPublicFeed, isVideoFeed, videoIdOf, type AuthPayload } from './auth';
import { isTokenRevoked } from './token-revocation';
import { TicketStore, WS_TICKET_DO_NAME, isWebSocketTicket, type TicketClaims } from './tickets';
import { BroadcastBatchSchema, ChannelSchema, ClientMessageSchema, parseBroadcastItems, ServerMessage } from './messages';
import { logger } from './lib/logger';
import { ViewCounter, type CounterStorage, type VideoBucket, type ViewIndex } from './view-counter';
import { recordIndexRepair, syncVideoViews, type SearchDb } from '@al-ummah/shared-types';
import { PostViewCounter, type CounterDb, type PostCounterStorage } from './post-view-counter';
import { AdminCoalescer, coalescerName, eventsOf } from './admin-coalescer';
import { QoeLive, type QoeStorage } from './qoe-live';
import { LiveViewers, isNet, isViewerId } from './live-viewers';
import { ACCESS_CHANGED_EVENT, adminLevelOf, adminLiveChannel, adminLiveItem, canSubscribeAdminLive, isAdminLiveChannel, type AdminLiveLevel } from '@al-ummah/shared-types';
import { BROADCAST_ID_HEADER, SHARD_HEADER, isSocketShardName, routeBroadcast, sendToShard, topicName, type FanOutResult } from './shards';
import { channelFeatureOff } from './lib/feature-gate';
import { mayJoinLiveChat } from './lib/live-chat';
import { VideoAccess } from './lib/video-access';

/** Tag on every accepted socket, so its state can be found again after hibernation. */
const SOCKET_TAG = 'socket';
/** An attachment may hold at most 2 KiB; channels are capped to stay well below. */
export const MAX_ATTACHMENT_BYTES = 2048;
export const MAX_CHANNELS_PER_SOCKET = 12;
/** Most broadcast items one internal request may carry. */
/** Shard storage: set once every local channel is in its directory (see shards.ts topicRoutingReady). */
const TOPICS_JOINED_KEY = 'topics-joined';
/** Directory storage: one key per shard holding the channel, valued with the join's generation. */
const TOPIC_SHARD_PREFIX = 's:';
const JOIN_RETRY_DELAYS_MS = [50, 250, 1000];

/** Per-socket state, stored in the socket's attachment. */
export interface SocketState {
  sessionId: string;
  userId?: string;
  authenticated: boolean;
  /** Admin level from the token's roles; decides which `admin:<topic>` channels the socket may join. */
  adminLevel?: AdminLiveLevel;
  /** Unix seconds when the token the socket authenticated with expires (#437). */
  authExpiresAt?: number;
  connectedAt: number;
  /** Client IP, the rate-limit key until the socket signs in. */
  ip?: string;
  /** Name of the shard holding the socket (`sockets:<n>`), for directory joins. */
  shard?: string;
  channels: string[];
  /** Fixed-window message counter: survives hibernation with the attachment. */
  rl: { count: number; resetAt: number };
}

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

type SocketEnv = Env & { WS_MESSAGE_LIMITER?: RateLimiter };

/** How long a shard remembers a broadcast: longer than all tries to hand it over take. */
const RECENT_BROADCAST_MS = 10_000;
/** At most this many are remembered; the oldest go first. */
const RECENT_BROADCASTS_MAX = 2_000;

export class WebSocketDurableObject extends DurableObject {
  /** Cache of each socket's attachment. */
  private sockets: Map<WebSocket, SocketState> = new Map();
  /** channel -> sockets subscribed to it. */
  private subscribers: Map<string, Set<WebSocket>> = new Map();
  private viewCounter?: ViewCounter;
  private postViewCounter?: PostViewCounter;
  private ticketStore?: TicketStore;
  private videoAccess: VideoAccess;
  /** Channels each socket is on, or asked for and did not take back while the answer is being read. */
  private wanted = new WeakMap<WebSocket, Set<string>>();
  /** Broadcasts this shard delivered a moment ago, oldest first: id -> sockets reached. Memory only: a reset forgets them. */
  private recentBroadcasts = new Map<string, { until: number; delivered: number }>();
  /** Directory joins in flight, shared by sockets subscribing to the same channel meanwhile. */
  private joining = new Map<string, number>();
  /** Bumped on every failed join, so a readiness probe running meanwhile does not vouch for it. */
  private joinFailures = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, tenantObjectEnv(ctx, env));
    this.videoAccess = new VideoAccess(this.env as never);
    this.rebuildIndex();
  }

  /** Rebuilds the in-memory indexes from the sockets the runtime kept open. */
  private rebuildIndex(): void {
    this.sockets.clear();
    this.subscribers.clear();
    const live = typeof this.ctx.getWebSockets === 'function' ? this.ctx.getWebSockets(SOCKET_TAG) : [];
    for (const ws of live) {
      const state = ws.deserializeAttachment() as SocketState | null;
      if (!state?.sessionId) continue;
      this.sockets.set(ws, state);
      for (const channel of state.channels) this.index(ws, channel);
    }
  }

  private index(ws: WebSocket, channel: string): void {
    let set = this.subscribers.get(channel);
    if (!set) this.subscribers.set(channel, (set = new Set()));
    set.add(ws);
  }

  private unindex(ws: WebSocket, channel: string): void {
    const set = this.subscribers.get(channel);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) this.subscribers.delete(channel);
  }

  /** Writes a socket's state back to its attachment. */
  private save(ws: WebSocket, state: SocketState): void {
    try {
      ws.serializeAttachment(state);
    } catch (error) {
      logger.error('Failed to save socket state', error);
    }
  }

  /** Number of sockets subscribed to a channel on this shard. */
  subscriberCount(channel: string): number {
    return this.subscribers.get(channel)?.size ?? 0;
  }

  /**
   * Handle HTTP upgrade to WebSocket and internal endpoints
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/counter-drain' && (request.method === 'GET' || request.method === 'POST')) {
      // The public Worker authenticates before forwarding across the DO binding.
      const pending = await this.ctx.blockConcurrencyWhile(async () => {
        const posts = this.getPostViewCounter();
        if (await posts.active()) {
          if (request.method === 'POST') await posts.alarm();
          return posts.pending();
        }
        const video = this.getViewCounter();
        return request.method === 'POST' ? video.flush() : video.pending();
      });
      return Response.json({ pending }, { headers: { 'Cache-Control': 'no-store' } });
    }

    // View counter role (objects named views:<videoId>:<shard>, see view-counter.ts).
    // It lives in this class only because a new Durable Object class needs a
    // migration, which the release's `wrangler versions upload` cannot apply.
    // Reachable only through the DO binding: index.ts never forwards this path.
    if (url.pathname === '/views/increment' && request.method === 'POST') {
      return await this.handleViewIncrement(request);
    }
    // Post view counter role (objects named postviews:<postId>:<shard>, see post-view-counter.ts)
    if (url.pathname === '/post-views/increment' && request.method === 'POST') {
      return await this.handlePostViewIncrement(request);
    }

    if (url.pathname === '/broadcast' && request.method === 'POST') {
      return await this.handleBroadcastRequest(request);
    }

    // Live playback quality role (the object named qoe-live, see qoe-live.ts); reached through api-videos' DO binding only
    if (url.pathname === '/qoe/beats' && request.method === 'POST') {
      return await this.handleQoeBeats(request);
    }
    if (url.pathname === '/qoe/recent' && request.method === 'GET') {
      return Response.json(await this.getQoeLive().recent(Number(url.searchParams.get('minutes')) || 60));
    }

    // Live viewers role (objects named liveviewers:<streamId>, see live-viewers.ts); api-videos' DO binding only
    if (url.pathname === '/live-viewers/beat' && request.method === 'POST') {
      return await this.handleLiveViewerBeat(request);
    }
    if (url.pathname === '/live-viewers/count' && request.method === 'GET') {
      return Response.json({ viewers: this.getLiveViewers().count(Date.now()) });
    }

    // Admin topic coalescer role (objects named coalesce:admin:<topic>, see admin-coalescer.ts)
    if (url.pathname === '/coalesce' && request.method === 'POST') {
      return await this.handleCoalesce(request);
    }

    if (url.pathname === '/stats' && request.method === 'GET') {
      return this.handleStatsRequest();
    }

    if (url.pathname === '/topic/join' && request.method === 'POST') {
      return await this.handleTopicJoin(request);
    }

    if (url.pathname === '/topic/route' && request.method === 'POST') {
      return await this.handleTopicRoute(request);
    }

    if (url.pathname === '/topic/ready' && request.method === 'GET') {
      return await this.handleTopicReady(request);
    }

    if (url.pathname === '/presence' && request.method === 'GET') {
      return Response.json({ sessions: this.userSessionCount(url.searchParams.get('userId') ?? '') });
    }

    // Short-lived single-use WebSocket ticket store (object named ws-tickets, #230);
    // reachable only through the internal DO binding (never forwarded publicly).
    if (url.pathname === '/tickets/mint' && request.method === 'POST') {
      return await this.handleTicketMint(request);
    }
    if (url.pathname === '/tickets/redeem' && request.method === 'POST') {
      return await this.handleTicketRedeem(request);
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const env = this.env as SocketEnv;
    const maxConnections = Number(env.MAX_CONNECTIONS_PER_DO) || 1000;
    if (this.ctx.getWebSockets(SOCKET_TAG).length >= maxConnections) {
      return new Response('Connection limit reached', { status: 503 });
    }

    // Only `token` is read. A `userId` query param is deliberately ignored: the
    // connection's identity comes solely from a verified token.
    const token = url.searchParams.get('token');

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [SOCKET_TAG]);

    const state: SocketState = {
      sessionId: crypto.randomUUID(),
      authenticated: false,
      connectedAt: Date.now(),
      ip: request.headers.get('CF-Connecting-IP') ?? undefined,
      shard: shardNameOf(request),
      channels: [],
      rl: { count: 0, resetAt: 0 },
    };
    this.sockets.set(server, state);
    this.save(server, state);

    this.sendMessage(server, { type: 'connection_acknowledged', sessionId: state.sessionId });

    // DEPRECATION: Token in URL is a security risk (exposed in logs, browser history)
    // Clients should send token via 'authenticate' message after connection
    if (token) {
      logger.warn('DEPRECATED: Token received in URL. Client should use authenticate message instead.', {
        sessionId: state.sessionId,
      });
      await this.handleAuthentication(server, token);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Handle incoming WebSocket messages
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const state = this.sockets.get(ws);
      if (!state) {
        // Not one of ours (no attachment): tell the client to reconnect rather than go silent
        ws.close(1011, 'Unknown session; reconnect');
        return;
      }

      if (!(await this.checkRateLimit(ws, state))) {
        this.sendMessage(ws, { type: 'error', error: 'Rate limit exceeded', code: 'RATE_LIMIT' });
        return;
      }

      const size = typeof message === 'string' ? message.length : message.byteLength;
      if (size > 100000) {
        this.sendMessage(ws, { type: 'error', error: 'Message too large', code: 'PAYLOAD_TOO_LARGE' });
        return;
      }

      let parsed: unknown;
      try {
        const data = typeof message === 'string' ? message : new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(message);
        parsed = JSON.parse(data);
      } catch {
        this.sendMessage(ws, { type: 'error', error: 'Invalid message format', code: 'INVALID_MESSAGE' });
        return;
      }
      const validationResult = ClientMessageSchema.safeParse(parsed);
      if (!validationResult.success) {
        this.sendMessage(ws, { type: 'error', error: 'Invalid message format', code: 'INVALID_MESSAGE' });
        return;
      }
      const clientMessage = validationResult.data;

      // A socket stays signed in only as long as its token (#437). Before a
      // re-auth too, so a failed one leaves the socket signed out.
      this.expireAuthIfNeeded(ws, { notify: clientMessage.type !== 'authenticate' });

      switch (clientMessage.type) {
        case 'authenticate':
          await this.handleAuthentication(ws, clientMessage.token);
          break;
        case 'subscribe':
          await this.handleSubscribe(ws, clientMessage.channel);
          break;
        case 'unsubscribe':
          this.handleUnsubscribe(ws, clientMessage.channel);
          break;
        case 'message':
          // Clients only listen: every channel is fed by /broadcast, with the service key. Not an AUTH_* code,
          // which clients answer with a new connection
          this.sendMessage(ws, { type: 'error', error: 'Not allowed to publish to this channel', code: 'FORBIDDEN' });
          break;
        case 'ping':
        case 'heartbeat':
          this.sendMessage(ws, { type: 'pong', timestamp: Date.now() });
          break;
        default:
          this.sendMessage(ws, { type: 'error', error: 'Unknown message type', code: 'UNKNOWN_MESSAGE_TYPE' });
      }
    } catch (error) {
      logger.error('Error handling WebSocket message:', error);
      this.sendMessage(ws, { type: 'error', error: 'Failed to process message', code: 'PROCESSING_ERROR' });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    const state = this.forget(ws);
    // Complete the close handshake (no auto-reply at this compatibility date)
    try {
      ws.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, reason);
    } catch {
      // already closed
    }
    if (state) logger.debug(`WebSocket closed: ${state.sessionId}, code: ${code}, reason: ${reason}`);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    logger.error('WebSocket error:', error);
    this.forget(ws);
  }

  /** The one cleanup path for a closed or failed socket: drops it from every index. */
  private forget(ws: WebSocket): SocketState | undefined {
    const state = this.sockets.get(ws);
    if (!state) return undefined;
    for (const channel of state.channels) this.unindex(ws, channel);
    this.sockets.delete(ws);
    return state;
  }

  /**
   * Once the token a socket authenticated with has expired, the socket drops
   * its private channels and is told to authenticate again (the client sends a
   * fresh token on AUTH_EXPIRED). Signing out everywhere therefore reaches open
   * sockets within one access-token lifetime: the fresh token is checked
   * against the revocation list.
   */
  private expireAuthIfNeeded(
    ws: WebSocket,
    { notify = true, nowSeconds = Math.floor(Date.now() / 1000) }: { notify?: boolean; nowSeconds?: number } = {},
  ): boolean {
    const state = this.sockets.get(ws);
    if (!state?.authenticated || state.authExpiresAt === undefined || nowSeconds < state.authExpiresAt) {
      return false;
    }
    for (const channel of state.channels) {
      if (!isPublicFeed(channel)) this.unindex(ws, channel);
    }
    state.channels = state.channels.filter(isPublicFeed);
    state.authenticated = false;
    state.adminLevel = undefined;
    this.save(ws, state);
    if (notify) {
      this.sendMessage(ws, { type: 'error', error: 'Token expired; authenticate again', code: 'AUTH_EXPIRED' });
    }
    return true;
  }

  /** A private channel's message must not reach a socket whose token has expired, even a silent one. */
  private expiredForChannel(ws: WebSocket, channel: string): boolean {
    return !isPublicFeed(channel) && this.expireAuthIfNeeded(ws);
  }

  private async handleAuthentication(ws: WebSocket, token: string): Promise<void> {
    const state = this.sockets.get(ws);
    if (!state) return;

    try {
      // Short-lived single-use tickets minted by web/admin-web (#230) are redeemed
      // atomically via the ws-tickets DO; OpenAuth JWTs (native apps) verify via JWKS.
      const authPayload = isWebSocketTicket(token)
        ? await this.redeemTicket(token)
        : await authenticateToken(token, this.env as Env);
      if (this.sockets.get(ws) !== state) return;
      if (!authPayload) {
        this.sendMessage(ws, { type: 'error', error: 'Invalid or expired token', code: 'AUTH_FAILED' });
        return;
      }

      // A connection cannot switch to a different user; re-auth is only a token refresh.
      if (state.userId !== undefined && state.userId !== authPayload.sub) {
        this.sendMessage(ws, { type: 'error', error: 'Connection is already authenticated as another user', code: 'AUTH_FAILED' });
        return;
      }

      state.authenticated = true;
      state.userId = authPayload.sub;
      state.authExpiresAt = authPayload.exp;
      // Roles are re-read on every authenticate (token refresh): a lost role drops its admin channels
      state.adminLevel = adminLevelOf(authPayload.roles) ?? undefined;
      for (const channel of state.channels.filter((c) => isAdminLiveChannel(c) && !canSubscribeAdminLive(state.adminLevel, c))) {
        this.unindex(ws, channel);
        state.channels = state.channels.filter((c) => c !== channel);
      }
      // Auto-subscribe to the user's notification channel
      const userChannel = `user:${authPayload.sub}`;
      const join = this.needsJoin(userChannel);
      this.addChannel(ws, state, userChannel);
      this.save(ws, state);
      if (join) await this.joinTopic(userChannel, state.shard);

      this.sendMessage(ws, { type: 'authenticated', userId: authPayload.sub, sessionId: state.sessionId });
    } catch (error) {
      logger.error('Authentication error:', error);
      this.sendMessage(ws, { type: 'error', error: 'Authentication failed', code: 'AUTH_ERROR' });
    }
  }

  /** Adds a channel to a socket if it fits in the attachment. Caller saves. */
  private addChannel(ws: WebSocket, state: SocketState, channel: string): boolean {
    if (state.channels.includes(channel)) return true;
    const next = [...state.channels, channel];
    if (next.length > MAX_CHANNELS_PER_SOCKET || JSON.stringify({ ...state, channels: next }).length > MAX_ATTACHMENT_BYTES) {
      return false;
    }
    state.channels = next;
    this.index(ws, channel);
    return true;
  }

  private async handleSubscribe(ws: WebSocket, channel: string): Promise<void> {
    const state = this.sockets.get(ws);
    if (!state) return;
    const wanted = this.wanted.get(ws) ?? new Set<string>();
    this.wanted.set(ws, wanted.add(channel));
    try {
      await this.subscribe(ws, state, channel, wanted);
    } finally {
      if (!state.channels.includes(channel)) wanted.delete(channel);
    }
  }

  private async subscribe(ws: WebSocket, state: SocketState, channel: string, wanted: ReadonlySet<string>): Promise<void> {
    // Feature switches (FEAT-2): a channel of a switched-off feature is refused
    const off = await channelFeatureOff(this.env as never, channel);
    if (off) {
      this.sendMessage(ws, { type: 'error', error: 'Feature off', code: 'feature_off', feature: off } as never);
      return;
    }

    // Signed-out viewers may follow videos and live chats open to anyone; everything else needs a token.
    if (!state.authenticated && !canSubscribeAnonymously(channel)) {
      this.sendMessage(ws, { type: 'error', error: 'Authentication required', code: 'AUTH_REQUIRED' });
      return;
    }

    // admin:<topic> channels need the topic's admin level from the token's roles.
    if (isAdminLiveChannel(channel)) {
      if (!canSubscribeAdminLive(state.adminLevel, channel)) {
        this.sendMessage(ws, { type: 'error', error: 'Not allowed to subscribe to this channel', code: 'FORBIDDEN' });
        return;
      }
    } else if (state.authenticated && (!state.userId || !canSubscribe(state.userId, channel))) {
      // user:<id> channels carry private notifications; only that user may join.
      this.sendMessage(ws, { type: 'error', error: 'Not allowed to subscribe to this channel', code: 'FORBIDDEN' });
      return;
    }

    // A video's channel is open to whoever may open the video
    if (isVideoFeed(channel) && !(await this.mayFollowVideo(state, channel))) {
      this.sendMessage(ws, { type: 'error', error: 'Not allowed to subscribe to this channel', code: 'FORBIDDEN' });
      return;
    }
    // A live chat is open only as far as its stream is
    if (isLiveChat(channel) && !(await mayJoinLiveChat(this.env as never, channel, state.authenticated ? state.userId : undefined))) {
      this.sendMessage(ws, { type: 'error', error: 'Not allowed to subscribe to this channel', code: 'FORBIDDEN' });
      return;
    }
    // Closed, or unsubscribed again, while the video or stream was read
    if (this.sockets.get(ws) !== state || !wanted.has(channel)) return;

    const join = this.needsJoin(channel);
    if (!this.addChannel(ws, state, channel)) {
      this.sendMessage(ws, { type: 'error', error: 'Too many channels on this connection', code: 'SUBSCRIBE_FAILED' });
      return;
    }
    this.save(ws, state);
    // Confirmed only once the channel's directory routes its broadcasts here
    if (join) await this.joinTopic(channel, state.shard);
    // Closed while the stream was read or the directory joined: such a close never reached this socket. The
    // stream's row is written before the close is sent, so reading it now settles it
    if (isLiveChat(channel) && !(await mayJoinLiveChat(this.env as never, channel, state.authenticated ? state.userId : undefined))) {
      this.leave(ws, state, channel);
      this.sendMessage(ws, { type: 'error', error: 'Not allowed to subscribe to this channel', code: 'FORBIDDEN' });
      return;
    }
    this.sendMessage(ws, { type: 'subscribed', channel });
  }

  private handleUnsubscribe(ws: WebSocket, channel: string): void {
    const state = this.sockets.get(ws);
    if (!state) return;
    this.wanted.get(ws)?.delete(channel);
    state.channels = state.channels.filter((c) => c !== channel);
    this.unindex(ws, channel);
    this.save(ws, state);
    this.sendMessage(ws, { type: 'unsubscribed', channel });
  }

  private async mayFollowVideo(state: SocketState, channel: string): Promise<boolean> {
    const audience = await this.videoAccess.audienceOf(videoIdOf(channel));
    return audience === 'anyone' || (audience !== null && isIn(audience, state));
  }

  /**
   * Before a video's events go out: a video that is no longer open (made private, held, removed) keeps only the
   * listeners who may still open it. Returns the channels of videos that cannot be read now: their events are dropped.
   */
  private async recheckVideos(channels: Iterable<string>): Promise<Set<string>> {
    const unread = new Set<string>();
    const followed = [...new Set(channels)].filter((c) => isVideoFeed(c) && this.subscriberCount(c) > 0);
    await Promise.all(followed.map(async (channel) => {
      const audience = await this.videoAccess.audienceOf(videoIdOf(channel));
      if (audience === 'anyone') return;
      if (audience === null) {
        unread.add(channel);
        return;
      }
      for (const ws of [...(this.subscribers.get(channel) ?? [])]) {
        this.expireAuthIfNeeded(ws);
        const state = this.sockets.get(ws);
        if (state && !isIn(audience, state)) this.leave(ws, state, channel);
      }
    }));
    return unread;
  }

  /**
   * Fixed-window limit per socket, kept in the attachment so hibernation does
   * not reset it, plus (when bound) a Workers Rate Limiting check per user or
   * IP, so opening more sockets does not buy more messages.
   */
  private async checkRateLimit(ws: WebSocket, state: SocketState): Promise<boolean> {
    const env = this.env as SocketEnv;
    const now = Date.now();
    const maxMessages = Number(env.RATE_LIMIT_MESSAGES) || 100;
    const windowMs = Number(env.RATE_LIMIT_WINDOW_MS) || 60000;

    if (now > state.rl.resetAt) {
      state.rl = { count: 0, resetAt: now + windowMs };
    }
    if (state.rl.count >= maxMessages) return false;
    state.rl.count++;
    this.save(ws, state);

    const limiter = env.WS_MESSAGE_LIMITER;
    const key = state.userId ? `u:${state.userId}` : state.ip ? `ip:${state.ip}` : undefined;
    if (limiter && key) {
      try {
        const { success } = await limiter.limit({ key });
        return success;
      } catch (error) {
        logger.warn('Rate limiter unavailable; per-socket limit only', error);
      }
    }
    return true;
  }

  private sendMessage(ws: WebSocket, message: ServerMessage): void {
    this.sendRaw(ws, JSON.stringify(message));
  }

  private sendRaw(ws: WebSocket, payload: string): boolean {
    try {
      ws.send(payload);
      return true;
    } catch (error) {
      // The client went away between our check and the send (a normal disconnect race): not an error
      if (ws.readyState !== 1 /* OPEN */ || /after close/i.test(String((error as Error)?.message ?? error))) {
        logger.debug('WebSocket closed before the send', { readyState: ws.readyState });
        return false;
      }
      logger.error('Error sending WebSocket message:', error);
      return false;
    }
  }

  /** Sends a message to this shard's subscribers of a channel. Serialised once. Returns sockets reached. */
  deliver(channel: string, message: unknown): number {
    const subscribers = this.subscribers.get(channel);
    if (!subscribers || subscribers.size === 0) return 0;
    // What this person may see changed (a ban, a role taken away): their sockets leave every live chat, and
    // join again those they may still read
    if (channel.startsWith('user:') && (message as { type?: unknown } | null)?.type === ACCESS_CHANGED_EVENT) {
      for (const ws of [...subscribers]) {
        const state = this.sockets.get(ws);
        for (const live of state?.channels.filter(isLiveChat) ?? []) this.leave(ws, state!, live);
      }
    }
    const payload = JSON.stringify(message);
    let delivered = 0;
    for (const ws of [...subscribers]) {
      if (this.expiredForChannel(ws, channel)) continue;
      if (this.sendRaw(ws, payload)) delivered++;
    }
    // The chat closed (private, deleted, switched off there): nobody stays on it; those still allowed join again
    if (isLiveChat(channel) && (message as { type?: unknown } | null)?.type === 'live_chat_closed') this.evict(channel);
    return delivered;
  }

  /** Ends every subscription to a channel on this shard. */
  private evict(channel: string): void {
    for (const ws of [...(this.subscribers.get(channel) ?? [])]) {
      const state = this.sockets.get(ws);
      if (state) this.leave(ws, state, channel);
      else this.unindex(ws, channel);
    }
  }

  private leave(ws: WebSocket, state: SocketState, channel: string): void {
    this.wanted.get(ws)?.delete(channel);
    state.channels = state.channels.filter((c) => c !== channel);
    this.save(ws, state);
    this.unindex(ws, channel);
  }

  /** Kept for callers of the old API. */
  async broadcast(channel: string, message: ServerMessage): Promise<void> {
    this.deliver(channel, message);
  }

  private userSessionCount(userId: string): number {
    if (!userId) return 0;
    let n = 0;
    for (const state of this.sockets.values()) {
      if (state.authenticated && state.userId === userId) n++;
    }
    return n;
  }

  /** Only view-counter objects (video or post) ever set an alarm. */
  async alarm(): Promise<void> {
    if (await this.getCoalescer().alarm()) return;
    if (await this.getQoeLive().alarm()) return;
    const posts = this.getPostViewCounter();
    if (await posts.active()) {
      await posts.alarm();
      return;
    }
    await this.getViewCounter().alarm();
  }

  private coalescer?: AdminCoalescer;

  private getCoalescer(): AdminCoalescer {
    if (!this.coalescer) {
      this.coalescer = new AdminCoalescer(this.ctx.storage as unknown as ConstructorParameters<typeof AdminCoalescer>[0], async (item) => {
        const env = this.env as SocketEnv;
        const result = await routeBroadcast(env.WEBSOCKET_DO, env, [item]);
        if (result.failed > 0) logger.warn('Admin update not delivered to every shard', { channel: item.channel, failed: result.failed });
      });
    }
    return this.coalescer;
  }

  private qoeLive?: QoeLive;

  private getQoeLive(): QoeLive {
    if (!this.qoeLive) {
      this.qoeLive = new QoeLive(this.ctx.storage as unknown as QoeStorage, async (event) => {
        // Through the admin:media coalescer, like any producer's update (at most one per second there; this sends every 5 s at most)
        const env = this.env as SocketEnv;
        if (!env.WEBSOCKET_DO) return;
        const channel = adminLiveChannel('media');
        try {
          const res = await env.WEBSOCKET_DO.get(env.WEBSOCKET_DO.idFromName(coalescerName(channel))).fetch(
            new Request('http://internal/coalesce', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(adminLiveItem('media', [event])) }),
          );
          if (!res.ok) logger.warn('QoE live update refused', { status: res.status });
        } catch (error) {
          logger.warn('QoE live update failed', { error: error instanceof Error ? error.message : String(error) });
        }
      });
    }
    return this.qoeLive;
  }

  private async handleQoeBeats(request: Request): Promise<Response> {
    let beats: unknown;
    try {
      beats = ((await request.json()) as { beats?: unknown }).beats;
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (!Array.isArray(beats) || beats.length === 0 || beats.length > 500) return Response.json({ error: 'beats: 1 to 500 required' }, { status: 400 });
    const accepted = await this.getQoeLive().addBeats(beats);
    return Response.json({ success: true, accepted });
  }

  private liveViewers?: LiveViewers;

  private getLiveViewers(): LiveViewers {
    if (!this.liveViewers) this.liveViewers = new LiveViewers();
    return this.liveViewers;
  }

  /** `{ viewerId, net, leaving? }` from api-videos: one watch-page heartbeat. Answers who is watching now. */
  private async handleLiveViewerBeat(request: Request): Promise<Response> {
    let body: { viewerId?: unknown; leaving?: unknown; net?: unknown };
    try {
      body = (await request.json()) as { viewerId?: unknown; leaving?: unknown; net?: unknown };
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (!isViewerId(body.viewerId)) return Response.json({ error: 'viewerId required' }, { status: 400 });
    return Response.json({ viewers: this.getLiveViewers().beat(body.viewerId, Date.now(), body.leaving === true, isNet(body.net) ? body.net : 'none') });
  }

  /** Coalescer side of an admin broadcast: `{ channel, events }` from the Worker. */
  private async handleCoalesce(request: Request): Promise<Response> {
    let body: { channel?: unknown; message?: unknown };
    try {
      body = (await request.json()) as { channel?: unknown; message?: unknown };
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const channel = typeof body.channel === 'string' ? body.channel : '';
    const events = channel ? eventsOf({ channel, message: body.message }) : null;
    if (!isAdminLiveChannel(channel) || !events || events.length === 0) {
      return Response.json({ error: 'Not an admin update' }, { status: 400 });
    }
    try {
      const outcome = await this.getCoalescer().add(channel, events);
      return Response.json({ success: true, outcome });
    } catch (error) {
      logger.error('Admin update failed', { channel, error: error instanceof Error ? error.message : String(error) });
      return Response.json({ error: 'Admin update failed' }, { status: 500 });
    }
  }

  private getPostViewCounter(): PostViewCounter {
    if (!this.postViewCounter) {
      const env = this.env as Env;
      this.postViewCounter = new PostViewCounter(
        this.ctx.storage as unknown as PostCounterStorage,
        env.NOTIFICATIONS_DB as unknown as CounterDb | undefined,
        { logger },
      );
    }
    return this.postViewCounter;
  }

  private async handlePostViewIncrement(request: Request): Promise<Response> {
    let body: { postId?: unknown; shard?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const postId = typeof body.postId === 'string' ? body.postId : '';
    const shard = typeof body.shard === 'number' || typeof body.shard === 'string' ? String(body.shard) : '';
    if (!postId || postId.length > 200 || !/^\d{1,3}$/.test(shard)) {
      return Response.json({ error: 'postId and shard are required' }, { status: 400 });
    }
    try {
      return Response.json(await this.getPostViewCounter().increment(postId, shard));
    } catch (error) {
      logger.error('Post view counter increment failed', { postId, shard, error: String(error) });
      return Response.json({ error: 'View not counted' }, { status: 500 });
    }
  }

  private getViewCounter(): ViewCounter {
    if (!this.viewCounter) {
      const env = this.env as Env;
      const db = env.SEARCH_DB as unknown as SearchDb | undefined;
      // Flushed counts go to the D1 indexes too (view-counter.ts header)
      const index: ViewIndex | undefined = db
        ? {
            sync: async (videoId, views) => {
              await syncVideoViews(db, videoId, views);
            },
            recordRepair: (videoId, error) => recordIndexRepair(db, { entity: 'video', id: videoId, reason: 'views-sync', error }),
          }
        : undefined;
      this.viewCounter = new ViewCounter(
        this.ctx.storage as unknown as CounterStorage,
        env.VIDEOS as unknown as VideoBucket | undefined,
        { logger, onFlushed: (videoId, views) => this.pushViewCount(videoId, views), index },
      );
    }
    return this.viewCounter;
  }

  private async handleViewIncrement(request: Request): Promise<Response> {
    let body: { videoId?: unknown; shard?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const videoId = typeof body.videoId === 'string' ? body.videoId : '';
    const shard = typeof body.shard === 'number' || typeof body.shard === 'string' ? String(body.shard) : '';
    if (!videoId || videoId.length > 200 || !/^\d{1,3}$/.test(shard)) {
      return Response.json({ error: 'videoId and shard are required' }, { status: 400 });
    }
    try {
      return Response.json(await this.getViewCounter().increment(videoId, shard));
    } catch (error) {
      logger.error('View counter increment failed', { videoId, shard, error: String(error) });
      return Response.json({ error: 'View not counted' }, { status: 500 });
    }
  }

  /** Pushes a flushed count to everyone watching the video, on every socket shard. */
  private async pushViewCount(videoId: string, viewCount: number): Promise<void> {
    const env = this.env as Env;
    const channel = `video:${videoId}`;
    const message = { type: 'view_count_updated', channel, timestamp: Date.now(), data: { type: 'view_count_updated', videoId, viewCount } };
    const result = await routeBroadcast(env.WEBSOCKET_DO, env, [{ channel, message }]);
    if (result.failed > 0) throw new Error(`view count push failed on ${result.failed} of ${result.shards} shards`);
  }

  /** Body: `{ channel, message }` or `{ items: [{ channel, message }, ...] }`. */
  private async handleBroadcastRequest(request: Request): Promise<Response> {
    const input: unknown = await request.json().catch(() => undefined);
    if (input === undefined) return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    const parsed = parseBroadcastItems(input);
    if (!parsed.success) return Response.json({ error: 'Missing channel or message' }, { status: 400 });
    const items = parsed.data;
    // First, so that the same broadcast asked twice meanwhile is still delivered once
    const unread = await this.recheckVideos(items.map((i) => i.channel));
    const id = broadcastIdOf(request);
    const now = Date.now();
    for (const [old, { until }] of this.recentBroadcasts) {
      if (until > now && this.recentBroadcasts.size < RECENT_BROADCASTS_MAX) break;
      this.recentBroadcasts.delete(old);
    }
    // Asked again because the first answer was lost: these items are already out
    let delivered = id ? this.recentBroadcasts.get(id)?.delivered : undefined;
    if (delivered === undefined) {
      delivered = 0;
      for (const item of items) if (!unread.has(item.channel)) delivered += this.deliver(item.channel, item.message);
      if (id) this.recentBroadcasts.set(id, { until: now + RECENT_BROADCAST_MS, delivered });
    }
    // Which of these channels still have a subscriber here (a directory drops this shard otherwise)
    const held = [...new Set(items.map((i) => i.channel))].filter((c) => this.subscriberCount(c) > 0);
    return Response.json({ success: true, delivered, held });
  }

  // ---- Topic router: shard side ----

  /** A channel needs a directory join when this shard has no subscriber of it yet (or a join is in flight). */
  private needsJoin(channel: string): boolean {
    return this.subscriberCount(channel) === 0 || this.joining.has(channel);
  }

  /**
   * Adds this shard to the channel's directory. Joining is idempotent, so
   * overlapping subscribers can each join in their own event. A failed join
   * clears readiness so broadcasts fall back to every shard.
   */
  private async joinTopic(channel: string, shard: string | undefined): Promise<void> {
    const env = this.env as SocketEnv;
    if (!env.WEBSOCKET_DO) return; // no router (a lone object)
    this.joining.set(channel, (this.joining.get(channel) ?? 0) + 1);
    try {
      if (shard && await this.postJoin(channel, shard)) return;
    } finally {
      const remaining = (this.joining.get(channel) ?? 1) - 1;
      if (remaining) this.joining.set(channel, remaining);
      else this.joining.delete(channel);
    }
    this.joinFailures++;
    try {
      await this.ctx.storage.delete(TOPICS_JOINED_KEY);
    } catch (error) {
      logger.error('Failed to clear the topics-joined flag', error);
    }
  }

  /**
   * One join, retried with backoff: a directory that stays down also fails
   * the broadcasts routed to it, and those fall back to every shard.
   */
  private async postJoin(channel: string, shard: string): Promise<boolean> {
    const env = this.env as SocketEnv;
    for (let attempt = 0; attempt < JOIN_RETRY_DELAYS_MS.length + 1; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, JOIN_RETRY_DELAYS_MS[attempt - 1]));
      try {
        const res = await env.WEBSOCKET_DO.get(env.WEBSOCKET_DO.idFromName(topicName(channel))).fetch(
          new Request('http://internal/topic/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shard }),
          }),
        );
        if (res.ok) return true;
        logger.warn('Topic join refused', { channel, shard, status: res.status, attempt });
      } catch (error) {
        logger.warn('Topic join failed', { channel, shard, error: String(error), attempt });
      }
    }
    logger.error('Topic join gave up; broadcasts go to every shard until the shard joins again', { channel, shard });
    return false;
  }

  /**
   * Readiness probe (shards.ts topicRoutingReady). The first time, and after
   * any failed join, joins every local channel's directory before vouching.
   */
  private async handleTopicReady(request: Request): Promise<Response> {
    const shard = shardNameOf(request);
    if (!shard) return Response.json({ error: 'Unknown shard' }, { status: 400 });
    if (await this.ctx.storage.get(TOPICS_JOINED_KEY)) return Response.json({ ready: true });
    const failuresBefore = this.joinFailures;
    const joined = await Promise.all([...this.subscribers.keys()].map((channel) => this.postJoin(channel, shard)));
    const ready = joined.every(Boolean) && this.joinFailures === failuresBefore;
    if (ready) await this.ctx.storage.put(TOPICS_JOINED_KEY, true);
    return Response.json({ ready });
  }

  // ---- Topic router: directory side (objects named topic:<channel>) ----

  private async handleTopicJoin(request: Request): Promise<Response> {
    let shard: unknown;
    try {
      ({ shard } = (await request.json()) as { shard?: unknown });
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (typeof shard !== 'string' || !isSocketShardName(shard)) {
      return Response.json({ error: 'Invalid shard' }, { status: 400 });
    }
    // A fresh generation, so a concurrent route that saw the shard empty does not drop this join
    await this.ctx.storage.put(TOPIC_SHARD_PREFIX + shard, crypto.randomUUID());
    return Response.json({ success: true });
  }

  /** Forwards a channel's broadcast items to the shards holding it. Serialised once for all of them. */
  private async handleTopicRoute(request: Request): Promise<Response> {
    const input = await request.json().catch(() => undefined) as { channel?: unknown; items?: unknown } | null | undefined;
    if (input === undefined) return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    const parsedChannel = ChannelSchema.safeParse(input?.channel);
    const parsedItems = BroadcastBatchSchema.safeParse(input?.items);
    if (!parsedChannel.success || !parsedItems.success || parsedItems.data.some((item) => item.channel !== parsedChannel.data)) {
      return Response.json({ error: 'Missing channel or message' }, { status: 400 });
    }
    const { data: channel } = parsedChannel;
    const { data: items } = parsedItems;
    const env = this.env as SocketEnv;
    const holders = await this.ctx.storage.list<string>({ prefix: TOPIC_SHARD_PREFIX });
    const body = JSON.stringify({ items });
    const id = broadcastIdOf(request) ?? crypto.randomUUID();
    const results = await Promise.allSettled(
      [...holders].map(async ([key, generation]) => {
        const shard = key.slice(TOPIC_SHARD_PREFIX.length);
        const json = await sendToShard(env.WEBSOCKET_DO, shard, body, id);
        if (Array.isArray(json.held) && !json.held.includes(channel as string)) {
          // The shard no longer holds the channel; drop it unless it joined again meanwhile
          if ((await this.ctx.storage.get<string>(key)) === generation) await this.ctx.storage.delete(key);
        }
        return json.delivered ?? 0;
      }),
    );
    const out: FanOutResult = { shards: holders.size, failed: 0, delivered: 0 };
    for (const r of results) {
      if (r.status === 'fulfilled') out.delivered += r.value;
      else {
        out.failed++;
        logger.error('Topic fan-out to a shard failed', { channel, error: String(r.reason) });
      }
    }
    return Response.json(out);
  }

  private getTicketStore(): TicketStore {
    return (this.ticketStore ??= new TicketStore());
  }

  private async handleTicketMint(request: Request): Promise<Response> {
    let body: Partial<TicketClaims>;
    try {
      body = (await request.json()) as Partial<TicketClaims>;
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (typeof body.sub !== 'string' || !body.sub || typeof body.authExpiresAt !== 'number') {
      return Response.json({ error: 'Invalid ticket claims' }, { status: 400 });
    }
    const minted = this.getTicketStore().mint({
      sub: body.sub,
      email: typeof body.email === 'string' ? body.email : undefined,
      roles: Array.isArray(body.roles) ? body.roles.filter((r): r is string => typeof r === 'string') : undefined,
      authExpiresAt: body.authExpiresAt,
      sid: typeof body.sid === 'string' ? body.sid : undefined,
      authTime: typeof body.authTime === 'number' ? body.authTime : undefined,
      iat: typeof body.iat === 'number' ? body.iat : undefined,
      clientId: typeof body.clientId === 'string' && body.clientId ? body.clientId.slice(0, 512) : undefined,
    });
    if (!minted) {
      return Response.json({ error: 'Token already expired' }, { status: 400 });
    }
    return Response.json(minted, { headers: { 'Cache-Control': 'no-store' } });
  }

  private async handleTicketRedeem(request: Request): Promise<Response> {
    let ticket: unknown;
    try {
      ticket = ((await request.json()) as { ticket?: unknown }).ticket;
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (typeof ticket !== 'string' || !isWebSocketTicket(ticket)) {
      return Response.json({ error: 'Invalid ticket' }, { status: 401 });
    }
    const claims = this.getTicketStore().redeem(ticket);
    if (!claims) {
      return Response.json({ error: 'Invalid or expired ticket' }, { status: 401 });
    }
    return Response.json(claims, { headers: { 'Cache-Control': 'no-store' } });
  }

  /** Atomically redeems a single-use WebSocket ticket and re-checks token revocation. */
  private async redeemTicket(ticket: string): Promise<AuthPayload | null> {
    const env = this.env as SocketEnv;
    let claims: TicketClaims | null = null;
    if (env.WEBSOCKET_DO) {
      const stub = env.WEBSOCKET_DO.get(env.WEBSOCKET_DO.idFromName(WS_TICKET_DO_NAME));
      const res = await stub.fetch(new Request('http://internal/tickets/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      }));
      if (!res.ok) return null;
      claims = (await res.json()) as TicketClaims;
    } else {
      claims = this.getTicketStore().redeem(ticket);
    }
    if (!claims?.sub || !Number.isFinite(claims.authExpiresAt)) return null;
    if (await isTokenRevoked(env.TOKEN_REVOCATIONS, { userId: claims.sub, sid: claims.sid, authTime: claims.authTime, iat: claims.iat, clientId: claims.clientId })) {
      logger.warn('WebSocket ticket rejected: sign-in revoked');
      return null;
    }
    return {
      sub: claims.sub,
      email: claims.email,
      roles: claims.roles,
      exp: claims.authExpiresAt,
      iat: claims.iat,
      sid: claims.sid,
      authTime: claims.authTime,
    };
  }

  private handleStatsRequest(): Response {
    const channelDetails: Record<string, number> = {};
    for (const [channel, set] of this.subscribers) channelDetails[channel] = set.size;
    let sessions = 0;
    for (const state of this.sockets.values()) if (state.authenticated) sessions++;
    return Response.json({
      connections: this.sockets.size,
      channels: this.subscribers.size,
      sessions,
      channelDetails,
    });
  }
}

objectRunsForTenant(WebSocketDurableObject);

/** Signed in as one of them. */
function isIn(people: ReadonlySet<string>, state: SocketState): boolean {
  return state.authenticated && state.userId !== undefined && people.has(state.userId);
}

/** The id that names one broadcast on every try; none from a sender on older code. */
function broadcastIdOf(request: Request): string | undefined {
  return request.headers.get(BROADCAST_ID_HEADER) || undefined;
}

/** The shard name the Worker put on an internal or upgrade request. */
function shardNameOf(request: Request): string | undefined {
  const name = request.headers.get(SHARD_HEADER);
  return name && isSocketShardName(name) ? name : undefined;
}
